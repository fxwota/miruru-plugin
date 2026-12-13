#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PLUGINS_DIR = path.join(ROOT_DIR, "src", "plugins");
const DIST_DIR = path.join(ROOT_DIR, "dist");
const MANIFEST_PATH = path.join(ROOT_DIR, "manifest.json");
const ROOT_PKG_PATH = path.join(ROOT_DIR, "package.json");
const ROOT_CHANGELOG_PATH = path.join(ROOT_DIR, "CHANGELOG.md");

const REPO_SLUG = process.env.MIRURU_REPO_SLUG || "miruru-app/miruru-plugin";
const REPO_BRANCH = process.env.MIRURU_REPO_BRANCH || "main";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const VALID_HEALTH_TIERS = new Set(["verified", "degraded", "residential_only"]);
const VALID_TRANSPORTS = new Set(["https", "http2"]);
const VALID_CATEGORIES = new Set(["sub", "dub", "raw"]);

/**
 * Patterns forbidden inside compiled QuickJS dist/*.mjs bundles.
 * Any match means a Node.js or browser-only global leaked into the plugin bundle.
 */
const FORBIDDEN_BUNDLE_PATTERNS = [
  { name: "node:* import", re: /\bfrom\s*["']node:|\brequire\s*\(\s*["']node:/ },
  { name: "CommonJS require()", re: /\brequire\s*\(/ },
  { name: "Node process global", re: /\bprocess\.(env|versions|cwd|exit|nextTick)\b/ },
  { name: "Node Buffer global", re: /\bBuffer\.(from|alloc|concat|isBuffer)\b/ },
  { name: "Browser fetch()", re: /(?:^|[^.\w$])fetch\s*\(/ },
  { name: "Web URL constructor", re: /\bnew\s+URL\s*\(/ },
  { name: "Web URLSearchParams", re: /\bnew\s+URLSearchParams\s*\(/ },
  { name: "Web TextEncoder/Decoder", re: /\bnew\s+Text(?:Encoder|Decoder)\s*\(/ },
  { name: "WebAssembly global", re: /\bWebAssembly\b/ },
  { name: "Browser atob/btoa", re: /(?:^|[^.\w$])(?:atob|btoa)\s*\(/ },
];

function fail(msg) {
  console.error(`[build] ERROR: ${msg}`);
  process.exit(1);
}

function assertSemver(version, label) {
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    fail(`${label}: "${version}" is not a valid SemVer 2.0.0 version.`);
  }
}

function validateChangelog(filePath, expectedVersion, label) {
  if (!fs.existsSync(filePath)) {
    fail(`${label}: missing CHANGELOG.md at ${path.relative(ROOT_DIR, filePath)}`);
  }
  const content = fs.readFileSync(filePath, "utf8");
  if (!/^## \[Unreleased\]/m.test(content)) {
    fail(`${label}: CHANGELOG.md must contain a "## [Unreleased]" heading (Keep a Changelog 2.0.0).`);
  }
  const escapedVersion = expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versionRe = new RegExp(`^## \\[${escapedVersion}\\] - \\d{4}-\\d{2}-\\d{2}\\b`, "m");
  if (!versionRe.test(content)) {
    fail(
      `${label}: CHANGELOG.md must contain a release heading "## [${expectedVersion}] - YYYY-MM-DD".`
    );
  }
}

function validatePluginMeta(meta, dirName) {
  const label = `src/plugins/${dirName}/meta.json`;
  if (!meta || typeof meta !== "object") fail(`${label}: must be a JSON object.`);
  if (meta.id !== dirName) {
    fail(`${label}: "id" (${meta.id}) must match directory name "${dirName}".`);
  }
  assertSemver(meta.version, label);
  for (const field of ["name", "description", "author"]) {
    if (typeof meta[field] !== "string" || meta[field].trim().length === 0) {
      fail(`${label}: missing or empty string field "${field}".`);
    }
  }
  if (!VALID_TRANSPORTS.has(meta.transport)) {
    fail(`${label}: invalid transport "${meta.transport}" (expected "https" | "http2").`);
  }
  if (!VALID_HEALTH_TIERS.has(meta.healthTier)) {
    fail(`${label}: invalid healthTier "${meta.healthTier}".`);
  }
  if (typeof meta.priority !== "number" || !Number.isFinite(meta.priority)) {
    fail(`${label}: "priority" must be a finite number.`);
  }
  if (!Array.isArray(meta.supportedCategories) || meta.supportedCategories.length === 0) {
    fail(`${label}: "supportedCategories" must be a non-empty array.`);
  }
  for (const cat of meta.supportedCategories) {
    if (!VALID_CATEGORIES.has(cat)) {
      fail(`${label}: invalid category "${cat}".`);
    }
  }
  if (!meta.capabilities || typeof meta.capabilities !== "object") {
    fail(`${label}: missing "capabilities" object.`);
  }
  const requiredCaps = [
    "supportsCatalog",
    "supportsSearch",
    "supportsIdentityResolve",
    "supportsEpisodes",
    "supportsStreams",
    "supportsProgressiveStreams",
    "supportsSubtitles",
    "supportsAssSubtitles",
    "supportsSkipMarkers",
    "requiresWebView",
  ];
  for (const cap of requiredCaps) {
    if (typeof meta.capabilities[cap] !== "boolean") {
      fail(`${label}: capabilities.${cap} must be a boolean.`);
    }
  }
}

function scanQuickJsPurity(code, pluginId) {
  for (const check of FORBIDDEN_BUNDLE_PATTERNS) {
    const match = code.match(check.re);
    if (match) {
      fail(
        `QuickJS sandbox leak in dist/${pluginId}.mjs: matched forbidden ${check.name} ("${match[0]}")`
      );
    }
  }
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(ROOT_PKG_PATH, "utf8"));
  assertSemver(pkg.version, "package.json");
  validateChangelog(ROOT_CHANGELOG_PATH, pkg.version, "root");

  if (!fs.existsSync(PLUGINS_DIR)) {
    fail("src/plugins directory not found.");
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });

  const pluginDirs = fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();

  if (pluginDirs.length === 0) {
    fail("No plugins found under src/plugins/.");
  }

  const builtFiles = new Set();
  const manifestPlugins = [];

  for (const dirName of pluginDirs) {
    const pluginDir = path.join(PLUGINS_DIR, dirName);
    const metaPath = path.join(pluginDir, "meta.json");
    const changelogPath = path.join(pluginDir, "CHANGELOG.md");
    const entryTs = path.join(pluginDir, "index.ts");
    const entryJs = path.join(pluginDir, "index.js");
    const entryPoint = fs.existsSync(entryTs) ? entryTs : fs.existsSync(entryJs) ? entryJs : null;

    if (!fs.existsSync(metaPath)) fail(`src/plugins/${dirName}: missing meta.json`);
    if (!entryPoint) fail(`src/plugins/${dirName}: missing index.ts or index.js`);

    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    validatePluginMeta(meta, dirName);
    validateChangelog(changelogPath, meta.version, `plugin:${dirName}`);

    const outFileName = `${meta.id}.mjs`;
    const outPath = path.join(DIST_DIR, outFileName);
    builtFiles.add(outFileName);

    await esbuild.build({
      entryPoints: [entryPoint],
      outfile: outPath,
      bundle: true,
      minify: true,
      format: "esm",
      target: "es2022",
      platform: "neutral",
      mainFields: ["module", "main"],
      legalComments: "none",
      banner: {
        js: `/* Miruru Plugin API v2 | ${meta.id}@${meta.version} */`,
      },
    });

    const bundleBuffer = fs.readFileSync(outPath);
    const bundleText = bundleBuffer.toString("utf8");
    scanQuickJsPurity(bundleText, meta.id);

    const sha256 = crypto.createHash("sha256").update(bundleBuffer).digest("hex");
    const bundlePath = `dist/${outFileName}`;
    const rawUrl = `https://raw.githubusercontent.com/${REPO_SLUG}/${REPO_BRANCH}/${bundlePath}`;
    const jsdelivrUrl = `https://cdn.jsdelivr.net/gh/${REPO_SLUG}@${REPO_BRANCH}/${bundlePath}`;
    const changelogUrl = `https://raw.githubusercontent.com/${REPO_SLUG}/${REPO_BRANCH}/src/plugins/${meta.id}/CHANGELOG.md`;

    manifestPlugins.push({
      ...meta,
      apiVersion: 2,
      sha256,
      sizeBytes: bundleBuffer.byteLength,
      bundlePath,
      url: rawUrl,
      mirrors: [jsdelivrUrl, rawUrl],
      changelogUrl,
    });

    console.log(
      `[build] ${meta.id.padEnd(14)} v${meta.version}  ${(bundleBuffer.byteLength / 1024).toFixed(1).padStart(5)} KB  tier=${meta.healthTier.padEnd(16)} sha256=${sha256.slice(0, 12)}...`
    );
  }

  // Clean stale bundles from dist/
  for (const existing of fs.readdirSync(DIST_DIR)) {
    if (existing.endsWith(".mjs") && !builtFiles.has(existing)) {
      fs.unlinkSync(path.join(DIST_DIR, existing));
      console.log(`[build] Removed stale bundle dist/${existing}`);
    }
  }

  manifestPlugins.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const manifest = {
    schemaVersion: 2,
    minHostApi: 2,
    generatedBy: `miruru-plugin@${pkg.version}`,
    repository: {
      slug: REPO_SLUG,
      branch: REPO_BRANCH,
    },
    metadataConfig: {
      primaryMetadataSource: "anilist",
      anilistGraphqlUrl: "https://graphql.anilist.co",
      anizipBaseUrl: "https://api.ani.zip",
      aniskipBaseUrl: "https://api.aniskip.com",
    },
    plugins: manifestPlugins,
  };

  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`[build] Wrote manifest.json (schemaVersion=2, ${manifestPlugins.length} plugins)`);
}

main().catch((err) => {
  console.error("[build] Fatal error:", err);
  process.exit(1);
});
