import {
  definePlugin,
  type AnimeFormat,
  type AnimeIdentity,
  type AnimeStatus,
  type AnimeSummary,
  type AudioCategory,
  type CatalogPage,
  type CatalogRequest,
  type CatalogSection,
  type EpisodeItem,
  type InvocationContext,
  type PluginSettingField,
  type SearchRequest,
  type StreamRequest,
  type StreamResolutionResult,
} from "../../../sdk/v2";
import { unflattenDevalue } from "../../core/codec";
import { createStreamCollector } from "../../core/diagnostics";
import { BROWSER_USER_AGENT, classifyHttpFailure, httpText, isCancelled, readSettings } from "../../core/host";
import { buildIdentitySearchQueries, rankSearchResults, resolveBestIdentityMatch } from "../../core/matcher";
import { runBounded } from "../../core/resilience";
import { flixCloudExtractor } from "../../extractors/flixcloud";

const DEFAULT_BASE_URL = "https://reanime.bz";

interface ReanimeSettings extends Record<string, unknown> {
  baseUrl: string;
  timeoutMs: number;
}

const DEFAULT_SETTINGS: ReanimeSettings = {
  baseUrl: DEFAULT_BASE_URL,
  timeoutMs: 12_000,
};

interface ReanimeItem {
  id?: number | string;
  anime_id?: string;
  slug?: string;
  anilist_id?: number;
  mal_id?: number;
  kitsu_id?: number;
  tmdb_id?: number;
  title?: string | { english?: string; romaji?: string; native?: string };
  title_english?: string;
  title_romaji?: string;
  title_native?: string;
  cover_image?: string | { extra_large?: string; large?: string; medium?: string };
  banner_image?: string;
  description?: string;
  format?: string;
  status?: string;
  season_year?: number;
  episodes?: number;
  subbed?: number;
  dubbed?: number;
  average_score?: number;
  genres?: string[];
}

interface ReanimeEpisodeRow {
  number?: number;
  episode_number?: number;
  title?: string;
  overview?: string;
  thumbnail?: string;
  image?: string;
  air_date?: string;
  duration?: number;
  is_filler?: boolean;
  is_recap?: boolean;
  subbed?: boolean;
  dubbed?: boolean;
}

interface ReanimeFlixServer {
  serverName?: string;
  name?: string;
  dataLink?: string;
  url?: string;
  dataType?: string;
  type?: string;
  hardsub?: boolean;
}

function mapFormat(raw?: string): AnimeFormat {
  const s = (raw || "").trim().toUpperCase();
  if (s === "MOVIE") return "MOVIE";
  if (s === "OVA") return "OVA";
  if (s === "ONA") return "ONA";
  if (s === "SPECIAL") return "SPECIAL";
  if (s === "MUSIC") return "MUSIC";
  if (s === "TV" || s === "TV_SHORT") return "TV";
  return "UNKNOWN";
}

function mapStatus(raw?: string): AnimeStatus {
  const s = (raw || "").trim().toUpperCase();
  if (s === "RELEASING") return "RELEASING";
  if (s === "FINISHED") return "FINISHED";
  if (s === "NOT_YET_RELEASED") return "NOT_YET_RELEASED";
  if (s === "CANCELLED") return "CANCELLED";
  if (s === "HIATUS") return "HIATUS";
  return "UNKNOWN";
}

function parseSvelteNodes(body: string): Record<string, unknown> {
  const raw = JSON.parse(body) as { nodes?: Array<{ data?: unknown[] } | null> };
  const merged: Record<string, unknown> = {};
  for (const node of raw.nodes ?? []) {
    if (node && Array.isArray(node.data)) {
      const obj = unflattenDevalue(node.data);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        Object.assign(merged, obj as Record<string, unknown>);
      }
    }
  }
  return merged;
}

function toAnimeSummary(item: ReanimeItem): AnimeSummary | null {
  const slug = (item.anime_id || item.slug || (item.anilist_id ? String(item.anilist_id) : "")).trim();
  if (!slug) return null;

  const titleObj = typeof item.title === "object" && item.title ? item.title : undefined;
  const english = titleObj?.english || item.title_english || null;
  const romaji = titleObj?.romaji || item.title_romaji || (typeof item.title === "string" ? item.title : null);
  const nativeTitle = titleObj?.native || item.title_native || null;
  const primary = (english || romaji || nativeTitle || slug).trim();

  const poster =
    typeof item.cover_image === "string"
      ? item.cover_image
      : item.cover_image?.extra_large || item.cover_image?.large || item.cover_image?.medium || null;

  return {
    id: slug,
    title: primary,
    titles: {
      english,
      romaji,
      native: nativeTitle,
    },
    poster,
    banner: item.banner_image || null,
    synopsis: item.description || null,
    format: mapFormat(item.format),
    status: mapStatus(item.status),
    year: typeof item.season_year === "number" ? item.season_year : null,
    episodeCount: typeof item.episodes === "number" ? item.episodes : null,
    subCount: typeof item.subbed === "number" ? item.subbed : null,
    dubCount: typeof item.dubbed === "number" ? item.dubbed : null,
    score: typeof item.average_score === "number" ? item.average_score : null,
    genres: Array.isArray(item.genres) ? item.genres : undefined,
    externalIds: {
      anilist: typeof item.anilist_id === "number" ? item.anilist_id : null,
      mal: typeof item.mal_id === "number" ? item.mal_id : null,
      kitsu: typeof item.kitsu_id === "number" ? item.kitsu_id : null,
      tmdb: typeof item.tmdb_id === "number" ? item.tmdb_id : null,
    },
  };
}

function extractItemArray(data: Record<string, unknown>, preferredKeys: string[]): ReanimeItem[] {
  for (const key of preferredKeys) {
    const val = data[key];
    if (Array.isArray(val)) return val as ReanimeItem[];
    if (val && typeof val === "object") {
      const nested = val as Record<string, unknown>;
      for (const subKey of ["results", "items", "data", "anime", "list"]) {
        if (Array.isArray(nested[subKey])) return nested[subKey] as ReanimeItem[];
      }
    }
  }
  return [];
}

export default definePlugin({
  apiVersion: 2,
  id: "reanime",
  name: "Reanime",
  version: "2.0.0",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "baseUrl",
        label: "Mirror Base URL",
        type: "text",
        default: DEFAULT_BASE_URL,
        group: "network",
        description: "Primary Reanime domain (reanime.bz, reanime.cz, reanime.wtf).",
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

  getCatalogSections(): CatalogSection[] {
    return [
      { id: "trending", title: "Trending", kind: "trending" },
      { id: "recent", title: "Recently Updated", kind: "recent" },
    ];
  },

  async getCatalog(req: CatalogRequest): Promise<CatalogPage> {
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const page = Math.max(1, req.page ?? 1);
    const sort = req.sectionId === "trending" ? "trending" : "updated";

    const res = await httpText(`${baseUrl}/search/__data.json?sort=${sort}&page=${page}`, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) {
      return { sectionId: req.sectionId, items: [], page, hasNextPage: false };
    }

    try {
      const merged = parseSvelteNodes(res.body);
      const rawItems = extractItemArray(merged, ["results", "anime", "items", "trending", "recent"]);
      const items = rawItems
        .map((r) => toAnimeSummary(r))
        .filter((x): x is AnimeSummary => x !== null);
      return {
        sectionId: req.sectionId,
        items: req.limit ? items.slice(0, req.limit) : items,
        page,
        hasNextPage: items.length >= 20,
      };
    } catch {
      return { sectionId: req.sectionId, items: [], page, hasNextPage: false };
    }
  },

  async search(req: SearchRequest): Promise<AnimeSummary[]> {
    const query = (req.query || "").trim();
    if (!query) return [];
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const page = Math.max(1, req.page ?? 1);

    const res = await httpText(
      `${baseUrl}/search/__data.json?q=${encodeURIComponent(query)}&page=${page}`,
      {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "application/json",
          Referer: `${baseUrl}/`,
        },
        timeoutMs: settings.timeoutMs,
        cancelToken: req.cancelToken,
      }
    );

    if (!res.ok || !res.body) return [];

    try {
      const merged = parseSvelteNodes(res.body);
      const rawItems = extractItemArray(merged, ["initial", "results", "anime", "items", "searchResults"]);
      const items = rawItems
        .map((r) => toAnimeSummary(r))
        .filter((x): x is AnimeSummary => x !== null);
      const ranked = rankSearchResults(query, items, req.format, req.year);
      return req.limit ? ranked.slice(0, req.limit) : ranked;
    } catch {
      return [];
    }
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
      // Exact AniList/MAL ID match scores 1000 and returns immediately
      const early = resolveBestIdentityMatch(identity, candidates, 900);
      if (early) return early;
    }

    return resolveBestIdentityMatch(identity, candidates, 400);
  },

  async getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]> {
    const settings = readSettings(DEFAULT_SETTINGS, ctx?.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const slug = animeId.trim();
    if (!slug) return [];

    const res = await httpText(`${baseUrl}/watch/${encodeURIComponent(slug)}/__data.json`, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: ctx?.cancelToken,
    });

    if (!res.ok || !res.body) return [];

    try {
      const merged = parseSvelteNodes(res.body);
      const anime = (merged["anime"] ?? {}) as ReanimeItem;
      const anilistId = typeof anime.anilist_id === "number" ? anime.anilist_id : 0;
      const malId = typeof anime.mal_id === "number" ? anime.mal_id : 0;
      const rawEps = (Array.isArray(merged["episodes"]) ? merged["episodes"] : []) as ReanimeEpisodeRow[];

      const episodes: EpisodeItem[] = [];
      for (const ep of rawEps) {
        const num =
          typeof ep.number === "number"
            ? ep.number
            : typeof ep.episode_number === "number"
              ? ep.episode_number
              : Number.NaN;
        if (!Number.isFinite(num)) continue;

        episodes.push({
          id: `${anilistId}::${num}::${malId}::${slug}`,
          number: num,
          title: (ep.title || "").trim() || `Episode ${num}`,
          synopsis: ep.overview || null,
          thumbnail: ep.thumbnail || ep.image || null,
          airDate: ep.air_date || null,
          durationSeconds: typeof ep.duration === "number" ? ep.duration : null,
          isFiller: Boolean(ep.is_filler),
          isRecap: Boolean(ep.is_recap),
          hasSub: ep.subbed !== false,
          hasDub: Boolean(ep.dubbed),
        });
      }

      episodes.sort((a, b) => a.number - b.number);
      return episodes;
    } catch {
      return [];
    }
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    const parts = (req.episodeId || "").split("::");
    const anilistId = parts[0] || String(req.identity?.externalIds?.anilist ?? "");
    const epNum = parts[1] || String(req.episodeNumber ?? "");
    const malId = parts[2] || String(req.identity?.externalIds?.mal ?? "");
    const slug = parts[3] || "";

    if (!anilistId || anilistId === "0" || !epNum) {
      collector.diag("NO_SERVERS", "servers", `Reanime requires AniList ID and episode number (got "${req.episodeId}")`);
      return collector.finalize();
    }

    const querySuffix = malId && malId !== "0" ? `?mal=${encodeURIComponent(malId)}` : "";
    const apiUrl = `${baseUrl}/api/flix/${encodeURIComponent(anilistId)}/${encodeURIComponent(epNum)}${querySuffix}`;
    const res = await httpText(apiUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: slug ? `${baseUrl}/watch/${slug}` : `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) {
      const classified = classifyHttpFailure(res);
      collector.diag(classified.code, "servers", `Reanime /api/flix returned HTTP ${res.status}`, {
        url: apiUrl,
        httpStatus: res.status,
        elapsedMs: res.elapsedMs,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return collector.finalize();
    }

    let servers: ReanimeFlixServer[] = [];
    try {
      const parsed = JSON.parse(res.body) as { success?: boolean; servers?: ReanimeFlixServer[] };
      servers = Array.isArray(parsed.servers) ? parsed.servers : [];
    } catch {
      collector.diag("EXTRACTOR_BROKEN", "servers", "Reanime /api/flix returned invalid JSON", {
        url: apiUrl,
      });
      return collector.finalize();
    }

    const matching = servers.filter((srv) => {
      const link = srv.dataLink || srv.url || "";
      if (!link) return false;
      const cat = (srv.dataType || srv.type || "sub").toLowerCase();
      if (req.category === "all") return true;
      return cat === req.category;
    });

    if (matching.length === 0) {
      collector.diag("NO_SERVERS", "servers", `No Reanime servers matched category "${req.category}"`, {
        severity: "warn",
        url: apiUrl,
      });
      return collector.finalize();
    }

    await runBounded(
      matching,
      3,
      async (srv, idx) => {
        if (isCancelled(req.cancelToken)) return;
        const embedUrl = (srv.dataLink || srv.url || "").trim();
        const name = (srv.serverName || srv.name || `Flix-${idx + 1}`).trim();
        const rawType = (srv.dataType || srv.type || "sub").toLowerCase();
        const category: AudioCategory = rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
        const subType = category === "dub" ? "dub" : srv.hardsub ? "hard" : "soft";

        const extracted = await flixCloudExtractor.extract({
          embedUrl,
          referer: `${baseUrl}/`,
          provider: "reanime",
          providerAlias: name,
          server: name,
          category,
          subType,
          serverRankBias: idx * 5,
          timeoutMs: settings.timeoutMs,
          cancelToken: req.cancelToken,
        });

        for (const s of extracted.sources) collector.emitSource(s);
        for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
        for (const skip of extracted.skipMarkers) collector.emitSkip(skip);
        for (const d of extracted.diagnostics) collector.emitDiagnostic(d);
      },
      req.cancelToken
    );

    return collector.finalize();
  },
});
