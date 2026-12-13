# HostBridgeV2 Specification (Android / Kotlin Implementation Guide)

This document defines the exact native runtime contract (`HostBridgeV2`) that the **Miruru Android app** (`quickjs-kt` + OkHttp/Cronet + Media3 + `ass-media`) implements and exposes to plugins on `globalThis.MiruruHost`.

TypeScript source of truth: [`sdk/v2/host-bridge.d.ts`](../sdk/v2/host-bridge.d.ts).

---

## 1. QuickJS Runtime Isolation Requirements

1. **Engine Target:** ES2022 / ES2023 module mode (`quickjs-kt`).
2. **One Runtime / Context per Plugin (or isolated module scope):** Plugins MUST NOT mutate shared global state across providers.
3. **Zero Implicit Web/Node Globals:** Plugins do not rely on `fetch`, `URL`, `Buffer`, `TextEncoder`, `atob`, `btoa`, or `WebAssembly`. Only standard ECMAScript 2022 built-ins plus `globalThis.MiruruHost` are required.
4. **Cooperative Cancellation:** When the user backs out of an episode or switches servers, Android marks the invocation's `cancelToken` as cancelled. Plugins check `MiruruHost.isCancelled(cancelToken)` before expensive steps, and `MiruruHost.http.request()` aborts in-flight OkHttp calls matching that `cancelToken`.

---

## 2. Kotlin Interface Contract

```kotlin
interface HostBridgeV2 {
    val apiVersion: Int // MUST be 2
    val capabilities: HostCapabilities

    // 1. HTTP/2 + HTTP/1.1 Transport (OkHttp / Cronet)
    suspend fun httpRequest(url: String, options: HostHttpRequest): HostHttpResponse

    // 2. Native Cryptography (javax.crypto / java.security)
    fun aesDecryptUtf8(cipherB64: String, keyB64: String, ivB64: String, mode: String): String
    fun aesDecryptBase64(cipherB64: String, keyB64: String, ivB64: String, mode: String): String
    fun hashUtf8(algorithm: String, inputUtf8: String, encoding: String): String
    fun hashBase64(algorithm: String, inputB64: String, encoding: String): String
    fun hmacSha256(secretUtf8: String, messageUtf8: String, encoding: String): String
    fun pbkdf2Sha256Base64(passwordB64: String, saltB64: String, iterations: Int, keyLengthBytes: Int): String
    fun base64EncodeUtf8(utf8: String): String
    fun base64DecodeToUtf8(base64: String): String

    // 3. Native Compression (java.util.zip.GZIPInputStream)
    fun gunzipBase64ToUtf8(bytesB64: String): String
    fun xorAndGunzipToUtf8(bytesB64: String, keyUtf8: String): String

    // 4. Native HTML CSS Selector Engine (Jsoup)
    fun htmlSelect(html: String, cssSelector: String): List<HtmlElementNode>
    fun htmlSelectOne(html: String, cssSelector: String): HtmlElementNode?

    // 5. Plugin-Scoped TTL Cache (LruCache + SQLite/DataStore backing)
    suspend fun cacheGet(pluginId: String, key: String): String?
    suspend fun cacheSet(pluginId: String, key: String, value: String, ttlMs: Long)
    suspend fun cacheDelete(pluginId: String, key: String)

    // 6. Optional Headless Android WebView Anti-Bot / Cloudflare Solver
    val webViewAvailable: Boolean
    suspend fun webViewSolveChallenge(url: String, options: WebViewChallengeOptions): WebViewChallengeResult

    // 7. Cancellation & Diagnostics
    fun isCancelled(cancelToken: String?): Boolean
    fun log(level: String, message: String, dataJson: String?)
}
```

---

## 3. Subsystem Behavioral Requirements

### 3.1 `http.request(url, options)`
- **Protocol Support:** Use OkHttp with HTTP/2 enabled by default (`Protocol.HTTP_2, Protocol.HTTP_1_1`). When `options.transport == "http2"`, prefer HTTP/2 ALPN (critical for origins such as `miruro.*`).
- **Headers:** Preserve exact header casing where possible; DO NOT silently inject an unexpected `Referer` or `Origin` header unless explicitly passed by the plugin.
- **Response Headers:** Return all response header keys lower-cased (`"content-type"`, `"cf-mitigated"`, `"set-cookie"`). Join multiple `Set-Cookie` headers with `"\n"`.
- **Redirects:** Honor `followRedirects: false` (default `true`) so plugins can inspect `Location` headers on signed CDN redirects.
- **Binary Mode:** When `responseType == "base64"`, return raw response bytes encoded as standard Base64 in `bodyBase64` and `""` in `body`. Never UTF-8 decode binary responses.
- **Timeouts:** Enforce `timeoutMs` (clamped to `[500, 30000]`, default `8000`) across connect + read. Never throw an unhandled crash if HTTP status is 4xx/5xx — return `{ ok: false, status, headers, body, ... }` so plugins can inspect `status` and `cf-mitigated` cleanly. Only reject on transport/DNS/timeout errors.
- **Timing:** Populate `elapsedMs` with monotonic wall-clock request duration.

### 3.2 `crypto`
- **AES Padding & Modes:**
  - `"AES-CBC"`: `AES/CBC/PKCS5Padding` (supports 128, 192, and 256-bit keys; 16-byte IV).
  - `"AES-GCM"`: `AES/GCM/NoPadding` with 128-bit auth tag appended to the end of `cipherBase64` (`ciphertext || tag`, matching Web Crypto & Node `crypto`).
  - `"AES-CTR"`: `AES/CTR/NoPadding`.
- **PBKDF2:** `PBKDF2WithHmacSHA256` accepting raw password bytes and salt bytes (both Base64-encoded so binary key material is never mangled by UTF-8 decoding!).
- **HMAC-SHA256:** `HmacSHA256`, supporting `"hex"`, `"base64"`, and `"base64url"` (unpadded RFC 4648 §5) output encodings.

### 3.3 `cache`
- Scope every key internally as `"${pluginId}:${key}"` so plugins cannot read or overwrite each other's cache entries.
- Enforce bounded memory (e.g. 512 entries / 4 MB max) and honor `ttlMs`.
- Used by plugins to cache:
  - Dynamic decryption keys (e.g. MegaPlay `e1-player.min.js` keys for 30 minutes)
  - Site configs (e.g. Miruro `/api/config` for 5 minutes)
  - Cloudflare WebView clearance cookies (`cf_clearance` for 20 minutes)

### 3.4 `webview` (Cloudflare / Anti-Bot Solver)
When a provider encounters HTTP 403/503 with `cf-mitigated: challenge` or a Turnstile page:
1. Plugin checks `host.webview?.available`.
2. If unavailable (e.g., headless CI runner), plugin immediately emits a `CLOUDFLARE_CHALLENGE` / `WEBVIEW_REQUIRED` diagnostic and moves on — zero hangs.
3. If available on Android:
   - Host opens an isolated off-screen `WebView` with a persistent cookie store for that origin and a standard Chrome mobile/desktop `User-Agent`.
   - Waits until `waitForCookie` (e.g. `cf_clearance`) appears in `CookieManager` OR `waitForSelector` matches in DOM, up to `timeoutMs` (default 15s).
   - Returns `{ ok: true, cookieHeader, cookies, userAgent, status, url }`.
   - Plugin caches `{ cookieHeader, userAgent }` in `host.cache` and attaches BOTH the exact `Cookie` and `User-Agent` to subsequent `host.http.request()` calls (Cloudflare binds `cf_clearance` strictly to the User-Agent + TLS/IP!).

---

## 4. Media3 + `ass-media` Integration Rules

1. **Exact Header Forwarding (Critical):**
   Configure Media3's `DefaultHttpDataSource.Factory` (or `OkHttpDataSource.Factory`) with **ONLY** the exact `StreamSource.headers` map returned by the plugin for that stream.
   - **Why:** Hosts like `krussdomi.com` (`kickassanime`) *require* `Origin: https://krussdomi.com` and return **HTTP 403** if any `Referer` header is present. Conversely, `megaplay.buzz` (`anikoto`) and `animegg.org` *require* `Referer`. Never add global default `Referer` headers in the player layer.
2. **Subtitle Headers & `libass` Fonts:**
   - Fetch every `SubtitleTrack.url` using `SubtitleTrack.headers`.
   - When `format` is `"ass"` or `"ssa"`, route directly to `ass-media` (`libass`). If `fontUrls` is present, pre-fetch and register those fonts in `libass` memory fonts for faithful typesetting.
3. **Inline Synthesized Playlists (`StreamSource.inlinePlaylist`):**
   - Some video hosts (e.g. FlixCloud) obfuscate only the `.m3u8` manifest text on the wire while keeping standard HLS segments.
   - When `source.inlinePlaylist` is non-empty, Android registers the plaintext `#EXTM3U` payload with an in-memory `DataSource` (or loopback `127.0.0.1` playlist server) and passes that URI to Media3, while all absolute segment & key URIs inside the playlist continue fetching directly via OkHttp using `source.headers`.
4. **Progressive `StreamSink` Wiring:**
   - Pass a `StreamSink` callback into `plugin.resolveStreams(req)`.
   - On the first `{ type: "source" }` event matching the user's preferred category, immediately prepare Media3 playback without waiting for `resolveStreams()` to finish settling slower mirrors.
   - Display `{ type: "diagnostic" }` events in the player's Source Diagnostics sheet so users & developers see exact failure reasons (e.g., *"HD-1 timed out after 3500ms; switched to VidStreaming"*).
