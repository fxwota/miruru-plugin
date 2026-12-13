# Changelog

All notable changes to the AllAnime plugin will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/2.0.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-13

### Added
- Initial AllAnime `PluginApiV1` release using `https://api.allanime.day/api` GraphQL/JSON API via `HostBridgeV1`.
- Anime catalog search (`shows` query) with title normalization and year/score mapping.
- Episode list resolution (`show` + `episodeInfos` queries) with SUB/DUB availability, thumbnails, and durations.
- Stream extraction (`episode` query) with `--` hex XOR-56 URL decoding, `clock.json` link resolution, direct HLS/MP4 filtering, and quality ranking.

[Unreleased]: https://github.com/rawsilex/miruru-plugin/compare/allanime-v1.0.0...HEAD
[1.0.0]: https://github.com/rawsilex/miruru-plugin/releases/tag/allanime-v1.0.0
