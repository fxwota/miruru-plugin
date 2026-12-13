# Miruru Plugin v2 Authoring Guide

Build, bundle, sandbox-test, and live-verify a new Miruru anime provider in under 5 minutes.

---

## 1. Scaffold a New Provider

Use the built-in CLI to generate a complete v2 plugin folder (`index.ts`, `meta.json`, `CHANGELOG.md`):

```bash
npm run cli -- scaffold myprovider --name "MyProvider" --homepage "https://example.com"
```

This creates:
```
src/plugins/myprovider/
├── index.ts       # PluginV2 implementation using definePlugin()
├── meta.json      # Manifest v2 metadata (SemVer 2.0.0 + capabilities)
└── CHANGELOG.md   # Keep a Changelog 2.0.0 compliant changelog
```

---

## 2. Implement the `PluginV2` Lifecycle

Every provider exports a default `PluginV2` object created via `definePlugin()` from `../../../sdk/v2`:

```ts
import { definePlugin, type PluginV2 } from "../../../sdk/v2";
import { BROWSER_USER_AGENT, getHost, readSettings } from "../../core/host";
import { rankAnimeCandidates, resolveBestIdentityMatch } from "../../core/matcher";
import { createStreamCollector } from "../../core/diagnostics";
import { extractFromUrl } from "../../extractors";

export default definePlugin({
  id: "myprovider",
  name: "MyProvider",
  version: "2.0.0",

  getSettingsSchema() {
    return [
      { key: "baseUrl", label: "Base URL", type: "text", default: "https://example.com", group: "network" },
    ];
  },

  async search(req) {
    // 1. Fetch HTML/JSON via getHost().http.request(...)
    // 2. Parse with getHost().html.select(...) or JSON.parse(...)
    // 3. Rank with rankAnimeCandidates(req.query, candidates, { targetYear: req.year, externalIds: req.externalIds })
    return [];
  },

  async resolveAnime(identity, ctx) {
    return resolveBestIdentityMatch(identity, (q) => this.search({ query: q, ...ctx }));
  },

  async getEpisodes(animeId, ctx) {
    return [];
  },

  async resolveStreams(req) {
    const collector = createStreamCollector(req.sink, { preferAss: true });
    // Fan out across servers concurrently and push via collector.addSource/addSubtitle/addSkip/addDiagnostic!
    return collector.finalize();
  },
});
```

---

## 3. Golden Rules for QuickJS & Media3 Safety

1. **Zero Node/Web Globals:** Never import `node:*` modules or call `fetch()`, `new URL()`, `atob()`, `btoa()`, `Buffer`, or `TextEncoder`.
   - Use `src/core/url.ts` (`parseUrl`, `resolveUrl`, `buildQuery`) for URL manipulation.
   - Use `src/core/codec.ts` (`base64ToBytes`, `bytesToBase64`, `decodeHtmlEntities`, `unflattenDevalue`) for encoding.
   - Use `getHost().http.request`, `getHost().crypto`, `getHost().html`, `getHost().cache` for native ops.
2. **Reuse Shared Extractors First:** Before writing custom embed decryption, check `src/extractors/` (`megaplay`, `krussdomi`, `flixcloud`, `vidcache`). Adding a new video host takes one file in `src/extractors/` and benefits every provider immediately.
3. **Scope Media3 Headers Precisely:** Every `StreamSource` and `SubtitleTrack` MUST declare the exact `headers` needed to fetch the playlist AND actual video segments. Never blindly copy `Referer` onto hosts that forbid it.
4. **Never Fail Silently:** Whenever an upstream returns 403/404/429/5xx, times out, or fails decryption, call `collector.addDiagnostic({ code, severity, stage, message, retryable, hint })`.
5. **Respect Cancellation:** Check `isCancelled(req.cancelToken)` inside loops and pass `cancelToken: req.cancelToken` to `getHost().http.request()`.

---

## 4. Build, Sandbox-Test & Live-Verify

```bash
# Typecheck, compile all dist/*.mjs bundles, generate manifest.json v2 with SHA-256, and run unit + QuickJS sandbox tests
npm run verify

# Test a single plugin live against a real anime AND verify actual HLS/MP4 video segment bytes!
npm run cli -- test anikoto --query "Frieren" --ep 1 --verify-media

# Inspect manifest health, bundle sizes, and SHA-256 checksums
npm run cli -- doctor
```
