import type { SkipKind, SubtitleTrack } from "../../sdk/v2";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToUtf8,
  unflattenDevalue,
  utf8ToBytes,
} from "../core/codec";
import { BROWSER_USER_AGENT, classifyHttpFailure, getHost, httpText } from "../core/host";
import { isValidHlsPlaylist, parseHlsMaster, rewriteHlsPlaylistUrls } from "../core/hls";
import { createStreamSource, normalizeSkipMarker } from "../core/streams";
import { normalizeSubtitleTrack } from "../core/subtitles";
import { getOrigin, parseUrl, resolveUrl } from "../core/url";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./types";

/**
 * Pure-JS minimal WebAssembly i32 interpreter for FlixCloud's 346-byte `w_payload`.
 * Runs natively inside Android QuickJS without requiring `WebAssembly` global!
 *
 * Parses standard WASM sections (Type, Function, Global, Export, Code, Data),
 * loads active linear memory segments, and executes exported `_c()` and `_r(...)`.
 */
interface WasmFunc {
  paramCount: number;
  hasReturn: boolean;
  locals: number;
  body: Uint8Array;
}

interface ParsedWasmModule {
  memory: Uint8Array;
  globals: Int32Array;
  funcs: WasmFunc[];
  exports: Record<string, number>;
}

function readUleb128(bytes: Uint8Array, pos: { i: number }): number {
  let result = 0;
  let shift = 0;
  while (pos.i < bytes.length) {
    const byte = bytes[pos.i++]!;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return result >>> 0;
}

function readSleb128(bytes: Uint8Array, pos: { i: number }): number {
  let result = 0;
  let shift = 0;
  let byte = 0;
  while (pos.i < bytes.length) {
    byte = bytes[pos.i++]!;
    result |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) break;
  }
  if (shift < 32 && (byte & 0x40) !== 0) {
    result |= ~0 << shift;
  }
  return result | 0;
}

function parseMiniWasm(wasmBytes: Uint8Array): ParsedWasmModule {
  if (
    wasmBytes.length < 8 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  ) {
    throw new Error("Invalid WASM magic header");
  }

  const pos = { i: 8 };
  const types: Array<{ params: number; results: number }> = [];
  const funcTypeIndices: number[] = [];
  const globalsList: number[] = [];
  const exports: Record<string, number> = {};
  const funcs: WasmFunc[] = [];
  const memory = new Uint8Array(65536);

  while (pos.i < wasmBytes.length) {
    const sectionId = wasmBytes[pos.i++]!;
    const sectionLen = readUleb128(wasmBytes, pos);
    const sectionEnd = pos.i + sectionLen;

    if (sectionId === 1) {
      // Type section
      const count = readUleb128(wasmBytes, pos);
      for (let t = 0; t < count; t += 1) {
        pos.i += 1; // 0x60 func type
        const paramCount = readUleb128(wasmBytes, pos);
        pos.i += paramCount;
        const resultCount = readUleb128(wasmBytes, pos);
        pos.i += resultCount;
        types.push({ params: paramCount, results: resultCount });
      }
    } else if (sectionId === 3) {
      // Function section
      const count = readUleb128(wasmBytes, pos);
      for (let f = 0; f < count; f += 1) {
        funcTypeIndices.push(readUleb128(wasmBytes, pos));
      }
    } else if (sectionId === 6) {
      // Global section
      const count = readUleb128(wasmBytes, pos);
      for (let g = 0; g < count; g += 1) {
        pos.i += 2; // valtype + mutability
        let initVal = 0;
        const op = wasmBytes[pos.i++]!;
        if (op === 0x41) {
          initVal = readSleb128(wasmBytes, pos);
        }
        // consume 0x0b end
        while (pos.i < sectionEnd && wasmBytes[pos.i++] !== 0x0b) {
          // skip
        }
        globalsList.push(initVal);
      }
    } else if (sectionId === 7) {
      // Export section
      const count = readUleb128(wasmBytes, pos);
      for (let e = 0; e < count; e += 1) {
        const nameLen = readUleb128(wasmBytes, pos);
        const name = bytesToUtf8(wasmBytes.slice(pos.i, pos.i + nameLen));
        pos.i += nameLen;
        const kind = wasmBytes[pos.i++]!;
        const index = readUleb128(wasmBytes, pos);
        if (kind === 0) {
          exports[name] = index;
        }
      }
    } else if (sectionId === 10) {
      // Code section
      const count = readUleb128(wasmBytes, pos);
      for (let f = 0; f < count; f += 1) {
        const bodySize = readUleb128(wasmBytes, pos);
        const bodyEnd = pos.i + bodySize;
        const localDeclCount = readUleb128(wasmBytes, pos);
        let extraLocals = 0;
        for (let l = 0; l < localDeclCount; l += 1) {
          extraLocals += readUleb128(wasmBytes, pos);
          pos.i += 1; // valtype
        }
        const typeIdx = funcTypeIndices[f] ?? 0;
        const sig = types[typeIdx] ?? { params: 0, results: 0 };
        funcs.push({
          paramCount: sig.params,
          hasReturn: sig.results > 0,
          locals: extraLocals,
          body: wasmBytes.slice(pos.i, bodyEnd),
        });
        pos.i = bodyEnd;
      }
    } else if (sectionId === 11) {
      // Data section
      const count = readUleb128(wasmBytes, pos);
      for (let d = 0; d < count; d += 1) {
        const flags = readUleb128(wasmBytes, pos);
        let offset = 0;
        if (flags === 0) {
          const op = wasmBytes[pos.i++]!;
          if (op === 0x41) offset = readSleb128(wasmBytes, pos);
          while (pos.i < sectionEnd && wasmBytes[pos.i++] !== 0x0b) {
            // skip end
          }
        }
        const dataLen = readUleb128(wasmBytes, pos);
        for (let b = 0; b < dataLen; b += 1) {
          memory[offset + b] = wasmBytes[pos.i + b]!;
        }
        pos.i += dataLen;
      }
    }

    pos.i = sectionEnd;
  }

  return {
    memory,
    globals: new Int32Array(globalsList),
    funcs,
    exports,
  };
}

interface ControlFrame {
  kind: "block" | "loop" | "if";
  startPc: number;
  endPc: number;
  elsePc: number;
  stackDepth: number;
}

function precomputeControlTargets(body: Uint8Array): Map<number, { endPc: number; elsePc: number }> {
  const targets = new Map<number, { endPc: number; elsePc: number }>();
  const stack: Array<{ pc: number; elsePc: number }> = [];
  const pos = { i: 0 };

  while (pos.i < body.length) {
    const opPc = pos.i;
    const op = body[pos.i++]!;
    if (op === 0x02 || op === 0x03 || op === 0x04) {
      // block / loop / if have a 1-byte blocktype (0x40 or valtype)
      pos.i += 1;
      stack.push({ pc: opPc, elsePc: -1 });
    } else if (op === 0x05) {
      const top = stack[stack.length - 1];
      if (top) top.elsePc = pos.i;
    } else if (op === 0x0b) {
      const top = stack.pop();
      if (top) {
        targets.set(top.pc, { endPc: pos.i, elsePc: top.elsePc });
      }
    } else if (op === 0x0c || op === 0x0d || op === 0x10 || op === 0x20 || op === 0x21 || op === 0x22 || op === 0x23 || op === 0x24) {
      readUleb128(body, pos);
    } else if (op === 0x0e) {
      const cnt = readUleb128(body, pos);
      for (let k = 0; k <= cnt; k += 1) readUleb128(body, pos);
    } else if (op === 0x28 || op === 0x2c || op === 0x2d || op === 0x2e || op === 0x2f || op === 0x36 || op === 0x3a || op === 0x3b) {
      readUleb128(body, pos); // align
      readUleb128(body, pos); // offset
    } else if (op === 0x41) {
      readSleb128(body, pos);
    } else if (op === 0x3f || op === 0x40) {
      pos.i += 1;
    }
  }

  return targets;
}

function invokeMiniWasm(mod: ParsedWasmModule, funcIndex: number, args: number[]): number {
  const fn = mod.funcs[funcIndex];
  if (!fn) throw new Error(`Missing WASM function index ${funcIndex}`);

  const locals = new Int32Array(fn.paramCount + fn.locals);
  for (let i = 0; i < fn.paramCount; i += 1) {
    locals[i] = (args[i] ?? 0) | 0;
  }

  const stack: number[] = [];
  const frames: ControlFrame[] = [];
  const body = fn.body;
  const targets = precomputeControlTargets(body);
  const mem = mod.memory;
  const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
  const pos = { i: 0 };

  let steps = 0;
  const MAX_STEPS = 200_000;

  const branchTo = (depth: number): void => {
    if (depth >= frames.length) {
      pos.i = body.length;
      return;
    }
    const targetIdx = frames.length - 1 - depth;
    const target = frames[targetIdx]!;
    if (target.kind === "loop") {
      frames.length = targetIdx + 1;
      pos.i = target.startPc;
    } else {
      frames.length = targetIdx;
      pos.i = target.endPc;
    }
  };

  while (pos.i < body.length) {
    if (++steps > MAX_STEPS) throw new Error("WASM execution step limit exceeded");
    const opPc = pos.i;
    const op = body[pos.i++]!;

    switch (op) {
      case 0x00:
        throw new Error("WASM unreachable");
      case 0x01:
        break;
      case 0x02: {
        // block
        pos.i += 1;
        const t = targets.get(opPc) ?? { endPc: body.length, elsePc: -1 };
        frames.push({ kind: "block", startPc: pos.i, endPc: t.endPc, elsePc: -1, stackDepth: stack.length });
        break;
      }
      case 0x03: {
        // loop
        pos.i += 1;
        const t = targets.get(opPc) ?? { endPc: body.length, elsePc: -1 };
        frames.push({ kind: "loop", startPc: pos.i, endPc: t.endPc, elsePc: -1, stackDepth: stack.length });
        break;
      }
      case 0x04: {
        // if
        pos.i += 1;
        const cond = stack.pop() ?? 0;
        const t = targets.get(opPc) ?? { endPc: body.length, elsePc: -1 };
        if (cond !== 0) {
          frames.push({ kind: "if", startPc: pos.i, endPc: t.endPc, elsePc: t.elsePc, stackDepth: stack.length });
        } else if (t.elsePc !== -1) {
          frames.push({ kind: "if", startPc: t.elsePc, endPc: t.endPc, elsePc: -1, stackDepth: stack.length });
          pos.i = t.elsePc;
        } else {
          pos.i = t.endPc;
        }
        break;
      }
      case 0x05: {
        // else (reached at end of truthy branch)
        const top = frames.pop();
        if (top) pos.i = top.endPc;
        break;
      }
      case 0x0b: {
        // end
        if (frames.length > 0) {
          frames.pop();
        } else {
          pos.i = body.length;
        }
        break;
      }
      case 0x0c: {
        const depth = readUleb128(body, pos);
        branchTo(depth);
        break;
      }
      case 0x0d: {
        const depth = readUleb128(body, pos);
        const cond = stack.pop() ?? 0;
        if (cond !== 0) branchTo(depth);
        break;
      }
      case 0x0f:
        pos.i = body.length;
        break;
      case 0x10: {
        const callee = readUleb128(body, pos);
        const targetFn = mod.funcs[callee];
        if (!targetFn) throw new Error(`Unknown WASM callee ${callee}`);
        const callArgs: number[] = [];
        for (let k = targetFn.paramCount - 1; k >= 0; k -= 1) {
          callArgs[k] = stack.pop() ?? 0;
        }
        const res = invokeMiniWasm(mod, callee, callArgs);
        if (targetFn.hasReturn) stack.push(res);
        break;
      }
      case 0x1a:
        stack.pop();
        break;
      case 0x1b: {
        const c = stack.pop() ?? 0;
        const v2 = stack.pop() ?? 0;
        const v1 = stack.pop() ?? 0;
        stack.push(c !== 0 ? v1 : v2);
        break;
      }
      case 0x20:
        stack.push(locals[readUleb128(body, pos)] ?? 0);
        break;
      case 0x21:
        locals[readUleb128(body, pos)] = (stack.pop() ?? 0) | 0;
        break;
      case 0x22: {
        const idx = readUleb128(body, pos);
        const val = (stack[stack.length - 1] ?? 0) | 0;
        locals[idx] = val;
        break;
      }
      case 0x23:
        stack.push(mod.globals[readUleb128(body, pos)] ?? 0);
        break;
      case 0x24:
        mod.globals[readUleb128(body, pos)] = (stack.pop() ?? 0) | 0;
        break;
      case 0x28: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        stack.push(dv.getInt32(addr, true));
        break;
      }
      case 0x2c: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        stack.push(dv.getInt8(addr));
        break;
      }
      case 0x2d: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        stack.push(mem[addr] ?? 0);
        break;
      }
      case 0x2f: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        stack.push(dv.getUint16(addr, true));
        break;
      }
      case 0x36: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const val = (stack.pop() ?? 0) | 0;
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        dv.setInt32(addr, val, true);
        break;
      }
      case 0x3a: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const val = (stack.pop() ?? 0) & 0xff;
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        mem[addr] = val;
        break;
      }
      case 0x3b: {
        readUleb128(body, pos);
        const off = readUleb128(body, pos);
        const val = (stack.pop() ?? 0) & 0xffff;
        const addr = ((stack.pop() ?? 0) >>> 0) + off;
        dv.setUint16(addr, val, true);
        break;
      }
      case 0x41:
        stack.push(readSleb128(body, pos));
        break;
      case 0x45:
        stack.push((stack.pop() ?? 0) === 0 ? 1 : 0);
        break;
      case 0x46: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a === b ? 1 : 0);
        break;
      }
      case 0x47: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a !== b ? 1 : 0);
        break;
      }
      case 0x48: {
        const b = (stack.pop() ?? 0) | 0;
        const a = (stack.pop() ?? 0) | 0;
        stack.push(a < b ? 1 : 0);
        break;
      }
      case 0x49: {
        const b = (stack.pop() ?? 0) >>> 0;
        const a = (stack.pop() ?? 0) >>> 0;
        stack.push(a < b ? 1 : 0);
        break;
      }
      case 0x4a: {
        const b = (stack.pop() ?? 0) | 0;
        const a = (stack.pop() ?? 0) | 0;
        stack.push(a > b ? 1 : 0);
        break;
      }
      case 0x4b: {
        const b = (stack.pop() ?? 0) >>> 0;
        const a = (stack.pop() ?? 0) >>> 0;
        stack.push(a > b ? 1 : 0);
        break;
      }
      case 0x4c: {
        const b = (stack.pop() ?? 0) | 0;
        const a = (stack.pop() ?? 0) | 0;
        stack.push(a <= b ? 1 : 0);
        break;
      }
      case 0x4d: {
        const b = (stack.pop() ?? 0) >>> 0;
        const a = (stack.pop() ?? 0) >>> 0;
        stack.push(a <= b ? 1 : 0);
        break;
      }
      case 0x4e: {
        const b = (stack.pop() ?? 0) | 0;
        const a = (stack.pop() ?? 0) | 0;
        stack.push(a >= b ? 1 : 0);
        break;
      }
      case 0x4f: {
        const b = (stack.pop() ?? 0) >>> 0;
        const a = (stack.pop() ?? 0) >>> 0;
        stack.push(a >= b ? 1 : 0);
        break;
      }
      case 0x6a: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push((a + b) | 0);
        break;
      }
      case 0x6b: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push((a - b) | 0);
        break;
      }
      case 0x6c: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(Math.imul(a, b));
        break;
      }
      case 0x6d: {
        const b = (stack.pop() ?? 0) | 0;
        const a = (stack.pop() ?? 0) | 0;
        stack.push((a / b) | 0);
        break;
      }
      case 0x6e: {
        const b = (stack.pop() ?? 0) >>> 0;
        const a = (stack.pop() ?? 0) >>> 0;
        stack.push(((a / b) >>> 0) | 0);
        break;
      }
      case 0x6f: {
        const b = (stack.pop() ?? 0) | 0;
        const a = (stack.pop() ?? 0) | 0;
        stack.push((a % b) | 0);
        break;
      }
      case 0x70: {
        const b = (stack.pop() ?? 0) >>> 0;
        const a = (stack.pop() ?? 0) >>> 0;
        stack.push(((a % b) >>> 0) | 0);
        break;
      }
      case 0x71: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a & b);
        break;
      }
      case 0x72: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a | b);
        break;
      }
      case 0x73: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a ^ b);
        break;
      }
      case 0x74: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a << (b & 31));
        break;
      }
      case 0x75: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push(a >> (b & 31));
        break;
      }
      case 0x76: {
        const b = stack.pop() ?? 0;
        const a = stack.pop() ?? 0;
        stack.push((a >>> (b & 31)) | 0);
        break;
      }
      case 0x77: {
        const b = (stack.pop() ?? 0) & 31;
        const a = stack.pop() ?? 0;
        stack.push(((a << b) | (a >>> (32 - b))) | 0);
        break;
      }
      case 0x78: {
        const b = (stack.pop() ?? 0) & 31;
        const a = stack.pop() ?? 0;
        stack.push(((a >>> b) | (a << (32 - b))) | 0);
        break;
      }
      default:
        throw new Error(`Unsupported WASM opcode 0x${op.toString(16)} at pc=${opPc}`);
    }
  }

  return stack.length > 0 ? stack[stack.length - 1]! : 0;
}

export interface FlixCloudWasmResult {
  combinedKey: Uint8Array;
  playlistXorKey: Uint8Array;
}

/**
 * Pure-JS QuickJS-safe execution of FlixCloud's `w_payload` WASM module (`_r` + `_c`).
 */
export function executeFlixCloudWasm(
  wPayloadBase64: string,
  frag1: Uint8Array,
  frag2: Uint8Array,
  frag3: Uint8Array,
  seedInt: number
): FlixCloudWasmResult {
  const wasmBytes = base64ToBytes(wPayloadBase64);
  const mod = parseMiniWasm(wasmBytes);

  const fnC = mod.exports["_c"];
  const fnR = mod.exports["_r"];
  const fnS = mod.exports["_s"];
  if (fnC === undefined || fnR === undefined) {
    throw new Error("FlixCloud w_payload missing _c or _r exports");
  }

  // _c() returns a memory pointer to the 32-byte XOR playlist key (window.__pk)
  const pkPtr = invokeMiniWasm(mod, fnC, []) >>> 0;
  const playlistXorKey = mod.memory.slice(pkPtr, pkPtr + 32);

  // Exact FlixCloud memory layout: k=1000, E=k+len, m=E+len, B=m+len
  const len = frag1.length;
  const p1 = 1000;
  const p2 = p1 + len;
  const p3 = p2 + len;
  const pOut = p3 + len;
  mod.memory.set(frag1, p1);
  mod.memory.set(frag2, p2);
  mod.memory.set(frag3, p3);

  if (fnS !== undefined) {
    invokeMiniWasm(mod, fnS, [seedInt | 0]);
  }
  invokeMiniWasm(mod, fnR, [p1, p2, p3, pOut, len]);

  const combinedKey = mod.memory.slice(pOut, pOut + len);
  return { combinedKey, playlistXorKey };
}

interface FlixCloudFieldMap {
  keyField: string;
  ivField: string;
  containerName: string;
  arrayName: string;
  objectName: string;
  tokenField: string;
  keyFrag2Field: string;
}

async function deriveFlixCloudFields(seed: string): Promise<FlixCloudFieldMap> {
  const crypto = getHost().crypto;
  let e = seed;
  for (let a = 0; a < 3; a += 1) {
    e = await crypto.hashUtf8("SHA-256", `${e}${a}`, "hex");
  }
  let r = e;
  for (let a = 0; a < 3; a += 1) {
    r = await crypto.hashUtf8("SHA-256", `${r}${a}`, "hex");
  }
  return {
    keyField: `kf_${e.slice(8, 16)}`,
    ivField: `ivf_${e.slice(16, 24)}`,
    containerName: `cd_${e.slice(24, 32)}`,
    arrayName: `ad_${e.slice(32, 40)}`,
    objectName: `od_${e.slice(40, 48)}`,
    tokenField: `${e.slice(48, 64)}_${e.slice(56, 64)}`,
    keyFrag2Field: `${r.slice(0, 16)}_${r.slice(16, 24)}`,
  };
}

function xorDecodePlaylistBase64(b64: string, xorKey: Uint8Array): string {
  const bytes = base64ToBytes(b64.trim());
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = bytes[i]! ^ xorKey[i % xorKey.length]!;
  }
  return bytesToUtf8(out);
}

interface FlixCloudPageData {
  obfuscation_seed?: string;
  obfuscated_crypto_data?: Record<string, unknown>;
  w_payload?: string;
  subtitles?: Array<{ url?: string; file?: string; lang?: string; language?: string; label?: string; default?: boolean }>;
  chapters?: Array<{ title?: string; start?: number; end?: number }>;
  available_fonts?: string[];
}

export const flixCloudExtractor: VideoExtractor = {
  id: "flixcloud",
  name: "FlixCloud",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return host.includes("flixcloud.") || embedUrl.includes("/e/");
  },

  async extract(input: ExtractorInput): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? 12_000;
    const parsedUrl = parseUrl(input.embedUrl);
    const embedOrigin = getOrigin(input.embedUrl);
    if (!parsedUrl || !embedOrigin) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: input.embedUrl,
        message: "Invalid FlixCloud embed URL",
        retryable: false,
      });
      return out;
    }

    const dataPath = parsedUrl.pathname.replace(/\/+$/, "") + "/__data.json";
    const dataUrl = `${embedOrigin}${dataPath}${parsedUrl.search}`;

    const dataRes = await httpText(dataUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: input.referer,
      },
      timeoutMs,
      cancelToken: input.cancelToken,
    });

    if (!dataRes.ok || !dataRes.body) {
      const classified = classifyHttpFailure(dataRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: dataUrl,
        httpStatus: dataRes.status,
        elapsedMs: dataRes.elapsedMs,
        message: `FlixCloud __data.json returned HTTP ${dataRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let pageData: FlixCloudPageData | null = null;
    try {
      const raw = JSON.parse(dataRes.body) as { nodes?: Array<{ data?: unknown[] } | null> };
      const nodes = raw.nodes ?? [];
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const node = nodes[i];
        if (node && Array.isArray(node.data)) {
          const obj = unflattenDevalue(node.data) as FlixCloudPageData;
          if (obj && typeof obj === "object" && (obj.obfuscation_seed || obj.w_payload)) {
            pageData = obj;
            break;
          }
        }
      }
    } catch {
      pageData = null;
    }

    if (!pageData?.obfuscation_seed || !pageData.obfuscated_crypto_data || !pageData.w_payload) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: dataUrl,
        message: "FlixCloud page data missing obfuscation_seed, obfuscated_crypto_data, or w_payload",
        retryable: false,
      });
      return out;
    }

    const seed = pageData.obfuscation_seed;
    const cryptoMap = pageData.obfuscated_crypto_data;
    const fontUrls = Array.isArray(pageData.available_fonts)
      ? pageData.available_fonts
          .filter((f): f is string => typeof f === "string" && f.length > 0)
          .map((f) => resolveUrl(embedOrigin, f))
      : undefined;

    // Emit subtitles and chapters early (even if upstream video CDN segments are blocked!)
    const assetHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: `${embedOrigin}/`,
      Origin: embedOrigin,
    };

    if (Array.isArray(pageData.subtitles)) {
      for (const s of pageData.subtitles) {
        const url = s.url || s.file;
        if (!url) continue;
        const track: SubtitleTrack | null = normalizeSubtitleTrack({
          url: resolveUrl(embedOrigin, url),
          label: s.label || s.lang || s.language,
          language: s.lang || s.language || s.label,
          isDefault: Boolean(s.default),
          provider: input.provider,
          headers: assetHeaders,
          fontUrls,
        });
        if (track) out.subtitles.push(track);
      }
    }

    if (Array.isArray(pageData.chapters)) {
      for (const ch of pageData.chapters) {
        if (typeof ch.start !== "number" || typeof ch.end !== "number") continue;
        const title = (ch.title || "").toLowerCase();
        const kind: SkipKind =
          title.includes("end") || title.includes("ed") || title.includes("outro")
            ? "outro"
            : title.includes("recap")
              ? "recap"
              : "intro";
        const marker = normalizeSkipMarker({
          kind,
          startSeconds: ch.start,
          endSeconds: ch.end,
          source: this.id,
        });
        if (marker) out.skipMarkers.push(marker);
      }
    }

    // Exact FlixCloud field resolution (zr + Hr)
    const fields = await deriveFlixCloudFields(seed);
    const pageRecord = pageData as Record<string, unknown>;
    const container = cryptoMap[fields.containerName] as Record<string, unknown> | undefined;
    const arr = container?.[fields.arrayName];
    const firstWrap = Array.isArray(arr) ? (arr[0] as Record<string, unknown> | undefined) : undefined;
    const innerObj = firstWrap?.[fields.objectName] as Record<string, unknown> | undefined;

    const frag1B64 = typeof innerObj?.[fields.keyField] === "string" ? (innerObj[fields.keyField] as string) : "";
    const ivB64 = typeof innerObj?.[fields.ivField] === "string" ? (innerObj[fields.ivField] as string) : "";
    const keyFrag2B64 =
      typeof pageRecord[fields.keyFrag2Field] === "string" ? (pageRecord[fields.keyFrag2Field] as string) : "";
    const token =
      typeof pageRecord[fields.tokenField] === "string" ? (pageRecord[fields.tokenField] as string) : "";

    if (!token || !frag1B64 || !keyFrag2B64 || !ivB64) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: dataUrl,
        message: "Unable to resolve FlixCloud crypto field fragments",
        retryable: false,
      });
      return out;
    }

    const apiUrl = `${embedOrigin}/api/m3u8/${encodeURIComponent(token)}`;
    const apiRes = await httpText(apiUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: input.embedUrl,
      },
      timeoutMs,
      cancelToken: input.cancelToken,
    });

    if (!apiRes.ok || !apiRes.body) {
      const classified = classifyHttpFailure(apiRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: apiUrl,
        httpStatus: apiRes.status,
        elapsedMs: apiRes.elapsedMs,
        message: `FlixCloud /api/m3u8 returned HTTP ${apiRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let apiJson: Record<string, string>;
    try {
      apiJson = JSON.parse(apiRes.body) as Record<string, string>;
    } catch {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: apiUrl,
        message: "FlixCloud /api/m3u8 returned invalid JSON",
        retryable: false,
      });
      return out;
    }

    const crypto = getHost().crypto;
    const vidField = (await crypto.hashUtf8("SHA-256", `${token}vid`, "hex")).slice(0, 10);
    const keyField = (await crypto.hashUtf8("SHA-256", `${token}key`, "hex")).slice(0, 10);
    const encVidB64 = apiJson[vidField];
    const keyFrag3B64 = apiJson[keyField];

    if (!encVidB64 || !keyFrag3B64) {
      out.diagnostics.push({
        code: "KEY_EXPIRED",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: apiUrl,
        message: "FlixCloud /api/m3u8 payload missing encrypted stream or key fragment 3",
        retryable: true,
      });
      return out;
    }

    let masterUrl = "";
    let playlistXorKey: Uint8Array;
    try {
      const frag1 = base64ToBytes(frag1B64);
      const frag2 = base64ToBytes(keyFrag2B64);
      const frag3 = base64ToBytes(keyFrag3B64);
      const seedInt = Number.parseInt(seed.slice(0, 8), 16) | 0;

      const wasmOut = executeFlixCloudWasm(pageData.w_payload, frag1, frag2, frag3, seedInt);
      playlistXorKey = wasmOut.playlistXorKey;

      const pbkdfB64 = await crypto.pbkdf2Sha256Base64(
        bytesToBase64(wasmOut.combinedKey),
        bytesToBase64(utf8ToBytes(seed)),
        1000,
        32
      );
      const pbkdfBytes = base64ToBytes(pbkdfB64);
      const xored = new Uint8Array(pbkdfBytes.length);
      for (let i = 0; i < pbkdfBytes.length; i += 1) {
        xored[i] = pbkdfBytes[i]! ^ (seed.charCodeAt(i % seed.length) & 0xff);
      }
      const aesKeyB64 = await crypto.hashBase64("SHA-256", bytesToBase64(xored), "base64");

      const decryptedUrl = await crypto.aesDecryptUtf8(
        encVidB64,
        aesKeyB64,
        ivB64,
        "AES-CBC"
      );
      masterUrl = decryptedUrl.trim();
    } catch (err) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: apiUrl,
        message: `FlixCloud key derivation/decryption failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      });
      return out;
    }

    if (!/^https?:\/\//i.test(masterUrl)) {
      out.diagnostics.push({
        code: "KEY_EXPIRED",
        severity: "error",
        stage: "extract",
        extractor: this.id,
        server: input.server,
        url: apiUrl,
        message: "Decrypted FlixCloud payload was not a valid HTTP(S) playlist URL",
        retryable: true,
      });
      return out;
    }

    // Fetch master.m3u8 (which FlixCloud XOR-obfuscates with playlistXorKey)
    const masterRes = await httpText(masterUrl, {
      headers: assetHeaders,
      timeoutMs: Math.min(timeoutMs, 8_000),
      cancelToken: input.cancelToken,
    });

    if (!masterRes.ok || !masterRes.body) {
      const classified = classifyHttpFailure(masterRes);
      out.diagnostics.push({
        code: masterRes.status === 403 || masterRes.status === 404 ? "UPSTREAM_SEGMENT_BLOCKED" : classified.code,
        severity: "error",
        stage: "playlist",
        extractor: this.id,
        server: input.server,
        url: masterUrl,
        httpStatus: masterRes.status,
        elapsedMs: masterRes.elapsedMs,
        message: `FlixCloud master playlist returned HTTP ${masterRes.status}`,
        retryable: classified.retryable,
        hint: "FlixCloud CDN often blocks datacenter/cloud IPs with 403/404; test on residential IP.",
      });
      return out;
    }

    let decodedMaster = masterRes.body;
    let wasObfuscated = false;
    if (!isValidHlsPlaylist(decodedMaster)) {
      decodedMaster = xorDecodePlaylistBase64(masterRes.body, playlistXorKey);
      wasObfuscated = true;
    }

    if (!isValidHlsPlaylist(decodedMaster)) {
      out.diagnostics.push({
        code: "MALFORMED_PLAYLIST",
        severity: "error",
        stage: "playlist",
        extractor: this.id,
        server: input.server,
        url: masterUrl,
        message: `Decoded FlixCloud master playlist is not valid #EXTM3U (pk=${bytesToHex(playlistXorKey).slice(0, 8)}...)`,
        retryable: false,
      });
      return out;
    }

    const effectiveMasterUrl = masterRes.url || masterUrl;
    const rewrittenMaster = rewriteHlsPlaylistUrls(decodedMaster, effectiveMasterUrl);
    const parsedMaster = parseHlsMaster(rewrittenMaster, effectiveMasterUrl);

    // If obfuscated, probe the top variant so we can either inline it cleanly or report honest CDN block
    let inlinePlaylist: string | undefined = wasObfuscated ? rewrittenMaster : undefined;
    if (wasObfuscated && parsedMaster.variants[0]?.url) {
      const varUrl = parsedMaster.variants[0].url;
      const varRes = await httpText(varUrl, {
        headers: assetHeaders,
        timeoutMs: Math.min(timeoutMs, 6_000),
        cancelToken: input.cancelToken,
      });
      if (!varRes.ok) {
        const classified = classifyHttpFailure(varRes);
        out.diagnostics.push({
          code: varRes.status === 403 || varRes.status === 404 ? "UPSTREAM_SEGMENT_BLOCKED" : classified.code,
          severity: "error",
          stage: "playlist",
          extractor: this.id,
          server: input.server,
          url: varUrl,
          httpStatus: varRes.status,
          elapsedMs: varRes.elapsedMs,
          message: `FlixCloud decrypted master.m3u8 OK, but variant CDN returned HTTP ${varRes.status}`,
          retryable: classified.retryable,
          hint: "FlixCloud upstream storage/CDN is rejecting requests from this IP or item was purged.",
        });
        return out;
      }
      const decodedVar = isValidHlsPlaylist(varRes.body)
        ? varRes.body
        : xorDecodePlaylistBase64(varRes.body, playlistXorKey);
      if (isValidHlsPlaylist(decodedVar)) {
        inlinePlaylist = rewriteHlsPlaylistUrls(decodedVar, varRes.url || varUrl);
      }
    }

    out.sources.push(
      createStreamSource({
        url: effectiveMasterUrl,
        format: "hls",
        quality: parsedMaster.bestQuality,
        provider: input.provider,
        providerAlias: input.providerAlias || "FlixCloud",
        server: input.server,
        category: input.category,
        subType: input.subType,
        headers: assetHeaders,
        audioTracks: parsedMaster.audioTracks,
        inlinePlaylist,
        latencyMs: Date.now() - startedAt,
        serverRankBias: input.serverRankBias,
      })
    );

    return out;
  },
};
