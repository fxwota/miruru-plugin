# Changelog

All notable changes to the **Miruru Plugin Ecosystem** (`miruru-plugin`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.1] - 2026-12-13

### Fixed
- **Miruro (`2.0.1`)**: Switched to the live `/api/v1/anime` and `/episodes/{ep}/play` contract with strict `limit=15` search, `.cx`/`.bz`/`.to` failover, `Chrome/134` `Sec-CH-UA*`/`Sec-Fetch-*` headers without `Origin` on same-origin GETs, `Origin`-only header normalization for embedded `kickassanime` streams, `.ass` format inference on non-`.ass` URLs, and stale `cf_clearance` refresh via `HostBridgeV2.webview`.
- **KickAssAnime (`2.0.1`)**: Added a single retry on transient `krussdomi` player socket/5xx errors.
- **AllAnime (`2.0.1`)**: Mapped GraphQL `NEED_CAPTCHA` gates to `ANTI_BOT_TOKEN_REQUIRED` alongside `AA_CRYPTO_MISSING`.
- **Core & Build (`src/core/`, `scripts/`)**: Updated `buildBrowserHeaders` (`Chrome/134`, `Sec-Fetch-Site: same-origin`), base64-body Cloudflare detection, subtitle language/format normalization, and `rawsilex/miruru-plugin` OTA manifest URLs.

## [2.0.0] - 2026-12-13

### Added
- **Plugin API v2 (`sdk/v2/`)**: Progressive stream emission (`StreamSink.emit`), canonical AniList/MAL/Kitsu identity resolution (`AnimeIdentity` + `resolveAnime`), discovery catalogs (`getCatalogSections` / `getCatalog`), `inlinePlaylist` HLS support, multi-audio hints, `.ass`/`.vtt` subtitle + `fontUrls` metadata, and a 19-code typed `DiagnosticEvent` taxonomy eliminating silent failures.
- **HostBridge v2 (`docs/HOST_BRIDGE_V2.md`)**: Native Android host specification covering HTTP/2 transport, AES-CBC/GCM/CTR + SHA/MD5/HMAC/PBKDF2 crypto, GZIP + XOR/GZIP decompression, Jsoup HTML querying, plugin-scoped TTL LRU cache, cooperative cancellation, and headless Android WebView Cloudflare challenge solver (`HostBridgeV2.webview`).
- **QuickJS-Pure Core Engine (`src/core/`)**: Zero-dependency RFC 3986 URL parser, UTF-8/Base64/Base64URL/Hex/HTML-entity/SvelteKit-devalue codecs, season/cour/format/external-ID matcher, HLS master parser & absolute-URI rewriter, Media3/libass subtitle normalizer, per-origin circuit breakers, and cancellation-aware bounded concurrency.
- **Shared Video-Host Extractors (`src/extractors/`)**: Reusable `megaplay` (MegaPlay/VidTube dynamic key scraping + AES-256-CBC), `krussdomi` (Cat-Player Astro island + strict `Origin`-only / no-`Referer` headers), `flixcloud` (pure-JS minimal WASM i32 interpreter + PBKDF2 + AES-CBC + XOR'd `inlinePlaylist` + `.ass` subs), and `vidcache` (direct multi-quality MP4).
- **Multi-Provider Lineup (`src/plugins/`)**:
  - `anikoto` (v2.0.0, verified): AJAX episodes + MegaPlay/VidTube 1080p HLS + `.vtt` subs + skip markers.
  - `kickassanime` (v2.0.0, verified): Pure JSON API + parallel 1,000+ episode pagination + Krussdomi multi-audio 1080p HLS + 9+ `.vtt` subs.
  - `animeheaven` (v2.0.0, verified): Ultra-fast HTML + cookie-gated `gate.php` direct MP4 with decoy filtering.
  - `animegg` (v2.0.0, verified): SUB & DUB direct multi-quality MP4 via VidCache.
  - `reanime` (v2.0.0, degraded): Native AniList/MAL IDs + SvelteKit devalue + FlixCloud `.ass` subs & chapters with honest CDN block diagnostics.
  - `allanime` (v2.0.0, degraded): POST GraphQL + `tobeparsed` AES-256-GCM decryptor + explicit `ANTI_BOT_TOKEN_REQUIRED` diagnostics for `AA_CRYPTO_MISSING`.
  - `miruro` (v2.0.0, residential_only): HTTP/2 + XOR/GZIP + WebView CF clearance + native AniList resolution ready for residential Android devices.
- **Verification & Developer Tooling (`scripts/`)**: Real `quickjs-emscripten` WASM sandbox runner (`scripts/quickjs-sandbox.mjs`), Media3-faithful segment magic-byte verifier (`scripts/media-verifier.mjs`), QuickJS purity static leak scanner in `scripts/build.mjs`, and `npm run cli` (`scaffold`, `doctor`, `inspect`, `test`).
- **Architecture & Authoring Docs (`docs/`)**: `ARCHITECTURE.md`, `HOST_BRIDGE_V2.md`, and `PLUGIN_AUTHORING_GUIDE.md`.

### Changed
- Upgraded `manifest.json` to `schemaVersion: 2` / `minHostApi: 2` with `healthTier`, `capabilities`, `extractors`, and jsDelivr + GitHub Raw mirrors.
- Removed legacy v1 SDK (`sdk/plugin-api.d.ts`, `src/shared/*`, `scripts/host-mock.mjs`).

## [1.1.0] - 2026-03-21

### Added
- Initial v1 OTA plugin ecosystem with Miruro and AllAnime providers.
