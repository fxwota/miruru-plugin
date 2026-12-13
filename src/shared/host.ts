import type { HostBridgeV1 } from "../../sdk/plugin-api";

export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Returns the active HostBridgeV1 instance bound by QuickJS or host-mock.
 */
export function getHost(): HostBridgeV1 {
  const host = globalThis.MiruruHost;
  if (!host) {
    throw new Error("MiruruHost is not initialized on globalThis");
  }
  return host;
}

/**
 * Merges plugin default settings with user-supplied runtime overrides.
 */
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

/**
 * Builds standard browser-like request headers for an upstream origin.
 */
export function buildBrowserHeaders(
  origin: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: `${origin.replace(/\/+$/, "")}/`,
    Origin: origin.replace(/\/+$/, ""),
    ...extra,
  };
}

/**
 * Typed upstream HTTP error used for origin failover decisions.
 */
export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly origin: string;
  readonly retryable: boolean;
  readonly challenge: boolean;

  constructor(message: string, status: number, origin: string, challenge = false) {
    super(message);
    this.name = "UpstreamHttpError";
    this.status = status;
    this.origin = origin;
    this.challenge = challenge;
    this.retryable = status === 403 || status === 429 || status >= 500;
  }
}
