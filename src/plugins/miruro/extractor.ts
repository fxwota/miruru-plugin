import type {
  PlayCategory,
  SkipTime,
  StreamFormat,
  StreamResult,
  StreamSource,
} from "../../../sdk/plugin-api";
import { BROWSER_USER_AGENT } from "../../shared/host";
import { dedupeSkipTimes, normalizeQuality, toSkipTime } from "../../shared/streams";
import { createSubtitleCollector } from "../../shared/subtitles";
import type {
  RawMiruroConfig,
  RawMiruroPlayResponse,
  RawMiruroTrackName,
} from "./client";

export const DEFAULT_PROVIDER_ORDER: readonly string[] = [
  "icarus",
  "anikoto",
  "kickassanime",
  "aniwaves",
  "allmanga",
  "animepahe",
  "kwik",
  "nun",
  "bun",
  "cog",
];

export const DEFAULT_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  icarus: "sun",
  anikoto: "bee",
  kickassanime: "hop",
  aniwaves: "knob",
  allmanga: "ally",
  animepahe: "kiwi",
  kwik: "telli",
};

const DIRECT_FORMATS = new Set<StreamFormat>(["hls", "mp4", "dash"]);

function allowedTrackSet(category: PlayCategory): Set<RawMiruroTrackName> {
  if (category === "dub") return new Set(["dub"]);
  if (category === "raw") return new Set(["raw"]);
  if (category === "all") return new Set(["ssub", "sub", "dub", "raw"]);
  return new Set(["ssub", "sub"]);
}

function resolveProviderAlias(provider: string, liveConfig: RawMiruroConfig | null): string {
  const fromCfg = liveConfig?.streaming?.[provider]?.label?.trim();
  if (fromCfg) return fromCfg;
  return DEFAULT_PROVIDER_LABELS[provider] ?? provider;
}

function isVaultSlowServer(serverName: string): boolean {
  const srv = serverName.toLowerCase();
  return srv.startsWith("vault-6") || srv.startsWith("vault-7");
}

function isDirectPlayableUrl(url: string | null | undefined, format: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  const fmt = String(format ?? "").trim().toLowerCase();
  return DIRECT_FORMATS.has(fmt as StreamFormat);
}

function rankStreamScore(
  entry: {
    seq: number;
    providerOrderIdx: number;
    track: RawMiruroTrackName;
    format: StreamFormat;
    server: string;
  },
  preferSoftSub: boolean
): number {
  // Provider priority carries the strongest weight: icarus > anikoto > kickassanime > aniwaves > ...
  let score = entry.providerOrderIdx * 200 + entry.seq * 8;

  if (entry.format === "hls") score -= 120;
  else if (entry.format === "mp4") score -= 60;
  else if (entry.format === "dash") score += 70;

  if (preferSoftSub && entry.track === "ssub") score -= 50;
  else if (entry.track === "dub") score -= 30;

  const srv = entry.server.toLowerCase();
  if (srv.startsWith("icarus-3") || srv.startsWith("icarus-1") || srv.startsWith("icarus-2")) {
    score -= 90;
  } else if (
    srv === "vidstream-1" ||
    srv === "vidstreaming" ||
    srv === "vid" ||
    srv === "cat" ||
    srv === "catstream"
  ) {
    score -= 70;
  } else if (srv === "hd-1" || srv === "hd-2" || srv.includes("cloudflare")) {
    score -= 50;
  } else if (srv === "birdstream") {
    score += 45;
  } else if (srv.startsWith("vault-6")) {
    score += 90;
  } else if (srv.startsWith("vault-7")) {
    score += 120;
  }

  return score;
}

export interface MiruroExtractSettings {
  preferSoftSub?: boolean;
  hideVaultSlow?: boolean;
  preferredSubLang?: string;
  preferAssSubtitles?: boolean;
}

/**
 * Extracts ranked direct streams (filtering embed-only entries), deduplicated
 * cross-provider subtitles (.ass/.ssa/.vtt/.srt + headers), and skipTimes.
 */
export function extractMiruroStreams(
  playRes: RawMiruroPlayResponse | null | undefined,
  liveConfig: RawMiruroConfig | null,
  category: PlayCategory = "all",
  settings: MiruroExtractSettings = {}
): StreamResult {
  if (!playRes || !Array.isArray(playRes.tracks)) {
    return { sources: [], subtitles: [], skipTimes: [] };
  }

  const providerOrder = liveConfig?.providerOrder?.length
    ? liveConfig.providerOrder
    : DEFAULT_PROVIDER_ORDER;
  const allowedTracks = allowedTrackSet(category);
  const preferSoftSub = settings.preferSoftSub !== false;
  const hideVaultSlow = Boolean(settings.hideVaultSlow);

  const subCollector = createSubtitleCollector(settings.preferredSubLang || "en", {
    preferAss: Boolean(settings.preferAssSubtitles),
  });
  const rawSkips: SkipTime[] = [];
  const candidates: Array<{
    source: StreamSource;
    seq: number;
    providerOrderIdx: number;
    track: RawMiruroTrackName;
  }> = [];
  const seenUrls = new Set<string>();
  let seq = 0;

  for (const trackGroup of playRes.tracks) {
    const trackName = trackGroup.track;
    const audio: "sub" | "dub" | "raw" =
      trackName === "dub" ? "dub" : trackName === "raw" ? "raw" : "sub";
    const subType: "soft" | "hard" | "dub" | "raw" =
      trackName === "dub"
        ? "dub"
        : trackName === "raw"
          ? "raw"
          : trackName === "ssub"
            ? "soft"
            : "hard";
    const includeVideo = allowedTracks.has(trackName);

    const orderedProviders = [...(trackGroup.providers ?? [])].sort((a, b) => {
      const ia = providerOrder.indexOf(a.provider);
      const ib = providerOrder.indexOf(b.provider);
      return (ia === -1 ? 50 : ia) - (ib === -1 ? 50 : ib);
    });

    for (const provider of orderedProviders) {
      const idx = providerOrder.indexOf(provider.provider);
      const providerOrderIdx = idx === -1 ? 50 : idx;

      const intro = toSkipTime("intro", provider.intro?.start, provider.intro?.end);
      const outro = toSkipTime("outro", provider.outro?.start, provider.outro?.end);
      const recap = toSkipTime("recap", provider.recap?.start, provider.recap?.end);
      if (intro) rawSkips.push(intro);
      if (outro) rawSkips.push(outro);
      if (recap) rawSkips.push(recap);

      const servers = Array.isArray(provider.servers) ? provider.servers : [];
      const firstPlayable = servers.find((sv) =>
        (sv.streams ?? []).some((st) => isDirectPlayableUrl(st.url, st.format))
      );
      const subHeaders: Record<string, string> = {
        "User-Agent": BROWSER_USER_AGENT,
        ...(firstPlayable?.headers ?? servers[0]?.headers ?? {}),
      };

      // Aggregate soft subtitles across providers for matching audio category
      if (includeVideo || category === "all" || (category === "sub" && audio === "sub")) {
        for (const sub of provider.subtitles ?? []) {
          if (!sub.file) continue;
          subCollector.add({
            url: sub.file,
            language: sub.language,
            label: sub.label,
            format: sub.format,
            isDefault: sub.default,
            provider: provider.provider,
            audio,
            headers: subHeaders,
          });
        }
      }

      if (!includeVideo) continue;

      const providerAlias = resolveProviderAlias(provider.provider, liveConfig);
      for (const sv of servers) {
        // Embed filtering: only retain direct HLS/MP4/DASH streams, skipping embed-only servers
        const directStreams = (sv.streams ?? []).filter((st) =>
          isDirectPlayableUrl(st.url, st.format)
        );
        if (directStreams.length === 0) continue;

        const headers: Record<string, string> = {
          "User-Agent": BROWSER_USER_AGENT,
          ...(sv.headers ?? {}),
        };

        for (const st of directStreams) {
          const url = String(st.url).trim();
          if (seenUrls.has(url)) continue;
          seenUrls.add(url);

          const format = String(st.format).trim().toLowerCase() as StreamFormat;
          const quality = normalizeQuality(st.quality, st.resolution);

          const rankScore = rankStreamScore(
            {
              seq,
              providerOrderIdx,
              track: trackName,
              format,
              server: sv.server,
            },
            preferSoftSub
          );

          candidates.push({
            seq: seq++,
            providerOrderIdx,
            track: trackName,
            source: {
              url,
              format,
              quality,
              provider: provider.provider,
              providerAlias,
              server: sv.server,
              category: audio,
              subType,
              headers,
              rankScore,
            },
          });
        }
      }
    }
  }

  let filtered = candidates;
  if (hideVaultSlow) {
    const nonVault = candidates.filter((c) => !isVaultSlowServer(c.source.server));
    if (nonVault.length > 0) filtered = nonVault;
  }

  filtered.sort((a, b) => (a.source.rankScore ?? 0) - (b.source.rankScore ?? 0));

  return {
    sources: filtered.map((c) => c.source),
    subtitles: subCollector.finalize(),
    skipTimes: dedupeSkipTimes(rawSkips),
  };
}
