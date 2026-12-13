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
import { createStreamCollector } from "../../core/diagnostics";
import { BROWSER_USER_AGENT, classifyHttpFailure, httpText, isCancelled, readSettings } from "../../core/host";
import { buildIdentitySearchQueries, rankSearchResults, resolveBestIdentityMatch } from "../../core/matcher";
import { runBounded } from "../../core/resilience";
import { krussdomiExtractor } from "../../extractors/krussdomi";

const DEFAULT_BASE_URL = "https://kaa.lt";

interface KaaSettings extends Record<string, unknown> {
  baseUrl: string;
  timeoutMs: number;
  maxEpisodePages: number;
}

const DEFAULT_SETTINGS: KaaSettings = {
  baseUrl: DEFAULT_BASE_URL,
  timeoutMs: 12_000,
  maxEpisodePages: 25,
};

interface KaaPoster {
  sm?: string;
  hq?: string;
  formats?: string[];
}

interface KaaSearchItem {
  slug?: string;
  title?: string;
  title_en?: string;
  title_original?: string;
  synopsis?: string;
  type?: string;
  status?: string;
  year?: number;
  episode_count?: number;
  locales?: string[];
  genres?: string[];
  poster?: KaaPoster;
}

interface KaaEpisodeEntry {
  slug?: string;
  title?: string;
  duration_ms?: number;
  episode_number?: number;
  episode_string?: string;
  thumbnail?: KaaPoster;
}

interface KaaEpisodesResponse {
  pages?: Array<{ number?: number; from?: string; to?: string }>;
  result?: KaaEpisodeEntry[];
}

interface KaaEpisodeDetailResponse {
  servers?: Array<{
    name?: string;
    shortName?: string;
    src?: string;
  }>;
}

function buildPosterUrl(baseUrl: string, poster?: KaaPoster): string | null {
  if (!poster) return null;
  const id = poster.hq || poster.sm;
  if (!id) return null;
  const ext = poster.formats?.includes("webp") ? "webp" : poster.formats?.[0] || "jpeg";
  return `${baseUrl}/image/poster/${id}.${ext}`;
}

function buildThumbUrl(baseUrl: string, thumb?: KaaPoster): string | null {
  if (!thumb) return null;
  const id = thumb.hq || thumb.sm;
  if (!id) return null;
  const ext = thumb.formats?.includes("webp") ? "webp" : thumb.formats?.[0] || "jpeg";
  return `${baseUrl}/image/thumbnail/${id}.${ext}`;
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

function mapStatus(raw?: string): AnimeStatus {
  const s = (raw || "").trim().toLowerCase();
  if (s.includes("air") || s.includes("releas") || s.includes("ongoing")) return "RELEASING";
  if (s.includes("finish") || s.includes("complete")) return "FINISHED";
  if (s.includes("upcoming") || s.includes("not")) return "NOT_YET_RELEASED";
  return "UNKNOWN";
}

function toAnimeSummary(item: KaaSearchItem, baseUrl: string): AnimeSummary | null {
  const slug = (item.slug || "").trim();
  if (!slug) return null;
  const title = (item.title_en || item.title || slug).trim();
  return {
    id: slug,
    title,
    titles: {
      english: item.title_en || null,
      romaji: item.title || null,
      native: item.title_original || null,
    },
    poster: buildPosterUrl(baseUrl, item.poster),
    synopsis: item.synopsis || null,
    format: mapFormat(item.type),
    status: mapStatus(item.status),
    year: typeof item.year === "number" ? item.year : null,
    episodeCount: typeof item.episode_count === "number" ? item.episode_count : null,
    genres: Array.isArray(item.genres) ? item.genres : undefined,
  };
}

export default definePlugin({
  apiVersion: 2,
  id: "kickassanime",
  name: "KickAssAnime",
  version: "2.0.0",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "baseUrl",
        label: "Mirror Base URL",
        type: "text",
        default: DEFAULT_BASE_URL,
        group: "network",
        description: "Primary KickAssAnime domain (default https://kaa.lt).",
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
      {
        key: "maxEpisodePages",
        label: "Max Episode Pages",
        type: "number",
        default: 25,
        min: 1,
        max: 50,
        group: "advanced",
        description: "Maximum paginated pages to fetch for long-running shows (100 eps/page).",
      },
    ];
  },

  getCatalogSections(): CatalogSection[] {
    return [
      { id: "recent", title: "Recent Releases", kind: "recent" },
      { id: "popular", title: "Popular Anime", kind: "popular" },
    ];
  },

  async getCatalog(req: CatalogRequest): Promise<CatalogPage> {
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const page = Math.max(1, req.page ?? 1);
    const endpoint =
      req.sectionId === "popular"
        ? `${baseUrl}/api/show/popular?page=${page}`
        : `${baseUrl}/api/show/recent?page=${page}`;

    const res = await httpText(endpoint, {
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
      const parsed = JSON.parse(res.body) as { result?: KaaSearchItem[]; maxPage?: number };
      const items = (parsed.result ?? [])
        .map((r) => toAnimeSummary(r, baseUrl))
        .filter((x): x is AnimeSummary => x !== null);
      const limited = req.limit ? items.slice(0, req.limit) : items;
      return {
        sectionId: req.sectionId,
        items: limited,
        page,
        hasNextPage: typeof parsed.maxPage === "number" ? page < parsed.maxPage : items.length >= 20,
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

    const res = await httpText(`${baseUrl}/api/search`, {
      method: "POST",
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        "Content-Type": "application/json",
        Referer: `${baseUrl}/`,
        Origin: baseUrl,
      },
      body: JSON.stringify({ query }),
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) return [];

    try {
      const raw = JSON.parse(res.body) as KaaSearchItem[] | { result?: KaaSearchItem[] };
      const arr = Array.isArray(raw) ? raw : (raw.result ?? []);
      const items = arr
        .map((r) => toAnimeSummary(r, baseUrl))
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
      const early = resolveBestIdentityMatch(identity, candidates, 780);
      if (early) return early;
    }

    return resolveBestIdentityMatch(identity, candidates, 400);
  },

  async getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]> {
    const settings = readSettings(DEFAULT_SETTINGS, ctx?.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const slug = animeId.trim();
    if (!slug) return [];

    const headers = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
      Referer: `${baseUrl}/${slug}`,
    };

    // Fetch show details to discover available locales (ja-JP, en-US, etc.)
    const showRes = await httpText(`${baseUrl}/api/show/${encodeURIComponent(slug)}`, {
      headers,
      timeoutMs: settings.timeoutMs,
      cancelToken: ctx?.cancelToken,
    });

    let locales: string[] = ["ja-JP"];
    if (showRes.ok && showRes.body) {
      try {
        const showJson = JSON.parse(showRes.body) as { locales?: string[] };
        if (Array.isArray(showJson.locales) && showJson.locales.length > 0) {
          locales = showJson.locales;
        }
      } catch {
        // Fallback to ja-JP
      }
    }

    const primaryLang = locales.includes("ja-JP") ? "ja-JP" : (locales[0] ?? "ja-JP");
    const hasSub = locales.includes("ja-JP") || primaryLang !== "en-US";
    const hasDub = locales.includes("en-US");

    const fetchPage = async (pageNum: number): Promise<KaaEpisodesResponse | null> => {
      const url = `${baseUrl}/api/show/${encodeURIComponent(slug)}/episodes?ep=1&lang=${encodeURIComponent(primaryLang)}&page=${pageNum}`;
      const res = await httpText(url, {
        headers,
        timeoutMs: settings.timeoutMs,
        cancelToken: ctx?.cancelToken,
      });
      if (!res.ok || !res.body) return null;
      try {
        return JSON.parse(res.body) as KaaEpisodesResponse;
      } catch {
        return null;
      }
    };

    const first = await fetchPage(1);
    if (!first) return [];

    const allEntries: KaaEpisodeEntry[] = [...(first.result ?? [])];
    const totalPages = Math.min(
      settings.maxEpisodePages,
      Math.max(1, first.pages?.length ?? 1)
    );

    if (totalPages > 1) {
      const extraPageNums: number[] = [];
      for (let p = 2; p <= totalPages; p += 1) extraPageNums.push(p);

      const pageResults = await runBounded(
        extraPageNums,
        4,
        async (p) => fetchPage(p),
        ctx?.cancelToken
      );

      for (const r of pageResults) {
        if (r.ok && r.value?.result) {
          allEntries.push(...r.value.result);
        }
      }
    }

    const byEp = new Map<string, EpisodeItem>();
    for (const entry of allEntries) {
      const epStr = (entry.episode_string || String(entry.episode_number ?? "")).trim();
      const epSlug = (entry.slug || "").trim();
      const num =
        typeof entry.episode_number === "number"
          ? entry.episode_number
          : Number.parseFloat(epStr);
      if (!epStr || !epSlug || !Number.isFinite(num)) continue;

      const id = `${slug}::${epStr}::${epSlug}::${hasSub ? "1" : "0"}::${hasDub ? "1" : "0"}`;
      if (!byEp.has(id)) {
        byEp.set(id, {
          id,
          number: num,
          title: (entry.title || "").trim() || null,
          thumbnail: buildThumbUrl(baseUrl, entry.thumbnail),
          durationSeconds:
            typeof entry.duration_ms === "number" && entry.duration_ms > 0
              ? Math.round(entry.duration_ms / 1000)
              : null,
          hasSub,
          hasDub,
        });
      }
    }

    return [...byEp.values()].sort((a, b) => a.number - b.number);
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    const parts = (req.episodeId || "").split("::");
    const slug = parts[0] || "";
    const epStr = parts[1] || "";
    const epSlug = parts[2] || "";
    if (!slug || !epStr || !epSlug) {
      collector.diag("NO_SERVERS", "servers", `Malformed KickAssAnime episodeId: "${req.episodeId}"`);
      return collector.finalize();
    }

    const epApiUrl = `${baseUrl}/api/show/${encodeURIComponent(slug)}/episode/ep-${encodeURIComponent(epStr)}-${encodeURIComponent(epSlug)}`;
    const epRes = await httpText(epApiUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: `${baseUrl}/${slug}/ep-${epStr}-${epSlug}`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!epRes.ok || !epRes.body) {
      const classified = classifyHttpFailure(epRes);
      collector.diag(classified.code, "servers", `KickAssAnime episode API returned HTTP ${epRes.status}`, {
        url: epApiUrl,
        httpStatus: epRes.status,
        elapsedMs: epRes.elapsedMs,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return collector.finalize();
    }

    let detail: KaaEpisodeDetailResponse;
    try {
      detail = JSON.parse(epRes.body) as KaaEpisodeDetailResponse;
    } catch {
      collector.diag("EXTRACTOR_BROKEN", "servers", "KickAssAnime episode API returned invalid JSON", {
        url: epApiUrl,
      });
      return collector.finalize();
    }

    const servers = (detail.servers ?? []).filter((s) => typeof s.src === "string" && s.src.length > 0);
    if (servers.length === 0) {
      collector.diag("NO_SERVERS", "servers", "KickAssAnime returned zero servers for this episode", {
        severity: "warn",
        url: epApiUrl,
      });
      return collector.finalize();
    }

    const category: AudioCategory = req.category === "dub" ? "dub" : req.category === "raw" ? "raw" : "sub";

    await runBounded(
      servers,
      3,
      async (srv, idx) => {
        if (isCancelled(req.cancelToken)) return;
        const embedUrl = srv.src!;
        const serverName = (srv.name || srv.shortName || `Server-${idx + 1}`).trim();
        const extracted = await krussdomiExtractor.extract({
          embedUrl,
          referer: `${baseUrl}/`,
          provider: "kickassanime",
          providerAlias: serverName,
          server: serverName,
          category,
          subType: category === "dub" ? "dub" : "soft",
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
