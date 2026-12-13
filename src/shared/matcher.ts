const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const NON_ALNUM_RE = /[^a-z0-9\s]/g;
const MULTI_SPACE_RE = /\s+/g;
const ORDINAL_SEASON_RE = /\b(\d+)(?:st|nd|rd|th)\s+season\b/g;
const SEASON_MARKER_RE = /\b(?:season|cour|part|series)\s*(\d+)\b/g;
const SEASON_WORD_RE = /\b(?:season|cour|part|series)\b/g;
const NUMBER_TOKEN_RE = /\b\d+\b/g;

const ROMAN_MAP: Readonly<Record<string, string>> = {
  ii: "2",
  iii: "3",
  iv: "4",
  v: "5",
  vi: "6",
  vii: "7",
  viii: "8",
  ix: "9",
  x: "10",
};

/**
 * Normalizes anime titles for matching: folds diacritics, strips punctuation,
 * normalizes season markers, and converts Roman numerals to Arabic digits.
 */
export function normalizeTitle(input: string | null | undefined): string {
  if (!input || typeof input !== "string") return "";
  const folded = input
    .normalize("NFKD")
    .replace(COMBINING_MARKS_RE, "")
    .toLowerCase()
    .replace(ORDINAL_SEASON_RE, " $1 ")
    .replace(SEASON_MARKER_RE, " $1 ")
    .replace(NON_ALNUM_RE, " ")
    .replace(SEASON_WORD_RE, " ")
    .replace(MULTI_SPACE_RE, " ")
    .trim();

  if (!folded) return "";
  return folded
    .split(" ")
    .map((tok) => ROMAN_MAP[tok] ?? tok)
    .join(" ");
}

function extractNumbers(normalized: string): string[] {
  return normalized.match(NUMBER_TOKEN_RE) ?? [];
}

export interface MatchCandidate {
  english?: string | null;
  romaji?: string | null;
  native?: string | null;
  synonyms?: Array<string | null | undefined>;
  year?: number | null;
  popularity?: number | null;
}

/**
 * Scores a candidate anime title set against a search query.
 */
export function scoreAnimeMatch(
  query: string,
  candidate: MatchCandidate,
  options: { targetYear?: number | null } = {}
): number {
  const normQ = normalizeTitle(query);
  if (!normQ) return 0;

  const queryTokens = normQ.split(" ").filter(Boolean);
  const queryNums = extractNumbers(normQ);

  const titles = [
    candidate.english,
    candidate.romaji,
    candidate.native,
    ...(candidate.synonyms ?? []),
  ]
    .map((t) => normalizeTitle(t))
    .filter(Boolean);

  let best = 0;
  for (const cand of titles) {
    let score = 0;
    if (cand === normQ) {
      score = 100;
    } else if (cand.startsWith(normQ)) {
      score = 86 - Math.min(20, cand.length - normQ.length);
    } else if (cand.includes(normQ)) {
      score = 74;
    }

    const candTokens = new Set(cand.split(" "));
    let hits = 0;
    for (const qt of queryTokens) {
      if (candTokens.has(qt)) hits += 1;
    }
    const tokenScore = queryTokens.length > 0 ? Math.round((hits / queryTokens.length) * 66) : 0;
    score = Math.max(score, tokenScore);

    if (queryNums.length > 0) {
      const candNums = extractNumbers(cand);
      const allMatch = queryNums.every((n) => candNums.includes(n));
      score += allMatch ? 8 : -10;
    }

    if (score > best) best = score;
  }

  if (options.targetYear && candidate.year) {
    if (candidate.year === options.targetYear) best += 6;
    else if (Math.abs(candidate.year - options.targetYear) === 1) best += 2;
    else if (Math.abs(candidate.year - options.targetYear) > 3) best -= 8;
  }

  const pop = candidate.popularity ?? 0;
  const popBoost = pop > 0 ? Math.min(8, Math.log10(Math.max(1, pop))) : 0;
  return Math.round(Math.max(0, best + popBoost) * 10) / 10;
}
