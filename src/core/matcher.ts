import type { AnimeFormat, AnimeIdentity, AnimeSummary, ExternalIds } from "../../sdk/v2";

const ROMAN_MAP: Record<string, string> = {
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

const STOP_WORDS = new Set(["the", "a", "an", "of", "to", "in", "on", "no", "wa", "wo", "ga"]);

export interface TitleTraits {
  normalized: string;
  tokens: string[];
  season: number | null;
  part: number | null;
  isMovie: boolean;
  isOva: boolean;
  isSpecial: boolean;
}

export function normalizeTitle(raw: string): string {
  return (raw || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(ii|iii|iv|v|vi|vii|viii|ix|x)\b/g, (m) => ROMAN_MAP[m] ?? m)
    .replace(/\b(\d+)(?:st|nd|rd|th)\s+season\b/g, "season $1")
    .replace(/\bs(\d+)\b/g, "season $1")
    .replace(/\bcour\s*(\d+)\b/g, "part $1")
    .replace(/\bpart\s*(\d+)\b/g, "part $1")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractTitleTraits(raw: string, format?: AnimeFormat): TitleTraits {
  const normalized = normalizeTitle(raw);

  let season: number | null = null;
  const seasonMatch = normalized.match(/\bseason\s+(\d+)\b/);
  if (seasonMatch?.[1]) {
    season = Number.parseInt(seasonMatch[1], 10);
  } else {
    // Trailing standalone season number (e.g., "frieren 2", "solo leveling 2", not a year like 2024)
    const trailing = normalized.match(/\s([2-9]|1[0-5])$/);
    if (trailing?.[1] && !/\bpart\s+\d+$/.test(normalized) && !/\bmovie\s+\d+$/.test(normalized)) {
      season = Number.parseInt(trailing[1], 10);
    }
  }

  let part: number | null = null;
  const partMatch = normalized.match(/\bpart\s+(\d+)\b/);
  if (partMatch?.[1]) {
    part = Number.parseInt(partMatch[1], 10);
  }

  const isMovie = format === "MOVIE" || /\b(movie|film|gekijouban)\b/.test(normalized);
  const isOva = format === "OVA" || /\b(ova|oad)\b/.test(normalized);
  const isSpecial = format === "SPECIAL" || /\b(special|recap|picture drama)\b/.test(normalized);

  const tokens = normalized
    .split(" ")
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t));

  return { normalized, tokens, season, part, isMovie, isOva, isSpecial };
}

function tokenJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersect = 0;
  for (const t of setA) {
    if (setB.has(t)) intersect += 1;
  }
  const union = setA.size + setB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

function tokenOverlapRecall(queryTokens: string[], candTokens: string[]): number {
  if (queryTokens.length === 0 || candTokens.length === 0) return 0;
  const candSet = new Set(candTokens);
  let matched = 0;
  for (const t of queryTokens) {
    if (candSet.has(t)) matched += 1;
  }
  return matched / queryTokens.length;
}

export function scoreTitlePair(query: string, candidate: string, queryFormat?: AnimeFormat, candFormat?: AnimeFormat): number {
  const q = extractTitleTraits(query, queryFormat);
  const c = extractTitleTraits(candidate, candFormat);
  if (!q.normalized || !c.normalized) return 0;

  let score = 0;
  if (q.normalized === c.normalized) {
    score = 800;
  } else if (c.normalized.startsWith(q.normalized) || q.normalized.startsWith(c.normalized)) {
    const ratio = Math.min(q.normalized.length, c.normalized.length) / Math.max(q.normalized.length, c.normalized.length);
    score = Math.round(580 + ratio * 180);
  } else {
    const jaccard = tokenJaccard(q.tokens, c.tokens);
    const recall = tokenOverlapRecall(q.tokens, c.tokens);
    score = Math.round(jaccard * 480 + recall * 220);
  }

  // Season alignment is critical for multi-season anime (e.g. Season 1 vs Season 2).
  if (q.season !== null && c.season !== null) {
    score += q.season === c.season ? 100 : -260;
  } else if (q.season !== null && q.season > 1 && c.season === null) {
    score -= 220;
  } else if (q.season === null && c.season !== null && c.season > 1) {
    score -= 180;
  }

  // Cour / Part alignment
  if (q.part !== null && c.part !== null) {
    score += q.part === c.part ? 60 : -150;
  } else if (q.part !== null && c.part === null) {
    score -= 90;
  } else if (q.part === null && c.part !== null && c.part > 1) {
    score -= 80;
  }

  // Movie / OVA / Special separation
  if (q.isMovie !== c.isMovie) score -= 180;
  else if (q.isMovie && c.isMovie) score += 80;

  if (q.isOva !== c.isOva) score -= 140;
  if (q.isSpecial !== c.isSpecial) score -= 120;

  return Math.max(0, Math.min(1000, score));
}

function externalIdExactMatch(a?: ExternalIds, b?: ExternalIds): boolean {
  if (!a || !b) return false;
  if (a.anilist && b.anilist && a.anilist === b.anilist) return true;
  if (a.mal && b.mal && a.mal === b.mal) return true;
  if (a.kitsu && b.kitsu && a.kitsu === b.kitsu) return true;
  if (a.tmdb && b.tmdb && a.tmdb === b.tmdb) return true;
  if (a.imdb && b.imdb && a.imdb === b.imdb) return true;
  return false;
}

export function collectCandidateTitles(item: {
  title: string;
  titles?: { romaji?: string | null; english?: string | null; native?: string | null; synonyms?: string[] };
}): string[] {
  const list: string[] = [];
  const push = (v?: string | null): void => {
    const trimmed = (v || "").trim();
    if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  };
  push(item.title);
  push(item.titles?.english);
  push(item.titles?.romaji);
  push(item.titles?.native);
  if (item.titles?.synonyms) {
    for (const s of item.titles.synonyms) push(s);
  }
  return list;
}

export function scoreIdentityMatch(identity: AnimeIdentity, candidate: AnimeSummary): number {
  if (externalIdExactMatch(identity.externalIds, candidate.externalIds)) {
    return 1000;
  }

  const queryTitles = collectCandidateTitles(identity);
  const candTitles = collectCandidateTitles(candidate);

  let bestTitleScore = 0;
  for (const qt of queryTitles) {
    for (const ct of candTitles) {
      const s = scoreTitlePair(qt, ct, identity.format, candidate.format);
      if (s > bestTitleScore) bestTitleScore = s;
    }
  }

  let score = bestTitleScore;

  // Format alignment bonus/penalty
  if (identity.format && candidate.format && identity.format !== "UNKNOWN" && candidate.format !== "UNKNOWN") {
    if (identity.format === candidate.format) {
      score += 65;
    } else if (
      (identity.format === "TV" && candidate.format === "ONA") ||
      (identity.format === "ONA" && candidate.format === "TV")
    ) {
      score += 15;
    } else {
      score -= 140;
    }
  }

  // Release year alignment
  if (identity.year && candidate.year) {
    const diff = Math.abs(identity.year - candidate.year);
    if (diff === 0) score += 60;
    else if (diff === 1) score += 15;
    else score -= Math.min(180, diff * 40);
  }

  // Episode count proximity (helps distinguish seasons & movies)
  if (identity.episodeCount && candidate.episodeCount) {
    if (identity.episodeCount === candidate.episodeCount) {
      score += 45;
    } else if (identity.episodeCount === 1 && candidate.episodeCount > 3) {
      score -= 120;
    } else if (identity.episodeCount > 10 && candidate.episodeCount === 1) {
      score -= 120;
    }
  }

  return Math.max(0, Math.min(1000, Math.round(score)));
}

export function rankSearchResults(query: string, items: AnimeSummary[], format?: AnimeFormat, year?: number): AnimeSummary[] {
  const identity: AnimeIdentity = {
    title: query,
    format,
    year,
  };
  return items
    .map((item) => ({
      ...item,
      matchScore: scoreIdentityMatch(identity, item),
    }))
    .sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
}

export function resolveBestIdentityMatch(
  identity: AnimeIdentity,
  candidates: AnimeSummary[],
  minScore = 420
): AnimeSummary | null {
  let best: AnimeSummary | null = null;
  let bestScore = -1;
  for (const cand of candidates) {
    const score = scoreIdentityMatch(identity, cand);
    if (score > bestScore) {
      bestScore = score;
      best = { ...cand, matchScore: score };
    }
  }
  if (!best || bestScore < minScore) return null;
  return best;
}

/**
 * Generates clean search query variants for a canonical AnimeIdentity so providers
 * with different English/Romaji indexing can still locate the exact season/movie.
 */
export function buildIdentitySearchQueries(identity: AnimeIdentity): string[] {
  const raw = collectCandidateTitles(identity);
  const queries: string[] = [];
  const seen = new Set<string>();
  const add = (q: string): void => {
    const cleaned = q.trim().replace(/\s+/g, " ");
    const key = cleaned.toLowerCase();
    if (cleaned.length >= 2 && !seen.has(key)) {
      seen.add(key);
      queries.push(cleaned);
    }
  };
  for (const t of raw) {
    add(t);
    // Strip subtitles after colon if very long
    const colonIdx = t.indexOf(":");
    if (colonIdx > 4) {
      add(t.slice(0, colonIdx));
    }
  }
  return queries.slice(0, 4);
}
