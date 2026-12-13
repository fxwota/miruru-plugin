/**
 * Media3 + libass Playability Verifier
 *
 * Fetches playlists, media segments, and external subtitles using ONLY the exact
 * headers declared by the plugin on each StreamSource / SubtitleTrack.
 * Never injects implicit Referer/Origin/Cookie headers — if Media3 would get 403,
 * this verifier fails honestly.
 */

function resolveAbsUrl(baseUrl, relative) {
  try {
    return new URL(relative, baseUrl).toString();
  } catch {
    return relative;
  }
}

function classifyMediaMagic(buf) {
  if (!buf || buf.length < 4) return { valid: false, kind: "empty" };
  // MPEG-TS sync byte 0x47 (commonly every 188 bytes)
  if (buf[0] === 0x47) return { valid: true, kind: "mpeg-ts" };
  // MP4 / fMP4 ISO BMFF box (ftyp / styp / moof / sidx / mdat)
  if (buf.length >= 8) {
    const box = buf.subarray(4, 8).toString("ascii");
    if (["ftyp", "styp", "moof", "sidx", "mdat", "free"].includes(box)) {
      return { valid: true, kind: `mp4-${box}` };
    }
  }
  // PNG/JPEG camouflaged HLS segment (some CDNs prepend a fake 8-byte PNG header before 0x47)
  const tsOffset = buf.indexOf(0x47);
  if (tsOffset > 0 && tsOffset < 64 && tsOffset + 188 < buf.length && buf[tsOffset + 188] === 0x47) {
    return { valid: true, kind: `mpeg-ts-offset-${tsOffset}` };
  }
  // WebM / Matroska EBML header
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { valid: true, kind: "matroska" };
  }
  // ID3-tagged AAC / TS HLS segment
  if (buf.subarray(0, 3).toString("ascii") === "ID3") {
    return { valid: true, kind: "id3-mpeg-ts" };
  }
  return { valid: false, kind: `unknown(${buf.subarray(0, 12).toString("hex")})` };
}

function pickFirstNonCommentLine(playlistText) {
  for (const raw of playlistText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return null;
}

async function fetchExactHeaders(url, headers, opts = {}) {
  const startedAt = Date.now();
  const reqHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) reqHeaders[k] = String(v);
  }
  if (opts.range) reqHeaders["Range"] = opts.range;

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: reqHeaders,
      redirect: "follow",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.ok,
      status: res.status,
      url: res.url || url,
      contentType: res.headers.get("content-type") || "",
      buf,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      url,
      contentType: "",
      buf: Buffer.alloc(0),
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Verifies a StreamSource down to real playable video segment bytes using ONLY
 * `source.headers`.
 */
export async function verifyStreamPlayability(source, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const headers = source.headers || {};

  if (source.format === "mp4") {
    const res = await fetchExactHeaders(source.url, headers, {
      range: "bytes=0-65535",
      timeoutMs,
    });
    const magic = classifyMediaMagic(res.buf);
    return {
      playable: (res.status === 200 || res.status === 206) && magic.valid,
      format: "mp4",
      status: res.status,
      segmentUrl: res.url,
      segmentBytes: res.buf.length,
      magic: magic.kind,
      elapsedMs: res.elapsedMs,
      error: !res.ok
        ? `MP4 returned HTTP ${res.status}`
        : !magic.valid
          ? `Invalid MP4 magic: ${magic.kind}`
          : undefined,
    };
  }

  // HLS flow: master.m3u8 (or inlinePlaylist) -> variant.m3u8 -> real segment bytes
  let playlistText = source.inlinePlaylist || "";
  let playlistUrl = source.url;
  let playlistStatus = 200;

  if (!playlistText) {
    const mRes = await fetchExactHeaders(source.url, headers, { timeoutMs });
    playlistStatus = mRes.status;
    playlistUrl = mRes.url;
    if (!mRes.ok) {
      return {
        playable: false,
        format: "hls",
        status: mRes.status,
        playlistUrl,
        error: `Master playlist returned HTTP ${mRes.status}`,
      };
    }
    playlistText = mRes.buf.toString("utf8");
  }

  if (!playlistText.trimStart().startsWith("#EXTM3U")) {
    return {
      playable: false,
      format: "hls",
      status: playlistStatus,
      playlistUrl,
      error: "Playlist does not start with #EXTM3U",
    };
  }

  // If this is a master playlist, follow the first variant playlist
  let mediaPlaylistText = playlistText;
  let mediaPlaylistUrl = playlistUrl;

  if (playlistText.includes("#EXT-X-STREAM-INF")) {
    const variantRel = pickFirstNonCommentLine(playlistText);
    if (!variantRel) {
      return {
        playable: false,
        format: "hls",
        status: playlistStatus,
        playlistUrl,
        error: "Master playlist contains no variant URIs",
      };
    }
    mediaPlaylistUrl = resolveAbsUrl(playlistUrl, variantRel);
    const vRes = await fetchExactHeaders(mediaPlaylistUrl, headers, { timeoutMs });
    if (!vRes.ok) {
      return {
        playable: false,
        format: "hls",
        status: vRes.status,
        playlistUrl: mediaPlaylistUrl,
        error: `Variant playlist returned HTTP ${vRes.status}`,
      };
    }
    mediaPlaylistText = vRes.buf.toString("utf8");
    mediaPlaylistUrl = vRes.url;
    if (!mediaPlaylistText.trimStart().startsWith("#EXTM3U")) {
      return {
        playable: false,
        format: "hls",
        status: vRes.status,
        playlistUrl: mediaPlaylistUrl,
        error: "Variant playlist does not start with #EXTM3U",
      };
    }
  }

  const isAesEncryptedHls = /#EXT-X-KEY:METHOD=AES-128/i.test(mediaPlaylistText);
  const segRel = pickFirstNonCommentLine(mediaPlaylistText);
  if (!segRel) {
    return {
      playable: false,
      format: "hls",
      status: 200,
      playlistUrl: mediaPlaylistUrl,
      error: "Media playlist contains no segment URIs",
    };
  }

  const segmentUrl = resolveAbsUrl(mediaPlaylistUrl, segRel);
  const segRes = await fetchExactHeaders(segmentUrl, headers, {
    range: "bytes=0-65535",
    timeoutMs,
  });

  if (segRes.status !== 200 && segRes.status !== 206) {
    return {
      playable: false,
      format: "hls",
      status: segRes.status,
      playlistUrl: mediaPlaylistUrl,
      segmentUrl,
      error: `Media segment returned HTTP ${segRes.status}`,
    };
  }

  const magic = isAesEncryptedHls
    ? { valid: segRes.buf.length >= 16, kind: "aes-128-hls-segment" }
    : classifyMediaMagic(segRes.buf);

  return {
    playable: magic.valid,
    format: "hls",
    status: segRes.status,
    playlistUrl: mediaPlaylistUrl,
    segmentUrl: segRes.url,
    segmentBytes: segRes.buf.length,
    magic: magic.kind,
    elapsedMs: segRes.elapsedMs,
    error: magic.valid ? undefined : `Unexpected segment magic: ${magic.kind}`,
  };
}

/**
 * Verifies an external SubtitleTrack fetches cleanly with ONLY `subtitle.headers`.
 */
export async function verifySubtitlePlayability(subtitle, opts = {}) {
  const res = await fetchExactHeaders(subtitle.url, subtitle.headers || {}, {
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  if (!res.ok) {
    return { playable: false, status: res.status, url: subtitle.url, error: `HTTP ${res.status}` };
  }
  const text = res.buf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
  const isVtt = text.startsWith("WEBVTT");
  const isAss = text.includes("[Script Info]") || text.includes("[Events]");
  const isSrt = /^\d+\s*\r?\n\d{2}:\d{2}:\d{2}/.test(text);
  return {
    playable: isVtt || isAss || isSrt,
    status: res.status,
    url: subtitle.url,
    detectedFormat: isAss ? "ass" : isVtt ? "vtt" : isSrt ? "srt" : "unknown",
    bytes: res.buf.length,
  };
}
