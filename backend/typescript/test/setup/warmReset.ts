/**
 * ADR 1237 P2 — runs before every test file in a WARM worker (the `warm` vitest
 * project, `isolate: false`; see test/setup/warmPool.ts).
 *
 * The module graph survives from one file to the next; that is the saving. What
 * must not survive is process state a file changes and does not put back, or
 * state an app boot leaves that a file which boots nothing does not expect. ADR
 * 1237 E2 measured each class below as a real file that passed alone and failed
 * after another file in the same worker:
 *
 *  1. process.env — restored to the worker's baseline (captured on the first
 *     file, after the earlier setup files ran, so OPENWOP_PACK_DIR is in it).
 *     vitest's own per-file variables are left alone.
 *  2. the boot-populated registries — feature-toggle defaults, the feature
 *     dependency graph, per-feature packs and feature surfaces. `createApp`
 *     (registerBackendFeatures) fills them on every boot; a file that boots no
 *     app expects them empty, as in a fresh process. A file that boots refills
 *     them. (career-apply-chain-gate ran job-search through a toggle registered
 *     by an EARLIER file's boot, default off.)
 *  3. vitest's per-file state — stubbed env and globals, spies, fake timers.
 *  4. module evaluation ORDER. The feature registry (src/features/index.ts) sits
 *     in import cycles with feature modules. Entered from the app, as in
 *     production, every feature is defined when the registry array is built.
 *     Entered from a test that imports a feature module first, the registry is
 *     built while that feature is still evaluating, and BACKEND_FEATURES holds
 *     `undefined` in its slot for the rest of the process (composeBackendFeatures
 *     copies the array, so the hole is never filled). Cold, only that file sees
 *     it; warm, every later file in the worker did (commerce-route and three
 *     others crashed in crmDependentToggles). So the first file in a warm worker
 *     loads the registry first, the production order, and fails loudly on a hole.
 *  5. the rate limiter's in-process windows (per IP, per key, per principal). Tests
 *     send `x-forwarded-for` addresses that many files share (10.1.0.1), so an earlier
 *     file's writes used up a later file's per-IP budget: adr0924-p2c-verified-links
 *     got 429 on 10 of 10 cases after 70 writes from one earlier file (2026-12-20).
 *     Cleared with `_resetRateLimitState()`, imported late so the registry still
 *     loads first (class 4).
 *  6. the SPA shell cache (host/siteShell.ts). A file that serves its own shell from
 *     OPENWOP_SPA_SHELL_FILE leaves it cached for the process: after
 *     adr0391-blog-crawler-door, adr0384-prerender-routes got 200 where it expects
 *     404 (2026-12-20). Cleared with `__resetShellCacheForTests()`.
 *  7. the managed-provider decrypt cache (providers/managedProvider.ts), keyed by ref
 *     name, not by store. mmxc1-managed-cache-scope seeds a MiniMax key into its own
 *     store; a later readiness.test.ts then read that cached key and reported the
 *     managed tier ready (200 where it expects 503, 2026-12-20). Cleared with
 *     `_clearManagedCacheForTests()`.
 *  8. the BYOK secret resolver's plaintext caches (byok/secretResolver.ts), keyed by
 *     ref, not by store. adr0875-commerce-trust-live stores billing:stripe-key; a later
 *     commerce-route resolved the cached key, tried to verify `pi_ext_123` with Stripe,
 *     and failed 3 cases (2026-12-20). Cleared with `clearCache()`, the resolver's own
 *     test affordance (it touches no storage).
 *
 * It also reports this worker's RSS after each file, which the recycling pool
 * reads to retire a worker that grew past its limit.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import { __resetToggleDefaults, __resetFeatureDependencies, __resetFeaturePacks } from '../../src/host/featureToggles/registry.js';
import { __clearFeatureSurfaces } from '../../src/host/featureSurfaces.js';

type Baseline = { env: Record<string, string | undefined>; cwd: string };
const g = globalThis as { __openwopWarmBaseline?: Baseline };

/** vitest sets these per file itself; restoring them would lie to the runner. */
const runnerOwned = (k: string): boolean => /^(__)?VITEST|^TINYPOOL/.test(k);

export function restoreEnv(base: Record<string, string | undefined>): string[] {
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

if (!g.__openwopWarmBaseline) {
  g.__openwopWarmBaseline = { env: { ...process.env }, cwd: process.cwd() };
  const { BACKEND_FEATURES } = await import('../../src/features/index.js');
  const holes = BACKEND_FEATURES.flatMap((f, i) => (f === undefined ? [i] : []));
  if (holes.length) throw new Error(`warm worker: the feature registry loaded with holes at ${holes.join(', ')} — an import cycle evaluated it early (ADR 1237 P2, warmReset.ts class 4)`);
} else {
  const base = g.__openwopWarmBaseline;
  restoreEnv(base.env);
  if (process.cwd() !== base.cwd) process.chdir(base.cwd);
  __resetToggleDefaults();
  __resetFeatureDependencies();
  __resetFeaturePacks();
  __clearFeatureSurfaces();
  (await import('../../src/middleware/rateLimit.js'))._resetRateLimitState();
  (await import('../../src/host/siteShell.js')).__resetShellCacheForTests();
  (await import('../../src/providers/managedProvider.js'))._clearManagedCacheForTests();
  (await import('../../src/byok/secretResolver.js')).clearCache();
}

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  const dir = process.env.OPENWOP_WARM_RSS_DIR;
  if (dir) {
    try {
      writeFileSync(join(dir, String(process.pid)), String(Math.round(process.memoryUsage().rss / 1e6)));
    } catch { /* the pool then recycles on the file count alone */ }
  }
});
