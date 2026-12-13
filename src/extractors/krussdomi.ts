import type { SubtitleTrack } from "../../sdk/v2";
import { decodeHtmlEntities } from "../core/codec";
import { BROWSER_USER_AGENT, classifyHttpFailure, httpText } from "../core/host";
import { isValidHlsPlaylist, parseHlsMaster } from "../core/hls";
import { createStreamSource } from "../core/streams";
import { normalizeSubtitleTrack } from "../core/subtitles";
import { getOrigin, parseUrl, resolveUrl } from "../core/url";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./types";

/**
 * Unwraps Astro island serialized props format:
 *   [0, primitiveOrObject] -> primitive or object whose values are themselves Astro tuples
 *   [1, [tuple, tuple, ...]] -> array of unwrapped elements
 */
export function unwrapAstroValue(node: unknown): unknown {
  if (!Array.isArray(node)) {
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        out[k] = unwrapAstroValue(v);
      }
      return out;
    }
    return node;
  }

  if (node.length === 2 && typeof node[0] === "number") {
    const tag = node[0];
    const payload = node[1];
    if (tag === 0) {
      return unwrapAstroValue(payload);
    }
    if (tag === 1 && Array.isArray(payload)) {
      return payload.map((item) => unwrapAstroValue(item));
    }
  }
  return node.map((item) => unwrapAstroValue(item));
}

interface KrussdomiProps {
  manifest?: string;
  subtitles?: Array<{ src?: string; language?: string; name?: string; default?: boolean }>;
  thumbnail?: string;
}

export const krussdomiExtractor: VideoExtractor = {
  id: "krussdomi",
  name: "Krussdomi Cat-Player",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return host.includes("krussdomi.com") || host.includes("birdstream") || embedUrl.includes("/cat-player/");
  },

  async extract(input: ExtractorInput): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? 12_000;
    const embedOrigin = getOrigin(input.embedUrl) || "https://krussdomi.com";

    const reqOpts = {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: input.referer,
      },
      timeoutMs,
      cancelToken: input.cancelToken,
    };

    let res = await httpText(input.embedUrl, reqOpts);
    if (!res.ok && (res.status === 0 || res.status >= 500)) {
      res = await httpText(input.embedUrl, reqOpts);
    }

    if (!res.ok || !res.body) {
      const classified = classifyHttpFailure(res);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        httpStatus: res.status,
        elapsedMs: res.elapsedMs,
        message: `Krussdomi player returned HTTP ${res.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    const propsMatches = [...res.body.matchAll(/<astro-island[^>]*\bprops="([^"]+)"/gi)];
    let parsedProps: KrussdomiProps | null = null;
    for (const match of propsMatches) {
      const rawAttr = match[1];
      if (!rawAttr) continue;
      try {
        const decoded = decodeHtmlEntities(rawAttr);
        const rawJson = JSON.parse(decoded) as Record<string, unknown>;
        const unwrapped = unwrapAstroValue(rawJson) as KrussdomiProps;
        if (typeof unwrapped?.manifest === "string" && unwrapped.manifest.length > 0) {
          parsedProps = unwrapped;
          break;
        }
      } catch {
        // Try next astro-island tag
      }
    }

    if (!parsedProps?.manifest) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Could not locate manifest inside Krussdomi <astro-island> props",
        retryable: false,
      });
      return out;
    }

    const manifestUrl = resolveUrl(input.embedUrl, parsedProps.manifest);

    // CRITICAL Media3 header contract (live-verified):
    // krussdomi.com sets <meta name="referrer" content="no-referrer">.
    // Segment CDNs reject requests with HTTP 403 if Referer is sent OR if Origin is omitted.
    // Sending ONLY User-Agent + Origin (NO Referer!) yields HTTP 206 MPEG-TS cleanly.
    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Origin: embedOrigin,
    };

    let quality = "auto";
    let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;
    const m3u8Res = await httpText(manifestUrl, {
      headers: streamHeaders,
      timeoutMs: Math.min(timeoutMs, 6_000),
      cancelToken: input.cancelToken,
    });

    if (m3u8Res.ok && isValidHlsPlaylist(m3u8Res.body)) {
      const parsed = parseHlsMaster(m3u8Res.body, m3u8Res.url || manifestUrl);
      quality = parsed.bestQuality;
      if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;
    } else if (!m3u8Res.ok) {
      const classified = classifyHttpFailure(m3u8Res);
      out.diagnostics.push({
        code: m3u8Res.status === 403 ? "FORBIDDEN_HEADERS" : classified.code,
        severity: "error",
        stage: "playlist",
        extractor: this.id,
        server: input.server,
        url: manifestUrl,
        httpStatus: m3u8Res.status,
        elapsedMs: m3u8Res.elapsedMs,
        message: `Krussdomi master playlist returned HTTP ${m3u8Res.status}`,
        retryable: classified.retryable,
        hint: "Krussdomi requires Origin header with NO Referer header.",
      });
      return out;
    }

    out.sources.push(
      createStreamSource({
        url: manifestUrl,
        format: "hls",
        quality,
        provider: input.provider,
        providerAlias: input.providerAlias || "Krussdomi",
        server: input.server,
        category: input.category,
        subType: input.subType,
        headers: streamHeaders,
        audioTracks,
        latencyMs: Date.now() - startedAt,
        serverRankBias: input.serverRankBias,
      })
    );

    if (Array.isArray(parsedProps.subtitles)) {
      for (const sub of parsedProps.subtitles) {
        if (!sub?.src) continue;
        const subUrl = resolveUrl(input.embedUrl, sub.src);
        const track: SubtitleTrack | null = normalizeSubtitleTrack({
          url: subUrl,
          label: sub.name || sub.language,
          language: sub.language || sub.name,
          isDefault: Boolean(sub.default) || (sub.language || "").toLowerCase().startsWith("en"),
          provider: input.provider,
          headers: streamHeaders,
        });
        if (track) out.subtitles.push(track);
      }
    }

    return out;
  },
};
