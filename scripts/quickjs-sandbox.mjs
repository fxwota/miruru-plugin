import fs from "node:fs";
import path from "node:path";
import { getQuickJS } from "quickjs-emscripten";
import { createHostRuntime } from "./host-runtime.mjs";

let quickJsPromise = null;

function loadQuickJsModule() {
  if (!quickJsPromise) {
    quickJsPromise = getQuickJS();
  }
  return quickJsPromise;
}

/**
 * Converts a JS value to a QuickJS handle via JSON serialization for plain data.
 */
function toVmHandle(vm, value) {
  if (value === undefined) return vm.undefined;
  if (value === null) return vm.null;
  if (typeof value === "boolean") return value ? vm.true : vm.false;
  if (typeof value === "number") return vm.newNumber(value);
  if (typeof value === "string") return vm.newString(value);
  const json = JSON.stringify(value);
  const res = vm.evalCode(`(${json})`);
  if (res.error) {
    const err = vm.dump(res.error);
    res.error.dispose();
    throw new Error(`QuickJS marshal error: ${JSON.stringify(err)}`);
  }
  return res.value;
}

/**
 * Loads a compiled `dist/<id>.mjs` plugin bundle inside a REAL `quickjs-emscripten`
 * ES2023 QuickJS WASM sandbox with ZERO Node.js or browser globals (`fetch`, `URL`,
 * `Buffer`, `process`, `TextEncoder`, `atob`, `btoa`, `WebAssembly` are all absent).
 *
 * Exposes `globalThis.MiruruHost` backed by `HostBridgeV2`, marshaling both sync
 * and async bridge calls as well as progressive `StreamSink.emit(event)` callbacks.
 */
export async function loadPluginInQuickJS(bundlePath, options = {}) {
  const QuickJS = await loadQuickJsModule();
  const absPath = path.resolve(bundlePath);
  const bundleCode = fs.readFileSync(absPath, "utf8");
  const host = options.host ?? createHostRuntime({ ...options, platform: "node-quickjs" });

  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(64 * 1024 * 1024);

  const vm = runtime.newContext();
  let disposed = false;

  const drainJobs = () => {
    if (disposed) return;
    while (true) {
      const pending = runtime.executePendingJobs(64);
      if (pending.error) {
        const err = vm.dump(pending.error);
        pending.error.dispose();
        throw new Error(`QuickJS microtask error: ${JSON.stringify(err)}`);
      }
      if (pending.value <= 0) break;
    }
  };

  // Helper to bridge an async host function into QuickJS as a native Promise
  const makeAsyncBridgeFn = (name, impl) => {
    return vm.newFunction(name, (...argHandles) => {
      const args = argHandles.map((h) => vm.dump(h));
      const deferred = vm.newPromise();
      Promise.resolve()
        .then(() => impl(...args))
        .then(
          (result) => {
            if (disposed) return;
            const handle = toVmHandle(vm, result);
            deferred.resolve(handle);
            handle.dispose();
            drainJobs();
          },
          (err) => {
            if (disposed) return;
            const msg = err instanceof Error ? err.message : String(err);
            const errHandle = vm.newError(msg);
            deferred.reject(errHandle);
            errHandle.dispose();
            drainJobs();
          }
        );
      deferred.settled.then(drainJobs).catch(() => {});
      return deferred.handle;
    });
  };

  const makeSyncBridgeFn = (name, impl) => {
    return vm.newFunction(name, (...argHandles) => {
      const args = argHandles.map((h) => vm.dump(h));
      const result = impl(...args);
      return toVmHandle(vm, result);
    });
  };

  // Build globalThis.MiruruHost inside QuickJS
  const miruruHostHandle = vm.newObject();
  const setPropAndDispose = (obj, key, valHandle) => {
    vm.setProp(obj, key, valHandle);
    valHandle.dispose();
  };

  setPropAndDispose(miruruHostHandle, "apiVersion", vm.newNumber(2));
  setPropAndDispose(miruruHostHandle, "capabilities", toVmHandle(vm, host.capabilities));

  // http
  const httpObj = vm.newObject();
  setPropAndDispose(
    httpObj,
    "request",
    makeAsyncBridgeFn("request", (url, opts) => host.http.request(url, opts))
  );
  setPropAndDispose(miruruHostHandle, "http", httpObj);

  // crypto
  const cryptoObj = vm.newObject();
  setPropAndDispose(
    cryptoObj,
    "aesDecryptUtf8",
    makeAsyncBridgeFn("aesDecryptUtf8", (c, k, iv, m) => host.crypto.aesDecryptUtf8(c, k, iv, m))
  );
  setPropAndDispose(
    cryptoObj,
    "aesDecryptBase64",
    makeAsyncBridgeFn("aesDecryptBase64", (c, k, iv, m) => host.crypto.aesDecryptBase64(c, k, iv, m))
  );
  setPropAndDispose(
    cryptoObj,
    "hashUtf8",
    makeAsyncBridgeFn("hashUtf8", (a, i, e) => host.crypto.hashUtf8(a, i, e))
  );
  setPropAndDispose(
    cryptoObj,
    "hashBase64",
    makeAsyncBridgeFn("hashBase64", (a, i, e) => host.crypto.hashBase64(a, i, e))
  );
  setPropAndDispose(
    cryptoObj,
    "hmacSha256",
    makeAsyncBridgeFn("hmacSha256", (s, m, e) => host.crypto.hmacSha256(s, m, e))
  );
  setPropAndDispose(
    cryptoObj,
    "pbkdf2Sha256Base64",
    makeAsyncBridgeFn("pbkdf2Sha256Base64", (p, s, iter, len) =>
      host.crypto.pbkdf2Sha256Base64(p, s, iter, len)
    )
  );
  setPropAndDispose(
    cryptoObj,
    "base64EncodeUtf8",
    makeSyncBridgeFn("base64EncodeUtf8", (u) => host.crypto.base64EncodeUtf8(u))
  );
  setPropAndDispose(
    cryptoObj,
    "base64DecodeToUtf8",
    makeSyncBridgeFn("base64DecodeToUtf8", (b) => host.crypto.base64DecodeToUtf8(b))
  );
  setPropAndDispose(miruruHostHandle, "crypto", cryptoObj);

  // compress
  const compressObj = vm.newObject();
  setPropAndDispose(
    compressObj,
    "gunzipBase64ToUtf8",
    makeAsyncBridgeFn("gunzipBase64ToUtf8", (b) => host.compress.gunzipBase64ToUtf8(b))
  );
  setPropAndDispose(
    compressObj,
    "xorAndGunzipToUtf8",
    makeAsyncBridgeFn("xorAndGunzipToUtf8", (b, k) => host.compress.xorAndGunzipToUtf8(b, k))
  );
  setPropAndDispose(miruruHostHandle, "compress", compressObj);

  // html
  const htmlObj = vm.newObject();
  setPropAndDispose(
    htmlObj,
    "select",
    makeSyncBridgeFn("select", (h, s) => host.html.select(h, s))
  );
  setPropAndDispose(
    htmlObj,
    "selectOne",
    makeSyncBridgeFn("selectOne", (h, s) => host.html.selectOne(h, s))
  );
  setPropAndDispose(miruruHostHandle, "html", htmlObj);

  // cache
  const cacheObj = vm.newObject();
  setPropAndDispose(
    cacheObj,
    "get",
    makeAsyncBridgeFn("get", (k) => host.cache.get(k))
  );
  setPropAndDispose(
    cacheObj,
    "set",
    makeAsyncBridgeFn("set", (k, v, ttl) => host.cache.set(k, v, ttl))
  );
  setPropAndDispose(
    cacheObj,
    "delete",
    makeAsyncBridgeFn("delete", (k) => host.cache.delete(k))
  );
  setPropAndDispose(miruruHostHandle, "cache", cacheObj);

  // webview
  if (host.webview) {
    const webviewObj = vm.newObject();
    setPropAndDispose(webviewObj, "available", host.webview.available ? vm.true : vm.false);
    setPropAndDispose(
      webviewObj,
      "solveChallenge",
      makeAsyncBridgeFn("solveChallenge", (u, o) => host.webview.solveChallenge(u, o))
    );
    setPropAndDispose(miruruHostHandle, "webview", webviewObj);
  }

  // isCancelled + log
  setPropAndDispose(
    miruruHostHandle,
    "isCancelled",
    makeSyncBridgeFn("isCancelled", (t) => host.isCancelled(t))
  );
  setPropAndDispose(
    miruruHostHandle,
    "log",
    makeSyncBridgeFn("log", (lvl, msg, data) => {
      host.log(lvl, msg, data);
      return undefined;
    })
  );

  setPropAndDispose(vm.global, "MiruruHost", miruruHostHandle);

  // Progressive sink dispatch callback registry
  const sinkListeners = new Map();
  let sinkSeq = 0;
  const sinkBridgeFn = vm.newFunction("__miruruEmitSink", (sinkIdHandle, eventHandle) => {
    const id = vm.dump(sinkIdHandle);
    const evt = vm.dump(eventHandle);
    const listener = sinkListeners.get(id);
    if (listener) listener(evt);
    return vm.undefined;
  });
  setPropAndDispose(vm.global, "__miruruEmitSink", sinkBridgeFn);

  // Load compiled ESM bundle via QuickJS module loader
  const moduleName = path.basename(absPath);
  runtime.setModuleLoader((requested) => {
    if (requested === moduleName) return bundleCode;
    throw new Error(`Sandbox blocked external module import: "${requested}"`);
  });

  const bootScript = `
    import plugin from "${moduleName}";
    globalThis.__MiruruPlugin = plugin;
    globalThis.__MiruruCall = async function(method, argsJson, sinkId) {
      const fn = globalThis.__MiruruPlugin?.[method];
      if (typeof fn !== "function") {
        throw new Error("Plugin does not implement method: " + method);
      }
      const args = JSON.parse(argsJson);
      if (sinkId && args[0] && typeof args[0] === "object") {
        args[0].sink = {
          emit(event) {
            globalThis.__miruruEmitSink(sinkId, event);
          }
        };
      }
      const res = await fn.apply(globalThis.__MiruruPlugin, args);
      return JSON.stringify(res === undefined ? null : res);
    };
  `;

  const evalRes = vm.evalCode(bootScript, "miruru-boot.mjs", { type: "module" });
  if (evalRes.error) {
    const err = vm.dump(evalRes.error);
    evalRes.error.dispose();
    vm.dispose();
    runtime.dispose();
    throw new Error(`Failed to boot ${moduleName} in QuickJS: ${JSON.stringify(err)}`);
  }
  evalRes.value.dispose();
  drainJobs();

  // Read static plugin identity metadata from QuickJS
  const metaRes = vm.evalCode(
    `JSON.stringify({
      apiVersion: globalThis.__MiruruPlugin?.apiVersion,
      id: globalThis.__MiruruPlugin?.id,
      name: globalThis.__MiruruPlugin?.name,
      version: globalThis.__MiruruPlugin?.version,
      methods: Object.keys(globalThis.__MiruruPlugin || {}).filter(k => typeof globalThis.__MiruruPlugin[k] === "function"),
      sandboxCheck: {
        fetch: typeof fetch,
        URL: typeof URL,
        Buffer: typeof Buffer,
        process: typeof process,
        WebAssembly: typeof WebAssembly,
        TextEncoder: typeof TextEncoder,
        atob: typeof atob
      }
    })`
  );
  if (metaRes.error) {
    const err = vm.dump(metaRes.error);
    metaRes.error.dispose();
    throw new Error(`Failed to inspect QuickJS plugin: ${JSON.stringify(err)}`);
  }
  const info = JSON.parse(vm.getString(metaRes.value));
  metaRes.value.dispose();

  async function callMethod(method, args = [], sinkCallback = null) {
    if (disposed) throw new Error("QuickJS sandbox has been disposed");
    const sinkId = sinkCallback ? `sink_${++sinkSeq}` : "";
    if (sinkId) sinkListeners.set(sinkId, sinkCallback);

    try {
      const fnHandle = vm.getProp(vm.global, "__MiruruCall");
      const mHandle = vm.newString(method);
      const aHandle = vm.newString(JSON.stringify(args));
      const sHandle = vm.newString(sinkId);

      const callRes = vm.callFunction(fnHandle, vm.undefined, mHandle, aHandle, sHandle);
      fnHandle.dispose();
      mHandle.dispose();
      aHandle.dispose();
      sHandle.dispose();

      if (callRes.error) {
        const err = vm.dump(callRes.error);
        callRes.error.dispose();
        throw new Error(`QuickJS invoke ${method} failed: ${JSON.stringify(err)}`);
      }

      const promiseHandle = callRes.value;
      const settledPromise = vm.resolvePromise(promiseHandle);
      drainJobs();
      const settled = await settledPromise;
      promiseHandle.dispose();

      if (settled.error) {
        const err = vm.dump(settled.error);
        settled.error.dispose();
        throw new Error(`QuickJS ${method} rejected: ${JSON.stringify(err)}`);
      }
      const jsonStr = vm.getString(settled.value);
      settled.value.dispose();
      return JSON.parse(jsonStr);
    } finally {
      if (sinkId) sinkListeners.delete(sinkId);
    }
  }

  return {
    info,
    host,
    apiVersion: info.apiVersion,
    id: info.id,
    name: info.name,
    version: info.version,
    getSettingsSchema: () => callMethod("getSettingsSchema"),
    getCatalogSections: () => callMethod("getCatalogSections"),
    getCatalog: (req) => callMethod("getCatalog", [req]),
    search: (req) => callMethod("search", [req]),
    resolveAnime: (identity, ctx) => callMethod("resolveAnime", [identity, ctx]),
    getEpisodes: (animeId, ctx) => callMethod("getEpisodes", [animeId, ctx]),
    resolveStreams: (req) => {
      const { sink, ...serializableReq } = req || {};
      return callMethod(
        "resolveStreams",
        [serializableReq],
        sink && typeof sink.emit === "function" ? (evt) => sink.emit(evt) : null
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      sinkListeners.clear();
      vm.dispose();
      runtime.dispose();
    },
  };
}
