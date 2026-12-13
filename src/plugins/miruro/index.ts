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
import { createStreamCollector } from "../../core/diagnostics";
import { isCancelled, readSettings, UpstreamError } from "../../core/host";
import { buildIdentitySearchQueries, rankSearchResults, resolveBestIdentityMatch } from "../../core/matcher";
import { runBounded } from "../../core/resilience";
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
  preferredProviders: "icarus,anikoto,kickassanime,aniwaves",
  useWebViewSolver: true,
  timeoutMs: 12_000,
};

interface MiruroSearchRow {
  id?: string | number;
  anilistId?: number;
  malId?: number;
  title?: string | { english?: string; romaji?: string; native?: string };
  poster?: string;
  coverImage?: { large?: string; extraLarge?: string };
  format?: string;
  year?: number;
  seasonYear?: number;
  episodes?: number;
}

interface MiruroEpisodesPayload {
  providers?: Record<
    string,
    {
      episodes?: {
        sub?: Array<{ id?: string; number?: number; title?: string; image?: string; filler?: boolean }>;
        dub?: Array<{ id?: string; number?: number; title?: string; image?: string; filler?: boolean }>;
      };
    }
  >;
}

function mapFormat(raw?: string): AnimeFormat {
  const s = (raw || "").trim().toUpperCase();
  if (s === "MOVIE") return "MOVIE";
  if (s === "OVA") return "OVA";
  if (s === "ONA") return "ONA";
  if (s === "SPECIAL") return "SPECIAL";
  if (s === "TV") return "TV";
  return "UNKNOWN";
}

export default definePlugin({
  apiVersion: 2,
  id: "miruro",
  name: "Miruro",
  version: "2.0.0",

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
        default: "icarus,anikoto,kickassanime,aniwaves",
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

    const cfg = await getMiruroConfig(
      settings.preferredOrigin,
      settings.timeoutMs,
      settings.useWebViewSolver,
      req.cancelToken
    );

    // Miruro strictly requires limit <= 15 on search endpoints
    const limit = Math.min(15, Math.max(1, req.limit ?? 15));
    const url = `${cfg.apiBase}/search?query=${encodeURIComponent(query)}&limit=${limit}`;
    const data = await fetchMiruroJson<{ results?: MiruroSearchRow[] } | MiruroSearchRow[]>(
      url,
      cfg.origin,
      settings.timeoutMs,
      settings.useWebViewSolver,
      req.cancelToken
    );

    const rows = Array.isArray(data) ? data : (data.results ?? []);
    const items: AnimeSummary[] = [];
    for (const r of rows) {
      const id = String(r.anilistId ?? r.id ?? "").trim();
      if (!id) continue;
      const tObj = typeof r.title === "object" && r.title ? r.title : undefined;
      const english = tObj?.english || null;
      const romaji = tObj?.romaji || (typeof r.title === "string" ? r.title : null);
      const nativeTitle = tObj?.native || null;
      items.push({
        id,
        title: (english || romaji || nativeTitle || id).trim(),
        titles: { english, romaji, native: nativeTitle },
        poster: r.poster || r.coverImage?.extraLarge || r.coverImage?.large || null,
        format: mapFormat(r.format),
        year: r.year ?? r.seasonYear ?? null,
        episodeCount: typeof r.episodes === "number" ? r.episodes : null,
        externalIds: {
          anilist: typeof r.anilistId === "number" ? r.anilistId : Number.parseInt(id, 10) || null,
          mal: typeof r.malId === "number" ? r.malId : null,
        },
      });
    }

    return rankSearchResults(query, items, req.format, req.year);
  },

  async resolveAnime(identity: AnimeIdentity, ctx?: InvocationContext): Promise<AnimeSummary | null> {
    // Miruro natively indexes by AniList ID — zero search roundtrip needed when available!
    if (identity.externalIds?.anilist) {
      return {
        id: String(identity.externalIds.anilist),
        title: identity.title,
        titles: identity.titles,
        format: identity.format,
        year: identity.year,
        episodeCount: identity.episodeCount,
        externalIds: identity.externalIds,
        matchScore: 1000,
      };
    }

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
      const early = resolveBestIdentityMatch(identity, candidates, 800);
      if (early) return early;
    }
    return resolveBestIdentityMatch(identity, candidates, 400);
  },

  async getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]> {
    const settings = readSettings(DEFAULT_SETTINGS, ctx?.settings);
    const id = animeId.trim();
    if (!id) return [];

    const cfg = await getMiruroConfig(
      settings.preferredOrigin,
      settings.timeoutMs,
      settings.useWebViewSolver,
      ctx?.cancelToken
    );

    const url = `${cfg.apiBase}/episodes?anilistId=${encodeURIComponent(id)}&limit=10000`;
    const payload = await fetchMiruroJson<MiruroEpisodesPayload>(
      url,
      cfg.origin,
      settings.timeoutMs,
      settings.useWebViewSolver,
      ctx?.cancelToken
    );

    const byNum = new Map<
      number,
      {
        title?: string | null;
        thumbnail?: string | null;
        isFiller?: boolean;
        subTargets: Array<{ provider: string; epId: string }>;
        dubTargets: Array<{ provider: string; epId: string }>;
      }
    >();

    for (const [providerName, entry] of Object.entries(payload.providers ?? {})) {
      for (const ep of entry.episodes?.sub ?? []) {
        if (typeof ep.number !== "number" || !ep.id) continue;
        const row = byNum.get(ep.number) ?? {
          title: ep.title || null,
          thumbnail: ep.image || null,
          isFiller: Boolean(ep.filler),
          subTargets: [],
          dubTargets: [],
        };
        if (!row.title && ep.title) row.title = ep.title;
        if (!row.thumbnail && ep.image) row.thumbnail = ep.image;
        row.subTargets.push({ provider: providerName, epId: ep.id });
        byNum.set(ep.number, row);
      }
      for (const ep of entry.episodes?.dub ?? []) {
        if (typeof ep.number !== "number" || !ep.id) continue;
        const row = byNum.get(ep.number) ?? {
          title: ep.title || null,
          thumbnail: ep.image || null,
          isFiller: Boolean(ep.filler),
          subTargets: [],
          dubTargets: [],
        };
        row.dubTargets.push({ provider: providerName, epId: ep.id });
        byNum.set(ep.number, row);
      }
    }

    const episodes: EpisodeItem[] = [];
    for (const [num, row] of byNum.entries()) {
      const encodedPayload = JSON.stringify({
        anilistId: id,
        ep: num,
        sub: row.subTargets,
        dub: row.dubTargets,
      });
      episodes.push({
        id: encodedPayload,
        number: num,
        title: row.title || `Episode ${num}`,
        thumbnail: row.thumbnail || null,
        isFiller: row.isFiller,
        hasSub: row.subTargets.length > 0,
        hasDub: row.dubTargets.length > 0,
      });
    }

    return episodes.sort((a, b) => a.number - b.number);
  },

  async resolveStreams(req: StreamRequest): Promise<StreamResolutionResult> {
    const collector = createStreamCollector(req.sink);
    const settings = readSettings(DEFAULT_SETTINGS, req.settings);

    let cfg;
    try {
      cfg = await getMiruroConfig(
        settings.preferredOrigin,
        settings.timeoutMs,
        settings.useWebViewSolver,
        req.cancelToken
      );
    } catch (err) {
      if (err instanceof UpstreamError) {
        collector.diag(err.code, "servers", err.message, {
          url: err.url,
          httpStatus: err.status,
          retryable: err.retryable,
          hint: err.hint,
        });
      } else {
        collector.diag("INTERNAL_ERROR", "servers", String(err));
      }
      return collector.finalize();
    }

    interface TargetSpec {
      provider: string;
      epId: string;
      category: AudioCategory;
    }

    const targets: TargetSpec[] = [];
    try {
      const parsed = JSON.parse(req.episodeId) as {
        sub?: Array<{ provider: string; epId: string }>;
        dub?: Array<{ provider: string; epId: string }>;
      };
      if (req.category === "all" || req.category === "sub") {
        for (const t of parsed.sub ?? []) targets.push({ ...t, category: "sub" });
      }
      if (req.category === "all" || req.category === "dub") {
        for (const t of parsed.dub ?? []) targets.push({ ...t, category: "dub" });
      }
    } catch {
      collector.diag("NO_SERVERS", "servers", `Malformed Miruro episodeId payload`);
      return collector.finalize();
    }

    if (targets.length === 0) {
      collector.diag("NO_SERVERS", "servers", `No Miruro upstream targets for category "${req.category}"`, {
        severity: "warn",
      });
      return collector.finalize();
    }

    const prefOrder = settings.preferredProviders
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    targets.sort((a, b) => {
      const ia = prefOrder.indexOf(a.provider.toLowerCase());
      const ib = prefOrder.indexOf(b.provider.toLowerCase());
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    await runBounded(
      targets,
      3,
      async (t) => {
        if (isCancelled(req.cancelToken)) return;
        const startedAt = Date.now();
        const playUrl = `${cfg.apiBase}/play?episodeId=${encodeURIComponent(t.epId)}&provider=${encodeURIComponent(t.provider)}&category=${encodeURIComponent(t.category)}`;
        try {
          const playPayload = await fetchMiruroJson<MiruroPlayResponse>(
            playUrl,
            cfg.origin,
            settings.timeoutMs,
            settings.useWebViewSolver,
            req.cancelToken
          );
          const extracted = extractMiruroPayload(playPayload, {
            origin: cfg.origin,
            upstreamProvider: t.provider,
            category: t.category,
            latencyMs: Date.now() - startedAt,
          });
          for (const s of extracted.sources) collector.emitSource(s);
          for (const sub of extracted.subtitles) collector.emitSubtitle(sub);
          for (const skip of extracted.skipMarkers) collector.emitSkip(skip);
        } catch (err) {
          if (err instanceof UpstreamError) {
            collector.diag(err.code, "extract", err.message, {
              server: t.provider,
              url: playUrl,
              httpStatus: err.status,
              retryable: err.retryable,
              hint: err.hint,
            });
          } else {
            collector.diag("EXTRACTOR_BROKEN", "extract", String(err), {
              server: t.provider,
              url: playUrl,
            });
          }
        }
      },
      req.cancelToken
    );

    return collector.finalize();
  },
});
