import type {
  DiagnosticCode,
  HostBridgeV2,
  HostHttpRequest,
  HostHttpResponse,
  WebViewChallengeOptions,
  WebViewChallengeResult,
} from "../../sdk/v2";

export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function getHost(): HostBridgeV2 {
  const host = globalThis.MiruruHost;
  if (!host || host.apiVersion !== 2) {
    throw new Error("MiruruHost (HostBridgeV2) is not initialized on globalThis");
  }
  return host;
}

export function isCancelled(cancelToken?: string): boolean {
  const host = globalThis.MiruruHost;
  if (!host || typeof host.isCancelled !== "function") return false;
  return Boolean(host.isCancelled(cancelToken));
}

export function readSettings<T extends Record<string, unknown>>(
  defaults: T,
  override?: Record<string, unknown>
): T {
  if (!override || typeof override !== "object") {
    return { ...defaults };
  }
  const merged: Record<string, unknown> = { ...defaults };
  for (const [k, v] of Object.entries(override)) {
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  return merged as T;
}

export function getHeader(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return "";
  const needle = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === needle) return v;
  }
  return "";
}

export function buildBrowserHeaders(
  origin: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: `${cleanOrigin}/`,
    Origin: cleanOrigin,
    ...extra,
  };
}

export function isCloudflareChallenge(res: HostHttpResponse): boolean {
  const mitigated = getHeader(res.headers, "cf-mitigated").toLowerCase();
  if (mitigated.includes("challenge")) return true;
  if (res.status !== 403 && res.status !== 503) return false;
  const body = res.body || "";
  return (
    body.includes("Just a moment...") ||
    body.includes("Attention Required! | Cloudflare") ||
    body.includes("challenges.cloudflare.com") ||
    body.includes("/cdn-cgi/challenge-platform")
  );
}

export function classifyHttpFailure(res: HostHttpResponse): {
  code: DiagnosticCode;
  retryable: boolean;
  hint?: string;
} {
  if (isCloudflareChallenge(res)) {
    return {
      code: "CLOUDFLARE_CHALLENGE",
      retryable: true,
      hint: "Blocked by Cloudflare anti-bot challenge. Use residential IP or Android HostBridgeV2.webview.",
    };
  }
  if (res.status === 429) {
    return { code: "RATE_LIMITED", retryable: true, hint: "Upstream rate limit hit; back off and retry." };
  }
  if (res.status === 451) {
    return { code: "GEO_BLOCKED", retryable: false, hint: "Region restricted by upstream." };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      code: "FORBIDDEN_HEADERS",
      retryable: false,
      hint: "Upstream rejected credentials, headers, or IP reputation.",
    };
  }
  if (res.status >= 500) {
    return { code: "UPSTREAM_DOWN", retryable: true, hint: "Upstream returned 5xx server error." };
  }
  return { code: "UPSTREAM_DOWN", retryable: false };
}

export class UpstreamError extends Error {
  readonly code: DiagnosticCode;
  readonly status?: number;
  readonly url?: string;
  readonly retryable: boolean;
  readonly hint?: string;

  constructor(
    message: string,
    opts: {
      code: DiagnosticCode;
      status?: number;
      url?: string;
      retryable?: boolean;
      hint?: string;
    }
  ) {
    super(message);
    this.name = "UpstreamError";
    this.code = opts.code;
    this.status = opts.status;
    this.url = opts.url;
    this.retryable = opts.retryable ?? false;
    this.hint = opts.hint;
  }
}

export async function httpText(
  url: string,
  options: Omit<HostHttpRequest, "responseType"> = {}
): Promise<HostHttpResponse> {
  return getHost().http.request(url, { ...options, responseType: "utf8" });
}

export async function httpBytes(
  url: string,
  options: Omit<HostHttpRequest, "responseType"> = {}
): Promise<HostHttpResponse> {
  return getHost().http.request(url, { ...options, responseType: "base64" });
}

export async function getCachedJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await getHost().cache.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function setCachedJson(key: string, value: unknown, ttlMs: number): Promise<void> {
  try {
    await getHost().cache.set(key, JSON.stringify(value), ttlMs);
  } catch {
    // Cache writes are best-effort
  }
}

/**
 * Attempts to solve a Cloudflare / JS challenge via Android HostBridgeV2.webview
 * and caches the resulting clearance cookie + User-Agent for subsequent HTTP calls.
 */
export async function solveChallengeCached(
  origin: string,
  options: WebViewChallengeOptions = {},
  cacheTtlMs = 20 * 60_000
): Promise<{ cookieHeader: string; userAgent: string } | null> {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const cacheKey = `cf_clearance:${cleanOrigin}`;
  const cached = await getCachedJson<{ cookieHeader: string; userAgent: string }>(cacheKey);
  if (cached?.cookieHeader) return cached;

  const host = getHost();
  if (!host.webview || !host.webview.available) {
    return null;
  }

  const solved: WebViewChallengeResult = await host.webview.solveChallenge(cleanOrigin, {
    timeoutMs: 15_000,
    waitForCookie: "cf_clearance",
    ...options,
  });

  if (!solved.ok || !solved.cookieHeader) {
    return null;
  }

  const entry = {
    cookieHeader: solved.cookieHeader,
    userAgent: solved.userAgent || BROWSER_USER_AGENT,
  };
  await setCachedJson(cacheKey, entry, cacheTtlMs);
  return entry;
}
