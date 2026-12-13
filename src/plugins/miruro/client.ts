import { buildBrowserHeaders, getHost, UpstreamHttpError } from "../../shared/host";

export const MIRURO_XOR_KEY = "miruro/catalog";

export const DEFAULT_ORIGINS = [
  "https://www.miruro.cx",
  "https://www.miruro.bz",
  "https://www.miruro.to",
] as const;

const CONFIG_TTL_MS = 5 * 60_000;
const ORIGIN_COOLDOWN_MS = 60_000;

export interface RawMiruroTitle {
  romaji?: string | null;
  english?: string | null;
  native?: string | null;
}

export interface RawMiruroAnime {
  id: string;
  title?: RawMiruroTitle;
  alternate_titles?: Array<{ value: string }>;
  format?: string | null;
  status?: string | null;
  season_year?: number | null;
  episode_count?: number | null;
  episode_counts?: Record<string, number> | null;
  average_score?: number | null;
  popularity?: number | null;
  mal_score?: number | null;
  mal_members?: number | null;
  cover_url?: string | null;
  banner_url?: string | null;
  background_url?: string | null;
  description?: string | null;
  genres?: string[];
  external_ids?: {
    anilist?: Array<string | number>;
    mal?: Array<string | number>;
    kitsu?: Array<string | number>;
  } | null;
}

export interface RawMiruroEpisode {
  episode_number: number;
  title?: string | null;
  synopsis?: string | null;
  thumbnail_url?: string | null;
  aired_on?: string | null;
  duration_seconds?: number | null;
  kind?: string | null;
  canon_type?: string | null;
  skip_times?: Array<{
    kind?: string;
    start_seconds?: number;
    end_seconds?: number;
  }>;
}

export type RawMiruroTrackName = "ssub" | "sub" | "dub" | "raw";

export interface RawMiruroPlayResponse {
  episode_number?: number;
  tracks?: Array<{
    track: RawMiruroTrackName;
    providers?: Array<{
      provider: string;
      intro?: { start?: number; end?: number } | null;
      outro?: { start?: number; end?: number } | null;
      recap?: { start?: number; end?: number } | null;
      subtitles?: Array<{
        language?: string | null;
        label?: string | null;
        file?: string | null;
        format?: string | null;
        default?: boolean;
      }>;
      servers?: Array<{
        server: string;
        headers?: Record<string, string>;
        embed?: { url?: string | null } | null;
        streams?: Array<{
          url?: string | null;
          format?: string | null;
          quality?: string | number | null;
          resolution?: string | null;
          embed?: { url?: string | null } | string | null;
        }>;
      }>;
    }>;
  }>;
}

export interface RawMiruroConfig {
  streaming?: Record<string, { label?: string; visible?: boolean }>;
  providerOrder?: string[];
}

let cachedConfig: { value: RawMiruroConfig; expiresAt: number } | null = null;
const originCooldownUntil = new Map<string, number>();

function prioritizeOrigins(origins: string[]): string[] {
  const now = Date.now();
  const healthy: string[] = [];
  const cooling: string[] = [];
  for (const origin of origins) {
    const until = originCooldownUntil.get(origin) ?? 0;
    if (until > now) cooling.push(origin);
    else healthy.push(origin);
  }
  return healthy.length > 0 ? [...healthy, ...cooling] : origins;
}

function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

/**
 * Builds the ordered Miruro origin failover pool starting with the preferred origin.
 */
export function buildOriginPool(preferredOrigin?: unknown): string[] {
  const seen = new Set<string>();
  const pool: string[] = [];
  for (const candidate of [preferredOrigin, ...DEFAULT_ORIGINS]) {
    const norm = normalizeOrigin(candidate);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      pool.push(norm);
    }
  }
  return pool;
}

function getHeaderCaseInsensitive(headers: Record<string, string>, target: string): string {
  const lowerTarget = target.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lowerTarget) return v;
  }
  return "";
}

function extractSsrConfigJson(html: string): string | null {
  const marker = "window.__SSR_CONFIG__";
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf("{", idx + marker.length);
  if (start === -1) return null;
  const endScript = html.indexOf("</script>", start);
  if (endScript === -1) return null;
  let raw = html.slice(start, endScript).trim();
  if (raw.endsWith(";")) raw = raw.slice(0, -1).trim();
  return raw || null;
}

/**
 * Performs a Miruro API request with multi-origin failover and automatic decoding of
 * `application/octet-stream` payloads (`XOR("miruro/catalog") + GZIP`).
 */
export async function requestMiruroApi<T>(
  path: string,
  origins: string[],
  timeoutMs = 3500
): Promise<T> {
  const host = getHost();
  const orderedOrigins = prioritizeOrigins(origins);
  let lastError: Error | null = null;

  for (const origin of orderedOrigins) {
    const url = `${origin}${path}`;
    try {
      const res = await host.fetchBytesBase64(url, {
        method: "GET",
        timeoutMs,
        headers: buildBrowserHeaders(origin),
      });

      if (!res.ok) {
        const cfMitigated = getHeaderCaseInsensitive(res.headers, "cf-mitigated").toLowerCase();
        const isChallenge = res.status === 403 && cfMitigated.includes("challenge");
        const err = new UpstreamHttpError(
          `Miruro HTTP ${res.status} on ${path}`,
          res.status,
          origin,
          isChallenge
        );
        if (err.retryable) {
          originCooldownUntil.set(origin, Date.now() + ORIGIN_COOLDOWN_MS);
          lastError = err;
          continue;
        }
        throw err;
      }

      originCooldownUntil.delete(origin);
      const contentType = getHeaderCaseInsensitive(res.headers, "content-type")
        .split(";")[0]
        ?.trim()
        .toLowerCase();

      const jsonText =
        contentType === "application/octet-stream"
          ? await host.xorAndGunzipToUtf8(res.bodyBase64, MIRURO_XOR_KEY)
          : await host.base64DecodeToUtf8(res.bodyBase64);

      return JSON.parse(jsonText) as T;
    } catch (err) {
      if (err instanceof UpstreamHttpError && !err.retryable) {
        throw err;
      }
      originCooldownUntil.set(origin, Date.now() + ORIGIN_COOLDOWN_MS);
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error(`All Miruro origins failed for ${path}`);
}

/**
 * Fetches `/api/config` (with `window.__SSR_CONFIG__` HTML fallback) and caches for 5 minutes.
 */
export async function fetchMiruroConfig(
  origins: string[],
  timeoutMs = 2500
): Promise<RawMiruroConfig | null> {
  const now = Date.now();
  if (cachedConfig && cachedConfig.expiresAt > now) {
    return cachedConfig.value;
  }

  try {
    const cfg = await requestMiruroApi<RawMiruroConfig>("/api/config", origins, timeoutMs);
    if (cfg && typeof cfg === "object" && (cfg.streaming || cfg.providerOrder)) {
      cachedConfig = { value: cfg, expiresAt: now + CONFIG_TTL_MS };
      return cfg;
    }
  } catch {
    // Fallback to SSR config embedded on Miruro homepage
  }

  const host = getHost();
  for (const origin of origins) {
    try {
      const res = await host.fetchText(`${origin}/`, {
        method: "GET",
        timeoutMs,
        headers: buildBrowserHeaders(origin, { Accept: "text/html" }),
      });
      if (res.ok) {
        const jsonStr = extractSsrConfigJson(res.body);
        if (jsonStr) {
          const parsed = JSON.parse(jsonStr) as RawMiruroConfig;
          cachedConfig = { value: parsed, expiresAt: now + CONFIG_TTL_MS };
          return parsed;
        }
      }
    } catch {
      // Try next origin
    }
  }

  return cachedConfig ? cachedConfig.value : null;
}

export function clearMiruroCache(): void {
  cachedConfig = null;
  originCooldownUntil.clear();
}
