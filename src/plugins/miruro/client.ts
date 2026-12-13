import {
  BROWSER_USER_AGENT,
  buildBrowserHeaders,
  classifyHttpFailure,
  getCachedJson,
  getHost,
  httpBytes,
  httpText,
  isCloudflareChallenge,
  setCachedJson,
  solveChallengeCached,
  UpstreamError,
} from "../../core/host";
import { isCircuitOpen, recordCircuitFailure, recordCircuitSuccess } from "../../core/resilience";
import { parseUrl } from "../../core/url";

export const MIRURO_ORIGINS = [
  "https://www.miruro.cx",
  "https://www.miruro.bz",
  "https://www.miruro.to",
] as const;

export const MIRURO_XOR_KEY = "miruro/catalog";
const CONFIG_TTL_MS = 15 * 60_000;

export interface MiruroConfig {
  origin: string;
  streaming?: Record<string, { label?: string; visible?: boolean }>;
  providerOrder?: string[];
}

export function resolveOriginList(preferredOrigin?: string): string[] {
  const list: string[] = [];
  if (preferredOrigin && /^https?:\/\//i.test(preferredOrigin)) {
    list.push(preferredOrigin.replace(/\/+$/, ""));
  }
  for (const origin of MIRURO_ORIGINS) {
    if (!list.includes(origin)) list.push(origin);
  }
  return list;
}

/**
 * Fetches binary or UTF-8 Miruro responses using HTTP/2 transport, automatically
 * attempting Android HostBridgeV2.webview Cloudflare clearance when blocked.
 */
async function requestWithCloudflareFallback(
  url: string,
  origin: string,
  opts: { binary?: boolean; timeoutMs: number; cancelToken?: string; useWebView?: boolean; accept?: string }
) {
  const clearanceKey = `cf_clearance:${origin}`;
  const cachedClearance = await getCachedJson<{ cookieHeader: string; userAgent: string }>(clearanceKey);
  const makeHeaders = (clearance?: { cookieHeader: string; userAgent: string } | null): Record<string, string> => {
    const base = buildBrowserHeaders(origin, {
      "User-Agent": clearance?.userAgent || BROWSER_USER_AGENT,
      "Sec-Fetch-Site": "same-origin",
      ...(opts.accept ? { Accept: opts.accept } : {}),
    });
    if (clearance?.cookieHeader) {
      base["Cookie"] = clearance.cookieHeader;
    }
    return base;
  };

  const doFetch = (clearance?: { cookieHeader: string; userAgent: string } | null) =>
    opts.binary
      ? httpBytes(url, {
          headers: makeHeaders(clearance),
          timeoutMs: opts.timeoutMs,
          transport: "http2",
          cancelToken: opts.cancelToken,
        })
      : httpText(url, {
          headers: makeHeaders(clearance),
          timeoutMs: opts.timeoutMs,
          transport: "http2",
          cancelToken: opts.cancelToken,
        });

  let res = await doFetch(cachedClearance);
  if (isCloudflareChallenge(res) && opts.useWebView !== false) {
    const solved = await solveChallengeCached(origin, {
      timeoutMs: 15_000,
      forceRefresh: Boolean(cachedClearance?.cookieHeader),
    });
    if (solved) {
      res = await doFetch(solved);
    }
  }
  return res;
}

export async function getMiruroConfig(
  preferredOrigin: string | undefined,
  timeoutMs: number,
  useWebView: boolean,
  cancelToken?: string
): Promise<MiruroConfig> {
  const origins = resolveOriginList(preferredOrigin);
  let lastError: UpstreamError | null = null;

  for (const origin of origins) {
    const circuitKey = `miruro:${origin}`;
    if (isCircuitOpen(circuitKey)) continue;

    const cacheKey = `miruro:config:v2:${origin}`;
    const cached = await getCachedJson<MiruroConfig>(cacheKey);
    if (cached?.origin) return cached;

    const res = await requestWithCloudflareFallback(`${origin}/api/config`, origin, {
      timeoutMs: Math.min(timeoutMs, 4500),
      useWebView,
      cancelToken,
    });

    if (res.ok && res.body) {
      try {
        const json = JSON.parse(res.body) as {
          streaming?: Record<string, { label?: string; visible?: boolean }>;
          providerOrder?: string[];
        };
        if (json && typeof json === "object" && (json.streaming || json.providerOrder)) {
          const cfg: MiruroConfig = {
            origin,
            streaming: json.streaming,
            providerOrder: json.providerOrder,
          };
          recordCircuitSuccess(circuitKey);
          await setCachedJson(cacheKey, cfg, CONFIG_TTL_MS);
          return cfg;
        }
      } catch {
        // Fallback to SSR HTML config below
      }
    }

    // SSR fallback: window.__SSR_CONFIG__
    const htmlRes = await requestWithCloudflareFallback(`${origin}/`, origin, {
      timeoutMs: Math.min(timeoutMs, 4500),
      useWebView,
      cancelToken,
      accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    });

    if (htmlRes.ok && htmlRes.body) {
      const ssrMatch = htmlRes.body.match(/window\.__SSR_CONFIG__\s*=\s*(\{[\s\S]*?\});/);
      if (ssrMatch?.[1]) {
        try {
          const parsed = JSON.parse(ssrMatch[1]) as {
            streaming?: Record<string, { label?: string; visible?: boolean }>;
            providerOrder?: string[];
          };
          const cfg: MiruroConfig = {
            origin,
            streaming: parsed.streaming,
            providerOrder: parsed.providerOrder,
          };
          recordCircuitSuccess(circuitKey);
          await setCachedJson(cacheKey, cfg, CONFIG_TTL_MS);
          return cfg;
        } catch {
          // Continue to next mirror
        }
      }
    }

    recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
    const failingRes = res.ok ? htmlRes : res;
    const classified = classifyHttpFailure(failingRes);
    lastError = new UpstreamError(
      `Miruro config failed [${classified.code}] on ${origin} (HTTP ${failingRes.status})`,
      {
        code: isCloudflareChallenge(failingRes) ? "CLOUDFLARE_CHALLENGE" : classified.code,
        status: failingRes.status,
        url: `${origin}/api/config`,
        retryable: classified.retryable,
        hint: classified.hint,
      }
    );
  }

  throw (
    lastError ??
    new UpstreamError("All Miruro mirrors are unavailable or circuit-open", {
      code: "CLOUDFLARE_CHALLENGE",
      retryable: true,
      hint: "Miruro requires a residential IP or Android HostBridgeV2.webview Cloudflare clearance.",
    })
  );
}

/**
 * Fetches a Miruro API endpoint across healthy origins with failover and transparently
 * decodes plain JSON or Miruro's binary `XOR("miruro/catalog") + GZIP` wire envelope.
 */
export async function fetchMiruroJson<T>(
  path: string,
  preferredOrigin: string | undefined,
  timeoutMs: number,
  useWebView: boolean,
  cancelToken?: string
): Promise<{ data: T; origin: string; elapsedMs: number }> {
  const origins = resolveOriginList(preferredOrigin);
  let lastError: UpstreamError | null = null;
  const host = getHost();

  for (const origin of origins) {
    const circuitKey = `miruro:${origin}`;
    if (isCircuitOpen(circuitKey)) continue;

    const url = `${origin}${path}`;
    const res = await requestWithCloudflareFallback(url, origin, {
      binary: true,
      timeoutMs,
      useWebView,
      cancelToken,
    });

    if (!res.ok) {
      let preview = "";
      try {
        preview = res.bodyBase64 ? host.crypto.base64DecodeToUtf8(res.bodyBase64) : res.body;
      } catch {
        preview = "";
      }
      const synthetic = { ...res, body: preview };
      const classified = classifyHttpFailure(synthetic);
      const canFailover =
        classified.retryable || res.status === 0 || res.status === 403 || res.status === 429 || res.status >= 500;
      const err = new UpstreamError(`Miruro API [${classified.code}] HTTP ${res.status} for ${url}`, {
        code: classified.code,
        status: res.status,
        url,
        retryable: canFailover,
        hint: classified.hint,
      });
      if (canFailover) {
        recordCircuitFailure(circuitKey, { threshold: 2, cooldownMs: 60_000 });
        lastError = err;
        continue;
      }
      throw err;
    }

    recordCircuitSuccess(circuitKey);
    const payloadB64 = res.bodyBase64;
    if (!payloadB64) {
      return { data: JSON.parse(res.body) as T, origin, elapsedMs: res.elapsedMs };
    }

    // First try plain UTF-8 JSON (some Miruro endpoints respond unencoded)
    try {
      const utf8 = host.crypto.base64DecodeToUtf8(payloadB64);
      const trimmed = utf8.trimStart();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        return { data: JSON.parse(trimmed) as T, origin, elapsedMs: res.elapsedMs };
      }
    } catch {
      // Expected for XOR+GZIP binary payloads
    }

    const decoded = await host.compress.xorAndGunzipToUtf8(payloadB64, MIRURO_XOR_KEY);
    return { data: JSON.parse(decoded) as T, origin, elapsedMs: res.elapsedMs };
  }

  throw (
    lastError ??
    new UpstreamError(`All Miruro origins failed for ${path}`, {
      code: "UPSTREAM_DOWN",
      retryable: true,
    })
  );
}

export function isEmbedLikeUrl(url: string): boolean {
  const lower = (url || "").toLowerCase();
  if (!/^https?:\/\//i.test(lower)) return true;
  if (lower.includes(".m3u8") || lower.includes(".mp4") || lower.includes(".mpd")) return false;
  const host = parseUrl(lower)?.host ?? "";
  return (
    lower.includes("/embed") ||
    lower.includes("/e/") ||
    host.includes("megaplay") ||
    host.includes("vidstream") ||
    host.includes("streamtape")
  );
}
