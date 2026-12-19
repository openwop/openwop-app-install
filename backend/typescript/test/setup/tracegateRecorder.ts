/**
 * ADR 0880 — Tracegate recorder for the backend lane. Loaded ONLY when
 * `OPENWOP_TRACEGATE_RECORD=<dir>` is set (vitest.config.ts); unset, it is never
 * imported. The recorder itself is shared with the frontend lane and documented
 * in scripts/lib/tracegate-recorder.mjs.
 *
 * ADR 0968 P2 / ADR 1237 P1: the start-up phases (count-mode coverage, the boot and
 * import-end marks, the boot digest) are recorded BY DEFAULT, in gates too: user
 * decision 2026-12-08 (reversing the daemon-only choice of 2026-10-24; ~+12.5% backend
 * wall time). `OPENWOP_TRACEGATE_BOOT=0` turns them off. The digest imports no src module (it reads
 * the registries this file's boot already evaluated), so loading it changes no
 * test's module graph; the recorder leaves it out of every footprint.
 *
 * CORRECTED 2026-12-11 (#6717 review): the decision's condition was "once P2's warm
 * pool is ON". So the default is ON only in a warm worker (OPENWOP_TRACEGATE_WARM=1,
 * set by P2's warm project); a cold lane pays nothing unless OPENWOP_TRACEGATE_BOOT=1.
 * Merging this alone cannot add the cost. See `phasesByDefault`.
 */
import path from 'node:path';
import { afterAll, beforeAll, expect } from 'vitest';
import { installRecorder, phasesByDefault } from '../../../../scripts/lib/tracegate-recorder.mjs';
import { evaluatedModule } from './evaluatedModule.js';

const phases = phasesByDefault(process.env);
const bootDigest = phases
  ? (await import('../support/tracegateBootDigest.js')).bootDigest
  : undefined;

await installRecorder({
  afterAll,
  // ADR 1237 P1: the end-of-import mark (boot split only; a no-op hook otherwise).
  beforeAll,
  expect,
  // ADR 1237 P1: app code outside src/ that tests execute — the shared contracts and
  // the vendored packs' entry modules — is keyed per function, like src/.
  boot: phases,
  keyed: /^(contracts\/[^/]+\.ts|packs\/[^/]+\/[^/]+\.m?js)$/,
  repoRoot: path.resolve(import.meta.dirname, '..', '..', '..', '..'),
  laneDir: 'backend/typescript',
  // Registries come from the modules this file already evaluated, so the digest
  // imports nothing. evaluatedModule.ts says which vitest and vite it is verified on.
  bootDigest: bootDigest && ((app: unknown) => bootDigest(app as never, (rel) => evaluatedModule(rel))),
  bootDigestFile: 'backend/typescript/test/support/tracegateBootDigest.ts',
});
