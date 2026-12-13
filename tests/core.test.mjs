import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "neutral",
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl);
}

test("core/url: RFC 3986 parsing, relative resolution, and query helpers", async () => {
  const urlMod = await loadTsModule("src/core/url.ts");

  const parsed = urlMod.parseUrl("https://kaa.lt:443/api/show/one-piece?ep=1&lang=ja-JP#top");
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.host, "kaa.lt:443");
  assert.equal(parsed.hostname, "kaa.lt");
  assert.equal(parsed.port, "443");
  assert.equal(parsed.pathname, "/api/show/one-piece");
  assert.equal(parsed.search, "?ep=1&lang=ja-JP");
  assert.equal(parsed.origin, "https://kaa.lt:443");

  assert.equal(
    urlMod.resolveUrl("https://cdn.example.com/hls/v1/master.m3u8", "../seg/0001.ts"),
    "https://cdn.example.com/hls/seg/0001.ts"
  );
  assert.equal(
    urlMod.resolveUrl("https://cdn.example.com/hls/master.m3u8", "//mirror.example.com/a.m3u8"),
    "https://mirror.example.com/a.m3u8"
  );
  assert.equal(
    urlMod.resolveUrl("https://cdn.example.com/hls/master.m3u8", "/abs/index.m3u8"),
    "https://cdn.example.com/abs/index.m3u8"
  );
  assert.equal(
    urlMod.getQueryParam("https://megaplay.buzz/stream/s-2/107257/sub?s=bcdn&x=1", "s"),
    "bcdn"
  );
});

test("core/codec: UTF-8, Base64/Base64URL, Hex, HTML entities, and SvelteKit devalue", async () => {
  const codec = await loadTsModule("src/core/codec.ts");

  const text = "葬送のフリーレン — Frieren: Beyond Journey's End!";
  const bytes = codec.utf8ToBytes(text);
  assert.equal(codec.bytesToUtf8(bytes), text);

  const b64 = codec.bytesToBase64(bytes);
  assert.deepEqual(codec.base64ToBytes(b64), bytes);

  const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  assert.deepEqual(codec.base64UrlToBytes(b64url), bytes);

  assert.equal(codec.bytesToHex(codec.hexToBytes("deadbeef01")), "deadbeef01");
  assert.equal(
    codec.decodeHtmlEntities("&quot;hello&quot; &amp; &#x27;world&#39; &#65;"),
    `"hello" & 'world' A`
  );

  // SvelteKit devalue unflattening
  const devalueData = [
    { anime: 1, episodes: 4 },
    { anilist_id: 2, title: 3 },
    154587,
    "Frieren",
    [5, 6],
    { number: 7 },
    { number: 8 },
    1,
    2,
  ];
  const unflattened = codec.unflattenDevalue(devalueData);
  assert.equal(unflattened.anime.anilist_id, 154587);
  assert.equal(unflattened.anime.title, "Frieren");
  assert.deepEqual(unflattened.episodes, [{ number: 1 }, { number: 2 }]);
});

test("core/matcher: distinguishes Season 1 vs Season 2, Cours, Movies, and exact AniList IDs", async () => {
  const matcher = await loadTsModule("src/core/matcher.ts");

  // Exact AniList ID wins immediately
  const s1 = { id: "s1", title: "Solo Leveling", format: "TV", year: 2024, externalIds: { anilist: 151807 } };
  const s2 = {
    id: "s2",
    title: "Solo Leveling Season 2 -Arise from the Shadow-",
    format: "TV",
    year: 2025,
    externalIds: { anilist: 176496 },
  };
  const movie = { id: "m1", title: "Solo Leveling: ReAwakening", format: "MOVIE", year: 2024 };

  const exactMatch = matcher.resolveBestIdentityMatch(
    { title: "Ore dake Level Up na Ken", externalIds: { anilist: 176496 }, format: "TV", year: 2025 },
    [s1, movie, s2]
  );
  assert.equal(exactMatch?.id, "s2");
  assert.equal(exactMatch?.matchScore, 1000);

  // Without external IDs, season + year + format picks Season 2 cleanly over Season 1 and Movie
  const titleMatch = matcher.resolveBestIdentityMatch(
    { title: "Solo Leveling Season 2", format: "TV", year: 2025 },
    [
      { id: "s1", title: "Solo Leveling", format: "TV", year: 2024 },
      { id: "m1", title: "Solo Leveling Movie", format: "MOVIE", year: 2024 },
      { id: "s2", title: "Solo Leveling II", format: "TV", year: 2025 },
    ]
  );
  assert.equal(titleMatch?.id, "s2");
});

test("core/hls: parses master variants, multi-audio tracks, and rewrites relative URIs", async () => {
  const hls = await loadTsModule("src/core/hls.ts");

  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="audio/ja.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,AUDIO="aud"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,AUDIO="aud"
1080p/index.m3u8
`;
  const parsed = hls.parseHlsMaster(master, "https://hls.example.com/v1/master.m3u8");
  assert.equal(parsed.isMaster, true);
  assert.equal(parsed.bestQuality, "1080p");
  assert.equal(parsed.variants[0].url, "https://hls.example.com/v1/1080p/index.m3u8");
  assert.equal(parsed.audioTracks.length, 2);
  assert.equal(parsed.audioTracks[0].language, "ja");
  assert.equal(parsed.audioTracks[1].language, "en");

  const rewritten = hls.rewriteHlsPlaylistUrls(master, "https://hls.example.com/v1/master.m3u8");
  assert.ok(rewritten.includes('URI="https://hls.example.com/v1/audio/ja.m3u8"'));
  assert.ok(rewritten.includes("https://hls.example.com/v1/1080p/index.m3u8"));
});

test("core/subtitles & core/streams: prefers English .ass over .vtt and ranks HLS 1080p cleanly", async () => {
  const subs = await loadTsModule("src/core/subtitles.ts");
  const streams = await loadTsModule("src/core/streams.ts");

  const list = subs.dedupeAndSortSubtitles([
    subs.normalizeSubtitleTrack({ url: "https://cdn.test/es.vtt", label: "Spanish" }),
    subs.normalizeSubtitleTrack({ url: "https://cdn.test/en.vtt", label: "English" }),
    subs.normalizeSubtitleTrack({ url: "https://cdn.test/en-signs.ass", label: "English (Signs & Songs)" }),
    subs.normalizeSubtitleTrack({ url: "https://cdn.test/en.ass", label: "English", fontUrls: ["https://cdn.test/font.ttf"] }),
  ]);

  assert.equal(list[0].format, "ass");
  assert.equal(list[0].language, "en");
  assert.equal(list[0].isForced, false);
  assert.deepEqual(list[0].fontUrls, ["https://cdn.test/font.ttf"]);
  assert.equal(list[1].format, "vtt");
  assert.equal(list[2].isForced, true);

  const ranked = streams.dedupeAndRankStreams([
    streams.createStreamSource({
      url: "https://cdn.test/360.mp4",
      quality: "360p",
      provider: "p",
      server: "S2",
      category: "sub",
    }),
    streams.createStreamSource({
      url: "https://cdn.test/master.m3u8",
      quality: "1080p",
      provider: "p",
      server: "S1",
      category: "sub",
    }),
  ]);
  assert.equal(ranked[0].quality, "1080p");
  assert.equal(ranked[0].format, "hls");
});

test("extractors/flixcloud: pure-JS mini-WASM interpreter matches native Node WebAssembly bit-for-bit", async () => {
  const flix = await loadTsModule("src/extractors/flixcloud.ts");

  // Synthesize a valid minimal WASM module exporting `_c` (returns ptr 16 with 32-byte key)
  // and `_r(p1, p2, p3, len, seed)` (loops i=0..len-1: mem[p1+i] = (mem[p1+i] ^ mem[p2+i] ^ mem[p3+i] ^ (seed + i)) & 0xff)
  // This exercises block, loop, local.get/set/tee, i32.load8_u, i32.store8, i32.xor, i32.add, i32.ge_u, br_if, br, and active data segments!
  const keyBytes = crypto.randomBytes(32);
  const encodeUleb = (n) => {
    const out = [];
    let v = n >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    return out;
  };
  const section = (id, payload) => [id, ...encodeUleb(payload.length), ...payload];

  // Types: 0: () -> i32, 1: (i32) -> (), 2: (i32,i32,i32,i32,i32) -> ()
  const typeSec = section(1, [
    3,
    0x60, 0, 1, 0x7f,
    0x60, 1, 0x7f, 0,
    0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0,
  ]);
  const funcSec = section(3, [3, 0, 1, 2]);
  const memSec = section(5, [1, 0x00, 1]);
  // 1 mutable i32 global (idx 0) storing seed set by _s(seed)
  const globalSec = section(6, [1, 0x7f, 0x01, 0x41, 0, 0x0b]);
  const expSec = section(7, [
    4,
    6, ...Buffer.from("memory"), 0x02, 0,
    2, ...Buffer.from("_c"), 0x00, 0,
    2, ...Buffer.from("_s"), 0x00, 1,
    2, ...Buffer.from("_r"), 0x00, 2,
  ]);
  // Func 0 (_c): return ptr 16
  const fn0 = [0, 0x41, 16, 0x0b];
  // Func 1 (_s): global[0] = param0
  const fn1 = [0, 0x20, 0, 0x24, 0, 0x0b];
  // Func 2 (_r(p1,p2,p3,pOut,len)): 1 local i (idx 5)
  const fn2 = [
    1, 1, 0x7f,
    0x02, 0x40,
      0x03, 0x40,
        0x20, 5, 0x20, 4, 0x4f, 0x0d, 1, // if (i >= len) break
        0x20, 3, 0x20, 5, 0x6a, // addr = pOut + i
        0x20, 0, 0x20, 5, 0x6a, 0x2d, 0, 0, // mem[p1+i]
        0x20, 1, 0x20, 5, 0x6a, 0x2d, 0, 0, // mem[p2+i]
        0x73,
        0x20, 2, 0x20, 5, 0x6a, 0x2d, 0, 0, // mem[p3+i]
        0x73,
        0x23, 0, 0x20, 5, 0x6a, // global[0] + i
        0x73,
        0x3a, 0, 0,
        0x20, 5, 0x41, 1, 0x6a, 0x21, 5,
        0x0c, 0,
      0x0b,
    0x0b,
    0x0b,
  ];
  const codeSec = section(10, [
    3,
    ...encodeUleb(fn0.length), ...fn0,
    ...encodeUleb(fn1.length), ...fn1,
    ...encodeUleb(fn2.length), ...fn2,
  ]);
  const dataSec = section(11, [1, 0, 0x41, 16, 0x0b, ...encodeUleb(keyBytes.length), ...keyBytes]);

  const wasmBytes = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec, ...funcSec, ...memSec, ...globalSec, ...expSec, ...codeSec, ...dataSec,
  ]);
  const wasmB64 = Buffer.from(wasmBytes).toString("base64");

  const f1 = Uint8Array.from(crypto.randomBytes(32));
  const f2 = Uint8Array.from(crypto.randomBytes(32));
  const f3 = Uint8Array.from(crypto.randomBytes(32));
  const seedInt = 0x1a2b3c4d;

  // Execute via pure-JS QuickJS-safe interpreter
  const jsOut = flix.executeFlixCloudWasm(wasmB64, f1, f2, f3, seedInt);

  // Execute via native Node WebAssembly for bit-exact oracle verification
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const mem = new Uint8Array(instance.exports.memory.buffer);
  const nativePkPtr = instance.exports._c() >>> 0;
  const nativePk = mem.slice(nativePkPtr, nativePkPtr + 32);
  mem.set(f1, 1000);
  mem.set(f2, 1032);
  mem.set(f3, 1064);
  instance.exports._s(seedInt);
  instance.exports._r(1000, 1032, 1064, 1096, 32);
  const nativeCombined = mem.slice(1096, 1128);

  assert.deepEqual(jsOut.playlistXorKey, nativePk);
  assert.deepEqual(jsOut.combinedKey, nativeCombined);
});
