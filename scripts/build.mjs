#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_PLUGINS_DIR = path.join(ROOT_DIR, "src", "plugins");
const DIST_DIR = path.join(ROOT_DIR, "dist");
const MANIFEST_PATH = path.join(ROOT_DIR, "manifest.json");
const ROOT_PKG_PATH = path.join(ROOT_DIR, "package.json");
const ROOT_CHANGELOG_PATH = path.join(ROOT_DIR, "CHANGELOG.md");

const REPO_SLUG = "rawsilex/miruru-plugin";
const REPO_BRANCH = "main";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const ALLOWED_KAC_SECTIONS = new Set([
  "Added",
  "Changed",
  "Deprecated",
  "Removed",
  "Fixed",
  "Security",
]);

const REQUIRED_CAPABILITY_KEYS = [
  "supportsSearch",
  "supportsEpisodes",
  "supportsStreams",
  "supportsSubtitles",
  "supportsSkipTimes",
];

function normalizeCapabilities(raw, pluginId) {
  if (!raw || typeof raw !== "object") {
    throw new Error(`Plugin "${pluginId}" meta.json missing capabilities object`);
  }
  const out = {};
  for (const key of REQUIRED_CAPABILITY_KEYS) {
    if (typeof raw[key] !== "boolean") {
      throw new Error(`Plugin "${pluginId}" meta.capabilities.${key} must be boolean`);
    }
    out[key] = raw[key];
  }
  return out;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Validates Keep a Changelog 2.0.0 structure and matching SemVer release section.
 */
export function validateKeepAChangelog(changelogPath, expectedVersion, label) {
  if (!fs.existsSync(changelogPath)) {
    throw new Error(`${label}: missing CHANGELOG.md at ${changelogPath}`);
  }
  const content = fs.readFileSync(changelogPath, "utf8");

  if (!/^#\s+Changelog\b/m.test(content)) {
    throw new Error(`${label}: CHANGELOG.md must begin with "# Changelog"`);
  }
  if (!content.includes("keepachangelog.com/en/2.0.0")) {
    throw new Error(`${label}: CHANGELOG.md must reference Keep a Changelog 2.0.0`);
  }
  if (!content.includes("semver.org/spec/v2.0.0")) {
    throw new Error(`${label}: CHANGELOG.md must reference Semantic Versioning 2.0.0`);
  }
  if (!/^##\s+\[Unreleased\]/m.test(content)) {
    throw new Error(`${label}: CHANGELOG.md must contain "## [Unreleased]"`);
  }

  const versionHeadingRe = new RegExp(
    `^##\\s+\\[${escapeRegExp(expectedVersion)}\\]\\s+-\\s+\\d{4}-\\d{2}-\\d{2}$`,
    "m"
  );
  if (!versionHeadingRe.test(content)) {
    throw new Error(
      `${label}: CHANGELOG.md must contain "## [${expectedVersion}] - YYYY-MM-DD"`
    );
  }

  for (const match of content.matchAll(/^###\s+(.+)$/gm)) {
    const section = match[1].trim();
    if (!ALLOWED_KAC_SECTIONS.has(section)) {
      throw new Error(
        `${label}: invalid Keep a Changelog section "### ${section}"`
      );
    }
  }

  if (!/^\[Unreleased\]:\s+https?:\/\//m.test(content)) {
    throw new Error(`${label}: CHANGELOG.md missing [Unreleased] comparison link`);
  }
  const versionLinkRe = new RegExp(
    `^\\[${escapeRegExp(expectedVersion)}\\]:\\s+https?:\\/\\/`,
    "m"
  );
  if (!versionLinkRe.test(content)) {
    throw new Error(`${label}: CHANGELOG.md missing [${expectedVersion}] release link`);
  }
}

export function discoverPlugins() {
  if (!fs.existsSync(SRC_PLUGINS_DIR)) {
    throw new Error(`Missing plugins directory: ${SRC_PLUGINS_DIR}`);
  }

  const entries = fs.readdirSync(SRC_PLUGINS_DIR, { withFileTypes: true });
  const plugins = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (!PLUGIN_ID_RE.test(id)) {
      throw new Error(`Invalid plugin folder name "${id}" (expected lowercase alphanumeric/dashes)`);
    }

    const dir = path.join(SRC_PLUGINS_DIR, id);
    const tsEntry = path.join(dir, "index.ts");
    const jsEntry = path.join(dir, "index.js");
    const entryFile = fs.existsSync(tsEntry) ? tsEntry : fs.existsSync(jsEntry) ? jsEntry : null;
    if (!entryFile) {
      throw new Error(`Plugin "${id}" missing index.ts or index.js`);
    }

    const metaFile = path.join(dir, "meta.json");
    if (!fs.existsSync(metaFile)) {
      throw new Error(`Plugin "${id}" missing meta.json`);
    }

    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (meta.id !== id) {
      throw new Error(`Plugin meta.id "${meta.id}" must match folder name "${id}"`);
    }
    if (!SEMVER_RE.test(String(meta.version || ""))) {
      throw new Error(`Plugin "${id}" has invalid SemVer 2.0.0 version "${meta.version}"`);
    }
    if (meta.transport !== "http2" && meta.transport !== "https") {
      throw new Error(`Plugin "${id}" meta.transport must be "http2" or "https"`);
    }
    if (typeof meta.priority !== "number" || !Number.isFinite(meta.priority)) {
      throw new Error(`Plugin "${id}" meta.priority must be a finite number`);
    }
    meta.capabilities = normalizeCapabilities(meta.capabilities, id);

    validateKeepAChangelog(path.join(dir, "CHANGELOG.md"), meta.version, `plugin:${id}`);
    plugins.push({ id, dir, entryFile, meta });
  }

  plugins.sort((a, b) => b.meta.priority - a.meta.priority || a.id.localeCompare(b.id));
  return plugins;
}

async function bundlePlugin(plugin) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outFile = path.join(DIST_DIR, `${plugin.id}.mjs`);

  await esbuild.build({
    entryPoints: [plugin.entryFile],
    bundle: true,
    outfile: outFile,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: "es2022",
    minify: true,
    sourcemap: false,
    legalComments: "none",
    banner: {
      js: `/* ${plugin.meta.name} v${plugin.meta.version} | Miruru PluginApiV1 (ESM ES2022) */`,
    },
  });

  const code = fs.readFileSync(outFile, "utf8");
  if (/from\s*["']node:|require\(\s*["']node:/.test(code)) {
    throw new Error(`Plugin "${plugin.id}" bundle contains forbidden Node.js built-in imports`);
  }

  const bytes = fs.readFileSync(outFile);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { outFile, sha256, sizeBytes: bytes.byteLength };
}

function buildManifest(builtPlugins) {
  return {
    schemaVersion: 1,
    minHostApi: 1,
    metadataConfig: {
      primaryMetadataSource: "anilist",
      anilistGraphqlUrl: "https://graphql.anilist.co",
      anizipBaseUrl: "https://api.ani.zip",
      aniskipBaseUrl: "https://api.aniskip.com/v2",
    },
    plugins: builtPlugins.map(({ plugin, sha256, sizeBytes }) => {
      const bundlePath = `dist/${plugin.id}.mjs`;
      return {
        id: plugin.meta.id,
        name: plugin.meta.name,
        description: plugin.meta.description,
        version: plugin.meta.version,
        author: plugin.meta.author || "rawsilex",
        transport: plugin.meta.transport,
        priority: plugin.meta.priority,
        enabled: plugin.meta.enabled !== false,
        hasSettings: Boolean(plugin.meta.hasSettings),
        supportedCategories: plugin.meta.supportedCategories || ["sub", "dub"],
        contentLanguage: plugin.meta.contentLanguage || ["en", "ja"],
        capabilities: plugin.meta.capabilities,
        sha256,
        sizeBytes,
        bundlePath,
        url: `https://raw.githubusercontent.com/${REPO_SLUG}/${REPO_BRANCH}/${bundlePath}`,
        mirrors: [
          `https://cdn.jsdelivr.net/gh/${REPO_SLUG}@${REPO_BRANCH}/${bundlePath}`,
        ],
      };
    }),
  };
}

export async function runBuild() {
  const pkg = JSON.parse(fs.readFileSync(ROOT_PKG_PATH, "utf8"));
  if (!SEMVER_RE.test(String(pkg.version || ""))) {
    throw new Error(`Root package.json has invalid SemVer version "${pkg.version}"`);
  }
  validateKeepAChangelog(ROOT_CHANGELOG_PATH, pkg.version, "root");

  const plugins = discoverPlugins();
  if (plugins.length === 0) {
    throw new Error("No plugins discovered under src/plugins/*");
  }

  // Remove stale bundles from dist/ that no longer have a source plugin
  if (fs.existsSync(DIST_DIR)) {
    const activeFiles = new Set(plugins.map((p) => `${p.id}.mjs`));
    for (const file of fs.readdirSync(DIST_DIR)) {
      if (file.endsWith(".mjs") && !activeFiles.has(file)) {
        fs.unlinkSync(path.join(DIST_DIR, file));
      }
    }
  }

  const builtPlugins = [];
  for (const plugin of plugins) {
    const result = await bundlePlugin(plugin);
    builtPlugins.push({ plugin, ...result });
    console.log(
      `Built ${plugin.id}@${plugin.meta.version} -> dist/${plugin.id}.mjs (${(result.sizeBytes / 1024).toFixed(2)} KB, sha256=${result.sha256.slice(0, 12)}...)`
    );
  }

  const manifest = buildManifest(builtPlugins);
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`Generated manifest.json (${manifest.plugins.length} plugins)`);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBuild().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
