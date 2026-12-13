import type { DiagnosticEvent, SkipMarker, SubtitleTrack } from "../../sdk/v2";
import { bytesToBase64, base64UrlToBytes, utf8ToBytes } from "../core/codec";
import {
  BROWSER_USER_AGENT,
  classifyHttpFailure,
  getCachedJson,
  getHost,
  httpText,
  setCachedJson,
} from "../core/host";
import { isValidHlsPlaylist, parseHlsMaster } from "../core/hls";
import { createStreamSource, normalizeSkipMarker } from "../core/streams";
import { normalizeSubtitleTrack } from "../core/subtitles";
import { getOrigin, getQueryParam, parseUrl, resolveUrl } from "../core/url";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./types";

interface MegaPlayKeys {
  key: string;
  iv: string;
  cdnSecret?: string;
}

const KEY_CACHE_TTL_MS = 30 * 60_000;

function padBytes(raw: Uint8Array, targetLen: number): Uint8Array {
  const out = new Uint8Array(targetLen);
  const copyLen = Math.min(raw.length, targetLen);
  for (let i = 0; i < copyLen; i += 1) {
    out[i] = raw[i]!;
  }
  return out;
}

function parseMegaPlayKeysFromScript(scriptBody: string): MegaPlayKeys | null {
  // IMPORTANT: Match double-quoted string literals because SOURCE_ENC_IV often contains
  // a literal single quote (e.g., W0;27ToaUpl_P%'c).
  const keyMatch =
    scriptBody.match(/SOURCE_ENC_KEY\s*=\s*"([^"]+)"/) ||
    scriptBody.match(/SOURCE_ENC_KEY\s*=\s*'([^']+)'/);
  const ivMatch =
    scriptBody.match(/SOURCE_ENC_IV\s*=\s*"([^"]+)"/) ||
    scriptBody.match(/SOURCE_ENC_IV\s*=\s*'([^']+)'/);
  if (!keyMatch?.[1] || !ivMatch?.[1]) return null;
  const cdnMatch =
    scriptBody.match(/CDN_TOKEN_SECRET\s*=\s*"([^"]+)"/) ||
    scriptBody.match(/CDN_TOKEN_SECRET\s*=\s*'([^']+)'/);
  return {
    key: keyMatch[1],
    iv: ivMatch[1],
    cdnSecret: cdnMatch?.[1],
  };
}

async function loadMegaPlayKeys(
  embedHtml: string,
  embedOrigin: string,
  embedUrl: string,
  timeoutMs: number,
  cancelToken?: string
): Promise<MegaPlayKeys | null> {
  const inline = parseMegaPlayKeysFromScript(embedHtml);
  if (inline) return inline;

  const scriptMatch = embedHtml.match(/<script[^>]+src="([^"]*e1-player[^"]*\.js[^"]*)"/i);
  const scriptUrl = scriptMatch?.[1]
    ? resolveUrl(embedUrl, scriptMatch[1])
    : `${embedOrigin}/assets/e1-player.min.js`;

  const cacheKey = `megaplay:keys:${scriptUrl}`;
  const cached = await getCachedJson<MegaPlayKeys>(cacheKey);
  if (cached?.key && cached?.iv) return cached;

  const res = await httpText(scriptUrl, {
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: embedUrl,
    },
    timeoutMs,
    cancelToken,
  });
  if (!res.ok || !res.body) return null;

  const parsed = parseMegaPlayKeysFromScript(res.body);
  if (parsed) {
    await setCachedJson(cacheKey, parsed, KEY_CACHE_TTL_MS);
  }
  return parsed;
}

interface MegaPlayGetSourcesResponse {
  sources?: { file?: string; type?: string } | Array<{ file?: string; type?: string }>;
  enc?: string;
  encrypted?: boolean;
  tracks?: Array<{ file?: string; label?: string; kind?: string; default?: boolean }>;
  intro?: { start?: number; end?: number };
  outro?: { start?: number; end?: number };
  server?: number | string;
}

export const megaPlayExtractor: VideoExtractor = {
  id: "megaplay",
  name: "MegaPlay / VidTube",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return (
      host.includes("megaplay.buzz") ||
      host.includes("vidtube.site") ||
      host.includes("megaplay.") ||
      host.includes("rapid-cloud") ||
      embedUrl.includes("/stream/s-")
    );
  },

  async extract(input: ExtractorInput): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? 12_000;
    const embedOrigin = getOrigin(input.embedUrl);
    if (!embedOrigin) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Invalid MegaPlay embed URL",
        retryable: false,
      });
      return out;
    }

    const embedRes = await httpText(input.embedUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: input.referer,
      },
      timeoutMs,
      cancelToken: input.cancelToken,
    });

    if (!embedRes.ok || !embedRes.body) {
      const classified = classifyHttpFailure(embedRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        httpStatus: embedRes.status,
        elapsedMs: embedRes.elapsedMs,
        message: `MegaPlay embed returned HTTP ${embedRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    const epIdMatch =
      embedRes.body.match(/data-id="(\d+)"/i) ||
      input.embedUrl.match(/\/stream\/s-\d+\/(\d+)/i);
    const epId = epIdMatch?.[1];
    if (!epId) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Unable to parse episode data-id from MegaPlay embed page",
        retryable: false,
      });
      return out;
    }

    const sParam = getQueryParam(input.embedUrl, "s");
    const sourcesUrl =
      `${embedOrigin}/stream/getSources?id=${encodeURIComponent(epId)}` +
      (sParam ? `&s=${encodeURIComponent(sParam)}` : "");

    const [keys, sourcesRes] = await Promise.all([
      loadMegaPlayKeys(embedRes.body, embedOrigin, input.embedUrl, timeoutMs, input.cancelToken),
      httpText(sourcesUrl, {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          Referer: input.embedUrl,
        },
        timeoutMs,
        cancelToken: input.cancelToken,
      }),
    ]);

    if (!sourcesRes.ok || !sourcesRes.body) {
      const classified = classifyHttpFailure(sourcesRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: sourcesUrl,
        httpStatus: sourcesRes.status,
        elapsedMs: sourcesRes.elapsedMs,
        message: `MegaPlay getSources failed with HTTP ${sourcesRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let payload: MegaPlayGetSourcesResponse;
    try {
      payload = JSON.parse(sourcesRes.body) as MegaPlayGetSourcesResponse;
    } catch {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: sourcesUrl,
        message: "MegaPlay getSources returned non-JSON payload",
        retryable: false,
      });
      return out;
    }

    let streamFile = "";
    if (payload.enc) {
      if (!keys) {
        out.diagnostics.push({
          code: "KEY_EXPIRED",
          severity: "error",
          stage: "extract",
          extractor: this.id,
          server: input.server,
          url: input.embedUrl,
          message: "Encrypted MegaPlay source received but SOURCE_ENC_KEY/IV could not be scraped",
          retryable: true,
        });
        return out;
      }

      try {
        const cipherBytes = base64UrlToBytes(payload.enc);
        const keyBytes = padBytes(utf8ToBytes(keys.key), 32);
        const ivBytes = padBytes(utf8ToBytes(keys.iv), 16);
        const decrypted = await getHost().crypto.aesDecryptUtf8(
          bytesToBase64(cipherBytes),
          bytesToBase64(keyBytes),
          bytesToBase64(ivBytes),
          "AES-CBC"
        );
        const parsed = JSON.parse(decrypted) as { file?: string } | Array<{ file?: string }>;
        if (Array.isArray(parsed)) {
          streamFile = parsed[0]?.file ?? "";
        } else {
          streamFile = parsed.file ?? "";
        }
      } catch (err) {
        out.diagnostics.push({
          code: "KEY_EXPIRED",
          severity: "error",
          stage: "extract",
          extractor: this.id,
          server: input.server,
          url: sourcesUrl,
          message: `MegaPlay AES-256-CBC decryption failed: ${err instanceof Error ? err.message : String(err)}`,
          retryable: true,
          hint: "Player JS encryption key or IV may have rotated.",
        });
        return out;
      }
    } else if (Array.isArray(payload.sources)) {
      streamFile = payload.sources[0]?.file ?? "";
    } else if (payload.sources && typeof payload.sources === "object") {
      streamFile = payload.sources.file ?? "";
    }

    if (!streamFile || !/^https?:\/\//i.test(streamFile)) {
      out.diagnostics.push({
        code: "NO_SERVERS",
        severity: "warn",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: sourcesUrl,
        message: "MegaPlay getSources yielded no playable stream URL",
        retryable: false,
      });
      return out;
    }

    // Verified live: MegaPlay / VidTube CDNs accept Referer + Origin scoped to embed origin.
    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: `${embedOrigin}/`,
      Origin: embedOrigin,
    };

    let quality = "auto";
    let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;
    // Light master-playlist probe to surface actual top resolution (e.g., 1080p) and verify live HLS
    if (streamFile.includes(".m3u8")) {
      const m3u8Res = await httpText(streamFile, {
        headers: streamHeaders,
        timeoutMs: Math.min(timeoutMs, 6_000),
        cancelToken: input.cancelToken,
      });
      if (m3u8Res.ok && isValidHlsPlaylist(m3u8Res.body)) {
        const parsed = parseHlsMaster(m3u8Res.body, m3u8Res.url || streamFile);
        quality = parsed.bestQuality;
        if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
      } else if (!m3u8Res.ok) {
        const classified = classifyHttpFailure(m3u8Res);
        const diag: DiagnosticEvent = {
          code: m3u8Res.status === 403 || m3u8Res.status === 404 ? "UPSTREAM_SEGMENT_BLOCKED" : classified.code,
          severity: "error",
          stage: "playlist",
          extractor: this.id,
          server: input.server,
          url: streamFile,
          httpStatus: m3u8Res.status,
          elapsedMs: m3u8Res.elapsedMs,
          message: `MegaPlay master playlist returned HTTP ${m3u8Res.status}`,
          retryable: classified.retryable,
          hint: classified.hint,
        };
        out.diagnostics.push(diag);
        return out;
      }
    }

    out.sources.push(
      createStreamSource({
        url: streamFile,
        quality,
        provider: input.provider,
        providerAlias: input.providerAlias || "MegaPlay",
        server: input.server,
        category: input.category,
        subType: input.subType,
        headers: streamHeaders,
        audioTracks,
        latencyMs: Date.now() - startedAt,
        serverRankBias: input.serverRankBias,
      })
    );

    if (Array.isArray(payload.tracks)) {
      for (const t of payload.tracks) {
        if (!t?.file) continue;
        if ((t.kind || "").toLowerCase() === "thumbnails") continue;
        const normalized: SubtitleTrack | null = normalizeSubtitleTrack({
          url: t.file,
          label: t.label,
          language: t.label,
          isDefault: Boolean(t.default),
          provider: input.provider,
          headers: streamHeaders,
        });
        if (normalized) out.subtitles.push(normalized);
      }
    }

    const intro =
      payload.intro && typeof payload.intro.start === "number" && typeof payload.intro.end === "number"
        ? normalizeSkipMarker({
            kind: "intro",
            startSeconds: payload.intro.start,
            endSeconds: payload.intro.end,
            source: this.id,
          })
        : null;
    if (intro) out.skipMarkers.push(intro);

    const outro =
      payload.outro && typeof payload.outro.start === "number" && typeof payload.outro.end === "number"
        ? normalizeSkipMarker({
            kind: "outro",
            startSeconds: payload.outro.start,
            endSeconds: payload.outro.end,
            source: this.id,
          })
        : null;
    if (outro) out.skipMarkers.push(outro);

    return out;
  },
};
