# Changelog

All notable changes to the **Miruro** plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - 2026-12-13

### Changed
- Rebuilt on Plugin API v2 with progressive `StreamSink` emission, zero-roundtrip AniList `resolveAnime`, per-origin circuit breakers, and typed `CLOUDFLARE_CHALLENGE` diagnostics.
- Integrated `HostBridgeV2.webview` automatic Cloudflare clearance caching (`solveChallengeCached`) for Android residential execution.

## [1.0.0] - 2026-03-21

### Added
- Initial v1 Miruro plugin release.
