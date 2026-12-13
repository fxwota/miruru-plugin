import {
  definePlugin,
  type AnimeFormat,
  type AnimeIdentity,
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
import { BROWSER_USER_AGENT, classifyHttpFailure, getHost, httpText, isCancelled, readSettings } from "../../core/host";
import { buildIdentitySearchQueries, rankSearchResults, resolveBestIdentityMatch } from "../../core/matcher";
import { runBounded } from "../../core/resilience";
import { normalizeSkipMarker } from "../../core/streams";
import { resolveUrl } from "../../core/url";
import { megaPlayExtractor } from "../../extractors/megaplay";

const DEFAULT_BASE_URL = "https://anikoto.cz";

interface AnikotoSettings extends Record<string, unknown> {
  baseUrl: string;
  timeoutMs: number;
  maxConcurrentServers: number;
}

const DEFAULT_SETTINGS: AnikotoSettings = {
  baseUrl: DEFAULT_BASE_URL,
  timeoutMs: 12_000,
  maxConcurrentServers: 4,
};

function mapFormat(raw?: string): AnimeFormat {
  const s = (raw || "").trim().toUpperCase();
  if (s === "MOVIE") return "MOVIE";
  if (s === "OVA") return "OVA";
  if (s === "ONA") return "ONA";
  if (s === "SPECIAL") return "SPECIAL";
  if (s === "MUSIC") return "MUSIC";
  if (s === "TV" || s === "TV SERIES") return "TV";
  return "UNKNOWN";
}

function extractSlugFromHref(href: string): string {
  const m = href.match(/\/watch\/([^/?#]+)/i);
  return m?.[1] ? m[1].trim() : "";
}

function parseAnimeCards(html: string, baseUrl: string): AnimeSummary[] {
  const host = getHost();
  const cards = host.html.select(html, ".item, .aitem, .film_list-wrap .flw-item");
  const out: AnimeSummary[] = [];
  const seen = new Set<string>();

  for (const card of cards) {
    const link =
      host.html.selectOne(card.html, 'a[href*="/watch/"]') ||
      host.html.selectOne(card.html, "a.title") ||
      host.html.selectOne(card.html, "a");
    if (!link) continue;
    const slug = extractSlugFromHref(link.attrs["href"] || "");
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const titleNode =
      host.html.selectOne(card.html, "a.title, .name a, .film-name a, .d-title") || link;
    const title = (titleNode.attrs["title"] || titleNode.text || slug).trim();
    const romaji = (titleNode.attrs["data-jp"] || "").trim() || null;

    const img = host.html.selectOne(card.html, "img");
    const posterRaw = img?.attrs["data-src"] || img?.attrs["src"] || "";
    const poster = posterRaw ? resolveUrl(baseUrl, posterRaw) : null;

    const subText = host.html.selectOne(card.html, ".sub, .tick-sub")?.text ?? "";
    const dubText = host.html.selectOne(card.html, ".dub, .tick-dub")?.text ?? "";
    const subCount = Number.parseInt(subText.replace(/[^\d]/g, ""), 10);
    const dubCount = Number.parseInt(dubText.replace(/[^\d]/g, ""), 10);

    const typeText = host.html.selectOne(card.html, ".type, .fdi-item, .info b")?.text ?? "";
    const format = mapFormat(typeText);

    out.push({
      id: slug,
      title,
      titles: romaji ? { romaji, english: title } : { english: title },
      poster,
      format,
      subCount: Number.isFinite(subCount) ? subCount : null,
      dubCount: Number.isFinite(dubCount) ? dubCount : null,
      episodeCount: Number.isFinite(subCount) ? subCount : null,
    });
  }

  return out;
}

interface AjaxServerResult {
  status?: number;
  result?: {
    url?: string;
    skip_data?: {
      intro?: [number, number] | { start?: number; end?: number };
      outro?: [number, number] | { start?: number; end?: number };
    };
  };
}

function parseSkipTuple(
  raw: [number, number] | { start?: number; end?: number } | undefined,
  kind: "intro" | "outro"
) {
  if (!raw) return null;
  if (Array.isArray(raw) && raw.length >= 2) {
    return normalizeSkipMarker({ kind, startSeconds: raw[0], endSeconds: raw[1], source: "anikoto" });
  }
  if (!Array.isArray(raw) && typeof raw.start === "number" && typeof raw.end === "number") {
    return normalizeSkipMarker({ kind, startSeconds: raw.start, endSeconds: raw.end, source: "anikoto" });
  }
  return null;
}

export default definePlugin({
  apiVersion: 2,
  id: "anikoto",
  name: "Anikoto",
  version: "2.0.0",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "baseUrl",
        label: "Mirror Base URL",
        type: "text",
        default: DEFAULT_BASE_URL,
        group: "network",
        description: "Primary Anikoto domain (default https://anikoto.cz).",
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
        key: "maxConcurrentServers",
        label: "Concurrent Server Probes",
        type: "number",
        default: 4,
        min: 1,
        max: 6,
        group: "playback",
      },
    ];
  },

  getCatalogSections(): CatalogSection[] {
    return [
      { id: "recent", title: "Recently Updated", kind: "recent" },
      { id: "trending", title: "Trending Now", kind: "trending" },
      { id: "popular", title: "Most Popular", kind: "popular" },
    ];
  },

  async getCatalog(req: CatalogRequest): Promise<CatalogPage> {
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const page = Math.max(1, req.page ?? 1);

    const path =
      req.sectionId === "popular"
        ? `/filter?sort=most_watched&page=${page}`
        : req.sectionId === "trending"
          ? `/filter?sort=trending&page=${page}`
          : `/filter?sort=recently_updated&page=${page}`;

    const res = await httpText(`${baseUrl}${path}`, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) {
      return { sectionId: req.sectionId, items: [], page, hasNextPage: false };
    }

    const items = parseAnimeCards(res.body, baseUrl);
    const limited = req.limit ? items.slice(0, req.limit) : items;
    const hasNextPage = res.body.includes(`page=${page + 1}`) || items.length >= 24;
    return { sectionId: req.sectionId, items: limited, page, hasNextPage };
  },

  async search(req: SearchRequest): Promise<AnimeSummary[]> {
    const query = (req.query || "").trim();
    if (!query) return [];
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const page = Math.max(1, req.page ?? 1);

    const url = `${baseUrl}/filter?keyword=${encodeURIComponent(query)}&page=${page}`;
    const res = await httpText(url, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) return [];
    const items = parseAnimeCards(res.body, baseUrl);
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
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const slug = animeId.trim();
    if (!slug) return [];

    const watchUrl = `${baseUrl}/watch/${encodeURIComponent(slug)}`;
    const watchRes = await httpText(watchUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: ctx?.cancelToken,
    });

    if (!watchRes.ok || !watchRes.body) return [];

    // Locate numeric show ID from watch page container
    const idMatch =
      watchRes.body.match(/<div[^>]+id="watch-main"[^>]+data-id="(\d+)"/i) ||
      watchRes.body.match(/<div[^>]+class="[^"]*rate-box[^"]*"[^>]+data-id="(\d+)"/i) ||
      watchRes.body.match(/data-id="(\d+)"[^>]*data-mal=/i) ||
      watchRes.body.match(/data-id="(\d+)"/i);
    const numericId = idMatch?.[1];
    if (!numericId) return [];

    const epListUrl = `${baseUrl}/ajax/episode/list/${numericId}`;
    const listRes = await httpText(epListUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        Referer: watchUrl,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: ctx?.cancelToken,
    });

    if (!listRes.ok || !listRes.body) return [];

    let listHtml = "";
    try {
      const parsed = JSON.parse(listRes.body) as { result?: string };
      listHtml = parsed.result || "";
    } catch {
      listHtml = listRes.body;
    }

    const links = getHost().html.select(listHtml, "a[data-num], a[data-ids], a[data-id]");
    const episodes: EpisodeItem[] = [];
    const seen = new Set<string>();

    for (const a of links) {
      const rawNum = a.attrs["data-num"] || a.text.trim();
      const num = Number.parseFloat(rawNum);
      if (!Number.isFinite(num)) continue;

      const idsToken = (a.attrs["data-ids"] || a.attrs["data-id"] || "").trim();
      if (!idsToken) continue;

      const epKey = `${num}:${idsToken}`;
      if (seen.has(epKey)) continue;
      seen.add(epKey);

      const title = (a.attrs["title"] || "").trim() || null;
      const hasSub = a.attrs["data-sub"] !== "0";
      const hasDub = a.attrs["data-dub"] === "1";

      episodes.push({
        id: `${slug}::${idsToken}::${num}`,
        number: num,
        title,
        hasSub,
        hasDub,
      });
    }

    episodes.sort((a, b) => a.number - b.number);
    return episodes;
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    const parts = (req.episodeId || "").split("::");
    const slug = parts[0] || "";
    const serverToken = parts[1] || "";
    if (!slug || !serverToken) {
      collector.diag("NO_SERVERS", "servers", `Malformed Anikoto episodeId: "${req.episodeId}"`);
      return collector.finalize();
    }

    const referer = `${baseUrl}/watch/${encodeURIComponent(slug)}`;
    const serverListUrl = `${baseUrl}/ajax/server/list?servers=${encodeURIComponent(serverToken)}`;
    const listRes = await httpText(serverListUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        Referer: referer,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!listRes.ok || !listRes.body) {
      const classified = classifyHttpFailure(listRes);
      collector.diag(classified.code, "servers", `Anikoto server list returned HTTP ${listRes.status}`, {
        url: serverListUrl,
        httpStatus: listRes.status,
        elapsedMs: listRes.elapsedMs,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return collector.finalize();
    }

    let html = "";
    try {
      const parsed = JSON.parse(listRes.body) as { result?: string };
      html = parsed.result || "";
    } catch {
      html = listRes.body;
    }

    interface ServerCandidate {
      linkId: string;
      name: string;
      category: AudioCategory;
      subType: "soft" | "hard" | "dub" | "raw";
      bias: number;
    }

    const candidates: ServerCandidate[] = [];
    const groups = getHost().html.select(html, ".type[data-type], [data-type]");
    for (const group of groups) {
      const rawType = (group.attrs["data-type"] || "").toLowerCase();
      const category: AudioCategory =
        rawType === "dub" ? "dub" : rawType === "raw" ? "raw" : "sub";
      const subType =
        category === "dub"
          ? "dub"
          : category === "raw"
            ? "raw"
            : rawType === "hardsub"
              ? "hard"
              : "soft";

      if (req.category !== "all" && req.category !== category) continue;

      const items = getHost().html.select(group.html, "li[data-link-id], [data-link-id]");
      for (const item of items) {
        const linkId = (item.attrs["data-link-id"] || "").trim();
        if (!linkId) continue;
        const name = (item.text || "Server").trim();
        const lower = name.toLowerCase();
        // Prefer HD-2 / MegaPlay servers (fastest, soft-sub, verified 1080p)
        const bias = lower.includes("hd-2") || lower.includes("vidstream-2") ? 0 : lower.includes("hd-1") ? 5 : 12;
        candidates.push({ linkId, name, category, subType, bias });
      }
    }

    if (candidates.length === 0) {
      collector.diag("NO_SERVERS", "servers", `No Anikoto servers matched category "${req.category}"`, {
        severity: "warn",
        url: serverListUrl,
      });
      return collector.finalize();
    }

    candidates.sort((a, b) => a.bias - b.bias);

    await runBounded(
      candidates,
      settings.maxConcurrentServers,
      async (srv) => {
        if (isCancelled(req.cancelToken)) return;
        const getUrl = `${baseUrl}/ajax/server?get=${encodeURIComponent(srv.linkId)}`;
        const srvRes = await httpText(getUrl, {
          headers: {
            "User-Agent": BROWSER_USER_AGENT,
            Accept: "application/json, text/javascript, */*; q=0.01",
            "X-Requested-With": "XMLHttpRequest",
            Referer: referer,
          },
          timeoutMs: settings.timeoutMs,
          cancelToken: req.cancelToken,
        });

        if (!srvRes.ok || !srvRes.body) {
          const classified = classifyHttpFailure(srvRes);
          collector.diag(classified.code, "servers", `Server ${srv.name} returned HTTP ${srvRes.status}`, {
            server: srv.name,
            url: getUrl,
            httpStatus: srvRes.status,
            retryable: classified.retryable,
          });
          return;
        }

        let payload: AjaxServerResult;
        try {
          payload = JSON.parse(srvRes.body) as AjaxServerResult;
        } catch {
          collector.diag("EXTRACTOR_BROKEN", "servers", `Server ${srv.name} returned non-JSON`, {
            server: srv.name,
            url: getUrl,
          });
          return;
        }

        const embedUrl = payload.result?.url?.trim() || "";
        if (!embedUrl) {
          collector.diag("NO_SERVERS", "servers", `Server ${srv.name} returned empty embed URL`, {
            severity: "warn",
            server: srv.name,
            url: getUrl,
          });
          return;
        }

        const intro = parseSkipTuple(payload.result?.skip_data?.intro, "intro");
        if (intro) collector.emitSkip(intro);
        const outro = parseSkipTuple(payload.result?.skip_data?.outro, "outro");
        if (outro) collector.emitSkip(outro);

        const extracted = await megaPlayExtractor.extract({
          embedUrl,
          referer: `${baseUrl}/`,
          provider: "anikoto",
          providerAlias: srv.name,
          server: srv.name,
          category: srv.category,
          subType: srv.subType,
          serverRankBias: srv.bias,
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
