# Miruru Plugin Authoring Guide

Welcome! This repository hosts Over-The-Air (OTA) anime provider plugins for the **Miruru** Android app. Every plugin compiles into a standalone ESM bundle (`dist/<id>.mjs`) executed inside a sandboxed QuickJS engine on Android.

## 1. Create a Plugin from the Starter Template

Copy `sdk/template/` into `src/plugins/<your-id>/`:

```bash
cp -R sdk/template src/plugins/myprovider
```

Replace `"template"` with `"myprovider"` in:
- `src/plugins/myprovider/meta.json` (`"id": "myprovider"` MUST match the directory name, and declare boolean `capabilities`: `supportsSearch`, `supportsEpisodes`, `supportsStreams`, `supportsSubtitles`, `supportsSkipTimes`)
- `src/plugins/myprovider/index.ts` (`id: "myprovider"`) — and update the relative template imports from `"../plugin-api"` to `"../../../sdk/plugin-api"` and `"../../src/shared/host"` to `"../../shared/host"`
- `src/plugins/myprovider/CHANGELOG.md`

## 2. QuickJS Sandbox Rules

Plugins run inside QuickJS on Android without Node.js APIs or DOM globals:
- **DO NOT** import `node:*`, `fs`, `path`, `crypto`, `zlib`, `cheerio`, or npm packages that assume Node.
- **DO NOT** call `fetch()` or `TextDecoder` directly for binary/HTTP/2 upstream traffic — always call `globalThis.MiruruHost` (`HostBridgeV1`), typically via `getHost()` from `src/shared/host.ts`.
- **DO** use pure ES2022 TypeScript/JavaScript and the helpers under `src/shared/`.

## 3. Using `HostBridgeV1` (`globalThis.MiruruHost`)

`HostBridgeV1` provides sandboxed networking, binary decompression, crypto, and HTML parsing:

- `host.fetchText(url, options)` — HTTP/1.1 or HTTP/2 text/JSON/GraphQL requests via OkHttp/Cronet with SSRF protection.
- `host.fetchBytesBase64(url, options)` — Binary HTTP responses returned losslessly as Base64.
- `host.xorAndGunzipToUtf8(bytesBase64, keyUtf8)` — Repeating-key XOR followed by GZIP inflation (used by Miruro's binary catalog/play API).
- `host.gunzipBase64ToUtf8(bytesBase64)` — GZIP inflation to UTF-8.
- `host.aesDecryptBase64(cipherBase64, keyBase64, ivBase64?, mode?)` — `AES-CBC` or `AES-GCM` decryption.
- `host.base64DecodeToUtf8(b64)` / `host.base64EncodeUtf8(utf8)` — UTF-8 Base64 codecs.
- `host.htmlSelect(html, cssSelector)` — Jsoup-backed (Android) / Cheerio-backed (local Node mock) CSS selector queries returning `{ text, html, attrs }[]`.
- `host.log(level, message, data?)` — Structured host logging.

## 4. Implementing `PluginApiV1`

Your `src/plugins/<id>/index.ts` must export the `PluginApiV1` object as both `default` and named exports (`id`, `version`, `search`, `getEpisodes`, `getStreams`, `onSettings`):

1. `search(ctx: SearchContext): Promise<AnimeSummary[]>`
2. `getEpisodes(animeId: string, settings?: Record<string, unknown>): Promise<EpisodeItem[]>`
3. `getStreams(episodeId: string, category: PlayCategory, settings?: Record<string, unknown>): Promise<StreamResult>`
4. `onSettings(): PluginSettingField[]`

### Episode IDs

Encode whatever `getStreams` needs inside `EpisodeItem.id` (for example `"<animeId>::<episodeNumber>"`) so `getStreams(episodeId, category, settings)` is stateless across calls.

### Headers, HLS Variants & Subtitles

- Attach required upstream playback headers (`Referer`, `Origin`, `User-Agent`) directly on each `StreamSource.headers` and `SubtitleTrack.headers` object.
- Use `src/shared/extractors.ts` helpers (`parseHlsMasterPlaylist`, `titleMatcher`, `subtitleDeduplicator`, `streamSorter`) to parse `#EXT-X-STREAM-INF` qualities, score anime matches (AniList/MAL IDs, Roman numerals, season/part markers), deduplicate `.ass`/`.ssa`/`.vtt`/`.srt` tracks, and rank streams consistently.

## 5. Versioning & Changelog Policy

Both `meta.json` and `CHANGELOG.md` are validated at build time by `scripts/build.mjs`:
- `meta.json` `version` MUST be valid [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).
- `CHANGELOG.md` MUST follow [Keep a Changelog 2.0.0](https://keepachangelog.com/en/2.0.0/) and include an entry matching `meta.json` `version` (`## [1.0.0] - YYYY-MM-DD`) plus `## [Unreleased]`.

## 6. Local Build & Verification

```bash
npm install
npm run typecheck
npm run build
npm test
```

`npm run build` bundles all plugins to `dist/<id>.mjs`, computes SHA-256 digests, and regenerates root `manifest.json`. Always commit `dist/<id>.mjs` and `manifest.json` alongside source changes so GitHub/jsDelivr OTA clients receive verified updates.
