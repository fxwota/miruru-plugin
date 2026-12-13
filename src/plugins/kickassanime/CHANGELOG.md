# Changelog

All notable changes to the **KickAssAnime** plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.1] - 2026-12-13

### Fixed
- Retries transient socket or 5xx responses once when fetching `krussdomi` cat-player embeds.

## [2.0.0] - 2026-12-13

### Added
- Initial Plugin API v2 implementation for KickAssAnime (`https://kaa.lt`).
- Pure JSON discovery catalogs (`recent`, `popular`), search, and AniList/title `resolveAnime` matching.
- Parallel paginated episode listing supporting 1,000+ episode long-running series.
- Progressive multi-server extraction via shared `krussdomi` extractor with strict `Origin`-only (no `Referer`) Media3 headers, multi-audio HLS tracks, and 9+ soft `.vtt` subtitles.
