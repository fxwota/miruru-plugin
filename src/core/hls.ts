import type { AudioTrackHint } from "../../sdk/v2";
import { resolveUrl } from "./url";

export interface HlsVariant {
  url: string;
  bandwidth?: number;
  width?: number;
  height?: number;
  quality: string;
  codecs?: string;
}

export interface ParsedHlsMaster {
  isMaster: boolean;
  variants: HlsVariant[];
  audioTracks: AudioTrackHint[];
  subtitleUrls: Array<{ url: string; language: string; name: string; isDefault: boolean }>;
  bestQuality: string;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,\r\n]*))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const key = match[1];
    const value = match[3] !== undefined ? match[3] : (match[4] ?? "");
    if (key) attrs[key] = value.trim();
  }
  return attrs;
}

export function heightToQuality(height?: number): string {
  if (!height || !Number.isFinite(height) || height <= 0) return "auto";
  if (height >= 2000) return "4K";
  if (height >= 1000) return "1080p";
  if (height >= 700) return "720p";
  if (height >= 450) return "480p";
  return "360p";
}

export function parseHlsMaster(manifestText: string, baseUrl: string): ParsedHlsMaster {
  const lines = (manifestText || "").replace(/\r\n/g, "\n").split("\n");
  const variants: HlsVariant[] = [];
  const audioTracks: AudioTrackHint[] = [];
  const subtitleUrls: Array<{ url: string; language: string; name: string; isDefault: boolean }> = [];
  let isMaster = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-MEDIA:")) {
      isMaster = true;
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      const mediaType = (attrs["TYPE"] || "").toUpperCase();
      if (mediaType === "AUDIO") {
        const lang = (attrs["LANGUAGE"] || "und").toLowerCase();
        const label = attrs["NAME"] || lang.toUpperCase();
        const isDefault = (attrs["DEFAULT"] || "").toUpperCase() === "YES";
        if (!audioTracks.some((t) => t.language === lang && t.label === label)) {
          audioTracks.push({ language: lang, label, isDefault });
        }
      } else if (mediaType === "SUBTITLES" && attrs["URI"]) {
        subtitleUrls.push({
          url: resolveUrl(baseUrl, attrs["URI"]),
          language: (attrs["LANGUAGE"] || "und").toLowerCase(),
          name: attrs["NAME"] || attrs["LANGUAGE"] || "Subtitle",
          isDefault: (attrs["DEFAULT"] || "").toUpperCase() === "YES",
        });
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      let nextUri = "";
      for (let j = i + 1; j < lines.length; j += 1) {
        const cand = (lines[j] ?? "").trim();
        if (!cand || cand.startsWith("#")) continue;
        nextUri = cand;
        i = j;
        break;
      }
      if (!nextUri) continue;

      let width: number | undefined;
      let height: number | undefined;
      const res = attrs["RESOLUTION"];
      if (res && res.includes("x")) {
        const [w, h] = res.split("x");
        const parsedW = Number.parseInt(w ?? "", 10);
        const parsedH = Number.parseInt(h ?? "", 10);
        if (Number.isFinite(parsedW)) width = parsedW;
        if (Number.isFinite(parsedH)) height = parsedH;
      }
      const bandwidthRaw = attrs["BANDWIDTH"] ? Number.parseInt(attrs["BANDWIDTH"], 10) : undefined;
      variants.push({
        url: resolveUrl(baseUrl, nextUri),
        bandwidth: Number.isFinite(bandwidthRaw) ? bandwidthRaw : undefined,
        width,
        height,
        quality: heightToQuality(height),
        codecs: attrs["CODECS"],
      });
    }
  }

  variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
  const bestQuality = variants[0]?.quality || "auto";

  return { isMaster, variants, audioTracks, subtitleUrls, bestQuality };
}

/**
 * Rewrites all relative URIs (variant URIs, segment URIs, URI="..." attributes in
 * #EXT-X-MEDIA, #EXT-X-KEY, #EXT-X-MAP) inside an HLS playlist to absolute URLs
 * so Media3 can load the playlist directly as an `inlinePlaylist`.
 */
export function rewriteHlsPlaylistUrls(playlistText: string, baseUrl: string): string {
  const lines = (playlistText || "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      out.push("");
      continue;
    }
    if (trimmed.startsWith("#")) {
      const rewritten = trimmed.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
        return `URI="${resolveUrl(baseUrl, uri)}"`;
      });
      out.push(rewritten);
    } else {
      out.push(resolveUrl(baseUrl, trimmed));
    }
  }

  return out.join("\n");
}

export function isValidHlsPlaylist(text: string): boolean {
  const trimmed = (text || "").trimStart();
  return trimmed.startsWith("#EXTM3U");
}
