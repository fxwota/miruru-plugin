# Changelog

All notable changes to the **AllAnime** plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.1] - 2026-12-13

### Fixed
- Emits `ANTI_BOT_TOKEN_REQUIRED` diagnostics when AllAnime GraphQL `episode()` rejects with `NEED_CAPTCHA` in addition to `AA_CRYPTO_MISSING`.

## [2.0.0] - 2026-12-13

### Changed
- Migrated to Plugin API v2 with progressive `StreamSink` emission, `resolveAnime` identity matching, and typed diagnostics.
- Switched GraphQL calls to POST (`https://api.allanime.day/api`) to avoid GET Cloudflare 403 blocks.

### Added
- Native `data.tobeparsed` AES-256-GCM decryptor using `HostBridgeV2.crypto`.
- Explicit `ANTI_BOT_TOKEN_REQUIRED` diagnostic when AllAnime returns `AA_CRYPTO_MISSING` on `episode()` queries.

## [1.0.0] - 2026-03-21

### Added
- Initial v1 AllAnime plugin release.
