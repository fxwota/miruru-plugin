# Miruru OTA Plugin Backend (`miruru-plugin`)

Official GitHub-hosted Over-The-Air (OTA) plugin repository for the **Miruru** Android anime app (`com.miruru.app`).

Plugins are authored in TypeScript/ES2022 against `HostBridgeV1` + `PluginApiV1` ([`sdk/plugin-api.d.ts`](sdk/plugin-api.d.ts)), compiled into standalone minified ESM bundles (`dist/<id>.mjs`), and verified by SHA-256 checksums declared in root [`manifest.json`](manifest.json).

## Architecture

```
src/plugins/<id>/index.ts ──(esbuild ESM ES2022)──▶ dist/<id>.mjs
src/plugins/<id>/meta.json ──(SHA-256 + mirrors)────▶ manifest.json
                                                          │
        Android App (QuickJS + OkHttp/Cronet + ETag) ◀────┘
          ├── Primary: raw.githubusercontent.com/rawsilex/miruru-plugin/main/
          └── Mirror:  cdn.jsdelivr.net/gh/rawsilex/miruru-plugin@main/
```

## Included Providers

| ID | Version | Transport | Priority | Notes |
| --- | --- | --- | --- | --- |
| `miruro` | `1.1.0` | `http2` | `100` | XOR(`"miruro/catalog"`)+GZIP binary codec, `limit=15` search, cooldown failover (`.cx`/`.bz`/`.to`), `/api/config`, `/episodes?limit=10000`, `/play` ranking (`icarus > anikoto > kickassanime > aniwaves`), embed filtering, cross-provider subtitles (`.ass`/`.ssa`/`.vtt`/`.srt` + headers), merged `skipTimes` |
| `allanime` | `1.1.0` | `https` | `50` | GraphQL/JSON API at `api.allanime.day` (`shows`, `show`, `episode`, `episodeInfos`), parallel `--` XOR-56 & `clock.json` resolution, HLS master playlist quality parsing, movie fallback |

## Quickstart

```bash
npm install
npm run typecheck
npm run build
npm test
```

Optional live provider smoke tests (requires network & non-CF-challenged IP for `miruro`):

```bash
npm run test:live
```

## Repository Layout

- [`sdk/plugin-api.d.ts`](sdk/plugin-api.d.ts) — `HostBridgeV1`, `PluginApiV1`, and `RootManifestV1` TypeScript contracts
- [`sdk/PLUGIN_AUTHORING_GUIDE.md`](sdk/PLUGIN_AUTHORING_GUIDE.md) — Step-by-step plugin authoring manual
- [`sdk/template/`](sdk/template/) — Starter plugin scaffold
- [`src/shared/`](src/shared/) — Sandbox-safe shared helpers (title matching, subtitle deduplication, stream normalization, host bridge wrapper)
- [`src/plugins/`](src/plugins/) — Isolated plugin implementations (`meta.json`, `CHANGELOG.md`, `index.ts`)
- [`scripts/build.mjs`](scripts/build.mjs) — Auto-discovery, SemVer & Keep a Changelog 2.0.0 validation, `esbuild` bundler, SHA-256 + `manifest.json` generator
- [`scripts/host-mock.mjs`](scripts/host-mock.mjs) — Local Node `HostBridgeV1` simulator (`node:http2` for `miruro.*`, `zlib`, `crypto`, `cheerio`)
- [`dist/`](dist/) & [`manifest.json`](manifest.json) — Committed OTA artifacts served via `raw.githubusercontent.com` and `cdn.jsdelivr.net`

## Versioning & Changelog Policy

This repository strictly follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) and [Keep a Changelog 2.0.0](https://keepachangelog.com/en/2.0.0/). Both root `CHANGELOG.md` and every `src/plugins/<id>/CHANGELOG.md` are verified by `npm run build` and CI.
