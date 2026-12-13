#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyStreamPlayability, verifySubtitlePlayability } from "./media-verifier.mjs";
import { loadPluginInQuickJS } from "./quickjs-sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(ROOT_DIR, "manifest.json");
const TEMPLATE_DIR = path.join(ROOT_DIR, "sdk", "template");
const PLUGINS_DIR = path.join(ROOT_DIR, "src", "plugins");

function printUsage() {
  console.log(`Miruru Plugin Ecosystem v2 CLI

Usage:
  npm run cli -- doctor                                   Verify manifest, SHA-256, & QuickJS boot for all plugins
  npm run cli -- inspect <id>                             Show plugin metadata, capabilities, and settings schema
  npm run cli -- scaffold <id> "<Display Name>"           Scaffold a new Plugin API v2 provider
  npm run cli -- test <id> "<query>" [--ep=1] [--cat=sub] [--verify]
                                                          Run live search -> episodes -> progressive streams in QuickJS`);
}

function cmdScaffold(args) {
  const id = (args[0] || "").trim().toLowerCase();
  const displayName = (args[1] || id).trim();
  if (!id || !/^[a-z0-9-]+$/.test(id)) {
    console.error("Usage: scaffold <kebab-case-id> \"<Display Name>\"");
    process.exit(1);
  }
  const destDir = path.join(PLUGINS_DIR, id);
  if (fs.existsSync(destDir)) {
    console.error(`Plugin directory already exists: src/plugins/${id}`);
    process.exit(1);
  }
  fs.mkdirSync(destDir, { recursive: true });

  const today = new Date().toISOString().slice(0, 10);
  const templateIndex = fs
    .readFileSync(path.join(TEMPLATE_DIR, "index.ts"), "utf8")
    .replaceAll("../../sdk/v2", "../../../sdk/v2")
    .replaceAll("../../src/core/", "../../core/")
    .replaceAll("example-provider", id)
    .replaceAll("Example Provider", displayName);

  const meta = JSON.parse(fs.readFileSync(path.join(TEMPLATE_DIR, "meta.json"), "utf8"));
  meta.id = id;
  meta.name = displayName;
  meta.enabled = true;

  const changelog = `# Changelog

All notable changes to the **${displayName}** plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - ${today}

### Added
- Initial Plugin API v2 scaffold for ${displayName}.
`;

  fs.writeFileSync(path.join(destDir, "index.ts"), templateIndex, "utf8");
  fs.writeFileSync(path.join(destDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(destDir, "CHANGELOG.md"), changelog, "utf8");

  console.log(`Scaffolded src/plugins/${id}/ (index.ts, meta.json, CHANGELOG.md)`);
  console.log(`Next: npm run build && npm run cli -- test ${id} "Frieren" --verify`);
}

async function cmdDoctor() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error("manifest.json missing. Run `npm run build` first.");
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  console.log(
    `Manifest v${manifest.schemaVersion} (minHostApi=${manifest.minHostApi}, ${manifest.plugins.length} plugins)\n`
  );

  let failures = 0;
  for (const p of manifest.plugins) {
    const absBundle = path.join(ROOT_DIR, p.bundlePath);
    if (!fs.existsSync(absBundle)) {
      console.error(`  [FAIL] ${p.id}: missing ${p.bundlePath}`);
      failures += 1;
      continue;
    }
    const buf = fs.readFileSync(absBundle);
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    if (sha !== p.sha256) {
      console.error(`  [FAIL] ${p.id}: SHA-256 mismatch (manifest=${p.sha256}, actual=${sha})`);
      failures += 1;
      continue;
    }

    const qjs = await loadPluginInQuickJS(absBundle);
    try {
      const schema = await qjs.getSettingsSchema();
      const leakCheck = Object.entries(qjs.info.sandboxCheck).filter(([, t]) => t !== "undefined");
      if (qjs.apiVersion !== 2 || qjs.id !== p.id || leakCheck.length > 0) {
        console.error(
          `  [FAIL] ${p.id}: QuickJS validation failed (api=${qjs.apiVersion}, leaks=${JSON.stringify(leakCheck)})`
        );
        failures += 1;
      } else {
        console.log(
          `  [OK]   ${p.id.padEnd(14)} v${p.version}  ${(p.sizeBytes / 1024).toFixed(1).padStart(5)} KB  tier=${p.healthTier.padEnd(16)} settings=${schema.length}  QuickJS=PURE`
        );
      }
    } finally {
      qjs.dispose();
    }
  }

  if (failures > 0) {
    console.error(`\nDoctor failed with ${failures} issue(s).`);
    process.exit(1);
  }
  console.log("\nAll plugins passed SHA-256 integrity & real QuickJS WASM sandbox boot checks.");
}

async function cmdInspect(args) {
  const id = args[0];
  if (!id) {
    console.error("Usage: inspect <pluginId>");
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const entry = manifest.plugins.find((p) => p.id === id);
  if (!entry) {
    console.error(`Unknown plugin "${id}"`);
    process.exit(1);
  }
  const qjs = await loadPluginInQuickJS(path.join(ROOT_DIR, entry.bundlePath));
  try {
    const schema = await qjs.getSettingsSchema();
    const sections = qjs.info.methods.includes("getCatalogSections")
      ? await qjs.getCatalogSections()
      : [];
    console.log(JSON.stringify({ manifest: entry, settingsSchema: schema, catalogSections: sections }, null, 2));
  } finally {
    qjs.dispose();
  }
}

async function cmdTest(args) {
  const id = args[0];
  const query = args[1];
  if (!id || !query) {
    console.error('Usage: test <pluginId> "<query>" [--ep=1] [--cat=sub] [--verify]');
    process.exit(1);
  }
  let targetEp = 1;
  let category = "sub";
  let doVerify = false;
  for (const flag of args.slice(2)) {
    if (flag.startsWith("--ep=")) targetEp = Number.parseFloat(flag.slice(5)) || 1;
    else if (flag.startsWith("--cat=")) category = flag.slice(6);
    else if (flag === "--verify") doVerify = true;
  }

  const bundlePath = path.join(ROOT_DIR, "dist", `${id}.mjs`);
  if (!fs.existsSync(bundlePath)) {
    console.error(`Bundle not found: dist/${id}.mjs. Run \`npm run build\` first.`);
    process.exit(1);
  }

  const qjs = await loadPluginInQuickJS(bundlePath);
  try {
    console.log(`[QuickJS] Loaded ${qjs.name} (${qjs.id}@${qjs.version})`);
    const t0 = Date.now();
    const results = await qjs.search({ query, limit: 5 });
    console.log(`Search("${query}") -> ${results.length} results in ${Date.now() - t0}ms`);
    if (results.length === 0) return;

    const top = results[0];
    console.log(`  Top match: "${top.title}" (id=${top.id}, score=${top.matchScore})`);

    const t1 = Date.now();
    const eps = await qjs.getEpisodes(top.id);
    console.log(`getEpisodes -> ${eps.length} episodes in ${Date.now() - t1}ms`);
    const ep = eps.find((e) => e.number === targetEp) || eps[0];
    if (!ep) {
      console.log("  No episodes returned.");
      return;
    }

    console.log(`Resolving Episode ${ep.number} (${category}) with progressive StreamSink...`);
    const t2 = Date.now();
    const res = await qjs.resolveStreams({
      episodeId: ep.id,
      category,
      episodeNumber: ep.number,
      sink: {
        emit(evt) {
          const dt = Date.now() - t2;
          if (evt.type === "source") {
            console.log(
              `  [+${dt}ms] SOURCE   ${evt.source.server} (${evt.source.format}/${evt.source.quality}) ${evt.source.url.slice(0, 72)}...`
            );
          } else if (evt.type === "diagnostic") {
            console.log(
              `  [+${dt}ms] DIAG     [${evt.diagnostic.code}] ${evt.diagnostic.message}`
            );
          }
        },
      },
    });

    console.log(
      `\nFinal: ${res.sources.length} source(s), ${res.subtitles.length} subtitle(s), ${res.skipMarkers.length} skip marker(s), ${res.diagnostics.length} diagnostic(s) in ${res.elapsedMs}ms`
    );

    if (doVerify && res.sources.length > 0) {
      const check = await verifyStreamPlayability(res.sources[0]);
      console.log("Media3 Segment Verification (exact declared headers only):", check);
      if (res.subtitles.length > 0) {
        const subCheck = await verifySubtitlePlayability(res.subtitles[0]);
        console.log("Subtitle Verification:", subCheck);
      }
    }
  } finally {
    qjs.dispose();
  }
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case "doctor":
    await cmdDoctor();
    break;
  case "inspect":
    await cmdInspect(rest);
    break;
  case "scaffold":
    cmdScaffold(rest);
    break;
  case "test":
    await cmdTest(rest);
    break;
  default:
    printUsage();
    break;
}
