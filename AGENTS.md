# AGENTS.md

Contributor and automation guardrails for `/home/code/projects/miruru/plugin/`.

## Scope & Ownership

- This repository owns OTA plugin source (`src/`), SDK contracts (`sdk/`), build/mock tooling (`scripts/`), tests (`tests/`), and committed OTA bundles (`dist/*.mjs`, `manifest.json`).
- **Do NOT** edit `dist/*.mjs` or `manifest.json` by hand — always regenerate them with `npm run build`.
- **Do NOT** add `dist/` or `manifest.json` to `.gitignore`; OTA clients fetch them directly from GitHub (`raw.githubusercontent.com` and `cdn.jsdelivr.net`).

## QuickJS Sandbox Constraints (`src/plugins/**`, `src/shared/**`)

- Never import Node.js built-ins (`node:*`, `fs`, `path`, `http`, `http2`, `crypto`, `zlib`, `buffer`) or assume `process`, `Buffer`, or DOM globals.
- All HTTP, binary decompression, AES decryption, Base64 conversion, and CSS selector parsing MUST flow through `HostBridgeV1` (`globalThis.MiruruHost` via `getHost()`).
- Keep bundles self-contained ESM (`--format=esm --bundle --minify --target=es2022`).

## Versioning & Changelog Enforcement

- Every plugin under `src/plugins/<id>/` MUST contain `index.{ts,js}`, `meta.json` (`id` == directory name, valid SemVer 2.0.0 `version`), and `CHANGELOG.md` (Keep a Changelog 2.0.0 with `## [Unreleased]` and `## [<version>] - YYYY-MM-DD`).
- Root `CHANGELOG.md` MUST match `package.json` `version` and follow Keep a Changelog 2.0.0.

## Verification Checklist

Before finishing any change, run:

```bash
npm run verify
```

Confirm:
1. `tsc --noEmit` reports zero type errors.
2. `npm run build` succeeds and updates `dist/*.mjs` and `manifest.json` with matching SHA-256 digests.
3. `npm test` passes with zero failures.
