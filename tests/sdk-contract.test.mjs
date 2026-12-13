import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import * as esbuild from "esbuild";
import { validateKeepAChangelog } from "../scripts/build.mjs";
import { clearGlobalHost, createHostMock, installGlobalHost } from "../scripts/host-mock.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function xorBytes(buf, keyUtf8) {
  const key = Buffer.from(keyUtf8, "utf8");
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i] ^ key[i % key.length];
  }
  return out;
}

test("HostBridgeV1 mock: Base64 UTF-8 roundtrip handles ASCII and Unicode", () => {
  const host = createHostMock();
  const sample = "葬送のフリーレン · Miruru 1080p 🚀";
  const b64 = host.base64EncodeUtf8(sample);
  assert.equal(host.base64DecodeToUtf8(b64), sample);
  host.close();
});

test("HostBridgeV1 mock: gunzipBase64ToUtf8 and xorAndGunzipToUtf8 preserve binary payloads", () => {
  const host = createHostMock();
  const payload = JSON.stringify({ title: "Frieren", episodes: [1, 2, 3] });
  const gzipped = zlib.gzipSync(Buffer.from(payload, "utf8"));

  assert.equal(host.gunzipBase64ToUtf8(gzipped.toString("base64")), payload);

  const xored = xorBytes(gzipped, "miruro/catalog");
  const decoded = host.xorAndGunzipToUtf8(xored.toString("base64"), "miruro/catalog");
  assert.equal(decoded, payload);
  host.close();
});

test("HostBridgeV1 mock: aesDecryptBase64 supports AES-CBC and AES-GCM", () => {
  const host = createHostMock();
  const plaintext = "https://cdn.example.invalid/master.m3u8";
  const key = crypto.randomBytes(32);
  const ivCbc = crypto.randomBytes(16);

  const cbcCipher = crypto.createCipheriv("aes-256-cbc", key, ivCbc);
  const cbcEncrypted = Buffer.concat([cbcCipher.update(plaintext, "utf8"), cbcCipher.final()]);
  assert.equal(
    host.aesDecryptBase64(
      cbcEncrypted.toString("base64"),
      key.toString("base64"),
      ivCbc.toString("base64"),
      "AES-CBC"
    ),
    plaintext
  );

  const ivGcm = crypto.randomBytes(12);
  const gcmCipher = crypto.createCipheriv("aes-256-gcm", key, ivGcm);
  const gcmEncrypted = Buffer.concat([
    gcmCipher.update(plaintext, "utf8"),
    gcmCipher.final(),
    gcmCipher.getAuthTag(),
  ]);
  assert.equal(
    host.aesDecryptBase64(
      gcmEncrypted.toString("base64"),
      key.toString("base64"),
      ivGcm.toString("base64"),
      "AES-GCM"
    ),
    plaintext
  );
  host.close();
});

test("HostBridgeV1 mock: htmlSelect extracts text, html, and attrs via CSS selectors", () => {
  const host = createHostMock();
  const html = `<div id="list"><a class="ep" href="/ep/1" data-num="1"> Episode 1 </a><a class="ep" href="/ep/2" data-num="2">Episode 2</a></div>`;
  const matches = host.htmlSelect(html, "#list a.ep");
  assert.equal(matches.length, 2);
  assert.equal(matches[0].text, "Episode 1");
  assert.equal(matches[0].attrs.href, "/ep/1");
  assert.equal(matches[1].attrs["data-num"], "2");
  host.close();
});

test("manifest.json and dist/*.mjs satisfy schema, mirror URLs, SHA-256 digests, and PluginApiV1", async () => {
  const manifestPath = path.join(ROOT_DIR, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), "manifest.json must exist");

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.minHostApi, 1);
  assert.ok(manifest.metadataConfig?.anilistGraphqlUrl);
  assert.ok(Array.isArray(manifest.plugins) && manifest.plugins.length >= 2);

  const host = createHostMock();
  installGlobalHost(host);

  try {
    for (const entry of manifest.plugins) {
      assert.ok(entry.id && entry.version);
      assert.ok(entry.transport === "http2" || entry.transport === "https");
      assert.equal(typeof entry.priority, "number");
      assert.equal(typeof entry.enabled, "boolean");
      assert.equal(typeof entry.capabilities?.supportsSearch, "boolean");
      assert.equal(typeof entry.capabilities?.supportsEpisodes, "boolean");
      assert.equal(typeof entry.capabilities?.supportsStreams, "boolean");
      assert.equal(typeof entry.capabilities?.supportsSubtitles, "boolean");
      assert.equal(typeof entry.capabilities?.supportsSkipTimes, "boolean");
      assert.equal(
        entry.url,
        `https://raw.githubusercontent.com/rawsilex/miruru-plugin/main/dist/${entry.id}.mjs`
      );
      assert.ok(
        entry.mirrors.includes(
          `https://cdn.jsdelivr.net/gh/rawsilex/miruru-plugin@main/dist/${entry.id}.mjs`
        )
      );

      const bundleAbs = path.join(ROOT_DIR, entry.bundlePath);
      assert.ok(fs.existsSync(bundleAbs), `Missing bundle ${entry.bundlePath}`);
      const bytes = fs.readFileSync(bundleAbs);
      const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
      assert.equal(entry.sha256, actualSha, `SHA-256 mismatch for ${entry.id}`);
      assert.equal(entry.sizeBytes, bytes.byteLength);

      const mod = await import(`${pathToFileURL(bundleAbs).href}?v=${actualSha}`);
      const plugin = mod.default;
      assert.equal(plugin.id, entry.id);
      assert.equal(plugin.version, entry.version);
      assert.equal(typeof plugin.search, "function");
      assert.equal(typeof plugin.getEpisodes, "function");
      assert.equal(typeof plugin.getStreams, "function");
      assert.equal(typeof plugin.onSettings, "function");

      const settings = plugin.onSettings();
      assert.ok(Array.isArray(settings) && settings.length > 0);
    }
  } finally {
    clearGlobalHost();
  }
});

test("Keep a Changelog 2.0.0 validator accepts valid files and rejects malformed versions", () => {
  validateKeepAChangelog(path.join(ROOT_DIR, "CHANGELOG.md"), "1.1.0", "root-test");

  const tmpPath = path.join(ROOT_DIR, ".tmp-bad-changelog.md");
  fs.writeFileSync(tmpPath, "# Changelog\n## [Unreleased]\n", "utf8");
  try {
    assert.throws(
      () => validateKeepAChangelog(tmpPath, "1.0.0", "bad-test"),
      /Keep a Changelog 2\.0\.0/
    );
  } finally {
    fs.unlinkSync(tmpPath);
  }
});

test("sdk/template/index.ts bundles cleanly as ES2022 ESM", async () => {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, "sdk/template/index.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  });
  assert.equal(result.errors.length, 0);
  assert.ok(result.outputFiles[0].text.length > 50);
});

test("src/shared/extractors.ts parses HLS master playlists, scores titles, deduplicates subtitles, and sorts streams", async () => {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, "src/shared/extractors.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  });
  assert.equal(result.errors.length, 0);

  const dataUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`;
  const mod = await import(dataUrl);

  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,CODECS=\"avc1.4d401f,mp4a.40.2\"",
    "720p/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=23.976",
    "/streams/1080p/index.m3u8?token=abc",
  ].join("\n");

  const variants = mod.parseHlsMasterPlaylist(master, "https://cdn.example.invalid/hls/master.m3u8");
  assert.equal(variants.length, 2);
  assert.equal(variants[0].quality, "1080p");
  assert.equal(variants[0].url, "https://cdn.example.invalid/streams/1080p/index.m3u8?token=abc");
  assert.equal(variants[1].quality, "720p");
  assert.equal(variants[1].url, "https://cdn.example.invalid/hls/720p/index.m3u8");

  assert.equal(
    mod.titleMatcher("Attack on Titan Season 3", { romaji: "Shingeki no Kyojin", english: "Attack on Titan III", anilistId: 99147 }, { anilistId: 99147 }),
    1000
  );
  assert.ok(
    mod.titleMatcher("Attack on Titan III", { english: "Attack on Titan Season 3", year: 2018 }, { targetYear: 2018 }) > 90
  );

  const subs = mod.subtitleDeduplicator([
    { url: "https://a.invalid/en.srt", language: "eng", label: "English", format: "srt", headers: { Referer: "https://a.invalid/" } },
    { url: "https://b.invalid/en.vtt", language: "en", label: "English", format: "vtt", headers: { Referer: "https://b.invalid/" } },
  ]);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].format, "vtt");
  assert.equal(subs[0].headers?.Referer, "https://b.invalid/");

  const sorted = mod.streamSorter([
    { url: "https://cdn.invalid/720.mp4", format: "mp4", quality: "720p", provider: "a", server: "s1", category: "sub" },
    { url: "https://cdn.invalid/720.m3u8", format: "hls", quality: "720p", provider: "a", server: "s2", category: "sub" },
    { url: "https://cdn.invalid/1080.m3u8", format: "hls", quality: "1080p", provider: "a", server: "s3", category: "sub" },
    { url: "https://cdn.invalid/1080.m3u8", format: "hls", quality: "1080p", provider: "a", server: "s3", category: "sub" },
  ]);
  assert.equal(sorted.length, 3);
  assert.equal(sorted[0].quality, "1080p");
  assert.equal(sorted[0].format, "hls");
});
