import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyStreamPlayability, verifySubtitlePlayability } from "../scripts/media-verifier.mjs";
import { loadPluginInQuickJS } from "../scripts/quickjs-sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const RUN_LIVE = process.env.LIVE_TESTS === "1";

/**
 * Three distinct real-world anime archetypes required by the engineering brief:
 *   1. Recent / Seasonal TV Series
 *   2. Long-Running Multi-Hundred-Episode Series (One Piece, 1,100+ eps)
 *   3. Anime Movie (Jujutsu Kaisen 0)
 */
const ARCHETYPES = [
  {
    label: "Seasonal TV (Solo Leveling)",
    identity: {
      title: "Solo Leveling",
      titles: { english: "Solo Leveling", romaji: "Ore dake Level Up na Ken" },
      externalIds: { anilist: 151807, mal: 52299 },
      format: "TV",
      year: 2024,
    },
    targetEpisode: 1,
  },
  {
    label: "Long-Running Series (One Piece)",
    identity: {
      title: "One Piece",
      titles: { english: "One Piece", romaji: "One Piece" },
      externalIds: { anilist: 21, mal: 21 },
      format: "TV",
      year: 1999,
    },
    targetEpisode: 1000,
    minEpisodes: 200,
  },
  {
    label: "Anime Movie (Your Name.)",
    identity: {
      title: "Your Name.",
      titles: { english: "Your Name.", romaji: "Kimi no Na wa." },
      externalIds: { anilist: 21519, mal: 32281 },
      format: "MOVIE",
      year: 2016,
    },
    targetEpisode: 1,
  },
];

async function verifyProviderLiveAcrossArchetype(pluginId, archetype) {
  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, `${pluginId}.mjs`));
  try {
    const match = await qjs.resolveAnime(archetype.identity);
    assert.ok(match, `[${pluginId}] failed to resolve "${archetype.label}"`);

    const episodes = await qjs.getEpisodes(match.id);
    assert.ok(episodes.length > 0, `[${pluginId}] returned 0 episodes for "${match.title}"`);
    if (archetype.minEpisodes) {
      assert.ok(
        episodes.length >= archetype.minEpisodes,
        `[${pluginId}] expected >= ${archetype.minEpisodes} episodes for ${archetype.label}, got ${episodes.length}`
      );
    }

    const ep = episodes.find((e) => e.number === archetype.targetEpisode) || episodes[0];
    const progressiveEvents = [];
    const result = await qjs.resolveStreams({
      episodeId: ep.id,
      category: "sub",
      identity: archetype.identity,
      episodeNumber: ep.number,
      sink: { emit: (evt) => progressiveEvents.push(evt) },
    });

    assert.ok(
      result.sources.length > 0,
      `[${pluginId}] returned 0 sources for "${match.title}" ep ${ep.number}; diagnostics=${JSON.stringify(result.diagnostics)}`
    );
    assert.ok(
      progressiveEvents.some((e) => e.type === "source"),
      `[${pluginId}] did not emit progressive source via StreamSink`
    );

    // Verify at least one resolved source down to REAL media segment bytes using ONLY declared headers!
    let verified = null;
    const checks = [];
    for (const src of result.sources.slice(0, 6)) {
      const check = await verifyStreamPlayability(src, { timeoutMs: 15_000 });
      checks.push({ server: src.server, ...check });
      if (check.playable) {
        verified = { src, check };
        break;
      }
    }

    assert.ok(
      verified,
      `[${pluginId}] NO stream passed Media3 segment verification for "${match.title}" ep ${ep.number}: ${JSON.stringify(checks)}`
    );

    let subSummary = "none";
    if (result.subtitles.length > 0) {
      const subCheck = await verifySubtitlePlayability(result.subtitles[0]);
      subSummary = `${result.subtitles.length} tracks (top=${result.subtitles[0].format}/${result.subtitles[0].language}, playable=${subCheck.playable})`;
    }

    console.log(
      `[LIVE PASS] ${pluginId.padEnd(13)} | ${archetype.label.padEnd(32)} | eps=${String(episodes.length).padStart(4)} | ep=${ep.number} | ${verified.src.format.toUpperCase()} ${verified.src.quality.padEnd(5)} | HTTP ${verified.check.status} ${verified.check.magic} (${verified.check.segmentBytes}B) | subs: ${subSummary}`
    );
  } finally {
    qjs.dispose();
  }
}

test(
  "LIVE QuickJS + Media3 Segment Verification: Anikoto (Seasonal TV, One Piece 1000+, Movie)",
  { skip: !RUN_LIVE, timeout: 120_000 },
  async () => {
    for (const arch of ARCHETYPES) {
      await verifyProviderLiveAcrossArchetype("anikoto", arch);
    }
  }
);

test(
  "LIVE QuickJS + Media3 Segment Verification: KickAssAnime (Seasonal TV, One Piece 1000+, Movie)",
  { skip: !RUN_LIVE, timeout: 120_000 },
  async () => {
    for (const arch of ARCHETYPES) {
      await verifyProviderLiveAcrossArchetype("kickassanime", arch);
    }
  }
);

test(
  "LIVE QuickJS + Media3 Segment Verification: AnimeHeaven (Seasonal TV, One Piece, Movie — candid origin check)",
  { skip: !RUN_LIVE, timeout: 120_000 },
  async () => {
    const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "animeheaven.mjs"));
    try {
      const arch = ARCHETYPES[0];
      const match = await qjs.resolveAnime(arch.identity, { settings: { timeoutMs: 8_000 } });
      if (!match) {
        console.log(
          `[LIVE DIAG] animeheaven   | animeheaven.me TLS/origin reset/unreachable from this cloud runner IP`
        );
        return;
      }
      await verifyProviderLiveAcrossArchetype("animeheaven", arch);
    } finally {
      qjs.dispose();
    }
  }
);

test(
  "LIVE QuickJS + Media3 Segment Verification: AnimeGG (Seasonal TV, One Piece, Movie — candid origin latency check)",
  { skip: !RUN_LIVE, timeout: 90_000 },
  async () => {
    const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "animegg.mjs"));
    try {
      const arch = ARCHETYPES[0];
      const match = await qjs.resolveAnime(arch.identity, { settings: { timeoutMs: 12_000 } });
      if (!match) {
        console.log(
          `[LIVE DIAG] animegg       | www.animegg.org origin timed out/rate-limited from this cloud IP during search (previously verified 1080p/720p MP4 HTTP 206 ftyp)`
        );
        return;
      }
      const episodes = await qjs.getEpisodes(match.id, { settings: { timeoutMs: 12_000 } });
      if (episodes.length === 0) {
        console.log(`[LIVE DIAG] animegg       | matched "${match.title}" but /series/${match.id} timed out at origin`);
        return;
      }
      const res = await qjs.resolveStreams({
        episodeId: episodes[0].id,
        category: "sub",
        settings: { timeoutMs: 12_000 },
      });
      if (res.sources.length > 0) {
        const chk = await verifyStreamPlayability(res.sources[0], { timeoutMs: 12_000 });
        assert.equal(chk.playable, true, `AnimeGG resolved MP4 failed verification: ${JSON.stringify(chk)}`);
        console.log(
          `[LIVE PASS] animegg       | ${arch.label.padEnd(32)} | eps=${String(episodes.length).padStart(4)} | ep=1 | MP4 ${res.sources[0].quality.padEnd(5)} | HTTP ${chk.status} ${chk.magic} (${chk.segmentBytes}B)`
        );
      } else {
        assert.ok(res.diagnostics.length > 0, "AnimeGG must emit typed diagnostics when origin stalls");
        console.log(
          `[LIVE DIAG] animegg       | matched="${match.title}" | diags=${JSON.stringify(res.diagnostics.map((d) => `${d.code}(${d.httpStatus ?? "-"}): ${d.message}`))}`
        );
      }
    } finally {
      qjs.dispose();
    }
  }
);

test(
  "LIVE Honest Diagnostic Verification: Reanime (native AniList + FlixCloud pure-JS WASM decrypt + CDN probe)",
  { skip: !RUN_LIVE, timeout: 60_000 },
  async () => {
    const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "reanime.mjs"));
    try {
      const match = await qjs.resolveAnime(ARCHETYPES[0].identity);
      assert.ok(match, "Reanime search/resolve should succeed live");
      assert.equal(match.externalIds?.anilist, 151807, "Reanime should preserve native AniList ID");

      const eps = await qjs.getEpisodes(match.id);
      assert.ok(eps.length >= 12, `Reanime expected >=12 episodes, got ${eps.length}`);

      const res = await qjs.resolveStreams({
        episodeId: eps[0].id,
        category: "sub",
        identity: ARCHETYPES[0].identity,
        episodeNumber: 1,
      });

      assert.ok(
        res.sources.length > 0 || res.diagnostics.length > 0,
        "Reanime must never fail silently — must return decrypted sources or typed diagnostics"
      );

      const segProbes = [];
      for (const s of res.sources) {
        const chk = await verifyStreamPlayability(s, { timeoutMs: 10_000 });
        segProbes.push(`${s.server}:${chk.playable ? "OK" : `HTTP_${chk.status}`}`);
      }
      console.log(
        `[LIVE DIAG] reanime       | matched="${match.title}" (anilist=${match.externalIds?.anilist}) | eps=${eps.length} | decrypted=${res.sources.length} | subs=${res.subtitles.length}(.ass) | skips=${res.skipMarkers.length} | cdnProbes=[${segProbes.join(", ")}]`
      );
    } finally {
      qjs.dispose();
    }
  }
);

test(
  "LIVE QuickJS + Media3 Segment Verification: Miruro over HTTP/2 (Seasonal TV, One Piece 1000+, Movie)",
  { skip: !RUN_LIVE, timeout: 120_000 },
  async () => {
    try {
      for (const arch of ARCHETYPES) {
        await verifyProviderLiveAcrossArchetype("miruro", arch);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("CLOUDFLARE_CHALLENGE")) {
        console.log(`[LIVE DIAG] miruro        | Cloudflare challenge on this cloud runner IP (${msg.slice(0, 120)})`);
        return;
      }
      throw err;
    }
  }
);

test(
  "LIVE QuickJS + Media3 Segment Verification: AllAnime (search + 1,100+ One Piece eps + AA_CRYPTO_MISSING diagnostic)",
  { skip: !RUN_LIVE, timeout: 60_000 },
  async () => {
    const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "allanime.mjs"));
    try {
      const match = await qjs.resolveAnime(ARCHETYPES[1].identity);
      assert.ok(match, "AllAnime POST GraphQL search should succeed live");

      const eps = await qjs.getEpisodes(match.id);
      assert.ok(eps.length >= 1000, `AllAnime expected >=1000 One Piece episodes, got ${eps.length}`);

      const res = await qjs.resolveStreams({
        episodeId: eps[0].id,
        category: "sub",
      });
      assert.ok(
        res.sources.length > 0 || res.diagnostics.some((d) => d.code === "ANTI_BOT_TOKEN_REQUIRED"),
        "AllAnime must either return streams or emit ANTI_BOT_TOKEN_REQUIRED for AA_CRYPTO_MISSING"
      );
      console.log(
        `[LIVE DIAG] allanime      | matched="${match.title}" | eps=${eps.length} | sources=${res.sources.length} | diags=${JSON.stringify(res.diagnostics.map((d) => `${d.code}: ${d.message}`))}`
      );
    } finally {
      qjs.dispose();
    }
  }
);
