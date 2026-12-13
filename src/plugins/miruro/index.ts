import type {
  AnimeSummary,
  EpisodeItem,
  PlayCategory,
  PluginApiV1,
  PluginSettingField,
  SearchContext,
  SkipTime,
  StreamResult,
} from "../../../sdk/plugin-api";
import { readSettings } from "../../shared/host";
import { titleMatcher } from "../../shared/extractors";
import { dedupeSkipTimes, mapSkipKind, toSkipTime } from "../../shared/streams";
import {
  buildOriginPool,
  clearMiruroCache,
  fetchMiruroConfig,
  requestMiruroApi,
  type RawMiruroAnime,
  type RawMiruroEpisode,
  type RawMiruroPlayResponse,
} from "./client";
import { extractMiruroStreams } from "./extractor";

const DEFAULT_SETTINGS = {
  domain: "https://www.miruro.cx",
  preferSoftSub: true,
  hideVaultSlow: false,
  preferredSubLang: "en",
  preferAssSubtitles: false,
};

export const id = "miruro";
export const version = "1.1.0";

function toIntOrNull(val: unknown): number | null {
  if (typeof val === "number" && Number.isSafeInteger(val)) return val;
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function normalizeSummary(raw: RawMiruroAnime): AnimeSummary {
  const romaji = raw.title?.romaji?.trim() || null;
  const english = raw.title?.english?.trim() || null;
  const native = raw.title?.native?.trim() || null;
  const title = english || romaji || native || "Unknown";

  const episodeCount =
    raw.episode_count ??
    raw.episode_counts?.raw ??
    raw.episode_counts?.sub ??
    raw.episode_counts?.ssub ??
    null;

  return {
    id: raw.id,
    title,
    titles: { romaji, english, native },
    poster: raw.cover_url ?? null,
    banner: raw.banner_url ?? raw.background_url ?? null,
    synopsis: raw.description ?? null,
    format: raw.format ?? null,
    status: raw.status ?? null,
    year: raw.season_year ?? null,
    episodeCount: typeof episodeCount === "number" ? episodeCount : null,
    score: raw.average_score ?? raw.mal_score ?? null,
    genres: Array.isArray(raw.genres) ? raw.genres : [],
    externalIds: {
      anilist: toIntOrNull(raw.external_ids?.anilist?.[0]),
      mal: toIntOrNull(raw.external_ids?.mal?.[0]),
      kitsu: toIntOrNull(raw.external_ids?.kitsu?.[0]),
    },
  };
}

function normalizeEpisode(miruroId: string, raw: RawMiruroEpisode): EpisodeItem {
  const canonType = raw.canon_type?.trim().toLowerCase() ?? "";
  const kind = raw.kind?.trim().toLowerCase() ?? "";
  const skipTimes: SkipTime[] = [];

  for (const st of raw.skip_times ?? []) {
    const mapped = mapSkipKind(st.kind);
    if (!mapped) continue;
    const item = toSkipTime(mapped, st.start_seconds, st.end_seconds);
    if (item) skipTimes.push(item);
  }

  return {
    id: `${miruroId}::${raw.episode_number}`,
    number: raw.episode_number,
    title: raw.title ?? null,
    synopsis: raw.synopsis ?? null,
    thumbnail: raw.thumbnail_url ?? null,
    airDate: raw.aired_on ?? null,
    durationSeconds: raw.duration_seconds ?? null,
    isFiller: canonType === "filler" || kind === "filler",
    isRecap: canonType === "recap" || kind === "recap",
    skipTimes,
  };
}

function parseEpisodeId(episodeId: string): { miruroId: string; episodeNumber: number } | null {
  const idx = episodeId.lastIndexOf("::");
  if (idx === -1) return null;
  const miruroId = episodeId.slice(0, idx).trim();
  const epNum = Number(episodeId.slice(idx + 2).trim());
  if (!miruroId || !Number.isFinite(epNum) || epNum <= 0) return null;
  return { miruroId, episodeNumber: epNum };
}

export async function search(ctx: SearchContext): Promise<AnimeSummary[]> {
  const query = String(ctx?.query ?? "").trim();
  if (!query) return [];

  const settings = readSettings(DEFAULT_SETTINGS, ctx.settings);
  const origins = buildOriginPool(settings.domain);

  // Miruro catalog strictly requires limit=15 (or 5); other limits return HTTP 400
  const path = `/api/v1/anime?q=${encodeURIComponent(query)}&limit=15`;
  const res = await requestMiruroApi<{ data?: RawMiruroAnime[] }>(path, origins, 3500);
  const items = Array.isArray(res?.data) ? res.data : [];

  const ranked = items.map((raw, idx) => ({
    raw,
    idx,
    score: titleMatcher(
      query,
      {
        english: raw.title?.english,
        romaji: raw.title?.romaji,
        native: raw.title?.native,
        synonyms: (raw.alternate_titles ?? []).map((a) => a.value),
        year: raw.season_year ?? null,
        popularity: raw.popularity ?? raw.mal_members ?? 0,
        anilistId: toIntOrNull(raw.external_ids?.anilist?.[0]),
        malId: toIntOrNull(raw.external_ids?.mal?.[0]),
      },
      {
        targetYear: ctx.year ?? null,
        anilistId: ctx.anilistId ?? null,
        malId: ctx.malId ?? null,
      }
    ),
  }));

  ranked.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return ranked.map((r) => normalizeSummary(r.raw));
}

export async function getEpisodes(
  animeId: string,
  rawSettings?: Record<string, unknown>
): Promise<EpisodeItem[]> {
  const miruroId = String(animeId ?? "").trim();
  if (!miruroId) return [];

  const settings = readSettings(DEFAULT_SETTINGS, rawSettings);
  const origins = buildOriginPool(settings.domain);
  const enc = encodeURIComponent(miruroId);

  const [epRes, metaRes] = await Promise.all([
    requestMiruroApi<{ data?: RawMiruroEpisode[] }>(
      `/api/v1/anime/${enc}/episodes?limit=10000`,
      origins,
      5500
    ),
    requestMiruroApi<RawMiruroAnime>(`/api/v1/anime/${enc}`, origins, 3000).catch(() => null),
  ]);

  const dubCount = metaRes?.episode_counts?.dub ?? 0;
  const subCount = metaRes?.episode_counts?.sub ?? metaRes?.episode_counts?.ssub ?? 0;

  return (epRes?.data ?? [])
    .map((ep) => {
      const item = normalizeEpisode(miruroId, ep);
      if (subCount > 0) item.hasSub = ep.episode_number <= subCount;
      if (dubCount > 0) item.hasDub = ep.episode_number <= dubCount;
      return item;
    })
    .sort((a, b) => a.number - b.number);
}

export async function getStreams(
  episodeId: string,
  category: PlayCategory = "all",
  rawSettings?: Record<string, unknown>
): Promise<StreamResult> {
  const parsed = parseEpisodeId(String(episodeId ?? ""));
  if (!parsed) {
    return { sources: [], subtitles: [], skipTimes: [] };
  }

  const settings = readSettings(DEFAULT_SETTINGS, rawSettings);
  const origins = buildOriginPool(settings.domain);
  const enc = encodeURIComponent(parsed.miruroId);

  const [playRes, liveConfig, epRes] = await Promise.all([
    requestMiruroApi<RawMiruroPlayResponse>(
      `/api/v1/anime/${enc}/episodes/${parsed.episodeNumber}/play`,
      origins,
      4500
    ),
    fetchMiruroConfig(origins, 2000).catch(() => null),
    requestMiruroApi<{ data?: RawMiruroEpisode[] }>(
      `/api/v1/anime/${enc}/episodes?limit=10000`,
      origins,
      2500
    ).catch(() => null),
  ]);

  const result = extractMiruroStreams(playRes, liveConfig, category, {
    preferSoftSub: Boolean(settings.preferSoftSub),
    hideVaultSlow: Boolean(settings.hideVaultSlow),
    preferredSubLang: String(settings.preferredSubLang || "en"),
    preferAssSubtitles: Boolean(settings.preferAssSubtitles),
  });

  const epMatch = (epRes?.data ?? []).find((ep) => ep.episode_number === parsed.episodeNumber);
  if (epMatch?.skip_times?.length) {
    const epSkips: SkipTime[] = [];
    for (const st of epMatch.skip_times) {
      const mapped = mapSkipKind(st.kind);
      const item = mapped ? toSkipTime(mapped, st.start_seconds, st.end_seconds) : null;
      if (item) epSkips.push(item);
    }
    result.skipTimes = dedupeSkipTimes([...result.skipTimes, ...epSkips]);
  }

  return result;
}

export function onSettings(): PluginSettingField[] {
  return [
    {
      key: "domain",
      label: "Primary Miruro Origin",
      type: "select",
      default: DEFAULT_SETTINGS.domain,
      options: [
        { label: "miruro.cx (Primary)", value: "https://www.miruro.cx" },
        { label: "miruro.bz (Fallback)", value: "https://www.miruro.bz" },
        { label: "miruro.to (Fallback)", value: "https://www.miruro.to" },
      ],
    },
    {
      key: "preferSoftSub",
      label: "Prefer Soft Subtitles (SSUB)",
      type: "toggle",
      default: DEFAULT_SETTINGS.preferSoftSub,
    },
    {
      key: "preferAssSubtitles",
      label: "Prefer ASS/SSA Over VTT When Deduplicating",
      type: "toggle",
      default: DEFAULT_SETTINGS.preferAssSubtitles,
    },
    {
      key: "hideVaultSlow",
      label: "Hide Slower Vault Mirrors",
      type: "toggle",
      default: DEFAULT_SETTINGS.hideVaultSlow,
    },
    {
      key: "preferredSubLang",
      label: "Preferred Subtitle Language (ISO-639-1)",
      type: "text",
      default: DEFAULT_SETTINGS.preferredSubLang,
    },
  ];
}

export { clearMiruroCache };

const plugin: PluginApiV1 = {
  id,
  version,
  search,
  getEpisodes,
  getStreams,
  onSettings,
};

export default plugin;
