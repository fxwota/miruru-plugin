import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createHostRuntime } from "../scripts/host-runtime.mjs";
import { loadPluginInQuickJS } from "../scripts/quickjs-sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(ROOT_DIR, "manifest.json");

test("manifest.json v2 schema, SHA-256 integrity, and mirror URLs", () => {
  assert.ok(fs.existsSync(MANIFEST_PATH), "manifest.json must exist after build");
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));

  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.minHostApi, 2);
  assert.equal(manifest.metadataConfig.primaryMetadataSource, "anilist");
  assert.ok(Array.isArray(manifest.plugins) && manifest.plugins.length >= 7);

  const ids = manifest.plugins.map((p) => p.id);
  for (const required of ["anikoto", "kickassanime", "animeheaven", "animegg", "reanime", "allanime", "miruro"]) {
    assert.ok(ids.includes(required), `manifest must include plugin "${required}"`);
  }

  for (const entry of manifest.plugins) {
    assert.equal(entry.apiVersion, 2);
    const bundleAbs = path.join(ROOT_DIR, entry.bundlePath);
    assert.ok(fs.existsSync(bundleAbs), `missing bundle ${entry.bundlePath}`);
    const bytes = fs.readFileSync(bundleAbs);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    assert.equal(entry.sha256, digest, `SHA-256 mismatch for ${entry.id}`);
    assert.equal(entry.sizeBytes, bytes.byteLength);
    assert.ok(entry.mirrors.some((m) => m.includes("cdn.jsdelivr.net")));
    assert.ok(entry.mirrors.some((m) => m.includes("raw.githubusercontent.com")));
  }
});

test("HostBridgeV2 runtime: AES-CBC/GCM, PBKDF2, HMAC, XOR+GZIP, HTML select, TTL cache, cancellation", () => {
  const host = createHostRuntime();
  assert.equal(host.apiVersion, 2);

  // AES-256-CBC roundtrip
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const enc = Buffer.concat([cipher.update("hello miruru v2", "utf8"), cipher.final()]);
  assert.equal(
    host.crypto.aesDecryptUtf8(enc.toString("base64"), key.toString("base64"), iv.toString("base64"), "AES-CBC"),
    "hello miruru v2"
  );

  // AES-256-GCM roundtrip (appended 16-byte tag)
  const gcmIv = crypto.randomBytes(12);
  const gcmCipher = crypto.createCipheriv("aes-256-gcm", key, gcmIv);
  const gcmCt = Buffer.concat([gcmCipher.update('{"ok":true}', "utf8"), gcmCipher.final(), gcmCipher.getAuthTag()]);
  assert.equal(
    host.crypto.aesDecryptUtf8(gcmCt.toString("base64"), key.toString("base64"), gcmIv.toString("base64"), "AES-GCM"),
    '{"ok":true}'
  );

  // PBKDF2 + HMAC + SHA-256
  const dk = host.crypto.pbkdf2Sha256Base64(
    Buffer.from("pw").toString("base64"),
    Buffer.from("salt").toString("base64"),
    1000,
    32
  );
  assert.equal(Buffer.from(dk, "base64").length, 32);
  assert.equal(host.crypto.hmacSha256("sec", "msg", "hex").length, 64);

  // XOR + GZIP roundtrip
  const gz = zlib.gzipSync(Buffer.from('{"catalog":true}', "utf8"));
  const xorKey = Buffer.from("miruro/catalog", "utf8");
  const xored = Buffer.allocUnsafe(gz.length);
  for (let i = 0; i < gz.length; i += 1) xored[i] = gz[i] ^ xorKey[i % xorKey.length];
  assert.equal(host.compress.xorAndGunzipToUtf8(xored.toString("base64"), "miruro/catalog"), '{"catalog":true}');

  // HTML select
  const nodes = host.html.select('<div class="card"><a href="/watch/frieren" data-id="42">Frieren</a></div>', "a[data-id]");
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].attrs["data-id"], "42");
  assert.equal(nodes[0].text, "Frieren");

  // TTL Cache
  host.cache.set("k1", "val1", 5000);
  assert.equal(host.cache.get("k1"), "val1");
  host.cache.delete("k1");
  assert.equal(host.cache.get("k1"), null);

  // Cancellation
  assert.equal(host.isCancelled("tok-1"), false);
  host._cancel("tok-1");
  assert.equal(host.isCancelled("tok-1"), true);
});

test("Real QuickJS WASM sandbox: every dist/*.mjs boots cleanly with ZERO Node/Web globals", async () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));

  for (const entry of manifest.plugins) {
    const qjs = await loadPluginInQuickJS(path.join(ROOT_DIR, entry.bundlePath));
    try {
      assert.equal(qjs.apiVersion, 2, `${entry.id} must export apiVersion=2`);
      assert.equal(qjs.id, entry.id);
      assert.equal(qjs.version, entry.version);

      // Verify QuickJS sandbox truly lacks Node & Web globals
      for (const [globalName, typeVal] of Object.entries(qjs.info.sandboxCheck)) {
        assert.equal(typeVal, "undefined", `QuickJS global ${globalName} must be undefined for ${entry.id}`);
      }

      // Verify required PluginV2 methods
      for (const fn of ["getSettingsSchema", "search", "getEpisodes", "resolveStreams"]) {
        assert.ok(qjs.info.methods.includes(fn), `${entry.id} must implement ${fn}()`);
      }

      const schema = await qjs.getSettingsSchema();
      assert.ok(Array.isArray(schema));
      if (entry.capabilities.supportsCatalog) {
        const sections = await qjs.getCatalogSections();
        assert.ok(Array.isArray(sections) && sections.length > 0, `${entry.id} must expose catalog sections`);
      }
    } finally {
      qjs.dispose();
    }
  }
});
