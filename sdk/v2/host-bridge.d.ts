/**
 * Miruru HostBridge v2 Contract
 *
 * Exposed to sandboxed ES2022/ES2023 QuickJS plugins via `globalThis.MiruruHost`.
 * Designed to be implemented natively in Kotlin (OkHttp/Cronet, javax.crypto,
 * java.util.zip, Jsoup, LruCache/SQLite, headless Android WebView) on Android
 * and mirrored faithfully by `scripts/host-runtime.mjs` + `scripts/quickjs-sandbox.mjs`.
 *
 * HARD SANDBOX INVARIANT:
 * Plugins MUST NOT assume Node.js or browser globals (`fetch`, `URL`, `URLSearchParams`,
 * `Buffer`, `process`, `atob`, `btoa`, `TextEncoder`, `crypto`, `WebAssembly`).
 * Every I/O, crypto, decompression, HTML parsing, caching, and anti-bot operation
 * MUST flow through `HostBridgeV2`.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
export type HttpTransportHint = "auto" | "http1" | "http2";

export interface HostHttpRequest {
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  /** Hard per-request timeout in milliseconds (host clamps to [500, 30000]). */
  timeoutMs?: number;
  /** Whether to automatically follow 3xx redirects. Defaults to true. */
  followRedirects?: boolean;
  /** Optional transport hint (e.g., "http2" for origins requiring ALPN h2). */
  transport?: HttpTransportHint;
  /** Optional response body encoding: "utf8" (default) or "base64" for binary payloads. */
  responseType?: "utf8" | "base64";
  /** Optional cancellation token ID bound by the host invocation context. */
  cancelToken?: string;
}

export interface HostHttpResponse {
  ok: boolean;
  status: number;
  /** Final URL after redirects (or requested URL if redirects disabled). */
  url: string;
  /** Lower-cased response headers. Multiple Set-Cookie values joined with `\n`. */
  headers: Record<string, string>;
  /** UTF-8 body when responseType === "utf8", otherwise empty string. */
  body: string;
  /** Standard Base64 body when responseType === "base64", otherwise empty string. */
  bodyBase64: string;
  /** Wall-clock roundtrip duration in milliseconds. */
  elapsedMs: number;
}

export type AesMode = "AES-CBC" | "AES-GCM" | "AES-CTR";
export type HashAlgorithm = "SHA-256" | "SHA-1" | "MD5";
export type DigestEncoding = "hex" | "base64" | "base64url";

export interface HostCryptoBridge {
  /** Decrypts Base64 ciphertext using Base64 key and IV, returning UTF-8 plaintext. */
  aesDecryptUtf8(
    cipherBase64: string,
    keyBase64: string,
    ivBase64: string,
    mode?: AesMode
  ): Promise<string> | string;

  /** Decrypts Base64 ciphertext returning Base64 raw bytes (for non-UTF-8 payloads). */
  aesDecryptBase64(
    cipherBase64: string,
    keyBase64: string,
    ivBase64: string,
    mode?: AesMode
  ): Promise<string> | string;

  /** Computes a cryptographic hash over UTF-8 input. */
  hashUtf8(
    algorithm: HashAlgorithm,
    inputUtf8: string,
    encoding?: DigestEncoding
  ): Promise<string> | string;

  /** Computes a cryptographic hash over raw bytes encoded as Base64. */
  hashBase64(
    algorithm: HashAlgorithm,
    inputBase64: string,
    encoding?: DigestEncoding
  ): Promise<string> | string;

  /** Computes HMAC-SHA256 over UTF-8 message using UTF-8 secret key. */
  hmacSha256(
    secretUtf8: string,
    messageUtf8: string,
    encoding?: DigestEncoding
  ): Promise<string> | string;

  /** Derives key material via PBKDF2-HMAC-SHA256. Inputs & output are Base64. */
  pbkdf2Sha256Base64(
    passwordBase64: string,
    saltBase64: string,
    iterations: number,
    keyLengthBytes: number
  ): Promise<string> | string;

  /** UTF-8 <-> Base64 helpers backed by native codecs. */
  base64EncodeUtf8(utf8: string): string;
  base64DecodeToUtf8(base64: string): string;
}

export interface HostCompressionBridge {
  gunzipBase64ToUtf8(bytesBase64: string): Promise<string> | string;
  /** XORs raw bytes against repeating UTF-8 key, then gunzips to UTF-8. */
  xorAndGunzipToUtf8(bytesBase64: string, keyUtf8: string): Promise<string> | string;
}

export interface HtmlElementNode {
  tag: string;
  text: string;
  html: string;
  attrs: Record<string, string>;
}

export interface HostHtmlBridge {
  select(html: string, cssSelector: string): HtmlElementNode[];
  selectOne(html: string, cssSelector: string): HtmlElementNode | null;
}

export interface HostCacheBridge {
  /** Reads a UTF-8 value scoped to the calling plugin, or null if absent/expired. */
  get(key: string): Promise<string | null> | string | null;
  /** Stores a UTF-8 value with a positive TTL in milliseconds. */
  set(key: string, value: string, ttlMs: number): Promise<void> | void;
  /** Evicts a key from the plugin's cache namespace. */
  delete(key: string): Promise<void> | void;
}

export interface WebViewChallengeOptions {
  /** Maximum time to wait for Cloudflare / anti-bot clearance in ms. */
  timeoutMs?: number;
  /** Optional User-Agent override to match subsequent OkHttp calls. */
  userAgent?: string;
  /** Optional cookie name that signals clearance (e.g., "cf_clearance"). */
  waitForCookie?: string;
  /** Optional CSS selector that signals the page rendered past the challenge. */
  waitForSelector?: string;
}

export interface WebViewChallengeResult {
  ok: boolean;
  status: number;
  url: string;
  userAgent: string;
  /** Cookies in `"name=value; name2=value2"` format ready for Cookie header. */
  cookieHeader: string;
  /** Individual cookie key-value pairs for inspection. */
  cookies: Record<string, string>;
  /** Final rendered HTML snippet (optional; may be omitted if only cookies needed). */
  html?: string;
  error?: string;
}

export interface HostWebViewBridge {
  /** True when the host environment has an interactive/headless WebView solver. */
  readonly available: boolean;
  /**
   * Loads `url` inside an isolated Android WebView to solve JS/Cloudflare/Turnstile
   * challenges and returns the resulting clearance cookies + User-Agent.
   */
  solveChallenge(
    url: string,
    options?: WebViewChallengeOptions
  ): Promise<WebViewChallengeResult>;
}

export type HostLogLevel = "debug" | "info" | "warn" | "error";

export interface HostCapabilities {
  readonly apiVersion: 2;
  readonly platform: "android-quickjs" | "node-quickjs" | "node-host";
  readonly supportsHttp2: boolean;
  readonly supportsWebView: boolean;
  readonly supportsInlinePlaylist: boolean;
}

export interface HostBridgeV2 {
  readonly apiVersion: 2;
  readonly capabilities: HostCapabilities;
  http: {
    request(url: string, options?: HostHttpRequest): Promise<HostHttpResponse>;
  };
  crypto: HostCryptoBridge;
  compress: HostCompressionBridge;
  html: HostHtmlBridge;
  cache: HostCacheBridge;
  webview?: HostWebViewBridge;
  isCancelled?(cancelToken?: string): boolean;
  log(level: HostLogLevel, message: string, data?: Record<string, unknown>): void;
}

declare global {
  // eslint-disable-next-line no-var
  var MiruruHost: HostBridgeV2 | undefined;
}
