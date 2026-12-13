# AGENTS.md

Contributor and automation guardrails for `miruru-plugin` (Plugin Ecosystem v2).

## Scope & Ownership

- This repository owns OTA plugin source (`src/plugins/`), QuickJS-pure core primitives (`src/core/`), shared video-host extractors (`src/extractors/`), SDK v2 contracts (`sdk/v2/`, `sdk/template/`), architecture specs (`docs/`), build/sandbox/verification tooling (`scripts/`), tests (`tests/`), and committed OTA bundles (`dist/*.mjs`, `manifest.json`).
- **Do NOT** edit `dist/*.mjs` or `manifest.json` by hand — always regenerate them with `npm run build`.
- **Do NOT** add `dist/` or `manifest.json` to `.gitignore`; OTA clients fetch them directly from GitHub (`raw.githubusercontent.com`) and jsDelivr (`cdn.jsdelivr.net`).

## QuickJS Sandbox Constraints (`src/plugins/**`, `src/extractors/**`, `src/core/**`)

- Never import Node.js built-ins (`node:*`, `fs`, `path`, `http`, `http2`, `crypto`, `zlib`, `buffer`) or assume `process`, `Buffer`, `fetch`, `URL`, `URLSearchParams`, `TextEncoder`, `atob`, `btoa`, `WebAssembly`, or DOM globals.
- All HTTP/2, binary decompression, AES/PBKDF2/HMAC/SHA crypto, Base64 conversion, CSS selector parsing, TTL caching, and WebView Cloudflare clearance MUST flow through `HostBridgeV2` (`globalThis.MiruruHost` via `getHost()`).
- Keep bundles self-contained ESM (`--format=esm --bundle --minify --target=es2022 --platform=neutral`). `scripts/build.mjs` statically rejects any forbidden global leaks, and `tests/sdk-v2.test.mjs` verifies every bundle inside real `quickjs-emscripten` WASM.

## Versioning & Changelog Enforcement

- Every plugin under `src/plugins/<id>/` MUST contain `index.{ts,js}`, `meta.json` (`id` == directory name, valid SemVer 2.0.0 `version`, valid `healthTier` and `capabilities`), and `CHANGELOG.md` (Keep a Changelog 2.0.0 with `## [Unreleased]` and `## [<version>] - YYYY-MM-DD`).
- Root `CHANGELOG.md` MUST match `package.json` `version` and follow Keep a Changelog 2.0.0.

## Verification Checklist

Before finishing any change, run:

```bash
npm run verify
```

Confirm:
1. `tsc --noEmit` reports zero type errors.
2. `npm run build` succeeds, passes QuickJS purity checks, and updates `dist/*.mjs` and `manifest.json` with matching SHA-256 digests.
3. `npm test` passes with zero failures (unit tests + real QuickJS WASM sandbox boot + offline provider suite).
4. `npm run doctor` confirms all bundles pass SHA-256 and QuickJS boot validation.
