import {
  definePlugin,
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
import { createStreamSource } from "../../core/streams";
import { resolveUrl } from "../../core/url";

const DEFAULT_BASE_URL = "https://animeheaven.me";

interface AnimeHeavenSettings extends Record<string, unknown> {
  baseUrl: string;
  timeoutMs: number;
}

const DEFAULT_SETTINGS: AnimeHeavenSettings = {
  baseUrl: DEFAULT_BASE_URL,
  timeoutMs: 12_000,
};

function parseAnimeIdFromHref(href: string): string {
  const idx = href.indexOf("anime.php?");
  if (idx === -1) return "";
  return href.slice(idx + "anime.php?".length).split("#")[0]?.trim() ?? "";
}

function parseListingHtml(html: string, baseUrl: string): AnimeSummary[] {
  const host = getHost();
  const cards = host.html.select(html, ".similarimg, .chart");
  const out: AnimeSummary[] = [];
  const seen = new Set<string>();

  const addFromAnchor = (href: string, titleRaw: string, posterRaw: string): void => {
    const id = parseAnimeIdFromHref(href);
    if (!id || seen.has(id)) return;
    const title = titleRaw.replace(/\s+/g, " ").trim();
    if (!title) return;
    seen.add(id);
    out.push({
      id,
      title,
      titles: { english: title },
      poster: posterRaw ? resolveUrl(baseUrl, posterRaw) : null,
      format: title.toLowerCase().includes("movie") ? "MOVIE" : "TV",
    });
  };

  for (const card of cards) {
    const links = host.html.select(card.html, 'a[href*="anime.php?"]');
    const img = host.html.selectOne(card.html, "img");
    const posterRaw = img?.attrs["src"] || img?.attrs["data-src"] || "";
    let title = "";
    let href = "";
    for (const a of links) {
      if (!href) href = a.attrs["href"] || "";
      const txt = a.text.trim();
      if (txt && txt.length > title.length) title = txt;
    }
    if (!title && img?.attrs["alt"]) title = img.attrs["alt"];
    if (href && title) addFromAnchor(href, title, posterRaw);
  }

  // Fallback direct anchor scan if page uses minimal layout
  if (out.length === 0) {
    const anchors = host.html.select(html, 'a[href*="anime.php?"]');
    for (const a of anchors) {
      const img = host.html.selectOne(a.html, "img");
      const title = a.text.trim() || img?.attrs["alt"] || "";
      addFromAnchor(a.attrs["href"] || "", title, img?.attrs["src"] || "");
    }
  }

  return out;
}

function isDecoyMp4Url(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes("&bot") ||
    lower.includes("?bot") ||
    lower.includes("&error") ||
    lower.includes("/error.mp4") ||
    lower.includes("bot.mp4")
  );
}

export default definePlugin({
  apiVersion: 2,
  id: "animeheaven",
  name: "AnimeHeaven",
  version: "2.0.0",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "baseUrl",
        label: "Mirror Base URL",
        type: "text",
        default: DEFAULT_BASE_URL,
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

  getCatalogSections(): CatalogSection[] {
    return [
      { id: "recent", title: "New Episodes", kind: "recent" },
      { id: "popular", title: "Popular", kind: "popular" },
    ];
  },

  async getCatalog(req: CatalogRequest): Promise<CatalogPage> {
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const page = Math.max(1, req.page ?? 1);
    const endpoint = req.sectionId === "popular" ? `${baseUrl}/popular.php` : `${baseUrl}/new.php`;

    const res = await httpText(endpoint, {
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

    const items = parseListingHtml(res.body, baseUrl);
    return {
      sectionId: req.sectionId,
      items: req.limit ? items.slice(0, req.limit) : items,
      page,
      hasNextPage: false,
    };
  },

  async search(req: SearchRequest): Promise<AnimeSummary[]> {
    const query = (req.query || "").trim();
    if (!query) return [];
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    const res = await httpText(`${baseUrl}/search.php?s=${encodeURIComponent(query)}`, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) return [];
    const items = parseListingHtml(res.body, baseUrl);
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
    const cleanId = animeId.trim();
    if (!cleanId) return [];

    const res = await httpText(`${baseUrl}/anime.php?${cleanId}`, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: ctx?.cancelToken,
    });

    if (!res.ok || !res.body) return [];

    const host = getHost();
    const nodes = host.html.select(res.body, 'a[onclick*="gate"], a[href*="gate.php"]');
    const episodes: EpisodeItem[] = [];
    const seenKeys = new Set<string>();

    for (const a of nodes) {
      const onclick = a.attrs["onclick"] || "";
      const keyMatch = onclick.match(/gate[a-z]?\(\s*["']?([a-f0-9]+)["']?\s*\)/i);
      const gateKey = (a.attrs["id"] || keyMatch?.[1] || "").trim();
      if (!gateKey || seenKeys.has(gateKey)) continue;
      seenKeys.add(gateKey);

      const numNode = host.html.selectOne(a.html, ".watch2, .ep");
      const rawText = (numNode?.text || a.text || "").trim();
      const numMatch = rawText.match(/(\d+(?:\.\d+)?)/);
      const num = numMatch?.[1] ? Number.parseFloat(numMatch[1]) : episodes.length + 1;

      episodes.push({
        id: `${cleanId}::${gateKey}`,
        number: num,
        title: `Episode ${num}`,
        hasSub: true,
        hasDub: false,
      });
    }

    episodes.sort((a, b) => a.number - b.number);
    return episodes;
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    if (req.category === "dub") {
      collector.diag("NO_SERVERS", "servers", "AnimeHeaven provides Japanese subbed MP4 streams only", {
        severity: "warn",
      });
      return collector.finalize();
    }

    const parts = (req.episodeId || "").split("::");
    const animeId = parts[0] || "";
    const gateKey = parts[1] || "";
    if (!animeId || !gateKey) {
      collector.diag("NO_SERVERS", "servers", `Malformed AnimeHeaven episodeId: "${req.episodeId}"`);
      return collector.finalize();
    }

    const startedAt = Date.now();
    const gateUrl = `${baseUrl}/gate.php`;
    const res = await httpText(gateUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Cookie: `key=${gateKey}`,
        Referer: `${baseUrl}/anime.php?${animeId}`,
      },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });

    if (!res.ok || !res.body) {
      const classified = classifyHttpFailure(res);
      collector.diag(classified.code, "extract", `AnimeHeaven gate.php returned HTTP ${res.status}`, {
        url: gateUrl,
        httpStatus: res.status,
        elapsedMs: res.elapsedMs,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return collector.finalize();
    }

    const sourceNodes = getHost().html.select(res.body, "video source[src], source[src]");
    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: `${baseUrl}/`,
    };

    const category: AudioCategory = "sub";
    let mirrorIdx = 0;

    for (const node of sourceNodes) {
      const rawSrc = (node.attrs["src"] || "").trim();
      if (!rawSrc) continue;
      const absUrl = resolveUrl(baseUrl, rawSrc);
      if (isDecoyMp4Url(absUrl)) continue;
      mirrorIdx += 1;

      collector.emitSource(
        createStreamSource({
          url: absUrl,
          format: "mp4",
          quality: "1080p",
          provider: "animeheaven",
          providerAlias: "AnimeHeaven",
          server: `Mirror-${mirrorIdx}`,
          category,
          subType: "hard",
          headers: streamHeaders,
          latencyMs: Date.now() - startedAt,
          serverRankBias: (mirrorIdx - 1) * 5,
        })
      );
    }

    if (collector.sourceCount() === 0) {
      collector.diag("NO_SERVERS", "extract", "AnimeHeaven gate.php yielded no non-decoy MP4 sources", {
        url: gateUrl,
        hint: "Ensure Cookie: key=<gateKey> was accepted.",
      });
    }

    return collector.finalize();
  },
});
