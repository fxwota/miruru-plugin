import type { SubtitleFormat, SubtitleTrack } from "../../sdk/v2";

const LANGUAGE_MAP: Record<string, string> = {
  english: "en",
  eng: "en",
  en: "en",
  "en-us": "en",
  "en-gb": "en",
  japanese: "ja",
  jpn: "ja",
  ja: "ja",
  spanish: "es",
  español: "es",
  espanol: "es",
  spa: "es",
  es: "es",
  "es-419": "es",
  "es-la": "es",
  "spanish (latin america)": "es",
  portuguese: "pt",
  português: "pt",
  por: "pt",
  pt: "pt",
  "pt-br": "pt",
  french: "fr",
  français: "fr",
  fra: "fr",
  fre: "fr",
  fr: "fr",
  german: "de",
  deutsch: "de",
  deu: "de",
  ger: "de",
  de: "de",
  italian: "it",
  italiano: "it",
  ita: "it",
  it: "it",
  arabic: "ar",
  ara: "ar",
  ar: "ar",
  russian: "ru",
  rus: "ru",
  ru: "ru",
  indonesian: "id",
  ind: "id",
  ba: "id",
  "bahasa indonesia": "id",
  id: "id",
  malay: "ms",
  msa: "ms",
  may: "ms",
  ms: "ms",
  thai: "th",
  tha: "th",
  th: "th",
  vietnamese: "vi",
  vie: "vi",
  vi: "vi",
  ge: "de",
  turkish: "tr",
  tr: "tr",
  polish: "pl",
  pl: "pl",
  chinese: "zh",
  zho: "zh",
  zh: "zh",
  korean: "ko",
  kor: "ko",
  ko: "ko",
  hindi: "hi",
  hi: "hi",
};

const FORMAT_RANK: Record<SubtitleFormat, number> = {
  ass: 0,
  ssa: 1,
  vtt: 2,
  srt: 3,
};

export function normalizeSubtitleLanguage(raw?: string | null): string {
  const cleaned = (raw || "").trim().toLowerCase();
  if (!cleaned) return "und";
  if (LANGUAGE_MAP[cleaned]) return LANGUAGE_MAP[cleaned]!;
  // Strip parenthetical qualifiers e.g., "English (US)" -> "english"
  const base = cleaned.replace(/\s*\([^)]*\)\s*/g, "").trim();
  if (LANGUAGE_MAP[base]) return LANGUAGE_MAP[base]!;
  const prefix = base.split(/[-_\s]/)[0] || "";
  if (LANGUAGE_MAP[prefix]) return LANGUAGE_MAP[prefix]!;
  if (/^[a-z]{2}$/.test(prefix)) return prefix;
  return "und";
}

export function inferSubtitleFormat(url: string, hint?: string | null): SubtitleFormat {
  const h = (hint || "").trim().toLowerCase();
  const combined = `${h} ${url}`.toLowerCase();
  const cleanUrl = url.split(/[?#]/)[0]?.toLowerCase() ?? "";
  if (h === "ass" || cleanUrl.endsWith(".ass") || combined.includes("text/x-ass")) return "ass";
  if (h === "ssa" || cleanUrl.endsWith(".ssa") || combined.includes("text/x-ssa")) return "ssa";
  if (h === "srt" || cleanUrl.endsWith(".srt") || combined.includes("subrip")) return "srt";
  if (h === "vtt" || cleanUrl.endsWith(".vtt") || combined.includes("text/vtt")) return "vtt";
  return "vtt";
}

export function isForcedSubtitleLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return (
    lower.includes("signs") ||
    lower.includes("songs") ||
    lower.includes("forced") ||
    lower.includes("s&s")
  );
}

export function normalizeSubtitleTrack(input: {
  url: string;
  label?: string | null;
  language?: string | null;
  format?: SubtitleFormat | string | null;
  isDefault?: boolean;
  isForced?: boolean;
  provider?: string;
  headers?: Record<string, string>;
  fontUrls?: string[];
}): SubtitleTrack | null {
  const url = (input.url || "").trim();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const label = (input.label || input.language || "Subtitle").trim();
  const lowerLabel = label.toLowerCase();
  if (lowerLabel === "thumbnails" || lowerLabel === "thumbnail" || url.toLowerCase().includes("thumbnails.vtt")) {
    return null;
  }

  let language = normalizeSubtitleLanguage(input.language);
  if (language === "und") {
    language = normalizeSubtitleLanguage(label);
  }
  const format = inferSubtitleFormat(url, input.format || undefined);
  const isForced = input.isForced ?? isForcedSubtitleLabel(label);

  return {
    url,
    language,
    label,
    format,
    isDefault: Boolean(input.isDefault),
    isForced,
    provider: input.provider,
    headers: { ...(input.headers ?? {}) },
    fontUrls: input.fontUrls && input.fontUrls.length > 0 ? [...new Set(input.fontUrls)] : undefined,
  };
}

/**
 * Deduplicates subtitles by URL while preferring `.ass` > `.ssa` > `.vtt` > `.srt`
 * and placing English non-forced tracks first for immediate Media3/libass selection.
 */
export function dedupeAndSortSubtitles(tracks: SubtitleTrack[]): SubtitleTrack[] {
  const byUrl = new Map<string, SubtitleTrack>();
  for (const track of tracks) {
    if (!track.url) continue;
    const existing = byUrl.get(track.url);
    if (!existing || (track.isDefault && !existing.isDefault)) {
      byUrl.set(track.url, track);
    }
  }

  const list = [...byUrl.values()];
  list.sort((a, b) => {
    const aEn = a.language === "en" && !a.isForced ? 0 : a.language === "en" ? 1 : 2;
    const bEn = b.language === "en" && !b.isForced ? 0 : b.language === "en" ? 1 : 2;
    if (aEn !== bEn) return aEn - bEn;

    const aFmt = FORMAT_RANK[a.format] ?? 9;
    const bFmt = FORMAT_RANK[b.format] ?? 9;
    if (aFmt !== bFmt) return aFmt - bFmt;

    if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1;
    return a.label.localeCompare(b.label);
  });

  return list;
}
