# Miruru Anime Plugin Ecosystem (`v2.0.0`)

An anime-first, Plugin-First OTA streaming ecosystem built for **Android QuickJS (`quickjs-kt`)** and **Media3 + `ass-media` (libass)**.

Every compiled plugin ships as a self-contained, zero-dependency ES2022 ESM bundle (`dist/<id>.mjs`) with cryptographic SHA-256 integrity (`manifest.json`), progressive stream emission (`StreamSink.emit`), reusable video-host extractors, and typed diagnostic telemetry with **zero silent failures**.

---

## Architecture Overview

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                       Miruru Android App (Kotlin)                       │
│  AniList / AniZip Graph ──► PluginManager (OTA + SHA-256)               │
│  Media3 + ass-media ◄── StreamSink (progressive <500ms first playback)  │
└─────────────────────────────────┬───────────────────────────────────────┘
                                  │  HostBridgeV2 (globalThis.MiruruHost)
                                  │  HTTP/2 · AES/HMAC/PBKDF2 · GZIP · Jsoup
                                  │  TTL Cache · CancelToken · WebView CF
┌─────────────────────────────────▼───────────────────────────────────────┐
│                  Embedded QuickJS ES2023 Sandbox (dist/*.mjs)           │
│  ┌──────────────────────┐   ┌───────────────────────┐   ┌────────────┐ │
│  │ Providers (Thin)     │──►│ Shared Extractors     │──►│ Core (Pure)│ │
│  │ anikoto, kickassanime│   │ megaplay, krussdomi,  │   │ url, codec │ │
│  │ animeheaven, animegg │   │ flixcloud (mini-WASM) │   │ matcher,hls│ │
│  │ reanime, allanime,   │   │ vidcache              │   │ resilience │ │
│  │ miruro               │   │                       │   │ diagnostics│ │
│  └──────────────────────┘   └───────────────────────┘   └────────────┘ │
└─────────────────────────────────────────────────────────────────────────┘
```

Deep dives:
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — First-principles v2 design & comparison vs CloudStream, Stremio, Aniyomi, and Nuvio.
- [`docs/HOST_BRIDGE_V2.md`](docs/HOST_BRIDGE_V2.md) — Exact Kotlin Host Bridge specification for Android (`OkHttp`, `javax.crypto`, `Jsoup`, `WebView`).
- [`docs/PLUGIN_AUTHORING_GUIDE.md`](docs/PLUGIN_AUTHORING_GUIDE.md) — Build and live-verify a new provider in minutes.

---

## Provider Lineup (`manifest.json` v2)

| Provider | Priority | Health Tier | Format | Subtitles / Skips | Extractors | Notes |
| --- | ---: | --- | --- | --- | --- | --- |
| **Anikoto** (`anikoto`) | 100 | `verified` | HLS (1080p) | Soft `.vtt` + Intro/Outro | `megaplay` | Zero-VRF AJAX episodes; live-verified MPEG-TS `0x47`. |
| **KickAssAnime** (`kickassanime`) | 95 | `verified` | HLS (1080p, Multi-Audio) | 9+ Soft `.vtt` | `krussdomi` | Pure JSON API; parallel 1,000+ ep pagination; `Origin`-only (no `Referer`). |
| **Miruro** (`miruro`) | 90 | `residential_only` | HLS | `.ass` / `.vtt` + Skips | Built-in | HTTP/2 + XOR/GZIP + Android WebView CF solver; designed for residential IPs. |
| **AnimeHeaven** (`animeheaven`) | 80 | `verified` | Direct MP4 | Hardsub | Built-in | Ultra-fast HTML + cookie `gate.php` with decoy MP4 filtering (`ftypisom`). |
| **AnimeGG** (`animegg`) | 75 | `verified` | Direct MP4 (360p–1080p) | Hardsub / Dub | `vidcache` | SUB & DUB multi-quality direct MP4 (`ftypisom`). |
| **Reanime** (`reanime`) | 70 | `degraded` | HLS (`inlinePlaylist`) | Styled `.ass` + Chapters | `flixcloud` | Native AniList IDs + pure-JS WASM decrypt; upstream CDN blocks datacenter IPs (`UPSTREAM_SEGMENT_BLOCKED`). |
| **AllAnime** (`allanime`) | 60 | `degraded` | HLS / MP4 | Soft `.vtt` | Built-in | POST GraphQL search & 1,100+ eps live; `episode()` returns `ANTI_BOT_TOKEN_REQUIRED` (`AA_CRYPTO_MISSING`). |

---

## Quick Start & Commands

```bash
npm install

# Full verification: TypeScript check -> esbuild + QuickJS purity scan -> unit + QuickJS WASM tests -> doctor
npm run verify

# Live end-to-end verification (real QuickJS WASM + Media3 segment magic-byte verification)
npm run test:live

# Developer CLI
npm run cli -- doctor
npm run cli -- inspect anikoto
npm run cli -- test kickassanime "One Piece" --ep=1 --verify
npm run cli -- scaffold my-provider "My Provider"
```

---

## Sandbox & Media3 Guarantees

1. **Zero Node/Web Global Leaks**: `scripts/build.mjs` statically rejects bundles containing `node:*`, `require(`, `process`, `Buffer`, `fetch(`, `new URL(`, `TextEncoder`, `atob`, `btoa`, or `WebAssembly`, and `scripts/quickjs-sandbox.mjs` proves every `dist/*.mjs` executes inside real `quickjs-emscripten` WASM.
2. **Exact Media3 Header Fidelity**: `scripts/media-verifier.mjs` fetches `.m3u8` playlists and actual video segment bytes (`0x47` MPEG-TS / `ftyp` MP4) using **only** `source.headers` — catching CDN `Referer`/`Origin` mismatches before shipping.
3. **Cryptographic Integrity**: Every release updates `dist/*.mjs` and `manifest.json` with verified SHA-256 digests and SemVer 2.0.0 / Keep a Changelog 2.0.0 validation.
