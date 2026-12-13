import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { clearGlobalHost, createHostMock, installGlobalHost } from "../scripts/host-mock.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function encodeMiruroPayload(obj) {
  const jsonBuf = Buffer.from(JSON.stringify(obj), "utf8");
  const gz = zlib.gzipSync(jsonBuf);
  const key = Buffer.from("miruro/catalog", "utf8");
  const out = Buffer.allocUnsafe(gz.length);
  for (let i = 0; i < gz.length; i++) {
    out[i] = gz[i] ^ key[i % key.length];
  }
  return out;
}

function encodeAllAnimeXor56(str) {
  let hex = "--";
  for (let i = 0; i < str.length; i++) {
    hex += (str.charCodeAt(i) ^ 56).toString(16).padStart(2, "0");
  }
  return hex;
}

async function loadBundle(id) {
  const bundlePath = path.join(ROOT_DIR, "dist", `${id}.mjs`);
  assert.ok(fs.existsSync(bundlePath), `Bundle missing: ${bundlePath}`);
  const mod = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`);
  return mod;
}

test("Miruro offline: binary XOR+gzip search enforces limit=15, origin failover, episodes?limit=10000, and config SSR fallback", async () => {
  const miruro = await loadBundle("miruro");
  miruro.clearMiruroCache();

  const seenUrls = [];
  const host = createHostMock({
    mockHandler(url) {
      seenUrls.push(url);
      const parsed = new URL(url);

      // Failover check: miruro.cx fails with 503 -> miruro.bz succeeds
      if (parsed.hostname === "www.miruro.cx" && parsed.pathname === "/api/v1/anime") {
        return { status: 503, body: "upstream unavailable" };
      }

      if (parsed.pathname === "/api/v1/anime") {
        assert.equal(parsed.searchParams.get("limit"), "15");
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          body: encodeMiruroPayload({
            data: [
              {
                id: "frieren-154587",
                title: {
                  romaji: "Sousou no Frieren",
                  english: "Frieren: Beyond Journey's End",
                  native: "葬送のフリーレン",
                },
                season_year: 2023,
                episode_count: 28,
                popularity: 420000,
                average_score: 91,
                cover_url: "https://cdn.example.invalid/frieren.jpg",
                genres: ["Adventure", "Drama", "Fantasy"],
                external_ids: { anilist: ["154587"], mal: ["52991"] },
              },
            ],
          }),
        };
      }

      if (parsed.pathname === "/api/v1/anime/frieren-154587/episodes") {
        assert.equal(parsed.searchParams.get("limit"), "10000");
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          body: encodeMiruroPayload({
            data: [
              {
                episode_number: 2,
                title: "It Didn't Have to Be Magic...",
                canon_type: "recap",
                duration_seconds: 1440,
                skip_times: [{ kind: "op", start_seconds: 42.5, end_seconds: 132.5 }],
              },
              {
                episode_number: 1,
                title: "The Journey's End",
                canon_type: "canon",
                duration_seconds: 1440,
                skip_times: [
                  { kind: "op", start_seconds: 90, end_seconds: 180 },
                  { kind: "ed", start_seconds: 1320, end_seconds: 1410 },
                ],
              },
            ],
          }),
        };
      }

      if (parsed.pathname === "/api/v1/anime/frieren-154587") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "frieren-154587",
            episode_counts: { sub: 28, dub: 28 },
          }),
        };
      }

      return { status: 404, body: "not found" };
    },
  });

  installGlobalHost(host);
  try {
    const results = await miruro.search({ query: "Frieren" });
    assert.equal(results.length, 1);
    assert.equal(results[0].id, "frieren-154587");
    assert.equal(results[0].externalIds.anilist, 154587);
    assert.ok(seenUrls.some((u) => u.startsWith("https://www.miruro.cx/api/v1/anime")));
    assert.ok(seenUrls.some((u) => u.startsWith("https://www.miruro.bz/api/v1/anime?q=Frieren&limit=15")));

    const episodes = await miruro.getEpisodes("frieren-154587");
    assert.equal(episodes.length, 2);
    assert.equal(episodes[0].number, 1);
    assert.equal(episodes[0].id, "frieren-154587::1");
    assert.equal(episodes[0].hasSub, true);
    assert.equal(episodes[0].hasDub, true);
    assert.deepEqual(episodes[0].skipTimes, [
      { kind: "intro", startSeconds: 90, endSeconds: 180 },
      { kind: "outro", startSeconds: 1320, endSeconds: 1410 },
    ]);
    assert.equal(episodes[1].isRecap, true);
  } finally {
    clearGlobalHost();
  }
});

test("Miruro offline: /play ranks icarus > anikoto > kickassanime > aniwaves, filters embeds, deduplicates subtitles (.ass/.ssa/.vtt/.srt + headers), and extracts skipTimes", async () => {
  const miruro = await loadBundle("miruro");
  miruro.clearMiruroCache();

  const host = createHostMock({
    mockHandler(url) {
      const parsed = new URL(url);

      // Force /api/config failure so SSR HTML fallback is exercised
      if (parsed.pathname === "/api/config") {
        return { status: 500, body: "error" };
      }

      if (parsed.pathname === "/") {
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: `<html><script>window.__SSR_CONFIG__ = ${JSON.stringify({
            providerOrder: ["icarus", "anikoto", "kickassanime", "aniwaves"],
            streaming: {
              icarus: { label: "sun" },
              anikoto: { label: "bee" },
              kickassanime: { label: "hop" },
              aniwaves: { label: "knob" },
            },
          })};</script></html>`,
        };
      }

      if (parsed.pathname === "/api/v1/anime/frieren-154587/episodes/1/play") {
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          body: encodeMiruroPayload({
            episode_number: 1,
            tracks: [
              {
                track: "ssub",
                providers: [
                  {
                    provider: "aniwaves",
                    intro: { start: 88, end: 178 },
                    subtitles: [
                      {
                        language: "eng",
                        label: "English / ASS",
                        file: "https://sub.aniwaves.invalid/en.srt",
                        format: "srt",
                      },
                      {
                        language: "spa",
                        label: "Spanish",
                        file: "https://sub.aniwaves.invalid/es.ssa",
                        format: "ssa",
                      },
                    ],
                    servers: [
                      {
                        server: "embed-only-server",
                        embed: { url: "https://embed.invalid/e/123" },
                        streams: [{ url: "https://embed.invalid/e/123", format: "embed" }],
                      },
                      {
                        server: "hd-1",
                        headers: { Referer: "https://aniwaves.invalid/" },
                        streams: [{ url: "https://cdn.aniwaves.invalid/master.m3u8", format: "hls", quality: "1080p" }],
                      },
                    ],
                  },
                  {
                    provider: "kickassanime",
                    outro: { start: 1320, end: 1410 },
                    subtitles: [
                      {
                        language: "en",
                        label: "English",
                        file: "https://sub.kaa.invalid/en.ass",
                        format: "ass",
                      },
                    ],
                    servers: [
                      {
                        server: "birdstream",
                        headers: { Referer: "https://kaa.invalid/" },
                        streams: [{ url: "https://cdn.kaa.invalid/master.m3u8", format: "hls", quality: "1080p" }],
                      },
                    ],
                  },
                  {
                    provider: "anikoto",
                    recap: { start: 0, end: 45 },
                    subtitles: [
                      {
                        language: "en",
                        label: "English",
                        file: "https://sub.anikoto.invalid/en.vtt",
                        format: "vtt",
                        default: true,
                      },
                    ],
                    servers: [
                      {
                        server: "vidstream-1",
                        headers: { Referer: "https://anikoto.invalid/" },
                        streams: [{ url: "https://cdn.anikoto.invalid/master.m3u8", format: "hls", quality: "1080p" }],
                      },
                    ],
                  },
                  {
                    provider: "icarus",
                    servers: [
                      {
                        server: "vault-6",
                        headers: { Referer: "https://icarus.invalid/" },
                        streams: [{ url: "https://vault6.icarus.invalid/slow.mp4", format: "mp4", quality: "720p" }],
                      },
                      {
                        server: "icarus-3",
                        headers: { Referer: "https://icarus.invalid/", Origin: "https://icarus.invalid" },
                        streams: [{ url: "https://cdn.icarus.invalid/master.m3u8", format: "hls", quality: "1080p" }],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        };
      }

      return { status: 404, body: "not found" };
    },
  });

  installGlobalHost(host);
  try {
    const res = await miruro.getStreams("frieren-154587::1", "sub", {
      hideVaultSlow: true,
    });

    // Embed-only stream must be filtered out; vault-6 hidden when hideVaultSlow=true
    assert.equal(
      res.sources.some((s) => s.url.includes("embed.invalid")),
      false,
      "Embed-only URLs must be excluded"
    );
    assert.equal(
      res.sources.some((s) => s.server === "vault-6"),
      false,
      "vault-6 should be hidden when hideVaultSlow=true"
    );

    // Priority order: icarus > anikoto > kickassanime > aniwaves
    assert.deepEqual(
      res.sources.map((s) => s.provider),
      ["icarus", "anikoto", "kickassanime", "aniwaves"]
    );
    assert.equal(res.sources[0].providerAlias, "sun");
    assert.equal(res.sources[0].headers?.Origin, "https://icarus.invalid");

    // Cross-provider subtitle deduplication: English (.vtt beats .ass and .srt) + Spanish (.ssa)
    assert.equal(res.subtitles.length, 2);
    const enSub = res.subtitles.find((s) => s.language === "en");
    const esSub = res.subtitles.find((s) => s.language === "es");
    assert.ok(enSub);
    assert.equal(enSub.format, "vtt");
    assert.equal(enSub.headers?.Referer, "https://anikoto.invalid/");
    assert.ok(esSub);
    assert.equal(esSub.format, "ssa");
    assert.equal(esSub.headers?.Referer, "https://aniwaves.invalid/");

    // Check preferAssSubtitles=true chooses .ass over .vtt
    const resAss = await miruro.getStreams("frieren-154587::1", "sub", {
      preferAssSubtitles: true,
    });
    const enAss = resAss.subtitles.find((s) => s.language === "en");
    assert.equal(enAss?.format, "ass");
    assert.equal(enAss?.headers?.Referer, "https://kaa.invalid/");

    // SkipTimes extracted across providers
    assert.deepEqual(res.skipTimes, [
      { kind: "recap", startSeconds: 0, endSeconds: 45 },
      { kind: "outro", startSeconds: 1320, endSeconds: 1410 },
      { kind: "intro", startSeconds: 88, endSeconds: 178 },
    ]);
  } finally {
    clearGlobalHost();
  }
});

test("AllAnime offline: GraphQL search, episodes, XOR-56 source decoding, and clock.json streams", async () => {
  const allanime = await loadBundle("allanime");
  const encodedClock = encodeAllAnimeXor56("/apivtwo/clock?id=test123");

  const host = createHostMock({
    mockHandler(url, opts) {
      if (url === "https://api.allanime.day/api") {
        const body = JSON.parse(opts.body);
        if (body.query.includes("shows(")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              data: {
                shows: {
                  edges: [
                    {
                      _id: "qpeexkeTa7DzLjRnp",
                      name: "Sousou no Frieren 2nd Season",
                      englishName: "Frieren: Beyond Journey's End Season 2",
                      nativeName: "葬送のフリーレン 第2期",
                      thumbnail: "https://s4.anilist.co/cover.jpg",
                      score: 8.83,
                      type: "TV",
                      status: "Finished",
                      season: { quarter: "Winter", year: 2026 },
                      episodeCount: "10",
                      availableEpisodesDetail: { sub: ["1", "2"], dub: ["1"] },
                    },
                  ],
                },
              },
            }),
          };
        }

        if (body.query.includes("show(")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              data: {
                show: {
                  _id: "qpeexkeTa7DzLjRnp",
                  availableEpisodesDetail: { sub: ["2", "1"], dub: ["1"] },
                },
              },
            }),
          };
        }

        if (body.query.includes("episodeInfos(")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              data: {
                episodeInfos: [
                  {
                    episodeIdNum: 1,
                    thumbnails: ["mcovers/ep_tbs/1_tb.webp"],
                    vidInforssub: { vidDuration: 1440.4 },
                    uploadDates: { sub: "2026-01-16T15:11:04.000Z" },
                  },
                ],
              },
            }),
          };
        }

        if (body.query.includes("episode(")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              data: {
                episode: {
                  episodeString: "1",
                  sourceUrls: [
                    { sourceName: "Default", sourceUrl: encodedClock },
                    { sourceName: "Mp4upload", sourceUrl: "https://www.mp4upload.com/embed-xyz.html" },
                  ],
                },
              },
            }),
          };
        }
      }

      if (url === "https://allanime.day/apivtwo/clock.json?id=test123") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            links: [
              { link: "https://cdn.allanime.invalid/720.mp4", mp4: true, resolutionStr: "720p" },
              { link: "https://cdn.allanime.invalid/1080/master.m3u8", hls: true, resolutionStr: "1080p" },
            ],
            subtitles: [
              {
                url: "https://cdn.allanime.invalid/en.vtt",
                lang: "en",
                label: "English",
                format: "vtt",
                default: true,
              },
            ],
          }),
        };
      }

      return { status: 404, body: "not found" };
    },
  });

  installGlobalHost(host);
  try {
    const results = await allanime.search({ query: "Frieren" });
    assert.equal(results.length, 1);
    assert.equal(results[0].id, "qpeexkeTa7DzLjRnp");
    assert.equal(results[0].year, 2026);
    assert.equal(results[0].score, 88);

    const episodes = await allanime.getEpisodes("qpeexkeTa7DzLjRnp");
    assert.equal(episodes.length, 2);
    assert.equal(episodes[0].id, "qpeexkeTa7DzLjRnp::1");
    assert.equal(episodes[0].hasSub, true);
    assert.equal(episodes[0].hasDub, true);
    assert.equal(episodes[0].durationSeconds, 1440);
    assert.equal(episodes[1].hasDub, false);

    const streamRes = await allanime.getStreams("qpeexkeTa7DzLjRnp::1", "sub");
    assert.equal(streamRes.sources.length, 2);
    assert.equal(streamRes.sources[0].format, "hls");
    assert.equal(streamRes.sources[0].quality, "1080p");
    assert.equal(streamRes.sources[1].format, "mp4");
    assert.equal(streamRes.subtitles.length, 1);
    assert.equal(streamRes.subtitles[0].language, "en");
  } finally {
    clearGlobalHost();
  }
});

test("AllAnime v1.1.0 offline: parallel mirror tolerance, HLS master playlist expansion, and movie episode fallback", async () => {
  const allanime = await loadBundle("allanime");
  const goodClock = encodeAllAnimeXor56("/apivtwo/clock?id=good");
  const deadClock = encodeAllAnimeXor56("/apivtwo/clock?id=dead");

  const host = createHostMock({
    mockHandler(url, opts) {
      if (url === "https://api.allanime.day/api") {
        const body = JSON.parse(opts.body);
        if (body.query.includes("show(")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              data: {
                show: {
                  _id: "movie-1",
                  name: "Kimi no Na wa.",
                  englishName: "Your Name",
                  type: "Movie",
                  availableEpisodes: { sub: 1, dub: 1 },
                  availableEpisodesDetail: { sub: [], dub: [] },
                },
              },
            }),
          };
        }
        if (body.query.includes("episode(")) {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              data: {
                episode: {
                  episodeString: "1",
                  sourceUrls: [
                    { sourceName: "DeadMirror", sourceUrl: deadClock },
                    { sourceName: "GoodHls", sourceUrl: goodClock },
                  ],
                },
              },
            }),
          };
        }
      }

      if (url === "https://allanime.day/apivtwo/clock.json?id=dead") {
        return { status: 504, body: "gateway timeout" };
      }

      if (url === "https://allanime.day/apivtwo/clock.json?id=good") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            links: [
              { link: "https://cdn.allanime.invalid/adaptive/master.m3u8", hls: true, resolutionStr: "auto" },
            ],
          }),
        };
      }

      if (url === "https://cdn.allanime.invalid/adaptive/master.m3u8") {
        return {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
          body: [
            "#EXTM3U",
            "#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720",
            "720/media.m3u8",
            "#EXT-X-STREAM-INF:BANDWIDTH=3800000,RESOLUTION=1920x1080",
            "1080/media.m3u8",
          ].join("\n"),
        };
      }

      return { status: 404, body: "not found" };
    },
  });

  installGlobalHost(host);
  try {
    const movieEps = await allanime.getEpisodes("movie-1");
    assert.equal(movieEps.length, 1);
    assert.equal(movieEps[0].id, "movie-1::1");
    assert.equal(movieEps[0].title, "Your Name");
    assert.equal(movieEps[0].hasSub, true);
    assert.equal(movieEps[0].hasDub, true);

    const streamRes = await allanime.getStreams("movie-1::1", "sub");
    assert.equal(streamRes.sources.length, 2);
    assert.equal(streamRes.sources[0].quality, "1080p");
    assert.equal(streamRes.sources[0].url, "https://cdn.allanime.invalid/adaptive/1080/media.m3u8");
    assert.equal(streamRes.sources[1].quality, "720p");
  } finally {
    clearGlobalHost();
  }
});

if (process.env.LIVE_TESTS === "1") {
  test("LIVE: AllAnime GraphQL search and getEpisodes against api.allanime.day", { timeout: 15000 }, async () => {
    const allanime = await loadBundle("allanime");
    const host = createHostMock();
    installGlobalHost(host);
    try {
      const results = await allanime.search({ query: "Sousou no Frieren", limit: 5 });
      assert.ok(Array.isArray(results) && results.length > 0, "Expected live AllAnime search results");
      const target = results.find((r) => r.episodeCount && r.episodeCount > 0) || results[0];
      const episodes = await allanime.getEpisodes(target.id);
      assert.ok(Array.isArray(episodes) && episodes.length > 0, "Expected live AllAnime episodes");
      console.log(`[LIVE PASS] allanime -> ${results.length} shows, ${episodes.length} episodes for ${target.title}`);
    } finally {
      clearGlobalHost();
    }
  });

  test("LIVE: Miruro HTTP/2 search smoke check (handles CF 403 gracefully on challenged IPs)", { timeout: 15000 }, async () => {
    const miruro = await loadBundle("miruro");
    miruro.clearMiruroCache();
    const host = createHostMock();
    installGlobalHost(host);
    try {
      const results = await miruro.search({ query: "Frieren" });
      assert.ok(Array.isArray(results) && results.length > 0);
      console.log(`[LIVE PASS] miruro -> ${results.length} shows (${results[0].title})`);
    } catch (err) {
      if (err?.status === 403 || String(err?.message || "").includes("403")) {
        console.log(`[LIVE NOTICE] miruro blocked by Cloudflare 403 on this runner IP: ${err.message}`);
      } else {
        throw err;
      }
    } finally {
      clearGlobalHost();
    }
  });
}
