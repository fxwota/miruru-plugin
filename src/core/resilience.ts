import { isCancelled } from "./host";

interface CircuitState {
  failures: number;
  openUntilMs: number;
}

const MAX_CIRCUIT_ENTRIES = 64;
const circuits = new Map<string, CircuitState>();

export function isCircuitOpen(key: string, nowMs = Date.now()): boolean {
  const state = circuits.get(key);
  if (!state) return false;
  if (state.openUntilMs > nowMs) return true;
  if (state.openUntilMs > 0 && state.openUntilMs <= nowMs) {
    // Half-open: allow one probe attempt
    state.failures = Math.max(0, state.failures - 1);
    state.openUntilMs = 0;
  }
  return false;
}

export function recordCircuitSuccess(key: string): void {
  circuits.delete(key);
}

export function recordCircuitFailure(
  key: string,
  opts: { threshold?: number; cooldownMs?: number; nowMs?: number } = {}
): void {
  const threshold = opts.threshold ?? 2;
  const cooldownMs = opts.cooldownMs ?? 60_000;
  const nowMs = opts.nowMs ?? Date.now();

  if (circuits.size >= MAX_CIRCUIT_ENTRIES && !circuits.has(key)) {
    const oldest = circuits.keys().next().value;
    if (oldest !== undefined) circuits.delete(oldest);
  }

  const prev = circuits.get(key) ?? { failures: 0, openUntilMs: 0 };
  const failures = prev.failures + 1;
  circuits.set(key, {
    failures,
    openUntilMs: failures >= threshold ? nowMs + cooldownMs : 0,
  });
}

export function resetAllCircuits(): void {
  circuits.clear();
}

/**
 * Runs async tasks with bounded concurrency while respecting host cancellation.
 * Each task handles its own errors or reports them via the callback so one slow
 * or dead mirror never aborts healthy peers.
 */
export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  cancelToken?: string
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<{ ok: true; value: R } | { ok: false; error: unknown }>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      if (isCancelled(cancelToken)) return;
      const idx = cursor;
      cursor += 1;
      const item = items[idx]!;
      try {
        const value = await worker(item, idx);
        results[idx] = { ok: true, value };
      } catch (error) {
        results[idx] = { ok: false, error };
      }
    }
  }

  const runners: Array<Promise<void>> = [];
  for (let i = 0; i < limit; i += 1) {
    runners.push(next());
  }
  await Promise.all(runners);
  return results;
}
