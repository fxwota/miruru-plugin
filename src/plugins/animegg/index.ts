import {
  definePlugin,
  type AnimeFormat,
  type AnimeIdentity,
  type AnimeStatus,
  type AnimeSummary,
  type AudioCategory,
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
import { resolveUrl } from "../../core/url";
import { vidCacheExtractor } from "../../extractors/vidcache";

const DEFAULT_BASE_URL = "https://www.animegg.org";

interface AnimeGGSettings extends Record<string, unknown> {
  baseUrl: string;
  timeoutMs: number;
}

const DEFAULT_SETTINGS: AnimeGGSettings = {
  baseUrl: DEFAULT_BASE_URL,
  timeoutMs: 20_000,
};

async function httpTextWithRetry(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  cancelToken?: string
) {
  let res = await httpText(url, { headers, timeoutMs, cancelToken });
  if (!res.ok && (res.status === 0 || res.status === 502 || res.status === 503 || res.status === 504) && !isCancelled(cancelToken)) {
    res = await httpText(url, { headers, timeoutMs, cancelToken });
  }
  return res;
}

function parseFormatFromText(text: string): AnimeFormat {
  const lower = text.toLowerCase();
  if (lower.includes("movie")) return "MOVIE";
  if (lower.includes("ova")) return "OVA";
  if (lower.includes("ona")) return "ONA";
  if (lower.includes("special")) return "SPECIAL";
  return "TV";
}

function parseStatusFromText(text: string): AnimeStatus {
  const lower = text.toLowerCase();
  if (lower.includes("ongoing") || lower.includes("airing")) return "RELEASING";
  if (lower.includes("completed") || lower.includes("finished")) return "FINISHED";
  return "UNKNOWN";
}

export default definePlugin({
  apiVersion: 2,
  id: "animegg",
  name: "AnimeGG",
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

  async search(req: SearchRequest): Promise<AnimeSummary[]> {
    const query = (req.query || "").trim();
    if (!query) return [];
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    const res = await httpTextWithRetry(
      `${baseUrl}/search/?q=${encodeURIComponent(query)}`,
      {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      settings.timeoutMs,
      req.cancelToken
    );

    if (!res.ok || !res.body) return [];

    const host = getHost();
    const rows = host.html.select(res.body, ".moose a.mse, a.mse[href*='/series/'], a[href*='/series/']");
    const items: AnimeSummary[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
      const href = (row.attrs["href"] || "").trim();
      const slugMatch = href.match(/\/series\/([^/?#]+)/i);
      const slug = slugMatch?.[1];
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);

      const titleNode = host.html.selectOne(row.html, "h2, .first h2, .title");
      const title = (titleNode?.text || row.attrs["title"] || row.text || slug).replace(/\s+/g, " ").trim();
      const img = host.html.selectOne(row.html, "img");
      const posterRaw = img?.attrs["src"] || img?.attrs["data-src"] || "";
      const metaText = row.text || "";
      const epMatch = metaText.match(/Episodes:\s*(\d+)/i);
      const episodeCount = epMatch?.[1] ? Number.parseInt(epMatch[1], 10) : null;

      items.push({
        id: slug,
        title,
        titles: { english: title },
        poster: posterRaw ? resolveUrl(baseUrl, posterRaw) : null,
        format: parseFormatFromText(metaText),
        status: parseStatusFromText(metaText),
        episodeCount,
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
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    const slug = animeId.trim();
    if (!slug) return [];

    const res = await httpTextWithRetry(
      `${baseUrl}/series/${encodeURIComponent(slug)}`,
      {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      settings.timeoutMs,
      ctx?.cancelToken
    );

    if (!res.ok || !res.body) return [];

    const host = getHost();
    const links = host.html.select(res.body, 'a.anm_det_pop[href*="-episode-"], a[href*="-episode-"]');
    const byNum = new Map<number, EpisodeItem>();

    for (const a of links) {
      const href = (a.attrs["href"] || "").trim();
      if (!href) continue;
      const numMatch = href.match(/-episode-(\d+(?:\.\d+)?)/i);
      const num = numMatch?.[1] ? Number.parseFloat(numMatch[1]) : Number.NaN;
      if (!Number.isFinite(num)) continue;

      const text = a.text.replace(/\s+/g, " ").trim();
      const lower = text.toLowerCase();
      const hasDub = lower.includes("dub");
      const hasSub = lower.includes("sub") || !hasDub;
      const titleNode = host.html.selectOne(a.html, ".epl-title, .ep-title, strong");
      const title = (titleNode?.text || `Episode ${num}`).trim();

      const epPath = href.startsWith("http") ? href.replace(/^https?:\/\/[^/]+/i, "") : href;
      if (!byNum.has(num)) {
        byNum.set(num, {
          id: epPath,
          number: num,
          title,
          hasSub,
          hasDub,
        });
      }
    }

    return [...byNum.values()].sort((a, b) => a.number - b.number);
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");

    const epPath = (req.episodeId || "").trim();
    if (!epPath) {
      collector.diag("NO_SERVERS", "servers", "Empty AnimeGG episodeId");
      return collector.finalize();
    }

    const epUrl = epPath.startsWith("http") ? epPath : `${baseUrl}${epPath.startsWith("/") ? "" : "/"}${epPath}`;
    const res = await httpTextWithRetry(
      epUrl,
      {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: `${baseUrl}/`,
      },
      settings.timeoutMs,
      req.cancelToken
    );

    if (!res.ok || !res.body) {
      const classified = classifyHttpFailure(res);
      collector.diag(classified.code, "servers", `AnimeGG episode page returned HTTP ${res.status}`, {
        url: epUrl,
        httpStatus: res.status,
        elapsedMs: res.elapsedMs,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return collector.finalize();
    }

    interface EmbedTarget {
      url: string;
      server: string;
      category: AudioCategory;
      bias: number;
    }

    const targets: EmbedTarget[] = [];
    const seenUrls = new Set<string>();
    const addTarget = (embedPath: string, category: AudioCategory, label: string, bias: number): void => {
      const abs = resolveUrl(baseUrl, embedPath);
      if (seenUrls.has(abs)) return;
      seenUrls.add(abs);
      if (req.category !== "all" && req.category !== category) return;
      targets.push({ url: abs, server: label, category, bias });
    };

    // Detect sub/dub tabs with embed IDs (e.g. id="subbed-AnimeGG" or iframe src="/embed/...")
    const host = getHost();
    const tabPanels = host.html.select(res.body, '[id*="subbed"], [id*="dubbed"], [id*="raw"], iframe[src*="/embed/"]');
    for (const el of tabPanels) {
      const idAttr = (el.attrs["id"] || "").toLowerCase();
      const iframeSrc = el.attrs["src"] || host.html.selectOne(el.html, 'iframe[src*="/embed/"]')?.attrs["src"] || "";
      if (!iframeSrc || !iframeSrc.includes("/embed/")) continue;
      const category: AudioCategory = idAttr.includes("dubbed")
        ? "dub"
        : idAttr.includes("raw")
          ? "raw"
          : "sub";
      const label = el.attrs["id"] || (category === "dub" ? "VidCache-Dub" : "VidCache-Sub");
      addTarget(iframeSrc, category, label, category === "sub" ? 0 : 5);
    }

    // Fallback regex scan for any /embed/<id> URLs in page scripts/markup
    const embedMatches = [...res.body.matchAll(/["']((?:https?:\/\/[^"']+)?\/embed\/\d+[^"']*)["']/gi)];
    for (let i = 0; i < embedMatches.length; i += 1) {
      const rawPath = embedMatches[i]?.[1];
      if (!rawPath) continue;
      const idx = embedMatches[i]!.index ?? 0;
      const context = res.body.slice(Math.max(0, idx - 180), idx + 80).toLowerCase();
      const category: AudioCategory = context.includes("dubbed") || context.includes("dub-") ? "dub" : "sub";
      addTarget(rawPath, category, `VidCache-${i + 1}`, i * 5);
    }

    if (targets.length === 0) {
      collector.diag("NO_SERVERS", "servers", `No AnimeGG embed servers found for category "${req.category}"`, {
        severity: "warn",
        url: epUrl,
      });
      return collector.finalize();
    }

    await runBounded(
      targets,
      3,
      async (t) => {
        if (isCancelled(req.cancelToken)) return;
        const extracted = await vidCacheExtractor.extract({
          embedUrl: t.url,
          referer: epUrl,
          provider: "animegg",
          providerAlias: "VidCache",
          server: t.server,
          category: t.category,
          subType: t.category === "dub" ? "dub" : "hard",
          serverRankBias: t.bias,
          timeoutMs: settings.timeoutMs,
          cancelToken: req.cancelToken,
        });

        for (const s of extracted.sources) collector.emitSource(s);
        for (const d of extracted.diagnostics) collector.emitDiagnostic(d);
      },
      req.cancelToken
    );

    return collector.finalize();
  },
});
