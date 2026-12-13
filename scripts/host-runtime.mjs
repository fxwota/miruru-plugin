import crypto from "node:crypto";
import http2 from "node:http2";
import zlib from "node:zlib";
import * as cheerio from "cheerio";

const MAX_CACHE_ENTRIES = 256;

function normalizeHeaders(raw) {
  const out = {};
  if (!raw) return out;
  if (typeof raw.forEach === "function") {
    raw.forEach((val, key) => {
      const k = key.toLowerCase();
      out[k] = out[k] ? `${out[k]}\n${val}` : String(val);
    });
    return out;
  }
  for (const [key, val] of Object.entries(raw)) {
    const k = key.toLowerCase();
    if (Array.isArray(val)) out[k] = val.join("\n");
    else if (val !== undefined) out[k] = String(val);
  }
  return out;
}

function clampTimeout(timeoutMs) {
  const n = Number(timeoutMs ?? 12_000);
  if (!Number.isFinite(n)) return 12_000;
  return Math.max(500, Math.min(30_000, Math.floor(n)));
}

async function http2Request(url, options) {
  const startedAt = Date.now();
  const timeoutMs = clampTimeout(options.timeoutMs);
  const parsed = new URL(url);
  const method = (options.method || "GET").toUpperCase();
  const responseType = options.responseType === "base64" ? "base64" : "utf8";

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const client = http2.connect(parsed.origin);
    const timer = setTimeout(() => {
      try {
        client.destroy();
      } catch {
        // ignore
      }
      finish({
        ok: false,
        status: 504,
        url,
        headers: {},
        body: "",
        bodyBase64: "",
        elapsedMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    client.on("error", () => {
      clearTimeout(timer);
      finish({
        ok: false,
        status: 0,
        url,
        headers: {},
        body: "",
        bodyBase64: "",
        elapsedMs: Date.now() - startedAt,
      });
    });

    const reqHeaders = {
      ":method": method,
      ":path": `${parsed.pathname}${parsed.search}`,
      ":scheme": parsed.protocol.replace(":", ""),
      ":authority": parsed.host,
    };
    for (const [k, v] of Object.entries(options.headers || {})) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "transfer-encoding") continue;
      reqHeaders[lower] = v;
    }

    const req = client.request(reqHeaders);
    const chunks = [];
    let status = 0;
    let resHeaders = {};

    req.on("response", (headers) => {
      status = Number(headers[":status"] || 0);
      resHeaders = normalizeHeaders(headers);
    });
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      clearTimeout(timer);
      client.close();
      let buf = Buffer.concat(chunks);
      const enc = (resHeaders["content-encoding"] || "").toLowerCase();
      try {
        if (enc.includes("gzip")) buf = zlib.gunzipSync(buf);
        else if (enc.includes("br")) buf = zlib.brotliDecompressSync(buf);
        else if (enc.includes("deflate")) buf = zlib.inflateSync(buf);
      } catch {
        // Return raw bytes if upstream sent malformed encoding header
      }
      finish({
        ok: status >= 200 && status < 300,
        status,
        url,
        headers: resHeaders,
        body: responseType === "utf8" ? buf.toString("utf8") : "",
        bodyBase64: responseType === "base64" ? buf.toString("base64") : "",
        elapsedMs: Date.now() - startedAt,
      });
    });
    req.on("error", () => {
      clearTimeout(timer);
      try {
        client.destroy();
      } catch {
        // ignore
      }
      finish({
        ok: false,
        status: 0,
        url,
        headers: {},
        body: "",
        bodyBase64: "",
        elapsedMs: Date.now() - startedAt,
      });
    });

    if (options.body) req.write(options.body);
    req.end();
  });
}

async function fetchHttpRequest(url, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = clampTimeout(options.timeoutMs);
  const method = (options.method || "GET").toUpperCase();
  const responseType = options.responseType === "base64" ? "base64" : "utf8";

  if (options.transport === "http2") {
    const h2 = await http2Request(url, options);
    if (h2.status !== 0) return h2;
    // Fallback to standard fetch if remote doesn't negotiate HTTP/2
  }

  try {
    const res = await fetch(url, {
      method,
      headers: options.headers || {},
      body: method !== "GET" && method !== "HEAD" ? options.body : undefined,
      redirect: options.followRedirects === false ? "manual" : "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });

    const buf = Buffer.from(await res.arrayBuffer());
    const headers = normalizeHeaders(res.headers);
    return {
      ok: res.ok,
      status: res.status,
      url: res.url || url,
      headers,
      body: responseType === "utf8" ? buf.toString("utf8") : "",
      bodyBase64: responseType === "base64" ? buf.toString("base64") : "",
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      ok: false,
      status: isTimeout ? 504 : 0,
      url,
      headers: {},
      body: "",
      bodyBase64: "",
      elapsedMs: Date.now() - startedAt,
    };
  }
}

function decryptAesBuffer(cipherBase64, keyBase64, ivBase64, mode = "AES-CBC") {
  const cipherBuf = Buffer.from(cipherBase64, "base64");
  const keyBuf = Buffer.from(keyBase64, "base64");
  const ivBuf = Buffer.from(ivBase64, "base64");
  const bits = keyBuf.length * 8;

  if (mode === "AES-GCM") {
    if (cipherBuf.length < 16) throw new Error("AES-GCM ciphertext shorter than 16-byte auth tag");
    const ct = cipherBuf.subarray(0, cipherBuf.length - 16);
    const tag = cipherBuf.subarray(cipherBuf.length - 16);
    const decipher = crypto.createDecipheriv(`aes-${bits}-gcm`, keyBuf, ivBuf);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }

  if (mode === "AES-CTR") {
    const decipher = crypto.createDecipheriv(`aes-${bits}-ctr`, keyBuf, ivBuf);
    return Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  }

  const decipher = crypto.createDecipheriv(`aes-${bits}-cbc`, keyBuf, ivBuf);
  return Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
}

function formatDigest(hashObj, encoding = "hex") {
  if (encoding === "base64url") {
    return hashObj.digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  return hashObj.digest(encoding === "base64" ? "base64" : "hex");
}

function mapHashAlgo(algo) {
  const upper = String(algo || "SHA-256").toUpperCase();
  if (upper === "SHA-256") return "sha256";
  if (upper === "SHA-1") return "sha1";
  if (upper === "MD5") return "md5";
  throw new Error(`Unsupported hash algorithm: ${algo}`);
}

/**
 * Creates a faithful Node.js implementation of HostBridgeV2 matching the Android
 * Kotlin host specification in `docs/HOST_BRIDGE_V2.md`.
 */
export function createHostRuntime(options = {}) {
  const cacheStore = new Map();
  const cancelledTokens = new Set();
  const logs = [];
  const platform = options.platform || "node-host";
  const customHttp = options.httpHandler || null;
  const customWebView = options.webview || null;

  const pruneCacheIfNeeded = () => {
    if (cacheStore.size < MAX_CACHE_ENTRIES) return;
    const now = Date.now();
    for (const [k, entry] of cacheStore.entries()) {
      if (entry.expiresAt <= now) cacheStore.delete(k);
    }
    if (cacheStore.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cacheStore.keys().next().value;
      if (oldestKey !== undefined) cacheStore.delete(oldestKey);
    }
  };

  const host = {
    apiVersion: 2,
    capabilities: {
      apiVersion: 2,
      platform,
      supportsHttp2: true,
      supportsWebView: Boolean(customWebView?.available),
      supportsInlinePlaylist: true,
    },

    http: {
      async request(url, reqOpts = {}) {
        if (reqOpts.cancelToken && cancelledTokens.has(reqOpts.cancelToken)) {
          return {
            ok: false,
            status: 499,
            url,
            headers: {},
            body: "",
            bodyBase64: "",
            elapsedMs: 0,
          };
        }
        if (customHttp) {
          return await customHttp(url, reqOpts);
        }
        return fetchHttpRequest(url, reqOpts);
      },
    },

    crypto: {
      aesDecryptUtf8(cipherBase64, keyBase64, ivBase64, mode = "AES-CBC") {
        return decryptAesBuffer(cipherBase64, keyBase64, ivBase64, mode).toString("utf8");
      },
      aesDecryptBase64(cipherBase64, keyBase64, ivBase64, mode = "AES-CBC") {
        return decryptAesBuffer(cipherBase64, keyBase64, ivBase64, mode).toString("base64");
      },
      hashUtf8(algorithm, inputUtf8, encoding = "hex") {
        const h = crypto.createHash(mapHashAlgo(algorithm)).update(String(inputUtf8), "utf8");
        return formatDigest(h, encoding);
      },
      hashBase64(algorithm, inputBase64, encoding = "hex") {
        const h = crypto
          .createHash(mapHashAlgo(algorithm))
          .update(Buffer.from(String(inputBase64), "base64"));
        return formatDigest(h, encoding);
      },
      hmacSha256(secretUtf8, messageUtf8, encoding = "hex") {
        const h = crypto
          .createHmac("sha256", Buffer.from(String(secretUtf8), "utf8"))
          .update(String(messageUtf8), "utf8");
        return formatDigest(h, encoding);
      },
      pbkdf2Sha256Base64(passwordBase64, saltBase64, iterations, keyLengthBytes) {
        const derived = crypto.pbkdf2Sync(
          Buffer.from(String(passwordBase64), "base64"),
          Buffer.from(String(saltBase64), "base64"),
          Number(iterations),
          Number(keyLengthBytes),
          "sha256"
        );
        return derived.toString("base64");
      },
      base64EncodeUtf8(utf8) {
        return Buffer.from(String(utf8), "utf8").toString("base64");
      },
      base64DecodeToUtf8(base64) {
        return Buffer.from(String(base64), "base64").toString("utf8");
      },
    },

    compress: {
      gunzipBase64ToUtf8(bytesBase64) {
        return zlib.gunzipSync(Buffer.from(String(bytesBase64), "base64")).toString("utf8");
      },
      xorAndGunzipToUtf8(bytesBase64, keyUtf8) {
        const raw = Buffer.from(String(bytesBase64), "base64");
        const key = Buffer.from(String(keyUtf8), "utf8");
        const xored = Buffer.allocUnsafe(raw.length);
        for (let i = 0; i < raw.length; i += 1) {
          xored[i] = raw[i] ^ key[i % key.length];
        }
        return zlib.gunzipSync(xored).toString("utf8");
      },
    },

    html: {
      select(html, cssSelector) {
        const $ = cheerio.load(String(html || ""));
        const nodes = [];
        $(cssSelector).each((_, el) => {
          const $el = $(el);
          const attrs = {};
          const rawAttribs = el.attribs || {};
          for (const [k, v] of Object.entries(rawAttribs)) {
            attrs[k] = String(v);
          }
          nodes.push({
            tag: String(el.tagName || el.name || "").toLowerCase(),
            text: $el.text(),
            html: $el.html() || "",
            attrs,
          });
        });
        return nodes;
      },
      selectOne(html, cssSelector) {
        const all = this.select(html, cssSelector);
        return all[0] ?? null;
      },
    },

    cache: {
      get(key) {
        const entry = cacheStore.get(String(key));
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
          cacheStore.delete(String(key));
          return null;
        }
        return entry.value;
      },
      set(key, value, ttlMs) {
        const ttl = Number(ttlMs);
        if (!Number.isFinite(ttl) || ttl <= 0) return;
        pruneCacheIfNeeded();
        cacheStore.set(String(key), {
          value: String(value),
          expiresAt: Date.now() + ttl,
        });
      },
      delete(key) {
        cacheStore.delete(String(key));
      },
    },

    webview: customWebView ?? {
      available: false,
      async solveChallenge(url) {
        return {
          ok: false,
          status: 501,
          url,
          userAgent: "",
          cookieHeader: "",
          cookies: {},
          error: "Headless WebView solver is unavailable in Node.js CLI runtime.",
        };
      },
    },

    isCancelled(cancelToken) {
      return Boolean(cancelToken && cancelledTokens.has(cancelToken));
    },

    log(level, message, data) {
      logs.push({ level, message, data, timestamp: Date.now() });
      if (options.verbose) {
        console.log(`[host:${level}] ${message}`, data ?? "");
      }
    },

    // Test-harness helpers (not part of HostBridgeV2 plugin contract)
    _cancel(token) {
      cancelledTokens.add(token);
    },
    _clearCache() {
      cacheStore.clear();
    },
    _logs: logs,
  };

  return host;
}

export function installHostRuntime(options = {}) {
  const host = createHostRuntime(options);
  globalThis.MiruruHost = host;
  return host;
}
