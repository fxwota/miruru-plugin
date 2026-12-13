import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { loadPluginInQuickJS } from "../scripts/quickjs-sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");

function okText(url, body, headers = {}) {
  return { ok: true, status: 200, url, headers, body, bodyBase64: "", elapsedMs: 8 };
}

function okBytes(url, buf, headers = {}) {
  return { ok: true, status: 200, url, headers, body: "", bodyBase64: buf.toString("base64"), elapsedMs: 8 };
}

test("Offline QuickJS: Anikoto + MegaPlay AES-256-CBC progressive resolution", async () => {
  const keyStr = "0123456789abcdef0123456789abcdef";
  const ivStr = "W0;27ToaUpl_P%'c"; // Single quote inside IV (regression test!)
  const cipher = crypto.createCipheriv("aes-256-cbc", Buffer.from(keyStr), Buffer.from(ivStr));
  const enc = Buffer.concat([
    cipher.update(JSON.stringify({ file: "https://ncdn.example.test/master.m3u8" }), "utf8"),
    cipher.final(),
  ])
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "anikoto.mjs"), {
    httpHandler: async (url) => {
      if (url.includes("/filter?keyword=")) {
        return okText(
          url,
          `<div class="item"><a class="title" href="/watch/frieren-123" data-jp="Sousou no Frieren">Frieren</a><span class="sub">28</span><span class="type">TV</span></div>`
        );
      }
      if (url.includes("/watch/frieren-123")) {
        return okText(url, `<div id="watch-main" data-id="9999"></div>`);
      }
      if (url.includes("/ajax/episode/list/9999")) {
        return okText(
          url,
          JSON.stringify({
            status: 200,
            result: `<a data-num="1" data-ids="tok1" data-sub="1" data-dub="1" title="The Journey's End">1</a>`,
          })
        );
      }
      if (url.includes("/ajax/server/list?servers=tok1")) {
        return okText(
          url,
          JSON.stringify({
            status: 200,
            result: `<div class="type" data-type="sub"><li data-link-id="lnk1">HD-2</li></div>`,
          })
        );
      }
      if (url.includes("/ajax/server?get=lnk1")) {
        return okText(
          url,
          JSON.stringify({
            status: 200,
            result: {
              url: "https://megaplay.buzz/stream/s-2/107257/sub?s=bcdn",
              skip_data: { intro: [5, 95], outro: [1320, 1410] },
            },
          })
        );
      }
      if (url.includes("megaplay.buzz/stream/s-2/")) {
        return okText(url, `<div data-id="107257"></div><script src="/assets/e1-player.min.js?v=2"></script>`);
      }
      if (url.includes("e1-player.min.js")) {
        return okText(url, `var SOURCE_ENC_KEY = "${keyStr}", SOURCE_ENC_IV = "${ivStr}";`);
      }
      if (url.includes("/stream/getSources?id=107257")) {
        return okText(
          url,
          JSON.stringify({
            enc,
            tracks: [{ file: "https://cdn.example.test/en.vtt", label: "English", kind: "captions", default: true }],
          })
        );
      }
      if (url === "https://ncdn.example.test/master.m3u8") {
        return okText(url, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n1080.m3u8\n");
      }
      return { ok: false, status: 404, url, headers: {}, body: "", bodyBase64: "", elapsedMs: 1 };
    },
  });

  try {
    const search = await qjs.search({ query: "Frieren" });
    assert.equal(search.length, 1);
    assert.equal(search[0].id, "frieren-123");

    const eps = await qjs.getEpisodes("frieren-123");
    assert.equal(eps.length, 1);
    assert.equal(eps[0].number, 1);

    const emitted = [];
    const res = await qjs.resolveStreams({
      episodeId: eps[0].id,
      category: "sub",
      sink: { emit: (e) => emitted.push(e) },
    });

    assert.equal(res.sources.length, 1);
    assert.equal(res.sources[0].url, "https://ncdn.example.test/master.m3u8");
    assert.equal(res.sources[0].quality, "1080p");
    assert.equal(res.sources[0].headers.Origin, "https://megaplay.buzz");
    assert.equal(res.sources[0].headers.Referer, "https://megaplay.buzz/");
    assert.equal(res.subtitles.length, 1);
    assert.equal(res.subtitles[0].language, "en");
    assert.equal(res.skipMarkers.length, 2);
    assert.ok(emitted.some((e) => e.type === "source"), "StreamSink must receive progressive source event");
  } finally {
    qjs.dispose();
  }
});

test("Offline QuickJS: KickAssAnime + Krussdomi emits Origin-only headers (strictly NO Referer!)", async () => {
  const astroProps = JSON.stringify({
    manifest: [0, "https://hls.krussdomi.com/manifest/abc/master.m3u8"],
    subtitles: [
      1,
      [[0, { src: [0, "https://hls.krussdomi.com/subs/en.vtt"], language: [0, "en"], name: [0, "English"] }]],
    ],
  }).replaceAll('"', "&quot;");

  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "kickassanime.mjs"), {
    httpHandler: async (url, opts) => {
      if (url.endsWith("/api/search")) {
        return okText(url, JSON.stringify([{ slug: "one-piece-09", title_en: "One Piece", type: "TV", year: 1999 }]));
      }
      if (url.endsWith("/api/show/one-piece-09")) {
        return okText(url, JSON.stringify({ locales: ["ja-JP", "en-US"] }));
      }
      if (url.includes("/episodes?ep=1")) {
        return okText(
          url,
          JSON.stringify({
            pages: [{ number: 1 }],
            result: [{ slug: "ep1slug", episode_number: 1, episode_string: "1", title: "I'm Luffy!" }],
          })
        );
      }
      if (url.includes("/episode/ep-1-ep1slug")) {
        return okText(
          url,
          JSON.stringify({
            servers: [{ name: "VidStreaming", src: "https://krussdomi.com/cat-player/player?id=abc" }],
          })
        );
      }
      if (url.includes("krussdomi.com/cat-player/")) {
        return okText(url, `<astro-island props="${astroProps}"></astro-island>`);
      }
      if (url === "https://hls.krussdomi.com/manifest/abc/master.m3u8") {
        // Assert no Referer was sent and Origin IS sent!
        assert.equal(opts.headers["Referer"], undefined);
        assert.equal(opts.headers["Origin"], "https://krussdomi.com");
        return okText(
          url,
          `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="ja.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="a"
1080/index.m3u8`
        );
      }
      return { ok: false, status: 404, url, headers: {}, body: "", bodyBase64: "", elapsedMs: 1 };
    },
  });

  try {
    const eps = await qjs.getEpisodes("one-piece-09");
    assert.equal(eps.length, 1);
    const res = await qjs.resolveStreams({ episodeId: eps[0].id, category: "sub" });
    assert.equal(res.sources.length, 1);
    assert.equal(res.sources[0].headers.Origin, "https://krussdomi.com");
    assert.equal(res.sources[0].headers.Referer, undefined);
    assert.equal(res.sources[0].audioTracks.length, 2);
    assert.equal(res.subtitles.length, 1);
  } finally {
    qjs.dispose();
  }
});

test("Offline QuickJS: AnimeHeaven filters &bot/&error decoy MP4 URLs", async () => {
  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "animeheaven.mjs"), {
    httpHandler: async (url, opts) => {
      if (url.includes("/search.php?s=")) {
        return okText(url, `<div class="similarimg"><a href="anime.php?abc123">Frieren</a></div>`);
      }
      if (url.includes("/anime.php?abc123")) {
        return okText(url, `<a onclick="gate()" id="deadbeef"><div class="watch2">1</div></a>`);
      }
      if (url.includes("/gate.php")) {
        assert.equal(opts.headers["Cookie"], "key=deadbeef");
        return okText(
          url,
          `<video>
            <source src="https://ct.animeheaven.me/video.mp4?123&bot" type="video/mp4">
            <source src="https://ct.animeheaven.me/video.mp4?123&error" type="video/mp4">
            <source src="https://ct.animeheaven.me/video.mp4?valid_token" type="video/mp4">
          </video>`
        );
      }
      return { ok: false, status: 404, url, headers: {}, body: "", bodyBase64: "", elapsedMs: 1 };
    },
  });

  try {
    const search = await qjs.search({ query: "Frieren" });
    assert.equal(search[0].id, "abc123");
    const eps = await qjs.getEpisodes("abc123");
    const res = await qjs.resolveStreams({ episodeId: eps[0].id, category: "sub" });
    assert.equal(res.sources.length, 1);
    assert.equal(res.sources[0].url, "https://ct.animeheaven.me/video.mp4?valid_token");
  } finally {
    qjs.dispose();
  }
});

test("Offline QuickJS: AnimeGG resolves SUB/DUB multi-quality VidCache MP4", async () => {
  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "animegg.mjs"), {
    httpHandler: async (url) => {
      if (url.includes("/search/?q=")) {
        return okText(url, `<div class="moose"><a class="mse" href="/series/frieren"><h2>Frieren</h2></a></div>`);
      }
      if (url.includes("/series/frieren")) {
        return okText(url, `<a class="anm_det_pop" href="/frieren-episode-1">Episode 1 SUB DUB</a>`);
      }
      if (url.includes("/frieren-episode-1")) {
        return okText(url, `<div id="subbed-AnimeGG"><iframe src="/embed/555"></iframe></div>`);
      }
      if (url.includes("/embed/555")) {
        return okText(
          url,
          `<script>var videoSources = [{file: "/play/555/video.mp4?q=720", label: "720p"}, {file: "/play/555/video.mp4?q=1080", label: "1080p"}];</script>`
        );
      }
      return { ok: false, status: 404, url, headers: {}, body: "", bodyBase64: "", elapsedMs: 1 };
    },
  });

  try {
    const eps = await qjs.getEpisodes("frieren");
    const res = await qjs.resolveStreams({ episodeId: eps[0].id, category: "sub" });
    assert.equal(res.sources.length, 2);
    assert.equal(res.sources[0].quality, "1080p");
    assert.equal(res.sources[0].headers.Referer, "https://www.animegg.org/embed/555");
  } finally {
    qjs.dispose();
  }
});

test("Offline QuickJS: AllAnime decrypts tobeparsed AES-256-GCM and emits ANTI_BOT_TOKEN_REQUIRED on AA_CRYPTO_MISSING", async () => {
  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "allanime.mjs"), {
    httpHandler: async (url, opts) => {
      const parsed = JSON.parse(opts.body);
      if (parsed.query.includes("shows(")) {
        // Encrypt response using AllAnime's real AES-256-GCM tobeparsed format!
        const key = crypto.createHash("sha256").update("Xot36i3lK3:v1", "utf8").digest();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        const payload = JSON.stringify({
          shows: { edges: [{ _id: "aa1", name: "One Piece", englishName: "One Piece", type: "TV" }] },
        });
        const ct = Buffer.concat([Buffer.from([1]), iv, cipher.update(payload, "utf8"), cipher.final(), cipher.getAuthTag()]);
        return okText(url, JSON.stringify({ data: { tobeparsed: ct.toString("base64") } }));
      }
      if (parsed.query.includes("episode(")) {
        return okText(
          url,
          JSON.stringify({
            data: { episode: null },
            errors: [{ message: "AA_CRYPTO_MISSING" }],
          })
        );
      }
      return { ok: false, status: 404, url, headers: {}, body: "", bodyBase64: "", elapsedMs: 1 };
    },
  });

  try {
    const search = await qjs.search({ query: "One Piece" });
    assert.equal(search.length, 1);
    assert.equal(search[0].id, "aa1");

    const res = await qjs.resolveStreams({ episodeId: "aa1::1", category: "sub" });
    assert.equal(res.sources.length, 0);
    assert.ok(res.diagnostics.some((d) => d.code === "ANTI_BOT_TOKEN_REQUIRED"));
  } finally {
    qjs.dispose();
  }
});

test("Offline QuickJS: Miruro solves Cloudflare via HostBridgeV2.webview and decodes XOR+GZIP", async () => {
  let webViewInvocations = 0;

  const encodeMiruroWire = (obj) => {
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), "utf8"));
    const key = Buffer.from("miruro/catalog", "utf8");
    const out = Buffer.allocUnsafe(gz.length);
    for (let i = 0; i < gz.length; i += 1) out[i] = gz[i] ^ key[i % key.length];
    return out;
  };

  const qjs = await loadPluginInQuickJS(path.join(DIST_DIR, "miruro.mjs"), {
    webview: {
      available: true,
      async solveChallenge(origin) {
        webViewInvocations += 1;
        return {
          ok: true,
          status: 200,
          url: origin,
          userAgent: "Miruru-WebView-UA",
          cookieHeader: "cf_clearance=solved_token_123",
          cookies: { cf_clearance: "solved_token_123" },
        };
      },
    },
    httpHandler: async (url, opts) => {
      // Simulate Cloudflare challenge whenever cf_clearance cookie is missing!
      if (!String(opts.headers["Cookie"] || "").includes("cf_clearance=solved_token_123")) {
        return {
          ok: false,
          status: 403,
          url,
          headers: { "cf-mitigated": "challenge" },
          body: "<html><title>Just a moment...</title></html>",
          bodyBase64: Buffer.from("<html><title>Just a moment...</title></html>").toString("base64"),
          elapsedMs: 12,
        };
      }
      if (url.endsWith("/api/config")) {
        return okText(
          url,
          JSON.stringify({
            providerOrder: ["icarus", "anikoto", "kickassanime", "aniwaves"],
            streaming: { icarus: { label: "sun" } },
          })
        );
      }
      if (url.includes("/api/v1/anime?q=")) {
        assert.ok(url.includes("limit=15"), "Miruro search must strictly pass limit=15");
        assert.equal(opts.headers["Origin"], undefined, "Same-origin Miruro GET must NOT send Origin");
        assert.equal(opts.headers["Sec-Fetch-Site"], "same-origin");
        return okBytes(
          url,
          encodeMiruroWire({
            data: [
              {
                id: "miruro-frieren-154587",
                title: { english: "Frieren: Beyond Journey's End", romaji: "Sousou no Frieren" },
                format: "TV",
                season_year: 2023,
                episode_count: 28,
                external_ids: { anilist: ["154587"] },
              },
            ],
          })
        );
      }
      if (url.includes("/episodes/1/play")) {
        return okBytes(
          url,
          encodeMiruroWire({
            episode_number: 1,
            tracks: [
              {
                track: "ssub",
                providers: [
                  {
                    provider: "icarus",
                    intro: { start: 10, end: 100 },
                    subtitles: [
                      {
                        file: "https://icarus.cdn.test/ep1/en.jpeg",
                        language: "en",
                        label: "English",
                        format: "ass",
                        default: true,
                      },
                    ],
                    servers: [
                      {
                        server: "Icarus-1",
                        headers: { Referer: "https://icarus.cdn.test/", Origin: "https://icarus.cdn.test" },
                        streams: [{ url: "https://icarus.cdn.test/ep1/master.m3u8", format: "hls", quality: "1080p" }],
                      },
                    ],
                  },
                  {
                    provider: "kickassanime",
                    subtitles: [
                      {
                        file: "https://subst.krussdomi.com/tha.vtt",
                        language: "tha",
                        label: "Thai",
                        format: "vtt",
                      },
                    ],
                    servers: [
                      {
                        server: "Vid",
                        headers: { Referer: "https://krussdomi.com/" },
                        streams: [{ url: "https://hls.krussdomi.com/master.m3u8", format: "hls", quality: "1080p" }],
                      },
                    ],
                  },
                ],
              },
            ],
          })
        );
      }
      return { ok: false, status: 404, url, headers: {}, body: "", bodyBase64: "", elapsedMs: 1 };
    },
  });

  try {
    const searchLimited = await qjs.search({ query: "Frieren", limit: 5 });
    assert.equal(searchLimited.length, 1);

    const identityMatch = await qjs.resolveAnime({
      title: "Frieren",
      externalIds: { anilist: 154587 },
    });
    assert.equal(identityMatch.id, "miruro-frieren-154587");
    assert.equal(identityMatch.externalIds.anilist, 154587);

    const res = await qjs.resolveStreams({ episodeId: "miruro-frieren-154587::1", category: "sub" });

    assert.equal(webViewInvocations, 1, "WebView solver must be called once and cached");
    assert.equal(res.sources.length, 2);
    assert.equal(res.sources[0].url, "https://icarus.cdn.test/ep1/master.m3u8");
    const kaaSource = res.sources.find((s) => s.provider === "kickassanime");
    assert.ok(kaaSource, "Miruro must include kickassanime server");
    assert.equal(kaaSource.headers.Referer, undefined, "Miruro kickassanime stream must strip Referer");
    assert.equal(kaaSource.headers.Origin, "https://krussdomi.com", "Miruro kickassanime stream must set Origin");
    assert.equal(res.subtitles.length, 2);
    assert.equal(res.subtitles[0].format, "ass");
    assert.equal(res.subtitles[1].language, "th");
    assert.equal(res.skipMarkers.length, 1);
  } finally {
    qjs.dispose();
  }
});
