import {
  definePlugin,
  type AnimeFormat,
  type AnimeIdentity,
  type AnimeSummary,
  type AudioCategory,
  type EpisodeItem,
  type InvocationContext,
  type PluginSettingField,
  type SearchRequest,
  type StreamRequest,
  type StreamResolutionResult,
} from "../../../sdk/v2";
import { base64ToBytes, bytesToBase64 } from "../../core/codec";
import { createStreamCollector } from "../../core/diagnostics";
import { BROWSER_USER_AGENT, classifyHttpFailure, getHost, httpText, isCancelled, readSettings } from "../../core/host";
import { isValidHlsPlaylist, parseHlsMaster } from "../../core/hls";
import { buildIdentitySearchQueries, rankSearchResults, resolveBestIdentityMatch } from "../../core/matcher";
import { runBounded } from "../../core/resilience";
import { createStreamSource } from "../../core/streams";
import { normalizeSubtitleTrack } from "../../core/subtitles";

const API_URL = "https://api.allanime.day/api";
const REFERER = "https://allmanga.to";
const TOBEPARSED_SECRET = "Xot36i3lK3:v1";

interface AllAnimeSettings extends Record<string, unknown> {
  apiUrl: string;
  referer: string;
  timeoutMs: number;
}

const DEFAULT_SETTINGS: AllAnimeSettings = {
  apiUrl: API_URL,
  referer: REFERER,
  timeoutMs: 12_000,
};

const SEARCH_QUERY = `
query($search: SearchInput, $limit: Int, $page: Int, $translationType: VaildTranslationTypeEnumType, $countryOrigin: VaildCountryOriginEnumType) {
  shows(search: $search, limit: $limit, page: $page, translationType: $translationType, countryOrigin: $countryOrigin) {
    edges {
      _id
      name
      englishName
      nativeName
      thumbnail
      type
      airedStart
      episodeCount
      availableEpisodes
    }
  }
}`;

const SHOW_QUERY = `
query($showId: String!) {
  show(_id: $showId) {
    _id
    name
    availableEpisodesDetail
  }
}`;

const EPISODE_INFOS_QUERY = `
query($showId: String!, $episodeNumStart: Float!, $episodeNumEnd: Float!) {
  episodeInfos(showId: $showId, episodeNumStart: $episodeNumStart, episodeNumEnd: $episodeNumEnd) {
    episodeIdNum
    notes
    thumbnails
  }
}`;

const EPISODE_QUERY = `
query($showId: String!, $translationType: VaildTranslationTypeEnumType!, $episodeString: String!) {
  episode(showId: $showId, translationType: $translationType, episodeString: $episodeString) {
    episodeString
    sourceUrls
  }
}`;

interface GraphQlResponse<T> {
  data?: T & { tobeparsed?: string };
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
}

/**
 * Decrypts AllAnime's `data.tobeparsed` payload:
 *   AES-256-GCM with key = SHA-256("Xot36i3lK3:v1")
 *   Wire layout: [version=1 (1B)][iv (12B)][ciphertext][authTag (16B)]
 */
export async function decryptAllAnimeTobeparsed(tobeparsedB64: string): Promise<unknown> {
  const raw = base64ToBytes(tobeparsedB64);
  if (raw.length < 1 + 12 + 16) {
    throw new Error("AllAnime tobeparsed payload too short");
  }
  const iv = raw.slice(1, 13);
  const cipherAndTag = raw.slice(13);
  const crypto = getHost().crypto;
  const keyB64 = await crypto.hashUtf8("SHA-256", TOBEPARSED_SECRET, "base64");
  const plaintext = await crypto.aesDecryptUtf8(
    bytesToBase64(cipherAndTag),
    keyB64,
    bytesToBase64(iv),
    "AES-GCM"
  );
  return JSON.parse(plaintext);
}

/**
 * Decodes AllAnime's `--` prefixed XOR-56 hex-encoded sourceUrl string.
 */
export function decodeAllAnimeSourceUrl(encoded: string): string {
  const trimmed = (encoded || "").trim();
  if (!trimmed.startsWith("--")) return trimmed;
  const hex = trimmed.slice(2);
  let out = "";
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const byte = Number.parseInt(hex.slice(i, i + 2), 16);
    if (!Number.isFinite(byte)) continue;
    out += String.fromCharCode(byte ^ 56);
  }
  return out;
}

function mapFormat(raw?: string): AnimeFormat {
  const s = (raw || "").trim().toUpperCase();
  if (s === "MOVIE") return "MOVIE";
  if (s === "OVA") return "OVA";
  if (s === "ONA") return "ONA";
  if (s === "SPECIAL") return "SPECIAL";
  if (s === "MUSIC") return "MUSIC";
  if (s === "TV") return "TV";
  return "UNKNOWN";
}

async function postGraphQl<T>(
  query: string,
  variables: Record<string, unknown>,
  settings: AllAnimeSettings,
  cancelToken?: string
): Promise<{ ok: boolean; status: number; data?: T; errors?: Array<{ message?: string }>; rawRes?: Awaited<ReturnType<typeof httpText>> }> {
  // Always use POST (GET triggers Cloudflare 403 on datacenter IPs)
  const res = await httpText(settings.apiUrl, {
    method: "POST",
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
      "Content-Type": "application/json",
      Referer: `${settings.referer}/`,
      Origin: settings.referer,
    },
    body: JSON.stringify({ query, variables }),
    timeoutMs: settings.timeoutMs,
    cancelToken,
  });

  if (!res.ok || !res.body) {
    return { ok: false, status: res.status, rawRes: res };
  }

  try {
    const json = JSON.parse(res.body) as GraphQlResponse<T>;
    if (json.data && typeof json.data.tobeparsed === "string") {
      const decrypted = (await decryptAllAnimeTobeparsed(json.data.tobeparsed)) as T;
      return { ok: true, status: res.status, data: decrypted, errors: json.errors, rawRes: res };
    }
    return { ok: true, status: res.status, data: json.data, errors: json.errors, rawRes: res };
  } catch {
    return { ok: false, status: res.status, rawRes: res };
  }
}

interface AllAnimeEdge {
  _id?: string;
  name?: string;
  englishName?: string;
  nativeName?: string;
  thumbnail?: string;
  type?: string;
  airedStart?: { year?: number };
  episodeCount?: string | number;
  availableEpisodes?: { sub?: number; dub?: number; raw?: number };
}

interface AllAnimeSourceUrlEntry {
  sourceUrl?: string;
  sourceName?: string;
  priority?: number;
  type?: string;
}

interface ClockJsonResponse {
  links?: Array<{
    link?: string;
    hls?: boolean;
    mp4?: boolean;
    resolutionStr?: string;
    fromCache?: string;
    headers?: Record<string, string>;
    subtitles?: Array<{ src?: string; lang?: string; label?: string }>;
  }>;
}

export default definePlugin({
  apiVersion: 2,
  id: "allanime",
  name: "AllAnime",
  version: "2.0.1",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "apiUrl",
        label: "GraphQL Endpoint",
        type: "text",
        default: API_URL,
        group: "network",
      },
      {
        key: "referer",
        label: "Referer Origin",
        type: "text",
        default: REFERER,
        group: "network",
      },
      {
        key: "timeoutMs",
        label: "Request Timeout (ms)",
        type: "number",
        default: 12_000,
        min: 3_000,
        max: 25_000,
        group: "network",
      },
    ];
  },

  async search(req: SearchRequest): Promise<AnimeSummary[]> {
    const query = (req.query || "").trim();
    if (!query) return [];
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);

    const gql = await postGraphQl<{ shows?: { edges?: AllAnimeEdge[] } }>(
      SEARCH_QUERY,
      {
        search: { query, allowAdult: false, allowUnknown: false },
        limit: Math.min(40, req.limit ?? 25),
        page: Math.max(1, req.page ?? 1),
        translationType: "sub",
        countryOrigin: "ALL",
      },
      settings,
      req.cancelToken
    );

    const edges = gql.data?.shows?.edges ?? [];
    const items: AnimeSummary[] = [];
    for (const edge of edges) {
      if (!edge._id) continue;
      const title = (edge.englishName || edge.name || edge._id).trim();
      const epCount =
        typeof edge.episodeCount === "number"
          ? edge.episodeCount
          : Number.parseInt(String(edge.episodeCount ?? ""), 10);

      items.push({
        id: edge._id,
        title,
        titles: {
          english: edge.englishName || null,
          romaji: edge.name || null,
          native: edge.nativeName || null,
        },
        poster: edge.thumbnail || null,
        format: mapFormat(edge.type),
        year: typeof edge.airedStart?.year === "number" ? edge.airedStart.year : null,
        episodeCount: Number.isFinite(epCount) ? epCount : edge.availableEpisodes?.sub ?? null,
        subCount: edge.availableEpisodes?.sub ?? null,
        dubCount: edge.availableEpisodes?.dub ?? null,
      });
    }

    const ranked = rankSearchResults(query, items, req.format, req.year);
    return req.limit ? ranked.slice(0, req.limit) : ranked;
  },

  async resolveAnime(identity: AnimeIdentity, ctx?: InvocationContext): Promise<AnimeSummary | null> {
    const queries = buildIdentitySearchQueries(identity);
    const candidates: AnimeSummary[] = [];
    const seen = new Set<string>();

    for (const q of queries) {
      if (isCancelled(ctx?.cancelToken)) break;
      const results = await this.search({
        query: q,
        format: identity.format,
        year: identity.year ?? undefined,
        settings: ctx?.settings,
        cancelToken: ctx?.cancelToken,
      });
      for (const item of results) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          candidates.push(item);
        }
      }
      const early = resolveBestIdentityMatch(identity, candidates, 780);
      if (early) return early;
    }

    return resolveBestIdentityMatch(identity, candidates, 400);
  },

  async getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]> {
    const settings = readSettings(DEFAULT_SETTINGS, ctx?.settings);
    const showId = animeId.trim();
    if (!showId) return [];

    const showGql = await postGraphQl<{
      show?: {
        _id?: string;
        availableEpisodesDetail?: { sub?: string[]; dub?: string[]; raw?: string[] };
      };
    }>(SHOW_QUERY, { showId }, settings, ctx?.cancelToken);

    const detail = showGql.data?.show?.availableEpisodesDetail;
    const subSet = new Set(detail?.sub ?? []);
    const dubSet = new Set(detail?.dub ?? []);
    const rawSet = new Set(detail?.raw ?? []);

    const allStrs = new Set<string>([...subSet, ...dubSet, ...rawSet]);
    const nums = [...allStrs]
      .map((s) => ({ str: s, num: Number.parseFloat(s) }))
      .filter((x) => Number.isFinite(x.num))
      .sort((a, b) => a.num - b.num);

    if (nums.length === 0) return [];

    // Fetch episode titles/thumbnails in one call for small/medium shows
    const metaByNum = new Map<number, { title?: string; thumb?: string }>();
    if (nums.length <= 150) {
      const first = nums[0]!.num;
      const last = nums[nums.length - 1]!.num;
      const infoGql = await postGraphQl<{
        episodeInfos?: Array<{ episodeIdNum?: number; notes?: string; thumbnails?: string[] }>;
      }>(
        EPISODE_INFOS_QUERY,
        { showId, episodeNumStart: first, episodeNumEnd: last },
        settings,
        ctx?.cancelToken
      );
      for (const info of infoGql.data?.episodeInfos ?? []) {
        if (typeof info.episodeIdNum === "number") {
          metaByNum.set(info.episodeIdNum, {
            title: info.notes?.trim() || undefined,
            thumb: info.thumbnails?.[0],
          });
        }
      }
    }

    return nums.map(({ str, num }) => {
      const meta = metaByNum.get(num);
      return {
        id: `${showId}::${str}`,
        number: num,
        title: meta?.title || `Episode ${str}`,
        thumbnail: meta?.thumb || null,
        hasSub: subSet.has(str),
        hasDub: dubSet.has(str),
        hasRaw: rawSet.has(str),
      };
    });
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);

    const [showId = "", episodeString = ""] = (req.episodeId || "").split("::");
    if (!showId || !episodeString) {
      collector.diag("NO_SERVERS", "servers", `Malformed AllAnime episodeId: "${req.episodeId}"`);
      return collector.finalize();
    }

    const categories: AudioCategory[] =
      req.category === "all" ? ["sub", "dub"] : [req.category];

    for (const cat of categories) {
      if (isCancelled(req.cancelToken)) break;
      const gql = await postGraphQl<{
        episode?: { episodeString?: string; sourceUrls?: AllAnimeSourceUrlEntry[] } | null;
      }>(
        EPISODE_QUERY,
        { showId, translationType: cat, episodeString },
        settings,
        req.cancelToken
      );

      // Explicitly detect AllAnime's server-side anti-bot gates (AA_CRYPTO_MISSING / NEED_CAPTCHA)
      const cryptoErr = gql.errors?.find((e) => {
        const msg = e.message || "";
        return msg.includes("AA_CRYPTO_MISSING") || msg.includes("NEED_CAPTCHA") || msg.includes("CAPTCHA");
      });
      if (cryptoErr) {
        collector.diag(
          "ANTI_BOT_TOKEN_REQUIRED",
          "servers",
          `AllAnime episode() rejected request with ${cryptoErr.message || "ANTI_BOT_TOKEN_REQUIRED"}`,
          {
            url: settings.apiUrl,
            retryable: false,
            hint: "AllAnime enforces a dynamic client-signed anti-bot crypto/captcha gate on episode queries; search & episodes remain operational.",
          }
        );
        continue;
      }

      if (!gql.ok && gql.rawRes) {
        const classified = classifyHttpFailure(gql.rawRes);
        collector.diag(classified.code, "servers", `AllAnime GraphQL returned HTTP ${gql.status}`, {
          url: settings.apiUrl,
          httpStatus: gql.status,
          retryable: classified.retryable,
          hint: classified.hint,
        });
        continue;
      }

      const sourceUrls = gql.data?.episode?.sourceUrls ?? [];
      if (sourceUrls.length === 0) {
        collector.diag("NO_SERVERS", "servers", `AllAnime returned no sourceUrls for ${cat}`, {
          severity: "warn",
          url: settings.apiUrl,
        });
        continue;
      }

      const clockEntries = sourceUrls
        .map((entry, idx) => ({
          name: (entry.sourceName || `AllAnime-${idx + 1}`).trim(),
          decoded: decodeAllAnimeSourceUrl(entry.sourceUrl || ""),
          priority: typeof entry.priority === "number" ? entry.priority : idx,
        }))
        .filter((e) => e.decoded.length > 0)
        .sort((a, b) => b.priority - a.priority);

      await runBounded(
        clockEntries,
        4,
        async (entry, idx) => {
          if (isCancelled(req.cancelToken)) return;
          const startedAt = Date.now();
          let targetUrl = entry.decoded;
          if (targetUrl.startsWith("/apivtwo/clock")) {
            targetUrl = `https://allanime.day${targetUrl.replace("/clock?", "/clock.json?")}`;
          }

          if (targetUrl.includes("clock.json")) {
            const res = await httpText(targetUrl, {
              headers: {
                "User-Agent": BROWSER_USER_AGENT,
                Accept: "application/json",
                Referer: `${settings.referer}/`,
              },
              timeoutMs: settings.timeoutMs,
              cancelToken: req.cancelToken,
            });
            if (!res.ok || !res.body) return;
            try {
              const clock = JSON.parse(res.body) as ClockJsonResponse;
              for (const link of clock.links ?? []) {
                if (!link.link || !/^https?:\/\//i.test(link.link)) continue;
                const headers: Record<string, string> = {
                  "User-Agent": BROWSER_USER_AGENT,
                  ...(link.headers ?? {}),
                };
                if (!headers["Referer"] && !headers["referer"]) {
                  headers["Referer"] = `${settings.referer}/`;
                }

                let quality = link.resolutionStr || "auto";
                if (link.hls || link.link.includes(".m3u8")) {
                  const probe = await httpText(link.link, {
                    headers,
                    timeoutMs: 5_000,
                    cancelToken: req.cancelToken,
                  });
                  if (probe.ok && isValidHlsPlaylist(probe.body)) {
                    quality = parseHlsMaster(probe.body, link.link).bestQuality;
                  }
                }

                collector.emitSource(
                  createStreamSource({
                    url: link.link,
                    format: link.mp4 ? "mp4" : "hls",
                    quality,
                    provider: "allanime",
                    providerAlias: entry.name,
                    server: entry.name,
                    category: cat,
                    subType: cat === "dub" ? "dub" : "soft",
                    headers,
                    latencyMs: Date.now() - startedAt,
                    serverRankBias: idx * 5,
                  })
                );

                for (const s of link.subtitles ?? []) {
                  if (!s.src) continue;
                  const track = normalizeSubtitleTrack({
                    url: s.src,
                    label: s.label || s.lang,
                    language: s.lang || s.label,
                    provider: "allanime",
                    headers,
                  });
                  if (track) collector.emitSubtitle(track);
                }
              }
            } catch {
              // Ignore malformed clock response
            }
          } else if (/^https?:\/\/.+\.(m3u8|mp4)(\?|$)/i.test(targetUrl)) {
            collector.emitSource(
              createStreamSource({
                url: targetUrl,
                provider: "allanime",
                providerAlias: entry.name,
                server: entry.name,
                category: cat,
                subType: cat === "dub" ? "dub" : "soft",
                headers: {
                  "User-Agent": BROWSER_USER_AGENT,
                  Referer: `${settings.referer}/`,
                },
                latencyMs: Date.now() - startedAt,
                serverRankBias: idx * 5,
              })
            );
          }
        },
        req.cancelToken
      );
    }

    return collector.finalize();
  },
});
