/**
 * Miruru Plugin API v2 Contract
 *
 * Anime-first streaming plugin specification synthesizing progressive stream
 * emission, typed diagnostic telemetry, AniList/MAL/Kitsu identity resolution,
 * discovery catalogs, shared video-host extractors, and Media3/libass fidelity.
 */

export type AudioCategory = "sub" | "dub" | "raw";
export type StreamQueryCategory = AudioCategory | "all";
export type AnimeFormat = "TV" | "MOVIE" | "OVA" | "ONA" | "SPECIAL" | "MUSIC" | "UNKNOWN";
export type AnimeStatus = "RELEASING" | "FINISHED" | "NOT_YET_RELEASED" | "CANCELLED" | "HIATUS" | "UNKNOWN";
export type StreamFormat = "hls" | "mp4" | "dash";
export type SubtitleFormat = "ass" | "ssa" | "vtt" | "srt";
export type SubtitleType = "soft" | "hard" | "dub" | "raw";
export type SkipKind = "intro" | "outro" | "recap" | "mixed_intro" | "mixed_outro";

export interface ExternalIds {
  anilist?: number | null;
  mal?: number | null;
  kitsu?: number | null;
  tmdb?: number | null;
  imdb?: string | null;
}

export interface AnimeTitles {
  romaji?: string | null;
  english?: string | null;
  native?: string | null;
  synonyms?: string[];
}

export interface AnimeSummary {
  /** Provider-scoped stable anime identifier. */
  id: string;
  /** Primary display title. */
  title: string;
  titles?: AnimeTitles;
  poster?: string | null;
  banner?: string | null;
  synopsis?: string | null;
  format?: AnimeFormat;
  status?: AnimeStatus;
  year?: number | null;
  season?: "WINTER" | "SPRING" | "SUMMER" | "FALL" | null;
  episodeCount?: number | null;
  subCount?: number | null;
  dubCount?: number | null;
  /** 0-100 normalized score. */
  score?: number | null;
  genres?: string[];
  externalIds?: ExternalIds;
  /** 0-1000 confidence score populated when matching a query or AnimeIdentity. */
  matchScore?: number;
}

/**
 * Rich anime identity passed from the app's metadata graph (AniList / AniZip)
 * so providers can perform deterministic ID or season/cour/format matching.
 */
export interface AnimeIdentity {
  title: string;
  titles?: AnimeTitles;
  externalIds?: ExternalIds;
  year?: number | null;
  season?: "WINTER" | "SPRING" | "SUMMER" | "FALL" | null;
  format?: AnimeFormat;
  episodeCount?: number | null;
}

export interface InvocationContext {
  settings?: Record<string, unknown>;
  /** Optional host cancellation token ID for cooperative early abort. */
  cancelToken?: string;
}

export interface SearchRequest extends InvocationContext {
  query: string;
  page?: number;
  limit?: number;
  year?: number;
  format?: AnimeFormat;
  externalIds?: ExternalIds;
}

export interface CatalogSection {
  id: string;
  title: string;
  kind: "trending" | "popular" | "recent" | "seasonal" | "top_rated" | "custom";
}

export interface CatalogRequest extends InvocationContext {
  sectionId: string;
  page?: number;
  limit?: number;
}

export interface CatalogPage {
  sectionId: string;
  items: AnimeSummary[];
  page: number;
  hasNextPage: boolean;
}

export interface SkipMarker {
  kind: SkipKind;
  startSeconds: number;
  endSeconds: number;
  source?: string;
}

export interface EpisodeItem {
  /** Provider-scoped opaque episode ID passed to resolveStreams(). */
  id: string;
  /** Supports integer (1, 1122) and decimal specials (12.5, 0). */
  number: number;
  title?: string | null;
  synopsis?: string | null;
  thumbnail?: string | null;
  airDate?: string | null;
  durationSeconds?: number | null;
  isFiller?: boolean;
  isRecap?: boolean;
  hasSub?: boolean;
  hasDub?: boolean;
  hasRaw?: boolean;
  skipMarkers?: SkipMarker[];
}

export interface AudioTrackHint {
  language: string;
  label: string;
  isDefault?: boolean;
}

export interface StreamSource {
  /** Direct playable playlist (.m3u8/.mpd) or media (.mp4) URL. */
  url: string;
  format: StreamFormat;
  /** Normalized resolution display label: "4K", "1080p", "720p", "480p", "360p", "auto". */
  quality: string;
  /** Provider ID that produced this stream. */
  provider: string;
  /** Optional user-facing upstream label (e.g., "sun", "MegaPlay", "VidStreaming"). */
  providerAlias?: string;
  /** Server/mirror name (e.g., "HD-2", "VidStreaming", "ct-mp4"). */
  server: string;
  category: AudioCategory;
  subType: SubtitleType;
  /**
   * Exact HTTP headers required by Media3 for manifest AND media segment fetches.
   * CRITICAL: Never attach a Referer header if the segment CDN rejects Referer!
   * Media3 will forward ONLY these headers to the stream & segment requests.
   */
  headers: Record<string, string>;
  /** Optional multi-audio tracks embedded inside an HLS master playlist. */
  audioTracks?: AudioTrackHint[];
  /**
   * Optional decrypted/rewritten HLS playlist text for hosts whose `.m3u8` is
   * obfuscated on the wire while media segments remain standard HLS.
   * Android Media3 loads this via a custom in-memory DataSource/localhost URI.
   */
  inlinePlaylist?: string;
  /** Optional UNIX epoch (ms) when a signed stream URL expires. */
  expiresAtMs?: number;
  /** Lower score = higher playback priority. */
  rankScore?: number;
  /** Observed extraction latency in milliseconds. */
  latencyMs?: number;
}

export interface SubtitleTrack {
  url: string;
  /** Normalized ISO-639-1 code ("en", "es", "ja", "ar", ... or "und"). */
  language: string;
  label: string;
  format: SubtitleFormat;
  isDefault?: boolean;
  /** True for Signs & Songs / forced tracks. */
  isForced?: boolean;
  provider?: string;
  /** Exact HTTP headers required by Media3 / ass-media to fetch this track. */
  headers: Record<string, string>;
  /** Optional external font URLs needed by libass for styled .ass subtitles. */
  fontUrls?: string[];
}

/**
 * Typed diagnostic taxonomy ensuring zero silent failures across the ecosystem.
 */
export type DiagnosticCode =
  | "OK"
  | "CLOUDFLARE_CHALLENGE"
  | "ANTI_BOT_TOKEN_REQUIRED"
  | "GEO_BLOCKED"
  | "RATE_LIMITED"
  | "UPSTREAM_DOWN"
  | "UPSTREAM_SEGMENT_BLOCKED"
  | "KEY_EXPIRED"
  | "NO_MATCH"
  | "NO_EPISODES"
  | "NO_SERVERS"
  | "EXTRACTOR_UNSUPPORTED"
  | "EXTRACTOR_BROKEN"
  | "TIMEOUT"
  | "FORBIDDEN_HEADERS"
  | "MALFORMED_PLAYLIST"
  | "WEBVIEW_REQUIRED"
  | "CANCELLED"
  | "INTERNAL_ERROR";

export type DiagnosticSeverity = "info" | "warn" | "error";

export interface DiagnosticEvent {
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  stage: "search" | "resolve" | "episodes" | "servers" | "extract" | "playlist" | "webview";
  message: string;
  server?: string;
  extractor?: string;
  url?: string;
  httpStatus?: number;
  elapsedMs?: number;
  retryable: boolean;
  /** Actionable developer/app hint (e.g., "Requires residential IP or HostBridgeV2.webview"). */
  hint?: string;
}

export type StreamEvent =
  | { type: "source"; source: StreamSource }
  | { type: "subtitle"; subtitle: SubtitleTrack }
  | { type: "skip"; marker: SkipMarker }
  | { type: "diagnostic"; diagnostic: DiagnosticEvent };

/**
 * Progressive resolution callback inspired by CloudStream & Stremio streaming.
 * Android invokes `resolveStreams` with a `StreamSink` so the player can begin
 * buffering the first playable stream in <500ms while slower mirrors finish.
 */
export interface StreamSink {
  emit(event: StreamEvent): void;
}

export interface StreamRequest extends InvocationContext {
  episodeId: string;
  category: StreamQueryCategory;
  /** Optional anime identity metadata to assist AniSkip/FlixCloud/multi-ID hosts. */
  identity?: AnimeIdentity;
  episodeNumber?: number;
  /** Optional progressive sink called immediately as each source/subtitle/diagnostic resolves. */
  sink?: StreamSink;
}

export interface StreamResolutionResult {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipMarkers: SkipMarker[];
  diagnostics: DiagnosticEvent[];
  /** True when at least one source resolved even though other servers failed. */
  partial: boolean;
  elapsedMs: number;
}

export interface PluginSettingOption {
  label: string;
  value: string;
}

export interface PluginSettingField {
  key: string;
  label: string;
  type: "select" | "toggle" | "text" | "number";
  default: string | boolean | number;
  group?: "general" | "network" | "playback" | "subtitles" | "advanced";
  description?: string;
  options?: PluginSettingOption[];
  min?: number;
  max?: number;
}

export interface PluginCapabilitiesV2 {
  supportsCatalog: boolean;
  supportsSearch: boolean;
  supportsIdentityResolve: boolean;
  supportsEpisodes: boolean;
  supportsStreams: boolean;
  supportsProgressiveStreams: boolean;
  supportsSubtitles: boolean;
  supportsAssSubtitles: boolean;
  supportsSkipMarkers: boolean;
  requiresWebView: boolean;
}

export interface PluginV2 {
  readonly apiVersion: 2;
  readonly id: string;
  readonly name: string;
  readonly version: string;

  /** Declares dynamic user-configurable settings shown in the Android UI. */
  getSettingsSchema(): PluginSettingField[];

  /** Optional discovery catalog sections (Trending, Recent, Popular). */
  getCatalogSections?(): CatalogSection[];
  getCatalog?(req: CatalogRequest): Promise<CatalogPage>;

  /** Searches provider catalog and returns ranked AnimeSummary results. */
  search(req: SearchRequest): Promise<AnimeSummary[]>;

  /**
   * Resolves a canonical AnimeIdentity (from AniList/MAL) directly to the best
   * matching provider anime entry, handling seasons, cours, OVAs, and movies.
   */
  resolveAnime?(identity: AnimeIdentity, ctx?: InvocationContext): Promise<AnimeSummary | null>;

  /** Fetches the complete ordered episode list for a provider anime ID. */
  getEpisodes(animeId: string, ctx?: InvocationContext): Promise<EpisodeItem[]>;

  /**
   * Resolves playable streams, subtitles, skip markers, and structured diagnostics.
   * Providers SHOULD emit items to `req.sink` as soon as each server resolves
   * AND return the complete deduplicated, ranked `StreamResolutionResult`.
   */
  resolveStreams(req: StreamRequest): Promise<StreamResolutionResult>;
}
