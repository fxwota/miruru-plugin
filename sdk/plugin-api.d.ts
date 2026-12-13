/**
 * Miruru OTA Plugin SDK v1
 *
 * Pure TypeScript contract shared between the Android QuickJS host (`HostBridgeV1`),
 * local Node simulator (`scripts/host-mock.mjs`), and OTA provider bundles (`PluginApiV1`).
 *
 * Plugins MUST NOT import Node built-ins or rely on `fetch` / `Buffer` / `process`.
 * All network, crypto, compression, and HTML selector operations MUST go through `HostBridgeV1`.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "HEAD";

export interface HostFetchOptions {
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HostTextResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface HostBytesResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

export interface HtmlElementInfo {
  text: string;
  html: string;
  attrs: Record<string, string>;
}

export type AesMode = "AES-CBC" | "AES-GCM";
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Host capabilities exposed to QuickJS plugins via `globalThis.MiruruHost`.
 * CPU-only operations may return either a direct value or a Promise depending
 * on host binding mode; plugins should `await` or handle both transparently.
 */
export interface HostBridgeV1 {
  fetchBytesBase64(url: string, options?: HostFetchOptions): Promise<HostBytesResponse>;
  fetchText(url: string, options?: HostFetchOptions): Promise<HostTextResponse>;
  xorAndGunzipToUtf8(bytesBase64: string, keyUtf8: string): string | Promise<string>;
  gunzipBase64ToUtf8(bytesBase64: string): string | Promise<string>;
  aesDecryptBase64(
    cipherBase64: string,
    keyBase64: string,
    ivBase64?: string,
    mode?: AesMode
  ): string | Promise<string>;
  base64DecodeToUtf8(base64: string): string | Promise<string>;
  base64EncodeUtf8(utf8: string): string | Promise<string>;
  htmlSelect(html: string, cssSelector: string): HtmlElementInfo[] | Promise<HtmlElementInfo[]>;
  log(level: LogLevel, message: string, data?: unknown): void;
}

export type PlayCategory = "sub" | "dub" | "raw" | "all";
export type StreamFormat = "hls" | "mp4" | "dash";
export type SubtitleFormat = "vtt" | "ass" | "ssa" | "srt";
export type SkipKind = "intro" | "outro" | "recap";

export interface SearchContext {
  query: string;
  page?: number;
  limit?: number;
  season?: string;
  year?: number;
  anilistId?: number;
  malId?: number;
  settings?: Record<string, unknown>;
}

export interface AnimeSummary {
  id: string;
  title: string;
  titles?: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  };
  poster?: string | null;
  banner?: string | null;
  synopsis?: string | null;
  format?: string | null;
  status?: string | null;
  year?: number | null;
  episodeCount?: number | null;
  score?: number | null;
  genres?: string[];
  externalIds?: {
    anilist?: number | null;
    mal?: number | null;
    kitsu?: number | null;
  };
}

export interface SkipTime {
  kind: SkipKind;
  startSeconds: number;
  endSeconds: number;
}

export interface EpisodeItem {
  id: string;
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
  skipTimes?: SkipTime[];
}

export interface StreamSource {
  url: string;
  format: StreamFormat;
  quality: string;
  provider: string;
  providerAlias?: string;
  server: string;
  category: Exclude<PlayCategory, "all">;
  subType?: "soft" | "hard" | "dub" | "raw";
  headers?: Record<string, string>;
  rankScore?: number;
}

export interface SubtitleTrack {
  url: string;
  language: string;
  label: string;
  format: SubtitleFormat;
  isDefault?: boolean;
  provider?: string;
  headers?: Record<string, string>;
}

export interface StreamResult {
  sources: StreamSource[];
  subtitles: SubtitleTrack[];
  skipTimes: SkipTime[];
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
  description?: string;
  options?: PluginSettingOption[];
}

export interface PluginApiV1 {
  readonly id: string;
  readonly version: string;
  search(ctx: SearchContext): Promise<AnimeSummary[]>;
  getEpisodes(animeId: string, settings?: Record<string, unknown>): Promise<EpisodeItem[]>;
  getStreams(
    episodeId: string,
    category: PlayCategory,
    settings?: Record<string, unknown>
  ): Promise<StreamResult>;
  onSettings(): PluginSettingField[];
}

export interface PluginCapabilities {
  supportsSearch: boolean;
  supportsEpisodes: boolean;
  supportsStreams: boolean;
  supportsSubtitles: boolean;
  supportsSkipTimes: boolean;
}

export interface PluginMeta {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  transport: "http2" | "https";
  priority: number;
  enabled: boolean;
  hasSettings: boolean;
  supportedCategories: Array<Exclude<PlayCategory, "all">>;
  contentLanguage: string[];
  capabilities: PluginCapabilities;
}

export interface RootManifestV1 {
  schemaVersion: 1;
  minHostApi: 1;
  metadataConfig: {
    primaryMetadataSource: string;
    anilistGraphqlUrl: string;
    anizipBaseUrl: string;
    aniskipBaseUrl: string;
  };
  plugins: Array<
    PluginMeta & {
      sha256: string;
      sizeBytes: number;
      bundlePath: string;
      url: string;
      mirrors: string[];
    }
  >;
}

declare global {
  // eslint-disable-next-line no-var
  var MiruruHost: HostBridgeV1 | undefined;
}
