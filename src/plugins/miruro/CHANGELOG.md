# Changelog

All notable changes to the Miruro plugin will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/2.0.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-13

### Added
- Declared granular `capabilities` metadata (`supportsSearch`, `supportsEpisodes`, `supportsStreams`, `supportsSubtitles`, `supportsSkipTimes`).
- Support for `anilistId` and `malId` search ranking hints in `search(ctx)` via shared `titleMatcher`.

### Changed
- Added per-origin cooldown tracking and tighter request timeouts so unreachable Miruro mirrors fail over immediately instead of stalling subsequent calls.
- Routed stream deduplication and ranking through `streamSorter` from `src/shared/extractors.ts` for consistent HLS/MP4 ordering and quality normalization.
- Merged episode-level `skipTimes` with `/play` track markers when providers omit `intro`, `outro`, or `recap` ranges.

## [1.0.0] - 2026-12-13

### Added
- Initial Miruro `PluginApiV1` release targeting Android QuickJS via `HostBridgeV1`.
- Binary `application/octet-stream` decoding using `XOR("miruro/catalog")` + GZIP via `host.xorAndGunzipToUtf8`.
- Strict `limit=15` catalog search (`/api/v1/anime?q=...&limit=15`) with title normalization and scoring.
- Origin failover across `https://www.miruro.cx`, `https://www.miruro.bz`, and `https://www.miruro.to`.
- `/api/config` resolution with `window.__SSR_CONFIG__` HTML fallback and 5-minute in-memory caching.
- Full episode listing via `/api/v1/anime/:id/episodes?limit=10000` with filler/recap flags and `skipTimes`.
- `/play` extraction with provider priority ranking (`icarus > anikoto > kickassanime > aniwaves`), direct-stream embed filtering, cross-provider `.ass`/`.ssa`/`.vtt`/`.srt` subtitle deduplication with request headers, and `intro`/`outro`/`recap` skip markers.

[Unreleased]: https://github.com/rawsilex/miruru-plugin/compare/miruro-v1.1.0...HEAD
[1.1.0]: https://github.com/rawsilex/miruru-plugin/compare/miruro-v1.0.0...miruro-v1.1.0
[1.0.0]: https://github.com/rawsilex/miruru-plugin/releases/tag/miruro-v1.0.0
