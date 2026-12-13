/**
 * Pure-JS binary/text codecs and deserializers for QuickJS.
 * Zero reliance on `Buffer`, `atob`, `btoa`, `TextEncoder`, or `TextDecoder`.
 */

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

export function utf8ToBytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i);
      code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      out.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++] ?? 0;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      const b3 = bytes[i++] ?? 0;
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;

    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += hasB1 ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += hasB2 ? B64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBase64(input: string): string {
  let clean = String(input || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const mod = clean.length % 4;
  if (mod === 2) clean += "==";
  else if (mod === 3) clean += "=";
  return clean;
}

export function base64ToBytes(input: string): Uint8Array {
  const clean = base64UrlToBase64(input).replace(/[\r\n\s]/g, "");
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? (B64_LOOKUP[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (B64_LOOKUP[c1] ?? -1) : -1;
    const v2 = c2 === 61 || Number.isNaN(c2) ? -2 : c2 < 128 ? (B64_LOOKUP[c2] ?? -1) : -1;
    const v3 = c3 === 61 || Number.isNaN(c3) ? -2 : c3 < 128 ? (B64_LOOKUP[c3] ?? -1) : -1;
    if (v0 < 0 || v1 < 0) break;
    out.push((v0 << 2) | (v1 >> 4));
    if (v2 >= 0) {
      out.push(((v1 & 0x0f) << 4) | (v2 >> 2));
      if (v3 >= 0) {
        out.push(((v2 & 0x03) << 6) | v3);
      }
    }
  }
  return new Uint8Array(out);
}

export const base64UrlToBytes = base64ToBytes;

export function padUtf8ToBytes(str: string, targetLength: number): Uint8Array {
  const src = utf8ToBytes(str);
  const out = new Uint8Array(targetLength);
  out.set(src.subarray(0, targetLength));
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = String(hex || "").trim();
  const len = Math.floor(clean.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&#x27;": "'",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": " ",
};

export function decodeHtmlEntities(input: string): string {
  return String(input || "").replace(
    /&(?:quot|apos|amp|lt|gt|nbsp|#\d+|#x[0-9a-f]+);/gi,
    (entity) => {
      const mapped = HTML_ENTITIES[entity.toLowerCase()];
      if (mapped !== undefined) return mapped;
      if (entity.startsWith("&#x") || entity.startsWith("&#X")) {
        const cp = Number.parseInt(entity.slice(3, -1), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : entity;
      }
      if (entity.startsWith("&#")) {
        const cp = Number.parseInt(entity.slice(2, -1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : entity;
      }
      return entity;
    }
  );
}

/**
 * Hydrates a SvelteKit `__data.json` `devalue` flat pointer table into plain JS objects.
 */
export function unflattenDevalue(table: unknown[]): unknown {
  if (!Array.isArray(table) || table.length === 0) return null;
  const cache = new Map<number, unknown>();

  function hydrate(idx: unknown): unknown {
    if (typeof idx !== "number") return idx;
    if (idx === -1) return undefined;
    if (idx === -2) return null;
    if (idx === -3) return Number.NaN;
    if (idx === -4) return Number.POSITIVE_INFINITY;
    if (idx === -5) return Number.NEGATIVE_INFINITY;
    if (idx < 0 || idx >= table.length) return null;
    if (cache.has(idx)) return cache.get(idx);

    const val = table[idx];
    if (val === null || typeof val !== "object") return val;

    if (Array.isArray(val)) {
      // Special devalue typed wrappers like ["Date", iso] or ["Set", ...]
      if (val.length === 2 && typeof val[0] === "string") {
        if (val[0] === "Date" && typeof val[1] === "string") return val[1];
        if (val[0] === "URL" && typeof val[1] === "string") return val[1];
      }
      const arr: unknown[] = [];
      cache.set(idx, arr);
      for (const item of val) {
        arr.push(hydrate(item));
      }
      return arr;
    }

    const obj: Record<string, unknown> = {};
    cache.set(idx, obj);
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      obj[k] = hydrate(v);
    }
    return obj;
  }

  return hydrate(0);
}
