import type { SkipKind, SkipTime } from "../../sdk/plugin-api";

/**
 * Normalizes upstream quality/resolution fields into display labels ("4K", "1080p", "720p", "auto").
 */
export function normalizeQuality(
  quality?: string | number | null,
  resolution?: string | null
): string {
  if (typeof quality === "number" && Number.isFinite(quality)) {
    return quality >= 2160 ? "4K" : `${quality}p`;
  }
  const raw = String(quality ?? resolution ?? "").trim();
  if (!raw) return "auto";
  const lower = raw.toLowerCase();
  if (lower === "2160p" || lower === "4k" || lower === "uhd") return "4K";
  if (/^\d{3,4}$/.test(lower)) return `${lower}p`;
  if (/^\d{3,4}p$/.test(lower)) return lower;
  const resMatch = lower.match(/(?:^|\D)(2160|1440|1080|720|480|360)p?(?:\D|$)/);
  if (resMatch?.[1]) {
    return resMatch[1] === "2160" ? "4K" : `${resMatch[1]}p`;
  }
  return raw;
}

/**
 * Maps raw skip segment labels ("op", "ed", "recap", etc.) to canonical SkipKind.
 */
export function mapSkipKind(raw: string | null | undefined): SkipKind | null {
  const k = String(raw ?? "").trim().toLowerCase();
  if (k === "op" || k === "mixed_op" || k === "intro") return "intro";
  if (k === "ed" || k === "mixed_ed" || k === "outro") return "outro";
  if (k === "recap") return "recap";
  return null;
}

/**
 * Validates and rounds a skip interval, returning null for degenerate ranges.
 */
export function toSkipTime(
  kind: SkipKind,
  start?: number | null,
  end?: number | null
): SkipTime | null {
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isFinite(start) ||
    !Number.isFinite(end)
  ) {
    return null;
  }
  if (start < 0 || end <= start) return null;
  return {
    kind,
    startSeconds: Math.round(start * 100) / 100,
    endSeconds: Math.round(end * 100) / 100,
  };
}

/**
 * Deduplicates SkipTime entries by kind while preserving first valid marker per kind.
 */
export function dedupeSkipTimes(entries: SkipTime[]): SkipTime[] {
  const seen = new Set<SkipKind>();
  const out: SkipTime[] = [];
  for (const item of entries) {
    if (!seen.has(item.kind)) {
      seen.add(item.kind);
      out.push(item);
    }
  }
  return out;
}
