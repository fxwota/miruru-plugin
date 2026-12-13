import type { StreamSource, SubtitleTrack } from "../../sdk/plugin-api";
import { type MatchCandidate, normalizeTitle, scoreAnimeMatch } from "./matcher";
import { normalizeQuality } from "./streams";
import { createSubtitleCollector, type SubtitleInput } from "./subtitles";

export interface HlsVariant {
  url: string;
  bandwidth: number;
  width: number | null;
  height: number | null;
  quality: string;
  codecs: string | null;
  frameRate: number | null;
}

const STREAM_INF_PREFIX = "#EXT-X-STREAM-INF:";
const ATTR_RE = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;

function resolvePlaylistUrl(masterUrl: string, ref: string): string {
  const trimmed = ref.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) {
    const scheme = masterUrl.startsWith("http://") ? "http:" : "https:";
    return `${scheme}${trimmed}`;
  }

  const schemeEnd = masterUrl.indexOf("://");
  if (schemeEnd === -1) return trimmed;
  const hostEnd = masterUrl.indexOf("/", schemeEnd + 3);
  const origin = hostEnd === -1 ? masterUrl : masterUrl.slice(0, hostEnd);

  if (trimmed.startsWith("/")) {
    return `${origin}${trimmed}`;
  }

  const cleanMaster = masterUrl.split("?")[0] ?? masterUrl;
  const lastSlash = cleanMaster.lastIndexOf("/");
  const baseDir = lastSlash >= schemeEnd + 3 ? cleanMaster.slice(0, lastSlash + 1) : `${origin}/`;
  return `${baseDir}${trimmed}`;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  for (const match of rawAttrs.matchAll(ATTR_RE)) {
    const key = match[1];
    const val = match[2];
    if (!key || val === undefined) continue;
    attrs[key] = val.startsWith('"') && val.endsWith('"') ? val.slice(1, -1) : val;
  }
  return attrs;
}

/**
 * Parses an HLS master playlist (`#EXT-X-STREAM-INF`) into quality-ranked variants.
 */
export function parseHlsMasterPlaylist(
  playlistText: string,
  masterUrl: string
): HlsVariant[] {
  if (!playlistText || !playlistText.includes("#EXTM3U")) return [];

  const lines = playlistText.split(/\r?\n/);
  const variants: HlsVariant[] = [];
  const seenUrls = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith(STREAM_INF_PREFIX)) continue;

    const attrs = parseAttributes(line.slice(STREAM_INF_PREFIX.length));
    let uriLine = "";
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]?.trim() ?? "";
      if (!next) continue;
      if (next.startsWith("#")) continue;
      uriLine = next;
      i = j;
      break;
    }
    if (!uriLine) continue;

    const resolvedUrl = resolvePlaylistUrl(masterUrl, uriLine);
    if (seenUrls.has(resolvedUrl)) continue;
    seenUrls.add(resolvedUrl);

    const resRaw = attrs.RESOLUTION ?? "";
    const resMatch = resRaw.match(/^(\d+)x(\d+)$/);
    const width = resMatch?.[1] ? Number(resMatch[1]) : null;
    const height = resMatch?.[2] ? Number(resMatch[2]) : null;

    const bwRaw = Number(attrs["AVERAGE-BANDWIDTH"] ?? attrs.BANDWIDTH ?? 0);
    const bandwidth = Number.isFinite(bwRaw) ? bwRaw : 0;

    const fpsRaw = attrs["FRAME-RATE"] ? Number(attrs["FRAME-RATE"]) : null;
    const frameRate = fpsRaw !== null && Number.isFinite(fpsRaw) ? fpsRaw : null;

    const quality = height
      ? normalizeQuality(height, null)
      : normalizeQuality(attrs.NAME ?? null, null);

    variants.push({
      url: resolvedUrl,
      bandwidth,
      width,
      height,
      quality,
      codecs: attrs.CODECS ?? null,
      frameRate,
    });
  }

  variants.sort(
    (a, b) =>
      (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth
  );
  return variants;
}

export interface ExtendedMatchCandidate extends MatchCandidate {
  anilistId?: number | null;
  malId?: number | null;
}

/**
 * Unified anime matcher combining AniList/MAL ID exact hits with Roman-numeral,
 * season/part, and release-year scoring.
 */
export function titleMatcher(
  query: string,
  candidate: ExtendedMatchCandidate,
  options: {
    targetYear?: number | null;
    anilistId?: number | null;
    malId?: number | null;
  } = {}
): number {
  if (
    options.anilistId &&
    candidate.anilistId &&
    Number(options.anilistId) === Number(candidate.anilistId)
  ) {
    return 1000;
  }
  if (
    options.malId &&
    candidate.malId &&
    Number(options.malId) === Number(candidate.malId)
  ) {
    return 950;
  }
  return scoreAnimeMatch(query, candidate, { targetYear: options.targetYear });
}

export { normalizeTitle };

/**
 * Deduplicates and sorts subtitle tracks across providers while keeping request headers.
 */
export function subtitleDeduplicator(
  tracks: SubtitleInput[],
  preferredLang = "en",
  options: { preferAss?: boolean } = {}
): SubtitleTrack[] {
  const collector = createSubtitleCollector(preferredLang, options);
  for (const track of tracks) {
    collector.add(track);
  }
  return collector.finalize();
}

function qualityNumericRank(quality: string): number {
  const lower = String(quality || "").trim().toLowerCase();
  if (lower === "4k" || lower === "uhd" || lower === "2160p") return 2160;
  const match = lower.match(/^(\d{3,4})p$/);
  if (match?.[1]) return Number(match[1]);
  return 0;
}

const FORMAT_WEIGHT: Readonly<Record<string, number>> = {
  hls: 0,
  mp4: 100,
  dash: 250,
};

const SUBTYPE_WEIGHT: Readonly<Record<string, number>> = {
  soft: 0,
  dub: 15,
  hard: 35,
  raw: 60,
};

/**
 * Deduplicates streams by URL and orders them by explicit `rankScore` or
 * format (`hls > mp4 > dash`), subType, and resolution.
 */
export function streamSorter(
  sources: StreamSource[],
  options: { preferHighQuality?: boolean } = {}
): StreamSource[] {
  const preferHigh = options.preferHighQuality !== false;
  const deduped = new Map<string, StreamSource>();

  for (const src of sources) {
    const cleanUrl = String(src.url || "").trim();
    if (!cleanUrl) continue;
    const existing = deduped.get(cleanUrl);
    if (!existing) {
      deduped.set(cleanUrl, { ...src, url: cleanUrl });
    } else if ((src.rankScore ?? Number.MAX_SAFE_INTEGER) < (existing.rankScore ?? Number.MAX_SAFE_INTEGER)) {
      deduped.set(cleanUrl, { ...src, url: cleanUrl });
    }
  }

  return Array.from(deduped.values()).sort((a, b) => {
    const hasScoreA = typeof a.rankScore === "number";
    const hasScoreB = typeof b.rankScore === "number";
    if (hasScoreA && hasScoreB && a.rankScore !== b.rankScore) {
      return (a.rankScore ?? 0) - (b.rankScore ?? 0);
    }

    const fmtDiff = (FORMAT_WEIGHT[a.format] ?? 500) - (FORMAT_WEIGHT[b.format] ?? 500);
    if (fmtDiff !== 0) return fmtDiff;

    const subDiff =
      (SUBTYPE_WEIGHT[a.subType ?? "hard"] ?? 40) -
      (SUBTYPE_WEIGHT[b.subType ?? "hard"] ?? 40);
    if (subDiff !== 0) return subDiff;

    const qA = qualityNumericRank(a.quality);
    const qB = qualityNumericRank(b.quality);
    return preferHigh ? qB - qA : qA - qB;
  });
}
