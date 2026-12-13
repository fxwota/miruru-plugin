import {
  definePlugin,
  type AnimeFormat,
  type AnimeIdentity,
  type AnimeSummary,
  type EpisodeItem,
  type InvocationContext,
  type PluginSettingField,
  type SearchRequest,
  type SkipMarker,
  type StreamRequest,
  type StreamResolutionResult,
} from "../../../sdk/v2";
import { createStreamCollector } from "../../core/diagnostics";
import {
  getCachedJson,
  isCancelled,
  readSettings,
  setCachedJson,
  UpstreamError,
} from "../../core/host";
import {
  buildIdentitySearchQueries,
  rankSearchResults,
  resolveBestIdentityMatch,
} from "../../core/matcher";
import { normalizeSkipMarker } from "../../core/streams";
import { krussdomiExtractor } from "../../extractors/krussdomi";
import { megaPlayExtractor } from "../../extractors/megaplay";
import { vidCacheExtractor } from "../../extractors/vidcache";
import { fetchMiruroJson, getMiruroConfig, MIRURO_ORIGINS } from "./client";
import { extractMiruroPayload, type MiruroPlayResponse } from "./extractor";

interface MiruroSettings extends Record<string, unknown> {
  preferredOrigin: string;
  preferredProviders: string;
  useWebViewSolver: boolean;
  timeoutMs: number;
}

const DEFAULT_SETTINGS: MiruroSettings = {
  preferredOrigin: MIRURO_ORIGINS[0],
  preferredProviders: "icarus,anikoto,kickassanime,aniwaves,allmanga,animepahe,animegg",
  useWebViewSolver: true,
  timeoutMs: 12_000,
};

interface RawMiruroAnime {
  id: string;
  title?: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  };
  alternate_titles?: Array<{ value: string }>;
  format?: string | null;
  season_year?: number | null;
  episode_count?: number | null;
  episode_counts?: Record<string, number> | null;
  average_score?: number | null;
  mal_score?: number | null;
  cover_url?: string | null;
  banner_url?: string | null;
  genres?: string[];
  external_ids?: {
    anilist?: Array<string | number>;
    mal?: Array<string | number>;
    kitsu?: Array<string | number>;
  } | null;
}

interface RawMiruroEpisode {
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

function mapFormat(raw?: string | null): AnimeFormat {
  const s = (raw || "").trim().toUpperCase();
  if (s === "MOVIE") return "MOVIE";
  if (s === "OVA") return "OVA";
  if (s === "ONA") return "ONA";
  if (s === "SPECIAL") return "SPECIAL";
  if (s === "TV") return "TV";
  return "UNKNOWN";
}

function toIntOrNull(val: unknown): number | null {
  if (typeof val === "number" && Number.isSafeInteger(val)) return val;
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function mapSkipKind(raw?: string | null): "intro" | "outro" | "recap" | null {
  const k = String(raw || "").trim().toLowerCase();
  if (k === "op" || k === "mixed_op" || k === "intro") return "intro";
  if (k === "ed" || k === "mixed_ed" || k === "outro") return "outro";
  if (k === "recap") return "recap";
  return null;
}

function toAnimeSummary(raw: RawMiruroAnime): AnimeSummary {
  const english = raw.title?.english?.trim() || null;
  const romaji = raw.title?.romaji?.trim() || null;
  const nativeTitle = raw.title?.native?.trim() || null;
  const synonyms = (raw.alternate_titles ?? []).map((a) => a.value).filter(Boolean);
  const subCount = raw.episode_counts?.ssub ?? raw.episode_counts?.sub ?? null;
  const dubCount = raw.episode_counts?.dub ?? null;
  const epCount = raw.episode_count ?? raw.episode_counts?.raw ?? subCount ?? null;

  return {
    id: raw.id,
    title: english || romaji || nativeTitle || raw.id,
    titles: { english, romaji, native: nativeTitle, synonyms },
    poster: raw.cover_url || null,
    banner: raw.banner_url || null,
    format: mapFormat(raw.format),
    year: raw.season_year ?? null,
    episodeCount: typeof epCount === "number" ? epCount : null,
    subCount: typeof subCount === "number" ? subCount : null,
    dubCount: typeof dubCount === "number" ? dubCount : null,
    score: raw.average_score ?? raw.mal_score ?? null,
    genres: Array.isArray(raw.genres) ? raw.genres : undefined,
    externalIds: {
      anilist: toIntOrNull(raw.external_ids?.anilist?.[0]),
      mal: toIntOrNull(raw.external_ids?.mal?.[0]),
      kitsu: toIntOrNull(raw.external_ids?.kitsu?.[0]),
    },
  };
}

function parseEpisodeId(episodeId: string): { miruroId: string; epNumber: number } | null {
  const trimmed = (episodeId || "").trim();
  const sepIdx = trimmed.lastIndexOf("::");
  if (sepIdx !== -1) {
    const miruroId = trimmed.slice(0, sepIdx).trim();
    const epNumber = Number(trimmed.slice(sepIdx + 2).trim());
    if (miruroId && Number.isFinite(epNumber) && epNumber > 0) {
      return { miruroId, epNumber };
    }
  }
  try {
    const parsed = JSON.parse(trimmed) as { miruroId?: string; anilistId?: string; ep?: number };
    const id = parsed.miruroId || parsed.anilistId;
    if (id && typeof parsed.ep === "number") {
      return { miruroId: id, epNumber: parsed.ep };
    }
  } catch {
    // Ignore non-JSON IDs
  }
  return null;
}

export default definePlugin({
  apiVersion: 2,
  id: "miruro",
  name: "Miruro",
  version: "2.0.1",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "preferredOrigin",
        label: "Mirror Origin",
        type: "select",
        default: MIRURO_ORIGINS[0],
        group: "network",
        options: [
          { label: "miruro.cx (Primary)", value: "https://www.miruro.cx" },
          { label: "miruro.bz", value: "https://www.miruro.bz" },
          { label: "miruro.to", value: "https://www.miruro.to" },
        ],
      },
      {
        key: "preferredProviders",
        label: "Upstream Priority Order",
        type: "text",
        default: DEFAULT_SETTINGS.preferredProviders,
        group: "playback",
      },
      {
        key: "useWebViewSolver",
        label: "Auto-Solve Cloudflare via WebView",
        type: "toggle",
        default: true,
        group: "network",
        description: "Uses HostBridgeV2.webview on Android when Cloudflare challenges are encountered.",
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

    // Miruro catalog endpoint strictly requires limit=15 (other limits like limit=5 return HTTP 400)
    const path = `/api/v1/anime?q=${encodeURIComponent(query)}&limit=15`;
    const { data } = await fetchMiruroJson<{ data?: RawMiruroAnime[] }>(
      path,
      settings.preferredOrigin,
      settings.timeoutMs,
      settings.useWebViewSolver,
      req.cancelToken
    );

    const rows = Array.isArray(data?.data) ? data.data : [];
    const items = rows.map(toAnimeSummary);

    for (const item of items) {
      if (item.externalIds?.anilist) {
        await setCachedJson(`miruro:id:al:${item.externalIds.anilist}`, item, 6 * 3_600_000);
      }
    }

    const ranked = rankSearchResults(query, items, req.format, req.year);
    return req.limit ? ranked.slice(0, req.limit) : ranked;
  },

  async resolveAnime(identity: AnimeIdentity, ctx?: InvocationContext): Promise<AnimeSummary | null> {
    if (identity.externalIds?.anilist) {
      const cached = await getCachedJson<AnimeSummary>(`miruro:id:al:${identity.externalIds.anilist}`);
      if (cached?.id) {
        return { ...cached, matchScore: 1000 };
      }
    }

    const queries = buildIdentitySearchQueries(identity);
    const candidates: AnimeSummary[] = [];
    const seen = new Set<string>();
    for (const q of queries) {
      if (isCancelled(ctx?.cancelToken)) break;
      const results = await this.search({
        query: q,
        limit: 15,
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
      const early = resolveBestIdentityMatch(identity, candidates, 800);
      if (early) return early;
    }
    return resolveBestIdentityMatch(identity, candidates, 400);
  },

  async getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]> {
    const settings = readSettings(DEFAULT_SETTINGS, ctx?.settings);
    const miruroId = animeId.trim();
    if (!miruroId) return [];

    const enc = encodeURIComponent(miruroId);
    const [epRes, metaRes] = await Promise.all([
      fetchMiruroJson<{ data?: RawMiruroEpisode[] }>(
        `/api/v1/anime/${enc}/episodes?limit=10000`,
        settings.preferredOrigin,
        settings.timeoutMs,
        settings.useWebViewSolver,
        ctx?.cancelToken
      ),
      fetchMiruroJson<RawMiruroAnime>(
        `/api/v1/anime/${enc}`,
        settings.preferredOrigin,
        Math.min(settings.timeoutMs, 5000),
        settings.useWebViewSolver,
        ctx?.cancelToken
      ).catch(() => null),
    ]);

    const subCount = Math.max(
      metaRes?.data?.episode_counts?.ssub ?? 0,
      metaRes?.data?.episode_counts?.sub ?? 0
    );
    const dubCount = metaRes?.data?.episode_counts?.dub ?? 0;
    const rows = Array.isArray(epRes.data?.data) ? epRes.data.data : [];

    return rows
      .map((ep): EpisodeItem => {
        const canonType = (ep.canon_type || "").trim().toLowerCase();
        const kind = (ep.kind || "").trim().toLowerCase();
        const skipMarkers: SkipMarker[] = [];
        for (const st of ep.skip_times ?? []) {
          const mapped = mapSkipKind(st.kind);
          if (!mapped || typeof st.start_seconds !== "number" || typeof st.end_seconds !== "number") {
            continue;
          }
          const m = normalizeSkipMarker({
            kind: mapped,
            startSeconds: st.start_seconds,
            endSeconds: st.end_seconds,
            source: "miruro",
          });
          if (m) skipMarkers.push(m);
        }

        return {
          id: `${miruroId}::${ep.episode_number}`,
          number: ep.episode_number,
          title: ep.title || `Episode ${ep.episode_number}`,
          synopsis: ep.synopsis || null,
          thumbnail: ep.thumbnail_url || null,
          airDate: ep.aired_on || null,
          durationSeconds: ep.duration_seconds ?? null,
          isFiller: canonType === "filler" || kind === "filler",
          isRecap: canonType === "recap" || kind === "recap",
          hasSub: subCount > 0 ? ep.episode_number <= subCount : true,
          hasDub: dubCount > 0 ? ep.episode_number <= dubCount : false,
          skipMarkers: skipMarkers.length > 0 ? skipMarkers : undefined,
        };
      })
      .sort((a, b) => a.number - b.number);
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const parsed = parseEpisodeId(req.episodeId);

    if (!parsed) {
      collector.diag("NO_SERVERS", "servers", `Malformed Miruro episodeId: "${req.episodeId}"`);
      return collector.finalize();
    }

    const enc = encodeURIComponent(parsed.miruroId);
    const playPath = `/api/v1/anime/${enc}/episodes/${parsed.epNumber}/play`;

    const configPromise = getMiruroConfig(
      settings.preferredOrigin,
      Math.min(settings.timeoutMs, 4500),
      settings.useWebViewSolver,
      req.cancelToken
    ).catch(() => null);

    let playResult: { data: MiruroPlayResponse; origin: string; elapsedMs: number };
    try {
      playResult = await fetchMiruroJson<MiruroPlayResponse>(
        playPath,
        settings.preferredOrigin,
        settings.timeoutMs,
        settings.useWebViewSolver,
        req.cancelToken
      );
    } catch (err) {
      if (err instanceof UpstreamError) {
        collector.diag(err.code, "extract", err.message, {
          url: err.url,
          httpStatus: err.status,
          retryable: err.retryable,
          hint: err.hint,
        });
      } else {
        collector.diag("INTERNAL_ERROR", "extract", String(err));
      }
      return collector.finalize();
    }

    const liveConfig = await configPromise;
    const preferredProviders = settings.preferredProviders
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const extracted = extractMiruroPayload(playResult.data, {
      config: liveConfig,
      category: req.category,
      preferredProviders,
      latencyMs: playResult.elapsedMs,
    });

    for (const s of extracted.sources) collector.emitSource(s);
    for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
    for (const skip of extracted.skipMarkers) collector.emitSkip(skip);

    // Fallback to shared extractors only when Miruro /play returned no direct streams
    if (collector.sourceCount() === 0 && extracted.embedTargets.length > 0) {
      const extractors = [megaPlayExtractor, krussdomiExtractor, vidCacheExtractor];
      for (const target of extracted.embedTargets.slice(0, 3)) {
        if (isCancelled(req.cancelToken)) break;
        const matched = extractors.find((ex) => ex.canHandle(target.url));
        if (!matched) continue;
        const out = await matched.extract({
          embedUrl: target.url,
          referer: target.referer,
          provider: target.provider,
          providerAlias: target.providerAlias,
          server: target.server,
          category: target.category,
          subType: target.subType,
          serverRankBias: target.rankBias,
          timeoutMs: settings.timeoutMs,
          cancelToken: req.cancelToken,
        });
        for (const s of out.sources) collector.emitSource(s);
        for (const sub of out.subtitles) collector.emitSubtitle(sub);
        for (const skip of out.skipMarkers) collector.emitSkip(skip);
        for (const d of out.diagnostics) collector.emitDiagnostic(d);
      }
    }

    if (collector.sourceCount() === 0) {
      collector.diag("NO_SERVERS", "extract", "Miruro /play returned no direct playable HLS/MP4 streams", {
        url: `${playResult.origin}${playPath}`,
        severity: "warn",
      });
    }

    return collector.finalize();
  },
});
