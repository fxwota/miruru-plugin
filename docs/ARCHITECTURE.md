# Miruru Plugin Ecosystem v2.0 — Architecture Vision

Miruru v2.0 is a ground-up, anime-first streaming plugin architecture designed to run **natively on Android inside sandboxed ES2022/ES2023 QuickJS (`quickjs-kt`)** while delivering instant time-to-first-frame playback on **Media3 + `ass-media` (libass)**.

---

## 1. Learning from the Best — And Fixing Where They Fall Short for Anime

| Ecosystem | Strongest Idea We Adopted | Where It Falls Short for Anime | How Miruru v2 Solves It |
| --- | --- | --- | --- |
| **CloudStream** | Progressive callback stream emission (`callback(link)`) + shared `ExtractorApi` registry | JVM/Kotlin-coupled DEX compilation (breaks across ABI/app updates); opaque exception swallowing | Standalone QuickJS ESM `.mjs` bundles with `StreamSink.emit()`, shared JS extractors, and typed `DiagnosticEvent` telemetry |
| **Stremio Addon SDK** | Ultra-clean declarative manifest + catalog/meta/stream separation | Designed around remote HTTP servers (latency/hosting cost) and IMDB IDs, weak season/cour/OVA handling | On-device QuickJS execution (zero server cost, residential IP advantage!) + AniList/MAL/Kitsu `AnimeIdentity` matcher |
| **Nuvio** | Fast provider orchestration + crisp stream ranking & header metadata | Generic TV/movie abstractions ignore soft-sub vs hard-sub, `.ass` font attachments, and intro/outro skip markers | First-class `subType`, `.ass`/`libass` `fontUrls`, `audioTracks`, and `SkipMarker` support |
| **Aniyomi / Mihon** | Battle-tested anime source abstractions & per-provider preferences | Heavy APK/DEX per extension, no cryptographic OTA manifest with instant hotfix delivery | Single GitHub/CDN `manifest.json` v2 with SHA-256 verification and ~10-25 KB minified `.mjs` bundles |

---

## 2. System Topology & Data Flow

```
                       ┌───────────────────────────────────────────────┐
                       │         GitHub / jsDelivr OTA CDN             │
                       │  manifest.json (v2) + dist/<id>.mjs (SHA-256) │
                       └───────────────────────┬───────────────────────┘
                                               │ ETag + SHA-256 Verify
                                               ▼
┌──────────────────────────────────────────────────────────────────────────────────┐
│                         Miruru Android Host (Kotlin)                             │
│  ┌─────────────────────┐   ┌──────────────────────────────────────────────────┐  │
│  │  AniList / AniZip / │   │                HostBridgeV2                      │  │
│  │  AniSkip Metadata   │   │  http (OkHttp/Cronet H2) │ crypto (JCA AES/HMAC) │  │
│  │  Graph              │   │  compress (gzip/XOR)     │ html (Jsoup)          │  │
│  └──────────┬──────────┘   │  cache (LRU/SQLite TTL)  │ webview (CF Solver)   │  │
│             │              └─────────────────────────┬────────────────────────┘  │
│             │ AnimeIdentity / StreamRequest          │ globalThis.MiruruHost     │
│             ▼                                        ▼                           │
│  ┌────────────────────────────────────────────────────────────────────────────┐  │
│  │                Sandboxed QuickJS Runtime (ES2022/ES2023)                   │  │
│  │   Provider Plugin (dist/<id>.mjs)  ──▶  Shared Extractors (MegaPlay,       │  │
│  │   • getCatalog() / search()             Krussdomi, FlixCloud, VidCache)    │  │
│  │   • resolveAnime(identity)                                                 │  │
│  │   • getEpisodes(animeId)                                                   │  │
│  │   • resolveStreams(req) ──▶ StreamSink.emit(source | subtitle | skip |     │  │
│  │                             diagnostic)                                    │  │
│  └──────────────────────────────────────┬─────────────────────────────────────┘  │
│                                         │ Scoped Headers + Optional inlinePlaylist│
│                                         ▼                                        │
│                         Media3 ExoPlayer + ass-media (libass)                    │
└──────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Core Engineering Pillars

### 3.1 Progressive Stream Resolution (Zero-Waterfall Playback)
Blocking `Promise.all` across 5–10 upstream servers penalizes every playback start by the **slowest** dead mirror.

In Miruru v2, `resolveStreams(req)` accepts an optional `StreamSink`:
- Providers fan out across servers concurrently with bounded timeouts and cooperative cancellation (`host.isCancelled(req.cancelToken)`).
- The instant the fastest mirror resolves a verified stream, the provider emits `{ type: "source", source }` to `req.sink`.
- Android Media3 can immediately start buffering the first 1080p stream in **300–600 ms** while remaining mirrors continue resolving in the background.
- The returned `StreamResolutionResult` still delivers the complete, deduplicated, ranked snapshot plus `partial: true` if any mirror degraded.

### 3.2 First-Class Anime Identity Resolution
Anime catalogs suffer from notorious naming ambiguity:
- *Frieren: Beyond Journey's End* vs *Sousou no Frieren* vs *Frieren Season 2* vs *Frieren Mini Anime (ONA)*
- *Attack on Titan Season 3 Part 2* vs *Shingeki no Kyojin III*
- *One Piece* (1,100+ episodes) vs *One Piece Film: Red* (Movie)

`src/core/matcher.ts` implements multi-signal identity resolution (`scoreAnimeIdentity`):
1. **Deterministic External IDs**: Exact AniList ID (`1000`), MAL ID (`950`), Kitsu ID (`920`).
2. **Structured Title Normalization**: NFKD diacritic folding, Roman-to-Arabic conversion (`II` → `2`, `III` → `3`), ordinal/cour/part normalization (`2nd Season`, `Season 2`, `Part 2`, `Cour 2`).
3. **Format & Kind Disambiguation**: Explicitly penalizes ONA/Mini-Anime/OVA/Movie collisions when resolving a `TV` series (and vice versa).
4. **Episode-Count & Release-Year Signals**: Breaks ties cleanly between Season 1 (`2023`, 28 eps) and Season 2 (`2026`, 10 eps).

### 3.3 Shared Video-Host Extractor Architecture
Anime sites constantly rotate domains while reusing the same underlying embed players. `src/extractors/` isolates host decryption from provider catalog scraping:

| Shared Extractor | Hosts Handled | Key Techniques |
| --- | --- | --- |
| `megaplay` | `megaplay.buzz`, `vidtube.site` | Dynamic scraping & TTL caching of `SOURCE_ENC_KEY` / `SOURCE_ENC_IV` / `CDN_TOKEN_SECRET` from `e1-player.min.js`, native AES-256-CBC decryption, HMAC-SHA256 CDN token signing, `.vtt`/`.ass` subtitle + intro/outro extraction |
| `krussdomi` | `krussdomi.com` (`cat-player`) | Astro Island `props` hydration, multi-audio HLS master parsing (JPN/ENG/HIN/TAM/GER/SPA/FRE/POR), **strict no-`Referer` / `Origin`-only header scoping** required by segment CDNs |
| `flixcloud` | `flixcloud.cc` | SvelteKit `devalue` hydration, pure-JS WebAssembly bytecode evaluator (zero `WebAssembly` global required in QuickJS!), native PBKDF2-HMAC-SHA256 + SHA-256 + AES-256-CBC, playlist XOR unmasking to `inlinePlaylist`, `.ass` fansubs & chapter skip markers |
| `vidcache` | `animegg.org` (`vidcache.net`) | Direct multi-resolution MP4 (`360p`–`1080p`) extraction with strict embed `Referer` scoping |

### 3.4 Zero Silent Failures (Diagnostic Taxonomy)
Every failure inside search, episode mapping, server lookup, or extraction emits a typed `DiagnosticEvent`:
- `CLOUDFLARE_CHALLENGE` / `WEBVIEW_REQUIRED` — Upstream presented a JS/Turnstile challenge; Android may invoke `HostBridgeV2.webview.solveChallenge()`.
- `ANTI_BOT_TOKEN_REQUIRED` — Upstream GraphQL/API requires a rotating client signature (e.g., AllAnime `AA_CRYPTO_MISSING`).
- `UPSTREAM_SEGMENT_BLOCKED` — Manifest decrypted cleanly, but segment CDN returned 403/404 on this IP/network.
- `FORBIDDEN_HEADERS`, `RATE_LIMITED`, `GEO_BLOCKED`, `KEY_EXPIRED`, `MALFORMED_PLAYLIST`, `TIMEOUT`, `EXTRACTOR_BROKEN`, `NO_MATCH`.

No provider ever silently drops errors into an empty `[]` without emitting an actionable diagnostic.

### 3.5 Strict QuickJS Sandbox Discipline
QuickJS (`quickjs-kt` and `quickjs-emscripten`) provides **pure ES2022/ES2023 JavaScript ONLY**. It does **not** ship `URL`, `URLSearchParams`, `fetch`, `atob`, `btoa`, `TextEncoder`, `Buffer`, `process`, `crypto`, or `WebAssembly`.

Therefore:
- `src/core/url.ts` provides a zero-dependency RFC 3986 URL parser, relative resolver, and query encoder.
- `src/core/codec.ts` provides pure-JS Base64/Base64URL, UTF-8, hex, HTML entity decoding, and SvelteKit `devalue` unflatten.
- Every single `dist/<id>.mjs` bundle is verified inside an **actual QuickJS WASM sandbox** (`scripts/quickjs-sandbox.mjs`) during `npm test` — guaranteeing zero runtime surprises on Android.

### 3.6 Media3 + `ass-media` Header Fidelity
Media3 does not run JavaScript or guess `Referer`/`Origin` headers. A stream is only considered playable if **all three** succeed using **only** `source.headers`:
1. Master playlist (`.m3u8`) or direct `.mp4`
2. Variant media playlist (`.m3u8`, if adaptive HLS)
3. First actual media segment bytes (MPEG-TS `0x47`, fMP4/MP4 `ftyp`/`moof`, or AAC/ADTS)

Our live verifier (`scripts/media-verifier.mjs`) enforces this contract end-to-end against real live anime.
