import type { AudioCategory, SkipKind, SkipMarker, StreamFormat, StreamSource, SubtitleType } from "../../sdk/v2";

const QUALITY_RANK: Record<string, number> = {
  "4K": 0,
  "2160p": 0,
  "1440p": 1,
  "1080p": 2,
  auto: 3,
  "720p": 4,
  "480p": 5,
  "360p": 6,
};

export function normalizeQuality(raw?: string | number | null): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= 2000) return "4K";
    if (raw >= 1000) return "1080p";
    if (raw >= 700) return "720p";
    if (raw >= 450) return "480p";
    if (raw > 0) return "360p";
    return "auto";
  }
  const s = (raw || "").toString().trim().toLowerCase();
  if (!s || s === "auto" || s === "adaptive" || s === "hls" || s === "default") return "auto";
  if (s.includes("2160") || s.includes("4k")) return "4K";
  if (s.includes("1440")) return "1440p";
  if (s.includes("1080") || s.includes("fhd")) return "1080p";
  if (s.includes("720") || s === "hd") return "720p";
  if (s.includes("480") || s === "sd") return "480p";
  if (s.includes("360")) return "360p";
  return "auto";
}

export function inferStreamFormat(url: string, explicit?: StreamFormat): StreamFormat {
  if (explicit) return explicit;
  const clean = url.split(/[?#]/)[0]?.toLowerCase() ?? "";
  if (clean.endsWith(".mpd")) return "dash";
  if (clean.endsWith(".mp4") || clean.endsWith(".m4v") || clean.endsWith(".mkv")) return "mp4";
  return "hls";
}

export function computeStreamRank(source: {
  format: StreamFormat;
  quality: string;
  subType: SubtitleType;
  latencyMs?: number;
  serverRankBias?: number;
}): number {
  const qRank = QUALITY_RANK[source.quality] ?? 5;
  const fmtRank = source.format === "hls" ? 0 : source.format === "mp4" ? 10 : 15;
  const subRank = source.subType === "soft" ? 0 : source.subType === "dub" ? 5 : 20;
  const latencyPenalty = source.latencyMs ? Math.min(40, Math.floor(source.latencyMs / 250)) : 0;
  return (source.serverRankBias ?? 0) + qRank * 20 + fmtRank + subRank + latencyPenalty;
}

export function createStreamSource(input: {
  url: string;
  format?: StreamFormat;
  quality?: string | number | null;
  provider: string;
  providerAlias?: string;
  server: string;
  category: AudioCategory;
  subType?: SubtitleType;
  headers?: Record<string, string>;
  audioTracks?: StreamSource["audioTracks"];
  inlinePlaylist?: string;
  expiresAtMs?: number;
  latencyMs?: number;
  serverRankBias?: number;
}): StreamSource {
  const format = inferStreamFormat(input.url, input.format);
  const quality = normalizeQuality(input.quality);
  const subType: SubtitleType =
    input.subType ?? (input.category === "dub" ? "dub" : input.category === "raw" ? "raw" : "soft");

  const rankScore = computeStreamRank({
    format,
    quality,
    subType,
    latencyMs: input.latencyMs,
    serverRankBias: input.serverRankBias,
  });

  return {
    url: input.url.trim(),
    format,
    quality,
    provider: input.provider,
    providerAlias: input.providerAlias,
    server: input.server,
    category: input.category,
    subType,
    headers: { ...(input.headers ?? {}) },
    audioTracks: input.audioTracks && input.audioTracks.length > 0 ? input.audioTracks : undefined,
    inlinePlaylist: input.inlinePlaylist,
    expiresAtMs: input.expiresAtMs,
    rankScore,
    latencyMs: input.latencyMs,
  };
}

export function dedupeAndRankStreams(sources: StreamSource[]): StreamSource[] {
  const byKey = new Map<string, StreamSource>();
  for (const s of sources) {
    if (!s.url || !/^https?:\/\//i.test(s.url)) continue;
    const key = `${s.url}|${s.category}|${s.quality}`;
    const prev = byKey.get(key);
    if (!prev || (s.rankScore ?? 9999) < (prev.rankScore ?? 9999)) {
      byKey.set(key, s);
    }
  }
  return [...byKey.values()].sort((a, b) => (a.rankScore ?? 9999) - (b.rankScore ?? 9999));
}

export function normalizeSkipMarker(input: {
  kind: SkipKind;
  startSeconds: number;
  endSeconds: number;
  source?: string;
}): SkipMarker | null {
  const start = Number(input.startSeconds);
  const end = Number(input.endSeconds);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start || end - start < 3) return null;
  return {
    kind: input.kind,
    startSeconds: Math.round(start * 100) / 100,
    endSeconds: Math.round(end * 100) / 100,
    source: input.source,
  };
}

export function dedupeSkipMarkers(markers: SkipMarker[]): SkipMarker[] {
  const seen = new Map<string, SkipMarker>();
  for (const m of markers) {
    const key = `${m.kind}:${Math.round(m.startSeconds)}:${Math.round(m.endSeconds)}`;
    if (!seen.has(key)) seen.set(key, m);
  }
  return [...seen.values()].sort((a, b) => a.startSeconds - b.startSeconds);
}
