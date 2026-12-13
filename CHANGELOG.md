# Changelog

All notable changes to the Miruru OTA plugin repository will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/2.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-13

### Added
- SDK contract [`sdk/plugin-api.d.ts`](sdk/plugin-api.d.ts) defining `HostBridgeV1`, `PluginApiV1`, and `RootManifestV1`.
- Developer authoring guide [`sdk/PLUGIN_AUTHORING_GUIDE.md`](sdk/PLUGIN_AUTHORING_GUIDE.md) and starter scaffold under [`sdk/template/`](sdk/template/).
- Automated ESM bundler and verifier [`scripts/build.mjs`](scripts/build.mjs) compiling `src/plugins/*/index.{ts,js}` to `dist/<id>.mjs`, validating SemVer 2.0.0 + Keep a Changelog 2.0.0, computing SHA-256 digests, and generating [`manifest.json`](manifest.json).
- Local QuickJS simulator [`scripts/host-mock.mjs`](scripts/host-mock.mjs) supporting `node:http2` for `miruro.*`, zlib gunzip/XOR, AES-CBC/GCM, Base64, and `cheerio` CSS selection.
- Shared QuickJS-safe utilities under [`src/shared/`](src/shared/) for host access, title matching, stream normalization, and cross-provider subtitle deduplication.
- **Miruro (`1.0.0`):** Multi-origin failover (`miruro.cx`/`.bz`/`.to`), XOR(`"miruro/catalog"`)+gzip binary decoding, strict `limit=15` search, `/api/config`, `/episodes?limit=10000`, `/play` extraction with server priority ranking, embed filtering, subtitle deduplication (`.ass`/`.ssa`/`.vtt`/`.srt` + headers), and `skipTimes`.
- **AllAnime (`1.0.0`):** GraphQL/JSON provider against `api.allanime.day` with `--` XOR-56 source decoding and `clock.json` resolution.
- Offline and live test suites (`tests/sdk-contract.test.mjs`, `tests/providers.test.mjs`) and GitHub Actions CI workflow (`.github/workflows/build-and-verify.yml`).

[Unreleased]: https://github.com/rawsilex/miruru-plugin/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/rawsilex/miruru-plugin/releases/tag/v1.0.0
