/**
 * Pure-JS URL parser, resolver, and query encoder.
 *
 * QuickJS (`quickjs-kt` and `quickjs-emscripten`) does NOT provide WHATWG `URL`
 * or `URLSearchParams` globals. All plugins and extractors MUST use these helpers
 * instead of `new URL(...)`.
 */

export interface ParsedUrl {
  protocol: string; // e.g., "https:"
  host: string;     // hostname[:port]
  hostname: string;
  port: string;
  origin: string;   // e.g., "https://example.com"
  pathname: string; // starts with "/"
  search: string;   // starts with "?" or ""
  hash: string;     // starts with "#" or ""
  href: string;
}

const URL_RE = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i;

export function parseUrl(raw: string): ParsedUrl | null {
  const trimmed = String(raw || "").trim();
  const match = trimmed.match(URL_RE);
  if (!match) return null;

  const protocol = (match[1] ?? "https:").toLowerCase();
  const host = match[2] ?? "";
  if (!host) return null;

  const colonIdx = host.lastIndexOf(":");
  const hasPort = colonIdx !== -1 && !host.includes("]", colonIdx);
  const hostname = (hasPort ? host.slice(0, colonIdx) : host).toLowerCase();
  const port = hasPort ? host.slice(colonIdx + 1) : "";
  const pathname = match[3] || "/";
  const search = match[4] || "";
  const hash = match[5] || "";
  const origin = `${protocol}//${host}`;

  return {
    protocol,
    host,
    hostname,
    port,
    origin,
    pathname,
    search,
    hash,
    href: `${origin}${pathname}${search}${hash}`,
  };
}

export function getOrigin(url: string): string {
  return parseUrl(url)?.origin ?? "";
}

function normalizeDotSegments(path: string): string {
  const trailingSlash = path.endsWith("/");
  const segments = path.split("/");
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
    } else {
      out.push(seg);
    }
  }
  const joined = `/${out.join("/")}`;
  if (trailingSlash && joined.length > 1 && !joined.endsWith("/")) {
    return `${joined}/`;
  }
  return joined;
}

/**
 * Resolves a relative, protocol-relative, root-relative, or absolute URI against `baseUrl`.
 */
export function resolveUrl(baseUrl: string, ref: string): string {
  const trimmed = String(ref || "").trim();
  if (!trimmed) return baseUrl;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;

  const base = parseUrl(baseUrl);
  if (!base) return trimmed;

  if (trimmed.startsWith("//")) {
    return `${base.protocol}${trimmed}`;
  }

  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : trimmed.slice(hashIdx);

  const queryIdx = withoutHash.indexOf("?");
  const refPath = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  const search = queryIdx === -1 ? "" : withoutHash.slice(queryIdx);

  if (!refPath) {
    return `${base.origin}${base.pathname}${search || base.search}${hash}`;
  }

  if (refPath.startsWith("/")) {
    return `${base.origin}${normalizeDotSegments(refPath)}${search}${hash}`;
  }

  const lastSlash = base.pathname.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? base.pathname.slice(0, lastSlash + 1) : "/";
  const resolvedPath = normalizeDotSegments(`${baseDir}${refPath}`);
  return `${base.origin}${resolvedPath}${search}${hash}`;
}

export function buildQuery(
  params: Record<string, string | number | boolean | null | undefined>
): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(val))}`);
  }
  return parts.join("&");
}

export function appendQueryParam(url: string, key: string, value: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

export function getQueryParam(url: string, key: string): string | null {
  const parsed = parseUrl(url);
  const search = parsed ? parsed.search : url.includes("?") ? url.slice(url.indexOf("?")) : "";
  if (!search) return null;
  const raw = search.startsWith("?") ? search.slice(1) : search;
  for (const pair of raw.split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const k = decodeURIComponent((eq === -1 ? pair : pair.slice(0, eq)).replace(/\+/g, " "));
    if (k === key) {
      const v = eq === -1 ? "" : pair.slice(eq + 1);
      return decodeURIComponent(v.replace(/\+/g, " "));
    }
  }
  return null;
}
