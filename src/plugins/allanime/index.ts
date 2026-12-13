import type {
  AnimeSummary,
  EpisodeItem,
  PlayCategory,
  PluginApiV1,
  PluginSettingField,
  SearchContext,
  StreamFormat,
  StreamResult,
  StreamSource,
} from "../../../sdk/plugin-api";
import {
  parseHlsMasterPlaylist,
  streamSorter,
  titleMatcher,
} from "../../shared/extractors";
import { BROWSER_USER_AGENT, getHost, readSettings } from "../../shared/host";
import { normalizeQuality } from "../../shared/streams";
import { createSubtitleCollector, type SubtitleCollector } from "../../shared/subtitles";

const DEFAULT_SETTINGS = {
  apiUrl: "https://api.allanime.day/api",
  clockBaseUrl: "https://allanime.day",
  referer: "https://allmanga.to",
  allowAdult: false,
  preferHighQuality: true,
  parseHlsVariants: true,
  preferredSubLang: "en",
};

export const id = "allanime";
export const version = "1.1.0";

const SEARCH_GQL = `query ($search: SearchInput, $limit: Int, $page: Int, $translationType: VaildTranslationTypeEnumType, $countryOrigin: VaildCountryOriginEnumType) {
  shows(search: $search, limit: $limit, page: $page, translationType: $translationType, countryOrigin: $countryOrigin) {
    edges {
      _id
      name
      englishName
      nativeName
      thumbnail
      score
      type
      status
      season
      episodeCount
      availableEpisodes
      availableEpisodesDetail
    }
  }
}`;

const SHOW_GQL = `query ($id: String!) {
  show(_id: $id) {
    _id
    name
    englishName
    nativeName
    type
    status
    availableEpisodes
    availableEpisodesDetail
    episodeCount
  }
}`;

const EPISODE_INFOS_GQL = `query ($showId: String!, $episodeNumStart: Float!, $episodeNumEnd: Float!) {
  episodeInfos(showId: $showId, episodeNumStart: $episodeNumStart, episodeNumEnd: $episodeNumEnd) {
    episodeIdNum
    notes
    thumbnails
    vidInforssub { vidDuration }
    vidInforsdub { vidDuration }
    uploadDates
  }
}`;

const EPISODE_STREAMS_GQL = `query ($showId: String!, $translationType: VaildTranslationTypeEnumType!, $episodeString: String!) {
  episode(showId: $showId, translationType: $translationType, episodeString: $episodeString) {
    episodeString
    sourceUrls
  }
}`;

interface RawAllAnimeShow {
  _id: string;
  name?: string | null;
  englishName?: string | null;
  nativeName?: string | null;
  thumbnail?: string | null;
  score?: number | null;
  type?: string | null;
  status?: string | null;
  season?: { quarter?: string; year?: number } | null;
  episodeCount?: string | number | null;
  availableEpisodes?: { sub?: number; dub?: number; raw?: number } | null;
  availableEpisodesDetail?: { sub?: string[]; dub?: string[]; raw?: string[] } | null;
}

interface RawAllAnimeEpisodeInfo {
  episodeIdNum?: number;
  notes?: string | null;
  thumbnails?: string[];
  vidInforssub?: { vidDuration?: number } | null;
  vidInforsdub?: { vidDuration?: number } | null;
  uploadDates?: { sub?: string; dub?: string } | null;
}

interface RawAllAnimeSourceUrl {
  sourceUrl?: string;
  sourceName?: string;
  priority?: number;
  type?: string;
}

interface RawClockLink {
  link?: string;
  hls?: boolean;
  mp4?: boolean;
  resolutionStr?: string;
  headers?: Record<string, string>;
}

interface RawClockResponse {
  links?: RawClockLink[];
  subtitles?: Array<{
    url?: string;
    src?: string;
    lang?: string;
    label?: string;
    format?: string;
    default?: boolean;
  }>;
}

async function queryGraphQL<T>(
  apiUrl: string,
  referer: string,
  query: string,
  variables: Record<string, unknown>,
  timeoutMs = 5500
): Promise<T> {
  const host = getHost();
  const res = await host.fetchText(apiUrl, {
    method: "POST",
    timeoutMs,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Referer: referer,
      Origin: referer,
      "User-Agent": BROWSER_USER_AGENT,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`AllAnime HTTP ${res.status}`);
  }

  const parsed = JSON.parse(res.body) as { data?: T; errors?: Array<{ message?: string }> };
  if (parsed.errors?.length && !parsed.data) {
    throw new Error(`AllAnime GraphQL error: ${parsed.errors[0]?.message ?? "unknown"}`);
  }
  if (!parsed.data) {
    throw new Error("AllAnime response missing data payload");
  }
  return parsed.data;
}

/**
 * Decodes AllAnime `--` hex-XOR-56 obfuscated source URLs into clear paths/URLs.
 */
export function decodeAllAnimeSourceUrl(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.startsWith("--")) return trimmed;

  const hex = trimmed.slice(2);
  let out = "";
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const byte = Number.parseInt(hex.slice(i, i + 2), 16);
    if (Number.isNaN(byte)) continue;
    out += String.fromCharCode(byte ^ 56);
  }
  return out.replace("/clock", "/clock.json");
}

function normalizeThumbnail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://wp.youtube-anime.com/${trimmed.replace(/^\/+/, "")}`;
}

function parseEpisodeId(episodeId: string): { showId: string; episodeString: string } | null {
  const idx = episodeId.lastIndexOf("::");
  if (idx === -1) return null;
  const showId = episodeId.slice(0, idx).trim();
  const episodeString = episodeId.slice(idx + 2).trim();
  if (!showId || !episodeString) return null;
  return { showId, episodeString };
}

function isDirectMediaUrl(url: string): boolean {
  const clean = url.split("?")[0]?.toLowerCase() ?? "";
  return clean.endsWith(".m3u8") || clean.endsWith(".mp4") || clean.endsWith(".mpd");
}

function detectFormat(url: string, link?: RawClockLink): StreamFormat | null {
  if (link?.hls || url.toLowerCase().includes(".m3u8")) return "hls";
  if (link?.mp4 || url.toLowerCase().includes(".mp4")) return "mp4";
  if (url.toLowerCase().includes(".mpd")) return "dash";
  return null;
}

function qualityScore(quality: string): number {
  if (quality === "4K") return 2160;
  const m = quality.match(/^(\d{3,4})p$/i);
  if (m?.[1]) return Number(m[1]);
  return 0;
}

function computeRankScore(
  format: StreamFormat,
  quality: string,
  translationType: "sub" | "dub" | "raw",
  preferHighQuality: boolean
): number {
  const fmtBase = format === "hls" ? 0 : format === "mp4" ? 120 : 250;
  const trackBias = translationType === "dub" ? 10 : translationType === "raw" ? 30 : 0;
  const qVal = qualityScore(quality);
  const qBias = preferHighQuality ? -Math.round(qVal / 10) : Math.round(qVal / 10);
  return fmtBase + trackBias + qBias;
}

async function expandHlsVariants(
  baseSource: StreamSource,
  translationType: "sub" | "dub" | "raw",
  preferHighQuality: boolean
): Promise<StreamSource[]> {
  if (baseSource.format !== "hls") return [baseSource];
  const host = getHost();
  try {
    const res = await host.fetchText(baseSource.url, {
      method: "GET",
      timeoutMs: 2500,
      headers: baseSource.headers,
    });
    if (!res.ok) return [baseSource];
    const variants = parseHlsMasterPlaylist(res.body, baseSource.url);
    if (variants.length === 0) return [baseSource];

    return variants.map((variant) => ({
      ...baseSource,
      url: variant.url,
      quality: variant.quality,
      rankScore: computeRankScore("hls", variant.quality, translationType, preferHighQuality),
    }));
  } catch {
    return [baseSource];
  }
}

async function resolveSourceEntry(
  entry: RawAllAnimeSourceUrl,
  translationType: "sub" | "dub" | "raw",
  settings: typeof DEFAULT_SETTINGS,
  subCollector: SubtitleCollector
): Promise<StreamSource[]> {
  const host = getHost();
  const decoded = decodeAllAnimeSourceUrl(entry.sourceUrl ?? "");
  if (!decoded) return [];

  const serverName = entry.sourceName?.trim() || "AllAnime";
  const baseHeaders: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Referer: settings.referer,
  };

  if (decoded.startsWith("/") || decoded.includes("clock.json")) {
    const clockUrl = decoded.startsWith("/")
      ? `${settings.clockBaseUrl.replace(/\/+$/, "")}${decoded}`
      : decoded;

    const clockRes = await host.fetchText(clockUrl, {
      method: "GET",
      timeoutMs: 3500,
      headers: baseHeaders,
    });
    if (!clockRes.ok) return [];

    const clockJson = JSON.parse(clockRes.body) as RawClockResponse;
    for (const sub of clockJson.subtitles ?? []) {
      const subUrl = sub.url ?? sub.src;
      if (!subUrl) continue;
      subCollector.add({
        url: subUrl,
        language: sub.lang,
        label: sub.label,
        format: sub.format,
        isDefault: sub.default,
        provider: serverName,
        audio: translationType,
        headers: baseHeaders,
      });
    }

    const rawSources: StreamSource[] = [];
    for (const link of clockJson.links ?? []) {
      const url = link.link?.trim();
      if (!url) continue;
      const format = detectFormat(url, link);
      if (!format) continue;

      const quality = normalizeQuality(link.resolutionStr, null);
      rawSources.push({
        url,
        format,
        quality,
        provider: id,
        providerAlias: "AllAnime",
        server: serverName,
        category: translationType,
        subType: translationType === "dub" ? "dub" : translationType === "raw" ? "raw" : "soft",
        headers: {
          ...baseHeaders,
          ...(link.headers ?? {}),
        },
        rankScore: computeRankScore(
          format,
          quality,
          translationType,
          Boolean(settings.preferHighQuality)
        ),
      });
    }

    if (!settings.parseHlsVariants) return rawSources;
    const expanded = await Promise.all(
      rawSources.map((src) =>
        src.format === "hls" && src.quality === "auto"
          ? expandHlsVariants(src, translationType, Boolean(settings.preferHighQuality))
          : Promise.resolve([src])
      )
    );
    return expanded.flat();
  }

  if (/^https?:\/\//i.test(decoded) && isDirectMediaUrl(decoded)) {
    const format = detectFormat(decoded);
    if (!format) return [];
    const baseSource: StreamSource = {
      url: decoded,
      format,
      quality: "auto",
      provider: id,
      providerAlias: "AllAnime",
      server: serverName,
      category: translationType,
      subType: translationType === "dub" ? "dub" : translationType === "raw" ? "raw" : "soft",
      headers: baseHeaders,
      rankScore: computeRankScore(
        format,
        "auto",
        translationType,
        Boolean(settings.preferHighQuality)
      ),
    };
    if (settings.parseHlsVariants && format === "hls") {
      return expandHlsVariants(baseSource, translationType, Boolean(settings.preferHighQuality));
    }
    return [baseSource];
  }

  return [];
}

export async function search(ctx: SearchContext): Promise<AnimeSummary[]> {
  const query = String(ctx?.query ?? "").trim();
  if (!query) return [];

  const settings = readSettings(DEFAULT_SETTINGS, ctx.settings);
  const data = await queryGraphQL<{ shows?: { edges?: RawAllAnimeShow[] } }>(
    settings.apiUrl,
    settings.referer,
    SEARCH_GQL,
    {
      search: {
        query,
        allowAdult: Boolean(settings.allowAdult),
        allowUnknown: false,
      },
      limit: Math.min(40, Math.max(1, ctx.limit ?? 20)),
      page: Math.max(1, ctx.page ?? 1),
      translationType: "sub",
      countryOrigin: "ALL",
    }
  );

  const edges = data.shows?.edges ?? [];
  const ranked = edges.map((show, idx) => ({
    show,
    idx,
    matchScore: titleMatcher(
      query,
      {
        english: show.englishName,
        romaji: show.name,
        native: show.nativeName,
        year: show.season?.year ?? null,
        popularity: show.score ? show.score * 1000 : 0,
      },
      { targetYear: ctx.year ?? null }
    ),
  }));

  ranked.sort((a, b) => b.matchScore - a.matchScore || a.idx - b.idx);

  return ranked.map(({ show }): AnimeSummary => {
    const epCountNum =
      typeof show.episodeCount === "number"
        ? show.episodeCount
        : typeof show.episodeCount === "string" && /^\d+$/.test(show.episodeCount)
          ? Number(show.episodeCount)
          : show.availableEpisodes?.sub ?? show.availableEpisodesDetail?.sub?.length ?? null;

    return {
      id: show._id,
      title: show.englishName?.trim() || show.name?.trim() || show.nativeName?.trim() || "Unknown",
      titles: {
        english: show.englishName ?? null,
        romaji: show.name ?? null,
        native: show.nativeName ?? null,
      },
      poster: normalizeThumbnail(show.thumbnail),
      format: show.type ?? null,
      status: show.status ?? null,
      year: show.season?.year ?? null,
      episodeCount: typeof epCountNum === "number" ? epCountNum : null,
      score: typeof show.score === "number" ? Math.round(show.score * 10) : null,
    };
  });
}

export async function getEpisodes(
  animeId: string,
  rawSettings?: Record<string, unknown>
): Promise<EpisodeItem[]> {
  const showId = String(animeId ?? "").trim();
  if (!showId) return [];

  const settings = readSettings(DEFAULT_SETTINGS, rawSettings);
  const showData = await queryGraphQL<{ show?: RawAllAnimeShow | null }>(
    settings.apiUrl,
    settings.referer,
    SHOW_GQL,
    { id: showId }
  );

  const show = showData.show;
  if (!show) return [];

  const detail = show.availableEpisodesDetail;
  const subSet = new Set(detail?.sub ?? []);
  const dubSet = new Set(detail?.dub ?? []);
  const rawSet = new Set(detail?.raw ?? []);
  let allEpStrings = Array.from(new Set([...subSet, ...dubSet, ...rawSet]));

  // Movie / special single-entry fallback when AllAnime stores only episode "0" or empty detail
  const isMovie = String(show.type ?? "").trim().toLowerCase() === "movie";
  if (allEpStrings.length === 0 && isMovie) {
    allEpStrings = ["1"];
    if ((show.availableEpisodes?.sub ?? 0) > 0) subSet.add("1");
    if ((show.availableEpisodes?.dub ?? 0) > 0) dubSet.add("1");
  }
  if (allEpStrings.length === 0) return [];

  const numericEps = allEpStrings
    .map((s) => ({ raw: s, num: Number(s) }))
    .filter((x) => Number.isFinite(x.num))
    .sort((a, b) => a.num - b.num);

  if (numericEps.length === 0) return [];

  const minEp = numericEps[0]?.num ?? 1;
  const maxEp = numericEps[numericEps.length - 1]?.num ?? minEp;

  const infoMap = new Map<number, RawAllAnimeEpisodeInfo>();
  try {
    const infoData = await queryGraphQL<{ episodeInfos?: RawAllAnimeEpisodeInfo[] }>(
      settings.apiUrl,
      settings.referer,
      EPISODE_INFOS_GQL,
      {
        showId,
        episodeNumStart: minEp,
        episodeNumEnd: Math.min(maxEp, minEp + 100),
      },
      3500
    );
    for (const info of infoData.episodeInfos ?? []) {
      if (typeof info.episodeIdNum === "number") {
        infoMap.set(info.episodeIdNum, info);
      }
    }
  } catch {
    // Episode metadata enrichment is optional
  }

  return numericEps.map(({ raw, num }) => {
    const info = infoMap.get(num);
    const duration = info?.vidInforssub?.vidDuration ?? info?.vidInforsdub?.vidDuration ?? null;
    return {
      id: `${showId}::${raw}`,
      number: num,
      title: info?.notes ?? (isMovie ? show.englishName ?? show.name ?? "Movie" : null),
      thumbnail: normalizeThumbnail(info?.thumbnails?.[0]),
      airDate: info?.uploadDates?.sub ?? info?.uploadDates?.dub ?? null,
      durationSeconds: typeof duration === "number" ? Math.round(duration) : null,
      hasSub: subSet.has(raw),
      hasDub: dubSet.has(raw),
    };
  });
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
  const host = getHost();
  const categories: Array<"sub" | "dub" | "raw"> =
    category === "all" ? ["sub", "dub"] : [category];

  const subCollector = createSubtitleCollector(String(settings.preferredSubLang || "en"));

  // Query SUB and DUB episode GraphQL payloads concurrently
  const categoryResults = await Promise.allSettled(
    categories.map(async (translationType) => {
      const epData = await queryGraphQL<{
        episode?: { sourceUrls?: RawAllAnimeSourceUrl[] } | null;
      }>(
        settings.apiUrl,
        settings.referer,
        EPISODE_STREAMS_GQL,
        {
          showId: parsed.showId,
          translationType,
          episodeString: parsed.episodeString,
        },
        4500
      );
      return {
        translationType,
        sourceUrls: epData.episode?.sourceUrls ?? [],
      };
    })
  );

  const resolveTasks: Array<Promise<StreamSource[]>> = [];
  for (const res of categoryResults) {
    if (res.status !== "fulfilled") {
      host.log("warn", "[allanime] episode query failed", {
        error: res.reason instanceof Error ? res.reason.message : String(res.reason),
      });
      continue;
    }
    for (const entry of res.value.sourceUrls) {
      resolveTasks.push(
        resolveSourceEntry(entry, res.value.translationType, settings, subCollector)
      );
    }
  }

  // Parallelize clock.json & HLS variant resolution with fault isolation
  const settledSources = await Promise.allSettled(resolveTasks);
  const allSources: StreamSource[] = [];
  for (const res of settledSources) {
    if (res.status === "fulfilled") {
      allSources.push(...res.value);
    }
  }

  return {
    sources: streamSorter(allSources, { preferHighQuality: Boolean(settings.preferHighQuality) }),
    subtitles: subCollector.finalize(),
    skipTimes: [],
  };
}

export function onSettings(): PluginSettingField[] {
  return [
    {
      key: "apiUrl",
      label: "AllAnime GraphQL Endpoint",
      type: "text",
      default: DEFAULT_SETTINGS.apiUrl,
    },
    {
      key: "allowAdult",
      label: "Include Adult Titles in Search",
      type: "toggle",
      default: DEFAULT_SETTINGS.allowAdult,
    },
    {
      key: "preferHighQuality",
      label: "Prefer Highest Available Resolution",
      type: "toggle",
      default: DEFAULT_SETTINGS.preferHighQuality,
    },
    {
      key: "parseHlsVariants",
      label: "Expand HLS Master Playlist Variants",
      type: "toggle",
      default: DEFAULT_SETTINGS.parseHlsVariants,
    },
    {
      key: "preferredSubLang",
      label: "Preferred Subtitle Language (ISO-639-1)",
      type: "text",
      default: DEFAULT_SETTINGS.preferredSubLang,
    },
  ];
}

const plugin: PluginApiV1 = {
  id,
  version,
  search,
  getEpisodes,
  getStreams,
  onSettings,
};

export default plugin;
