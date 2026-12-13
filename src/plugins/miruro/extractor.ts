import type { AudioCategory, SkipMarker, StreamQueryCategory, StreamSource, SubtitleTrack } from "../../../sdk/v2";
import { BROWSER_USER_AGENT } from "../../core/host";
import { createStreamSource, normalizeQuality, normalizeSkipMarker } from "../../core/streams";
import { normalizeSubtitleTrack } from "../../core/subtitles";
import { getOrigin } from "../../core/url";
import { isEmbedLikeUrl, type MiruroConfig } from "./client";

export const DEFAULT_PROVIDER_ORDER = [
  "icarus",
  "anikoto",
  "kickassanime",
  "aniwaves",
  "allmanga",
  "animepahe",
  "animegg",
  "kwik",
  "nun",
  "bun",
  "cog",
] as const;

export const DEFAULT_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  icarus: "sun",
  anikoto: "bee",
  kickassanime: "hop",
  aniwaves: "knob",
  allmanga: "ally",
  animepahe: "kiwi",
  animegg: "moo",
  kwik: "telli",
  nun: "nun",
  bun: "bun",
  cog: "cog",
};

export type RawMiruroTrackName = "ssub" | "sub" | "dub" | "raw";

export interface MiruroPlayResponse {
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

function allowedTrackSet(category: StreamQueryCategory): Set<RawMiruroTrackName> {
  if (category === "dub") return new Set(["dub"]);
  if (category === "raw") return new Set(["raw"]);
  if (category === "all") return new Set(["ssub", "sub", "dub", "raw"]);
  return new Set(["ssub", "sub"]);
}

function resolveProviderAlias(provider: string, config: MiruroConfig | null): string {
  const fromCfg = config?.streaming?.[provider]?.label?.trim();
  if (fromCfg) return fromCfg;
  return DEFAULT_PROVIDER_LABELS[provider] ?? provider;
}

function serverBias(serverName: string): number {
  const srv = serverName.toLowerCase();
  if (srv.startsWith("icarus-3") || srv.startsWith("icarus-1") || srv.startsWith("icarus-2")) return -12;
  if (srv === "vidstream-1" || srv === "vidstreaming" || srv === "vid" || srv === "cat") return -8;
  if (srv === "hd-1" || srv === "hd-2" || srv.includes("cloudflare")) return -4;
  if (srv === "birdstream") return 10;
  if (srv.startsWith("vault-6")) return 25;
  if (srv.startsWith("vault-7")) return 35;
  return 0;
}

function normalizeMiruroServerHeaders(
  rawHeaders: Record<string, string> | undefined,
  providerName: string
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    ...(rawHeaders ?? {}),
  };

  // Krussdomi / KickAssAnime segment CDNs reject any Referer with HTTP 403 and require Origin only.
  const ref = headers["Referer"] || headers["referer"] || "";
  if (
    providerName.toLowerCase() === "kickassanime" ||
    ref.toLowerCase().includes("krussdomi.com")
  ) {
    const origin = getOrigin(ref) || "https://krussdomi.com";
    delete headers["Referer"];
    delete headers["referer"];
    if (!headers["Origin"] && !headers["origin"]) {
      headers["Origin"] = origin;
    }
  }

  return headers;
}

export interface MiruroEmbedTarget {
  url: string;
  provider: string;
  providerAlias: string;
  server: string;
  category: AudioCategory;
  subType: "soft" | "hard" | "dub" | "raw";
  referer: string;
  rankBias: number;
}

export function extractMiruroPayload(
  payload: MiruroPlayResponse,
  opts: {
    config: MiruroConfig | null;
    category: StreamQueryCategory;
    preferredProviders: string[];
    latencyMs: number;
  }
): {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipMarkers: SkipMarker[];
  embedTargets: MiruroEmbedTarget[];
} {
  const sources: StreamSource[] = [];
  const subtitles: SubtitleTrack[] = [];
  const skipMarkers: SkipMarker[] = [];
  const embedTargets: MiruroEmbedTarget[] = [];

  if (!payload || !Array.isArray(payload.tracks)) {
    return { sources, subtitles, skipMarkers, embedTargets };
  }

  const orderList =
    opts.preferredProviders.length > 0
      ? opts.preferredProviders
      : (opts.config?.providerOrder?.length ? opts.config.providerOrder : [...DEFAULT_PROVIDER_ORDER]);
  const allowedTracks = allowedTrackSet(opts.category);
  const seenUrls = new Set<string>();

  for (const trackGroup of payload.tracks) {
    const trackName = trackGroup.track;
    const audio: AudioCategory = trackName === "dub" ? "dub" : trackName === "raw" ? "raw" : "sub";
    const subType =
      trackName === "dub"
        ? "dub"
        : trackName === "raw"
          ? "raw"
          : trackName === "ssub"
            ? "soft"
            : "hard";
    const includeVideo = allowedTracks.has(trackName);

    const orderedProviders = [...(trackGroup.providers ?? [])].sort((a, b) => {
      const ia = orderList.indexOf(a.provider.toLowerCase());
      const ib = orderList.indexOf(b.provider.toLowerCase());
      return (ia === -1 ? 50 : ia) - (ib === -1 ? 50 : ib);
    });

    for (const provider of orderedProviders) {
      const pIdx = orderList.indexOf(provider.provider.toLowerCase());
      const providerRankBias = (pIdx === -1 ? 50 : pIdx) * 15;

      if (provider.intro && typeof provider.intro.start === "number" && typeof provider.intro.end === "number") {
        const m = normalizeSkipMarker({
          kind: "intro",
          startSeconds: provider.intro.start,
          endSeconds: provider.intro.end,
          source: provider.provider,
        });
        if (m) skipMarkers.push(m);
      }
      if (provider.outro && typeof provider.outro.start === "number" && typeof provider.outro.end === "number") {
        const m = normalizeSkipMarker({
          kind: "outro",
          startSeconds: provider.outro.start,
          endSeconds: provider.outro.end,
          source: provider.provider,
        });
        if (m) skipMarkers.push(m);
      }
      if (provider.recap && typeof provider.recap.start === "number" && typeof provider.recap.end === "number") {
        const m = normalizeSkipMarker({
          kind: "recap",
          startSeconds: provider.recap.start,
          endSeconds: provider.recap.end,
          source: provider.provider,
        });
        if (m) skipMarkers.push(m);
      }

      const servers = Array.isArray(provider.servers) ? provider.servers : [];
      const firstPlayable = servers.find((sv) =>
        (sv.streams ?? []).some(
          (st) =>
            Boolean(st.url) &&
            (st.format === "hls" || st.format === "mp4" || st.format === "dash") &&
            !isEmbedLikeUrl(String(st.url))
        )
      );
      const subHeaders = normalizeMiruroServerHeaders(
        firstPlayable?.headers ?? servers[0]?.headers,
        provider.provider
      );

      if (includeVideo || opts.category === "all" || (opts.category === "sub" && audio === "sub")) {
        for (const sub of provider.subtitles ?? []) {
          const url = (sub.file || "").trim();
          if (!url) continue;
          const track = normalizeSubtitleTrack({
            url,
            label: sub.label || sub.language,
            language: sub.language || sub.label,
            format: sub.format,
            isDefault: Boolean(sub.default),
            provider: provider.provider,
            headers: subHeaders,
          });
          if (track) subtitles.push(track);
        }
      }

      if (!includeVideo) continue;

      const providerAlias = resolveProviderAlias(provider.provider, opts.config);
      for (const sv of servers) {
        const directStreams = (sv.streams ?? []).filter(
          (st) =>
            Boolean(st.url) &&
            (st.format === "hls" || st.format === "mp4" || st.format === "dash") &&
            !isEmbedLikeUrl(String(st.url))
        );
        if (directStreams.length === 0) {
          const rawEmbed =
            sv.embed?.url ||
            (sv.streams ?? [])
              .map((st) => (typeof st.embed === "string" ? st.embed : st.embed?.url))
              .find((u): u is string => Boolean(u && /^https?:\/\//i.test(u)));
          if (rawEmbed) {
            embedTargets.push({
              url: rawEmbed,
              provider: provider.provider,
              providerAlias,
              server: sv.server,
              category: audio,
              subType,
              referer: sv.headers?.["Referer"] || sv.headers?.["referer"] || "https://www.miruro.cx/",
              rankBias: providerRankBias + serverBias(sv.server),
            });
          }
          continue;
        }

        const headers = normalizeMiruroServerHeaders(sv.headers, provider.provider);

        for (let i = 0; i < directStreams.length; i += 1) {
          const st = directStreams[i]!;
          const url = String(st.url).trim();
          if (!url || seenUrls.has(url)) continue;
          seenUrls.add(url);

          const fmt = st.format === "mp4" ? "mp4" : st.format === "dash" ? "dash" : "hls";
          const rawQuality =
            typeof st.quality === "number"
              ? `${st.quality}p`
              : String(st.quality || "");
          const quality =
            normalizeQuality(rawQuality) !== "auto"
              ? rawQuality
              : String(st.resolution || rawQuality || "auto");

          sources.push(
            createStreamSource({
              url,
              format: fmt,
              quality,
              provider: provider.provider,
              providerAlias,
              server: sv.server,
              category: audio,
              subType,
              headers,
              latencyMs: opts.latencyMs,
              serverRankBias: providerRankBias + serverBias(sv.server) + i,
            })
          );
        }
      }
    }
  }

  return { sources, subtitles, skipMarkers, embedTargets };
}
