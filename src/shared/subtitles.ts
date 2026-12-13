import type { SubtitleFormat, SubtitleTrack } from "../../sdk/plugin-api";

const ISO3_TO_ISO1: Readonly<Record<string, string>> = {
  eng: "en",
  ara: "ar",
  ind: "id",
  in: "id",
  po: "pl",
  pol: "pl",
  ger: "de",
  deu: "de",
  fre: "fr",
  fra: "fr",
  spa: "es",
  por: "pt",
  ita: "it",
  rus: "ru",
  tha: "th",
  vie: "vi",
  jpn: "ja",
  kor: "ko",
  chi: "zh",
  zho: "zh",
  tur: "tr",
  nld: "nl",
  dut: "nl",
  hin: "hi",
  tam: "ta",
  tel: "te",
  msa: "ms",
  may: "ms",
};

const LABEL_LANG_HINTS: ReadonlyArray<[string, string]> = [
  ["english", "en"],
  ["spanish", "es"],
  ["español", "es"],
  ["french", "fr"],
  ["français", "fr"],
  ["german", "de"],
  ["deutsch", "de"],
  ["portuguese", "pt"],
  ["português", "pt"],
  ["arabic", "ar"],
  ["العربية", "ar"],
  ["indonesian", "id"],
  ["bahasa", "id"],
  ["polish", "pl"],
  ["polski", "pl"],
  ["thai", "th"],
  ["vietnamese", "vi"],
  ["japanese", "ja"],
  ["korean", "ko"],
  ["chinese", "zh"],
  ["russian", "ru"],
  ["italian", "it"],
  ["turkish", "tr"],
  ["hindi", "hi"],
];

const FORMAT_RANK_VTT_FIRST: Readonly<Record<SubtitleFormat, number>> = {
  vtt: 4,
  ass: 3,
  ssa: 2,
  srt: 1,
};

const FORMAT_RANK_ASS_FIRST: Readonly<Record<SubtitleFormat, number>> = {
  ass: 4,
  ssa: 3,
  vtt: 2,
  srt: 1,
};

const LANG_TOKEN_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/i;
const SUB_LABEL_NOISE_RE = /\s*\/\s*(?:ASS|SSA|SRT|VTT|Chotab|English|Indonesian)\b/gi;
const DUP_LANG_PARENS_RE = /^([A-Za-z]+)\s*\(\s*-\s*([^)]+)\)$/;
const MULTI_SPACE_RE = /\s+/g;

/**
 * Normalizes ISO-639-2 or human label strings into two-letter ISO-639-1 codes.
 */
export function normalizeLangCode(rawLang?: string | null, label?: string | null): string {
  const token = String(rawLang ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  if (ISO3_TO_ISO1[token]) return ISO3_TO_ISO1[token];
  if (LANG_TOKEN_RE.test(token) && token.length === 2) return token;

  const lower = String(label ?? "").toLowerCase();
  for (const [needle, code] of LABEL_LANG_HINTS) {
    if (lower.includes(needle)) return code;
  }
  return "und";
}

/**
 * Removes noisy upstream format tags from subtitle display labels.
 */
export function cleanSubtitleLabel(rawLabel?: string | null, lang?: string): string {
  let label = String(rawLabel ?? "").trim();
  if (!label) return (lang || "und").toUpperCase();
  label = label.replace(DUP_LANG_PARENS_RE, "$1 ($2)").replace(SUB_LABEL_NOISE_RE, "");
  if (label.toLowerCase().startsWith("indonesian (")) return "Indonesian";
  return label.replace(MULTI_SPACE_RE, " ").trim() || (lang || "und").toUpperCase();
}

/**
 * Detects subtitle format (.ass, .ssa, .srt, .vtt) from metadata or URL extension.
 */
export function detectSubtitleFormat(fileUrl: string, rawFormat?: string | null): SubtitleFormat {
  const fmt = String(rawFormat ?? "").trim().toLowerCase();
  if (fmt === "ass") return "ass";
  if (fmt === "ssa") return "ssa";
  if (fmt === "srt") return "srt";
  if (fmt === "vtt") return "vtt";
  const path = String(fileUrl || "").split("?")[0]?.toLowerCase() ?? "";
  if (path.endsWith(".ass")) return "ass";
  if (path.endsWith(".ssa")) return "ssa";
  if (path.endsWith(".srt")) return "srt";
  return "vtt";
}

export interface SubtitleInput {
  url: string;
  language?: string | null;
  label?: string | null;
  format?: string | null;
  isDefault?: boolean;
  provider?: string;
  audio?: "sub" | "dub" | "raw";
  headers?: Record<string, string>;
}

export interface SubtitleCollector {
  add(input: SubtitleInput): void;
  finalize(): SubtitleTrack[];
}

/**
 * Cross-provider subtitle deduplicator preserving per-provider request headers
 * and supporting .ass, .ssa, .vtt, and .srt tracks.
 */
export function createSubtitleCollector(
  preferredLang = "en",
  options: { preferAss?: boolean } = {}
): SubtitleCollector {
  const map = new Map<string, SubtitleTrack>();
  const pref = String(preferredLang || "en").trim().toLowerCase() || "en";
  const rankTable = options.preferAss ? FORMAT_RANK_ASS_FIRST : FORMAT_RANK_VTT_FIRST;

  return {
    add(input) {
      const fileUrl = String(input.url ?? "").trim();
      if (!fileUrl) return;
      const language = normalizeLangCode(input.language, input.label);
      const cleanLabel = cleanSubtitleLabel(input.label, language);
      const format = detectSubtitleFormat(fileUrl, input.format);
      const audio = input.audio ?? "sub";
      const key = `${language}|${cleanLabel.toLowerCase()}|${audio}`;

      const existing = map.get(key);
      if (existing) {
        const existingRank = rankTable[existing.format];
        const nextRank = rankTable[format];
        if (existingRank >= nextRank) {
          return;
        }
      }

      const headers =
        input.headers && Object.keys(input.headers).length > 0
          ? { ...input.headers }
          : undefined;

      map.set(key, {
        url: fileUrl,
        language,
        label: cleanLabel,
        format,
        isDefault: Boolean(input.isDefault),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(headers ? { headers } : {}),
      });
    },

    finalize() {
      const tracks = Array.from(map.values()).sort((a, b) => {
        const aPref = a.language === pref ? 1 : 0;
        const bPref = b.language === pref ? 1 : 0;
        if (aPref !== bPref) return bPref - aPref;
        if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1;
        if (a.language === "en" && b.language !== "en") return -1;
        if (b.language === "en" && a.language !== "en") return 1;
        return a.label.localeCompare(b.label);
      });

      if (tracks.length > 0 && !tracks.some((t) => t.isDefault)) {
        const preferredTrack =
          tracks.find((t) => t.language === pref) ??
          tracks.find((t) => t.language === "en") ??
          tracks[0];
        if (preferredTrack) preferredTrack.isDefault = true;
      }

      return tracks;
    },
  };
}
