import {
  definePlugin,
  type AnimeIdentity,
  type AnimeSummary,
  type EpisodeItem,
  type InvocationContext,
  type PluginSettingField,
  type SearchRequest,
  type StreamRequest,
  type StreamResolutionResult,
} from "../../sdk/v2";
import { createStreamCollector } from "../../src/core/diagnostics";
import { BROWSER_USER_AGENT, httpText, readSettings } from "../../src/core/host";
import { rankSearchResults, resolveBestIdentityMatch } from "../../src/core/matcher";
import { createStreamSource } from "../../src/core/streams";

const DEFAULT_SETTINGS = {
  baseUrl: "https://example.invalid",
  timeoutMs: 12_000,
};

export default definePlugin({
  apiVersion: 2,
  id: "example-provider",
  name: "Example Provider",
  version: "1.0.0",

  getSettingsSchema(): PluginSettingField[] {
    return [
      {
        key: "baseUrl",
        label: "Base URL",
        type: "text",
        default: DEFAULT_SETTINGS.baseUrl,
        group: "network",
      },
      {
        key: "timeoutMs",
        label: "Timeout (ms)",
        type: "number",
        default: DEFAULT_SETTINGS.timeoutMs,
        min: 3_000,
        max: 25_000,
        group: "network",
      },
    ];
  },

  async search(req: SearchRequest): Promise<AnimeSummary[]> {
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const res = await httpText(
      `${settings.baseUrl}/api/search?q=${encodeURIComponent(req.query)}`,
      {
        headers: { "User-Agent": BROWSER_USER_AGENT },
        timeoutMs: settings.timeoutMs,
        cancelToken: req.cancelToken,
      }
    );
    if (!res.ok || !res.body) return [];
    const raw = JSON.parse(res.body) as Array<{ id: string; title: string; poster?: string }>;
    return rankSearchResults(
      req.query,
      raw.map((r) => ({ id: r.id, title: r.title, poster: r.poster ?? null }))
    );
  },

  async resolveAnime(identity: AnimeIdentity, ctx?: InvocationContext): Promise<AnimeSummary | null> {
    const results = await this.search({ query: identity.title, settings: ctx?.settings, cancelToken: ctx?.cancelToken });
    return resolveBestIdentityMatch(identity, results);
  },

  async getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]> {
    const settings = readSettings(DEFAULT_SETTINGS, ctx?.settings);
    const res = await httpText(`${settings.baseUrl}/api/anime/${encodeURIComponent(animeId)}/episodes`, {
      headers: { "User-Agent": BROWSER_USER_AGENT },
      timeoutMs: settings.timeoutMs,
      cancelToken: ctx?.cancelToken,
    });
    if (!res.ok || !res.body) return [];
    const raw = JSON.parse(res.body) as Array<{ id: string; number: number; title?: string }>;
    return raw.map((e) => ({ id: e.id, number: e.number, title: e.title ?? `Episode ${e.number}`, hasSub: true }));
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);
    const res = await httpText(`${settings.baseUrl}/api/episode/${encodeURIComponent(req.episodeId)}/streams`, {
      headers: { "User-Agent": BROWSER_USER_AGENT },
      timeoutMs: settings.timeoutMs,
      cancelToken: req.cancelToken,
    });
    if (!res.ok || !res.body) {
      collector.diag("UPSTREAM_DOWN", "extract", `Upstream returned HTTP ${res.status}`, {
        httpStatus: res.status,
        retryable: res.status >= 500,
      });
      return collector.finalize();
    }
    const raw = JSON.parse(res.body) as Array<{ url: string; quality?: string }>;
    for (const item of raw) {
      collector.emitSource(
        createStreamSource({
          url: item.url,
          quality: item.quality || "auto",
          provider: "example-provider",
          server: "Primary",
          category: req.category === "dub" ? "dub" : "sub",
          headers: { "User-Agent": BROWSER_USER_AGENT, Referer: `${settings.baseUrl}/` },
        })
      );
    }
    return collector.finalize();
  },
});
