/**
 * ADR 1237 E2 — the per-file reset for the warm pool (isolate: false).
 *
 * In a warm worker the module graph survives from one test file to the next;
 * that is the whole saving. What must NOT survive is state a file changes and
 * never puts back. This setup file runs before every file in the worker and
 * puts back the process-global state the spike found leaking:
 *
 *  1. process.env — restored to the worker's baseline (captured once, after the
 *     base setup files have run, so OPENWOP_PACK_DIR is part of it). Files set
 *     OPENWOP_TEST_AUTH_ENABLED, OPENWOP_STORAGE_DSN, feature flags and the like
 *     at top level or in beforeAll and many never restore them.
 *  2. vitest's own per-file state — stubbed env/globals, spies, fake timers.
 *
 * Module-level registries inside src/ are NOT reset here: createApp rebuilds
 * the ones it owns on every call, and E2 measures which files still leak
 * (see the ADR's E2 results). Files that replace modules (vi.mock, vi.doMock,
 * vi.resetModules) never run warm; the config routes them to the cold project.
 */
import { afterAll, vi } from 'vitest';

type Baseline = { env: Record<string, string | undefined>; cwd: string };
const g = globalThis as { __prooflineBaseline?: Baseline };

/** vitest sets these per file itself; restoring them would lie to the runner. */
const runnerOwned = (k: string): boolean => /^(__)?VITEST|^TINYPOOL/.test(k);

function restoreEnv(base: Record<string, string | undefined>): string[] {
  const changed: string[] = [];
  for (const k of Object.keys(process.env)) {
    if (!runnerOwned(k) && !(k in base)) { delete process.env[k]; changed.push(k); }
  }
  for (const [k, v] of Object.entries(base)) {
    if (!runnerOwned(k) && process.env[k] !== v) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
      changed.push(k);
    }
  }
  return changed;
}

if (!g.__prooflineBaseline) {
  g.__prooflineBaseline = { env: { ...process.env }, cwd: process.cwd() };
} else {
  const base = g.__prooflineBaseline;
  const changed = restoreEnv(base.env);
  if (process.cwd() !== base.cwd) process.chdir(base.cwd);
  if (process.env.PROOFLINE_LEAKS && changed.length) {
    // eslint-disable-next-line no-console
    console.error(`[proofline] restored env before this file: ${changed.join(',')}`);
  }
}

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
