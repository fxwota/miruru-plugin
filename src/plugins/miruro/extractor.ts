import type { AudioCategory, SkipMarker, StreamSource, SubtitleTrack } from "../../../sdk/v2";
import { BROWSER_USER_AGENT } from "../../core/host";
import { createStreamSource, normalizeSkipMarker } from "../../core/streams";
import { normalizeSubtitleTrack } from "../../core/subtitles";
import { isEmbedLikeUrl } from "./client";

const PROVIDER_RANK: Record<string, number> = {
  icarus: 0,
  anikoto: 10,
  kickassanime: 20,
  aniwaves: 30,
  zoro: 40,
};

export interface MiruroPlayResponse {
  streams?: Array<{
    url?: string;
    quality?: string;
    type?: string;
    server?: string;
    provider?: string;
    category?: string;
    headers?: Record<string, string>;
    isM3U8?: boolean;
  }>;
  sources?: Array<{
    url?: string;
    file?: string;
    quality?: string;
    server?: string;
    headers?: Record<string, string>;
  }>;
  subtitles?: Array<{
    url?: string;
    file?: string;
    lang?: string;
    language?: string;
    label?: string;
    default?: boolean;
    headers?: Record<string, string>;
  }>;
  tracks?: Array<{
    url?: string;
    file?: string;
    lang?: string;
    label?: string;
    kind?: string;
    default?: boolean;
  }>;
  intro?: { start?: number; end?: number };
  outro?: { start?: number; end?: number };
  skipTimes?: Array<{ type?: string; start?: number; end?: number }>;
  headers?: Record<string, string>;
}

export function extractMiruroPayload(
  payload: MiruroPlayResponse,
  opts: {
    origin: string;
    upstreamProvider: string;
    category: AudioCategory;
    latencyMs: number;
  }
): {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipMarkers: SkipMarker[];
} {
  const sources: StreamSource[] = [];
  const subtitles: SubtitleTrack[] = [];
  const skipMarkers: SkipMarker[] = [];

  const providerKey = opts.upstreamProvider.toLowerCase();
  const providerBias = PROVIDER_RANK[providerKey] ?? 50;
  const baseHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: `${opts.origin}/`,
    ...(payload.headers ?? {}),
  };

  const rawStreams = [
    ...(payload.streams ?? []),
    ...(payload.sources ?? []).map((s) => ({
      url: s.url || s.file,
      quality: s.quality,
      server: s.server,
      headers: s.headers,
    })),
  ];

  for (let i = 0; i < rawStreams.length; i += 1) {
    const s = rawStreams[i]!;
    const url = (s.url || "").trim();
    if (!url || isEmbedLikeUrl(url)) continue;

    const mergedHeaders: Record<string, string> = {
      ...baseHeaders,
      ...(s.headers ?? {}),
    };

    sources.push(
      createStreamSource({
        url,
        quality: s.quality || "auto",
        provider: "miruro",
        providerAlias: opts.upstreamProvider,
        server: s.server || opts.upstreamProvider,
        category: opts.category,
        subType: opts.category === "dub" ? "dub" : "soft",
        headers: mergedHeaders,
        latencyMs: opts.latencyMs,
        serverRankBias: providerBias + i * 2,
      })
    );
  }

  const rawSubs = [...(payload.subtitles ?? []), ...(payload.tracks ?? [])];
  for (const sub of rawSubs) {
    const url = (sub.url || sub.file || "").trim();
    if (!url) continue;
    const track = normalizeSubtitleTrack({
      url,
      label: sub.label || sub.lang,
      language: sub.lang || sub.label,
      isDefault: Boolean(sub.default),
      provider: opts.upstreamProvider,
      headers: {
        ...baseHeaders,
        ...("headers" in sub && sub.headers ? sub.headers : {}),
      },
    });
    if (track) subtitles.push(track);
  }

  if (payload.intro && typeof payload.intro.start === "number" && typeof payload.intro.end === "number") {
    const m = normalizeSkipMarker({
      kind: "intro",
      startSeconds: payload.intro.start,
      endSeconds: payload.intro.end,
      source: opts.upstreamProvider,
    });
    if (m) skipMarkers.push(m);
  }

  if (payload.outro && typeof payload.outro.start === "number" && typeof payload.outro.end === "number") {
    const m = normalizeSkipMarker({
      kind: "outro",
      startSeconds: payload.outro.start,
      endSeconds: payload.outro.end,
      source: opts.upstreamProvider,
    });
    if (m) skipMarkers.push(m);
  }

  for (const st of payload.skipTimes ?? []) {
    if (typeof st.start !== "number" || typeof st.end !== "number") continue;
    const t = (st.type || "").toLowerCase();
    const kind = t.includes("outro") || t === "ed" ? "outro" : t.includes("recap") ? "recap" : "intro";
    const m = normalizeSkipMarker({
      kind,
      startSeconds: st.start,
      endSeconds: st.end,
      source: opts.upstreamProvider,
    });
    if (m) skipMarkers.push(m);
  }

  return { sources, subtitles, skipMarkers };
}
