/**
 * ADR 0371 — the ONE removal-time stamp. Called by BOTH adapters' updateRun:
 * whenever a patch carries a terminal status, `removalAt = base + TTL` rides
 * along (base = the patch's completedAt, else now). Pure env default here —
 * per-definition overrides, pins, and legal holds are SWEEP-TIME re-checks
 * (they can change after the run completed; write-time stamping alone would
 * bake stale policy into rows).
 */
import type { RunRecord } from '../types.js';

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);
const DAY_MS = 86_400_000;

/** ADR 1172 — what a NEW install keeps finished runs for when the operator has
 *  not set `OPENWOP_RUN_RETENTION_DAYS`. */
export const NEW_INSTALL_RUN_RETENTION_DAYS = 180;
/** ADR 1172 — the first release whose new installs get that default. An install
 *  created before it (or one that cannot prove its age) keeps runs forever. */
export const RUN_RETENTION_DEFAULT_FROM = '0.24.0';

/** Resolved once at boot from the install's provenance (`index.ts`). 0 until then,
 *  and 0 for every install older than `RUN_RETENTION_DEFAULT_FROM`. */
let installDefaultDays = 0;

/** Boot: set the install-level default (ADR 1172). */
export function setInstallRunRetentionDefault(days: number): void {
  installDefaultDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : 0;
}

/** Where the effective value comes from, for Data Health and the admin endpoint. */
export function runRetentionSource(): 'env' | 'new-install-default' | 'off' {
  if (process.env.OPENWOP_RUN_RETENTION_DAYS !== undefined && process.env.OPENWOP_RUN_RETENTION_DAYS !== '') return 'env';
  return installDefaultDays > 0 ? 'new-install-default' : 'off';
}

/** Days to keep terminal runs.
 *
 *  - `OPENWOP_RUN_RETENTION_DAYS` set: that value. `0` turns retention off. Junk
 *    ⇒ 0: fail-safe on a misconfiguration is to KEEP data, never to start
 *    deleting on a typo.
 *  - Absent: the install-level default. ADR 1172 — 180 days for an install
 *    created on `RUN_RETENTION_DEFAULT_FROM` or later, 0 (keep forever) for
 *    every older install, so an upgrade never starts deleting by omission.
 *
 *  Surfaced by the admin run-retention endpoint and Data Health so an operator
 *  can confirm it. */
export function defaultRetentionDays(): number {
  const raw = process.env.OPENWOP_RUN_RETENTION_DAYS;
  if (raw === undefined || raw === '') return installDefaultDays;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Test seam. */
export function __resetInstallRunRetentionDefault(): void { installDefaultDays = 0; }

/** Returns the patch, with `removalAt` added when it turns a run terminal and
 *  retention is enabled (days > 0). Never overrides an explicit removalAt. */
export function withRemovalStamp(patch: Partial<RunRecord>): Partial<RunRecord> {
  if (!patch.status || !TERMINAL.has(patch.status) || patch.removalAt !== undefined) return patch;
  const days = defaultRetentionDays();
  if (days <= 0) return patch; // 0 ⇒ retention disabled (the legacy posture)
  const base = patch.completedAt ? Date.parse(patch.completedAt) : Date.now();
  return { ...patch, removalAt: new Date(base + days * DAY_MS).toISOString() };
}
