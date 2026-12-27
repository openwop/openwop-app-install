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
 *     managed tier ready (200 where it expects 503, 2026-12-20). The module also kept
 *     the STORAGE an earlier boot configured, by then closed: adr0889-headless-described,
 *     chatwidget-config-erasure and adr0954-model-attribution-erasure failed on "The
 *     database connection is not open" (2026-12-22). Both are cleared with
 *     `__resetManagedProviderForTests()`.
 *  8. the BYOK secret resolver's plaintext caches (byok/secretResolver.ts), keyed by
 *     ref, not by store. adr0875-commerce-trust-live stores billing:stripe-key; a later
 *     commerce-route resolved the cached key, tried to verify `pi_ext_123` with Stripe,
 *     and failed 3 cases (2026-12-20). Cleared with `clearCache()`, the resolver's own
 *     test affordance (it touches no storage).
 *  9. registry WIPES (2026-12-22, reported by the KickTodo adopter). A file that calls a
 *     test-only `__reset*` helper (artifact types, run-start contributors, subject
 *     erasers/exporters/key resolvers, retention purgers, CRM lifecycle hooks) emptied a
 *     registry whose entries were registered at import time or behind a module-level
 *     latch, so they never came back for later files: after artifact-types.test, a boot's
 *     `registerSlidesArtifactType()` saw its latch set and `canvas.slides` stayed missing.
 *     Upstream was green only by file order; a fork's extra files reddened 94. Each helper
 *     now records what it cleared (src/host/testWipes.ts) and `__restoreTestWipes()` puts
 *     it back here. An adopter's own registry joins by calling `noteTestWipe`.
 *     Joined 2026-12-23 (KickTodo #201 gates 2 and 3): the kvAgeOut lane (after
 *     size-retention-ttl, managed-plan-counter-retention and adr0951-p1-heatmaps aged
 *     nothing out), and the org-delete, canvas-delete and campaign-delete hooks.
 * 10. single-slot and append-only registrations a file REPLACES or ADDS to with no reset:
 *     the delegation lookup (chan-f1-broker-presence installed `async () => null` over
 *     apiKeyService's real one, and adr0795-key-authority then read [] scopes), the
 *     commerce order paid/refund observers, and the eval fixture table (an earlier file's
 *     `adr0977-door-other-tool` probe stayed advertised but unresolvable). Each is
 *     restored to its worker-start value, taken after the registry import (class 4).
 * 11. lazy singletons fixed by an earlier file's env: the OIDC verifier (null included)
 *     and the BYOK KMS client. Reset, so they are built again from this file's env.
 * 12. what an earlier file's boot left bound: the storage, held twice (host-ext persistence
 *     and the durable store), and the in-process workflow registry. The registry is a cache
 *     over the durable store, so clearing it alone lets the old workflows back in. A fresh
 *     process has none of the three. Warm,
 *     workforce-history-both-majors, which binds no storage, read the closed one ("The
 *     database connection is not open"), and migration-retarget-notify-not-vacuous found
 *     an earlier file's seeded workflows where a fresh install has none (2026-12-23).
 *     Also the knowledge backend the kb feature's boot installs (host/knowledgeSurface.ts):
 *     left set over an unbound store, enterprise-posture-hardening's ctx.knowledge read
 *     threw "host-ext persistence not initialized" (2026-12-23).
 *     Also the agent registry's pack/archive/user-revision resolvers, which a boot
 *     binds to its storage: after that storage closed, adr1014-p2-pin-dispatch's
 *     absent-agent lookup fell through into it and threw "The database connection
 *     is not open" instead of agent_not_found (KickTodo #201 train, 2026-12-23).
 *     Cleared to a fresh process's null; the next boot installs them again.
 * 13. the live agent-tool registry (host/agentToolProvider.ts). A file that calls
 *     `registerFeatureAgentTool` changes it for the process: the toc2cd11 probes stayed
 *     live, and adr0893-voice-session-authority left its recorder under code-exec's real
 *     id, declared `workspace` where the real tool is `outside`. safe-mode-baseline-census
 *     then saw extra tools and code-exec missing from its outside set (2026-12-23).
 *     Restored to the worker-start registry (the builtins and declared projections);
 *     feature tools come back with the file's own boot.
 * 14. the in-memory surfaces' once-per-process init (host/inMemorySurfaces.ts) and the
 *     advertisement it fills (bootstrap/hostSurfaceRegistry.ts). The first caller's data
 *     dir stuck, so core-shrink-s6-well-known-snapshot served campaign-grounding-policy's
 *     temp dir in the host.fs note. Both go back to empty, as in a fresh process.
 * 15. the per-run cost rollups (observability/costEmitter.ts), keyed by run id for the life
 *     of the process. workflow-fleet-insights books 0.5 + 99 USD on a run called `r1`; a
 *     later workflow-budgets stamped its own `r1` at 99.95 instead of 0.45 (2026-12-23).
 * 16. the live connection-provider registry (features/connections/providerRegistry.ts).
 *     About ten files register a loopback MCP peer and leave it; builtinMcpServer then
 *     found run-abort-signal's `http://127.0.0.1` server where every built-in must be
 *     https (2026-12-23). Restored to the worker-start registry (the built-ins); packs
 *     and operator servers come back with the file's own boot.
 *
 * 18. the external-collaboration registry (host/externalCollaborators.ts): grant kinds,
 *     audiences and the default surface. adr1099-surface-switch-counts registers a kind whose
 *     surface says every org is open; adr1099-p0b-member-routes then got 201 for an invite to
 *     a closed org, where it expects 404 (2026-12-23). Restored to the worker-start registry;
 *     feature kinds come back with the file's own boot.
 * 19. the mock provider's programs (providers/dispatchMock.ts), keyed by node id. A file that
 *     leaves one undrained answers a later file's call: advisor-no-contribution expects the
 *     unprogrammed mock's empty reply and got text (2026-12-23). Cleared.
 * 20. the public page-list memo (features/publishing/publishingService.ts), keyed by site
 *     for up to 60 s. adr1113-site-nav-links published a page and read an earlier file's
 *     list for `host-site`, without it; its own TTL of 0 stops new entries, not one already
 *     held (2026-12-24, two trains). Cleared.
 *
 * It also reports this worker's RSS after each file, which the recycling pool
 * reads to retire a worker that grew past its limit.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import { __resetToggleDefaults, __resetFeatureDependencies, __resetFeaturePacks } from '../../src/host/featureToggles/registry.js';
import { __clearFeatureSurfaces } from '../../src/host/featureSurfaces.js';
import { captureWorkerStartRegistrations, resetPerFileRegistries } from './warmRegistries.js';

type Baseline = { env: Record<string, string | undefined>; cwd: string; restore: Array<() => void> };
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
  const restore: Array<() => void> = [];
  g.__openwopWarmBaseline = { env: { ...process.env }, cwd: process.cwd(), restore };
  const { BACKEND_FEATURES } = await import('../../src/features/index.js');
  const holes = BACKEND_FEATURES.flatMap((f, i) => (f === undefined ? [i] : []));
  if (holes.length) throw new Error(`warm worker: the feature registry loaded with holes at ${holes.join(', ')} — an import cycle evaluated it early (ADR 1237 P2, warmReset.ts class 4)`);
  restore.push(...(await captureWorkerStartRegistrations()));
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
  (await import('../../src/providers/managedProvider.js')).__resetManagedProviderForTests();
  (await import('../../src/byok/secretResolver.js')).clearCache();
  await resetPerFileRegistries(base.restore); // classes 9–19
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
