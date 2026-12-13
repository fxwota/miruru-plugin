import crypto from "node:crypto";
import http2 from "node:http2";
import zlib from "node:zlib";
import * as cheerio from "cheerio";

const MIRURO_ORIGIN_RE = /^https:\/\/(?:www\.)?miruro\.(?:cx|bz|to|tv)(?:\/|$)/i;

function normalizeHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (typeof rawHeaders.forEach === "function") {
    rawHeaders.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
    return out;
  }
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.startsWith(":")) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

function xorBuffer(bytes, keyUtf8) {
  const key = Buffer.from(String(keyUtf8), "utf8");
  if (key.length === 0) return Buffer.from(bytes);
  const out = Buffer.allocUnsafe(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[i] ^ key[i % key.length];
  }
  return out;
}

/**
 * Local Node HostBridgeV1 simulator matching Android QuickJS bindings.
 * Uses node:http2 for miruro.* origins, zlib for gzip/XOR, node:crypto for AES,
 * and cheerio for CSS htmlSelect queries.
 */
export function createHostMock(options = {}) {
  const { mockHandler = null, verbose = false } = options;
  const h2Sessions = new Map();
  const logs = [];

  function getH2Session(origin) {
    const existing = h2Sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) {
      return existing;
    }
    const session = http2.connect(origin);
    session.on("error", () => h2Sessions.delete(origin));
    session.on("close", () => h2Sessions.delete(origin));
    h2Sessions.set(origin, session);
    return session;
  }

  async function requestViaHttp2(url, fetchOpts = {}) {
    const parsed = new URL(url);
    const session = getH2Session(parsed.origin);
    const timeoutMs = fetchOpts.timeoutMs ?? 8000;
    const reqHeaders = {
      ":method": fetchOpts.method || "GET",
      ":path": `${parsed.pathname}${parsed.search}`,
    };
    for (const [k, v] of Object.entries(fetchOpts.headers || {})) {
      reqHeaders[k.toLowerCase()] = String(v);
    }

    return new Promise((resolve, reject) => {
      const req = session.request(reqHeaders);
      req.setTimeout(timeoutMs, () => {
        req.close();
        reject(new Error(`HTTP/2 request timeout after ${timeoutMs}ms: ${url}`));
      });
      req.on("error", reject);
      req.on("response", (resHeaders) => {
        const status = Number(resHeaders[":status"] || 502);
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            ok: status >= 200 && status < 300,
            status,
            url,
            headers: normalizeHeaders(resHeaders),
            buffer,
          });
        });
      });
      if (fetchOpts.body) {
        req.write(fetchOpts.body);
      }
      req.end();
    });
  }

  async function executeRequest(url, fetchOpts = {}) {
    if (mockHandler) {
      const mocked = await mockHandler(url, fetchOpts);
      if (mocked) {
        const buf = Buffer.isBuffer(mocked.body)
          ? mocked.body
          : mocked.body instanceof Uint8Array
            ? Buffer.from(mocked.body)
            : Buffer.from(String(mocked.body ?? ""), "utf8");
        const status = mocked.status ?? 200;
        return {
          ok: mocked.ok ?? (status >= 200 && status < 300),
          status,
          url: mocked.url || url,
          headers: normalizeHeaders(mocked.headers || {}),
          buffer: buf,
        };
      }
    }

    if (MIRURO_ORIGIN_RE.test(url)) {
      return requestViaHttp2(url, fetchOpts);
    }

    const timeoutMs = fetchOpts.timeoutMs ?? 8000;
    const res = await fetch(url, {
      method: fetchOpts.method || "GET",
      headers: fetchOpts.headers,
      body: fetchOpts.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const arr = await res.arrayBuffer();
    return {
      ok: res.ok,
      status: res.status,
      url: res.url || url,
      headers: normalizeHeaders(res.headers),
      buffer: Buffer.from(arr),
    };
  }

  const bridge = {
    async fetchBytesBase64(url, fetchOpts = {}) {
      const res = await executeRequest(url, fetchOpts);
      return {
        ok: res.ok,
        status: res.status,
        url: res.url,
        headers: res.headers,
        bodyBase64: res.buffer.toString("base64"),
      };
    },

    async fetchText(url, fetchOpts = {}) {
      const res = await executeRequest(url, fetchOpts);
      return {
        ok: res.ok,
        status: res.status,
        url: res.url,
        headers: res.headers,
        body: res.buffer.toString("utf8"),
      };
    },

    xorAndGunzipToUtf8(bytesBase64, keyUtf8) {
      const raw = Buffer.from(bytesBase64, "base64");
      const unxored = xorBuffer(raw, keyUtf8);
      return zlib.gunzipSync(unxored).toString("utf8");
    },

    gunzipBase64ToUtf8(bytesBase64) {
      const raw = Buffer.from(bytesBase64, "base64");
      return zlib.gunzipSync(raw).toString("utf8");
    },

    aesDecryptBase64(cipherBase64, keyBase64, ivBase64 = "", mode = "AES-CBC") {
      const cipherBuf = Buffer.from(cipherBase64, "base64");
      const keyBuf = Buffer.from(keyBase64, "base64");
      const ivBuf = ivBase64 ? Buffer.from(ivBase64, "base64") : Buffer.alloc(16, 0);
      const bits = keyBuf.length * 8;
      if (bits !== 128 && bits !== 192 && bits !== 256) {
        throw new Error(`Invalid AES key length: ${bits} bits`);
      }

      if (mode === "AES-GCM") {
        if (cipherBuf.length < 16) {
          throw new Error("AES-GCM ciphertext too short to contain auth tag");
        }
        const tag = cipherBuf.subarray(cipherBuf.length - 16);
        const encrypted = cipherBuf.subarray(0, cipherBuf.length - 16);
        const decipher = crypto.createDecipheriv(`aes-${bits}-gcm`, keyBuf, ivBuf);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
      }

      const decipher = crypto.createDecipheriv(`aes-${bits}-cbc`, keyBuf, ivBuf);
      return Buffer.concat([decipher.update(cipherBuf), decipher.final()]).toString("utf8");
    },

    base64DecodeToUtf8(base64) {
      return Buffer.from(String(base64), "base64").toString("utf8");
    },

    base64EncodeUtf8(utf8) {
      return Buffer.from(String(utf8), "utf8").toString("base64");
    },

    htmlSelect(html, cssSelector) {
      const $ = cheerio.load(String(html || ""));
      const results = [];
      $(cssSelector).each((_, el) => {
        const node = $(el);
        results.push({
          text: node.text().trim(),
          html: node.html() ?? "",
          attrs: { ...(el.attribs || {}) },
        });
      });
      return results;
    },

    log(level, message, data) {
      logs.push({ level, message, data });
      if (verbose) {
        console.log(`[host:${level}] ${message}`, data ?? "");
      }
    },

    // Helper methods for tests (not part of HostBridgeV1 runtime contract)
    _logs: logs,
    close() {
      for (const session of h2Sessions.values()) {
        try {
          session.close();
        } catch {
          // ignore
        }
      }
      h2Sessions.clear();
    },
  };

  return bridge;
}

export function installGlobalHost(host) {
  globalThis.MiruruHost = host;
  return host;
}

export function clearGlobalHost() {
  if (globalThis.MiruruHost && typeof globalThis.MiruruHost.close === "function") {
    globalThis.MiruruHost.close();
  }
  delete globalThis.MiruruHost;
}
