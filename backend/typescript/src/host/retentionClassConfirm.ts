/**
 * ADR 1221 D2, D3 / P4 — the operator's confirmation that the class sweep may
 * delete, and the rules that cover a namespace without one.
 *
 * The sweep (`retentionClassSweep.ts`) deletes in a namespace only when the
 * predicate built here says a confirmation covers that exact
 * `(namespace, window)`:
 *  - **A confirmation is per class kind** (`scratch`, `event`, `operational`) and
 *    lists the namespaces and windows the operator saw in the report. A
 *    namespace an upgrade adds to the class, or whose window it shortens, is not
 *    in that list, so it stays report-only until the class is confirmed again.
 *  - **Auto-cover, recorded `confirmedBy: 'system'` with a reason:**
 *    `first-seen-empty` (the namespace had no row when the sweep first saw it, so
 *    no data predates the rule) and `row-declared-expiry` (its rows carry their
 *    own expiry, ADR 1219 D4) at first sight, and `migrated-age-out` (D2's
 *    third rule, P7a) for a store folded from `kvAgeOut` with the same TTL,
 *    whenever the sweep asks: the deletion already ran by default, so the fold
 *    must not stop it. The fourth (a new install) is the first rule.
 *  - **A keep override** on a namespace wins over every cover.
 *  - **Pause** stops every delete at the next tick; the sweep then only counts.
 *
 * Storage (a decision, as P2b's stored report): plain host kv keys, not a
 * `hostext:` namespace. They hold no tenant data and no row content, only
 * namespace names, windows, counts and the superadmin's principal id; a catalog
 * declaration would put the sweep's own settings in the list it sweeps.
 */
import type { Storage } from '../storage/storage.js';
import type { RetentionClass } from './dataCatalog.js';
import { installPredates } from './appVersion.js';
import { hasRowDeclaredExpiry } from './hostExtPersistence.js';
import { CLASS_REPORT_FIRST_KEY, readLatestRetentionClassReport, retentionWindowMs, type RetentionClassReport } from './retentionClassReport.js';
import type { ClassSweepCoverage } from './retentionClassSweep.js';

export type SweepClassKind = Exclude<RetentionClass, { kind: 'permanent' }>['kind'];
export const SWEEP_CLASS_KINDS: readonly SweepClassKind[] = ['scratch', 'event', 'operational'];

/** The release that ships confirmations. An install created before it needs
 *  `OPENWOP_RETENTION_CLASS_MIN_REPORT_DAYS` of daily reports before its first
 *  confirmation of a class (D2). */
export const CLASS_CONFIRM_DEFAULT_FROM = '0.27.0';

const CONFIRM_KEY = (kind: SweepClassKind) => `retention-class-confirm:${kind}`;
const NS_KEY = (ns: string) => `retention-class-ns:${ns}`;
export const CLASS_SWEEP_PAUSED_KEY = 'retention-class-sweep:paused';

const DAY_MS = 86_400_000;
/** A confirmation needs a report no older than this (D2). */
export const CONFIRM_REPORT_MAX_AGE_MS = DAY_MS;

export interface CoveredNamespace { ns: string; windowMs: number }

export interface ClassConfirmation {
  class: SweepClassKind;
  covered: CoveredNamespace[];
  confirmedBy: string;
  confirmedAt: string;
  reportAt: string;
  wouldDelete: number;
}

export interface NamespaceRetentionState {
  firstSeenAt: string;
  firstSeenRows: number | null;
  /** System cover: the window it was granted for, and why. */
  auto?: { windowMs: number; reason: 'first-seen-empty' | 'row-declared-expiry' | 'migrated-age-out'; at: string };
  /** The operator's keep override (D6): never swept while true. */
  keep?: { by: string; at: string };
}

/**
 * ADR 1221 D2 rule 3 / D7 (P7a) — the stores folded from `kvAgeOut` into the
 * class sweep, each with the TTL it aged out on (ms). Registered through
 * `foldAgeOutIntoClassSweep` (retentionClassSweep.ts), which also declares the
 * store plain-delete-safe. A store is covered for its class window only when
 * that window equals this TTL: a class that is shorter than the old age-out
 * would delete sooner than the deletion an operator already had.
 */
const FOLDED_AGE_OUT = new Map<string, number>();
export function declareFoldedAgeOut(ns: string, ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error(`declareFoldedAgeOut(${ns}): the TTL must be a positive duration`);
  FOLDED_AGE_OUT.set(ns, ttlMs);
}
export function foldedAgeOuts(): ReadonlyMap<string, number> {
  return new Map(FOLDED_AGE_OUT);
}

export function minReportDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENWOP_RETENTION_CLASS_MIN_REPORT_DAYS;
  const n = raw === undefined || raw === '' ? 14 : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 14;
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

export async function readClassConfirmation(storage: Storage, kind: SweepClassKind): Promise<ClassConfirmation | null> {
  return parseJson<ClassConfirmation>(await storage.kvGet(CONFIRM_KEY(kind)));
}

export async function readNamespaceRetentionState(storage: Storage, ns: string): Promise<NamespaceRetentionState | null> {
  return parseJson<NamespaceRetentionState>(await storage.kvGet(NS_KEY(ns)));
}

export async function isClassSweepPaused(storage: Storage): Promise<boolean> {
  return (await storage.kvGet(CLASS_SWEEP_PAUSED_KEY)) === 'true';
}

export async function setClassSweepPaused(storage: Storage, paused: boolean): Promise<void> {
  if (paused) await storage.kvSet(CLASS_SWEEP_PAUSED_KEY, 'true');
  else await storage.kvDelete(CLASS_SWEEP_PAUSED_KEY);
}

/** The expired rows a class's confirmation would let the sweep delete, from a report. */
export function classWouldDelete(report: RetentionClassReport, kind: SweepClassKind): number {
  return report.rows.filter((r) => r.retention.kind === kind).reduce((a, r) => a + (r.expired ?? 0), 0);
}

export type ConfirmOutcome =
  | { ok: true; confirmation: ClassConfirmation }
  | { ok: false; code: 'no_report' | 'report_stale' | 'report_history_short' | 'report_incomplete' | 'would_delete_mismatch'; message: string; details?: Record<string, unknown> };

/**
 * D2 — confirm a class. The caller names the `wouldDelete` total it read; a
 * mismatch with the current report refuses, so the operator confirms the
 * number on the screen. The covered list is the report's namespaces of that
 * class with the windows the report used.
 */
export async function confirmClass(
  storage: Storage,
  input: { kind: SweepClassKind; wouldDelete: number; principalId: string },
  opts: { now?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ConfirmOutcome> {
  const now = opts.now ?? Date.now();
  const report = await readLatestRetentionClassReport(storage);
  if (!report) return { ok: false, code: 'no_report', message: 'No class report has been stored yet. The daily pass writes one.' };
  const reportAt = Date.parse(report.generatedAt);
  if (!Number.isFinite(reportAt) || now - reportAt > CONFIRM_REPORT_MAX_AGE_MS) {
    return { ok: false, code: 'report_stale', message: 'The class report is more than 24 hours old.', details: { reportAt: report.generatedAt } };
  }
  if (report.holdsUnreadable || report.rows.some((r) => r.retention.kind === input.kind && r.expired === null)) {
    return { ok: false, code: 'report_incomplete', message: 'The report could not count expired rows for this class.' };
  }
  if (await installPredates(storage, CLASS_CONFIRM_DEFAULT_FROM) && (await readClassConfirmation(storage, input.kind)) === null) {
    const days = minReportDays(opts.env);
    const first = Date.parse((await storage.kvGet(CLASS_REPORT_FIRST_KEY)) ?? '');
    const span = Number.isFinite(first) ? now - first : 0;
    if (span < days * DAY_MS) {
      return { ok: false, code: 'report_history_short', message: `This install predates the class sweep: confirm a class after ${days} days of daily reports.`, details: { minReportDays: days, firstReportAt: Number.isFinite(first) ? new Date(first).toISOString() : null } };
    }
  }
  const expected = classWouldDelete(report, input.kind);
  if (expected !== input.wouldDelete) {
    return { ok: false, code: 'would_delete_mismatch', message: 'The report has changed since you read it.', details: { wouldDelete: expected } };
  }
  const confirmation: ClassConfirmation = {
    class: input.kind,
    covered: report.rows.filter((r) => r.retention.kind === input.kind).map((r) => ({ ns: r.namespace, windowMs: retentionWindowMs(r.retention) })),
    confirmedBy: input.principalId,
    confirmedAt: new Date(now).toISOString(),
    reportAt: report.generatedAt,
    wouldDelete: expected,
  };
  await storage.kvSet(CONFIRM_KEY(input.kind), JSON.stringify(confirmation));
  return { ok: true, confirmation };
}

/** D2 — revoking stops deletes at the next batch. Returns whether one existed. */
export async function revokeClass(storage: Storage, kind: SweepClassKind): Promise<boolean> {
  const had = (await storage.kvGet(CONFIRM_KEY(kind))) !== null;
  if (had) await storage.kvDelete(CONFIRM_KEY(kind));
  return had;
}

/** D6 — the per-namespace keep override. */
export async function setNamespaceKeep(storage: Storage, ns: string, keep: boolean, principalId: string, now: number = Date.now()): Promise<NamespaceRetentionState> {
  const state = (await readNamespaceRetentionState(storage, ns)) ?? { firstSeenAt: new Date(now).toISOString(), firstSeenRows: null };
  if (keep) state.keep = { by: principalId, at: new Date(now).toISOString() };
  else delete state.keep;
  await storage.kvSet(NS_KEY(ns), JSON.stringify(state));
  return state;
}

/**
 * The first time the sweep sees a namespace, record it, and grant the system
 * cover a rule allows. A namespace seen before keeps what it had: a later empty
 * count is not "first seen empty".
 */
async function firstSeen(storage: Storage, ns: string, windowMs: number, now: number): Promise<NamespaceRetentionState> {
  const at = new Date(now).toISOString();
  const rows = storage.kvCount ? await storage.kvCount(`hostext:${ns}:`) : null;
  const state: NamespaceRetentionState = { firstSeenAt: at, firstSeenRows: rows };
  if (hasRowDeclaredExpiry(ns)) state.auto = { windowMs, reason: 'row-declared-expiry', at };
  else if (rows === 0) state.auto = { windowMs, reason: 'first-seen-empty', at };
  await storage.kvSet(NS_KEY(ns), JSON.stringify(state));
  return state;
}

/**
 * The production coverage predicate for one tick. Confirmations are read once;
 * each namespace's state is read (or recorded, the first time) when the sweep
 * asks. Covered means: no keep override, and either a system cover for this
 * window or a class confirmation listing this exact `(ns, window)`.
 */
export async function classCoverage(storage: Storage, now: number = Date.now()): Promise<ClassSweepCoverage> {
  const confirmations = new Map<SweepClassKind, ClassConfirmation>();
  for (const kind of SWEEP_CLASS_KINDS) {
    const c = await readClassConfirmation(storage, kind);
    if (c) confirmations.set(kind, c);
  }
  return async (ns, windowMs) => {
    const state = (await readNamespaceRetentionState(storage, ns)) ?? (await firstSeen(storage, ns, windowMs, now));
    if (state.keep) return false;
    if (state.auto && state.auto.windowMs === windowMs) return true;
    // D2 rule 3 — a folded age-out store, at the window it already aged out on.
    // Granted whenever the sweep asks, not only at first sight: the store was
    // seen (and had rows) long before it was folded.
    if (FOLDED_AGE_OUT.get(ns) === windowMs) {
      state.auto = { windowMs, reason: 'migrated-age-out', at: new Date(now).toISOString() };
      await storage.kvSet(NS_KEY(ns), JSON.stringify(state));
      return true;
    }
    for (const c of confirmations.values()) {
      if (c.covered.some((x) => x.ns === ns && x.windowMs === windowMs)) return true;
    }
    return false;
  };
}
