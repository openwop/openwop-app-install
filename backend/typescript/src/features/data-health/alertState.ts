/**
 * ADR 1242 D2/D3 (P1) — alert edge state: the slot, damping, and the
 * transitions a pass turns into `app_alert` lines.
 *
 * Pure. No clock (`now` is passed), no storage, no logging. `alertPass.ts` reads
 * the stored state, calls `stepAlertEdges`, emits the lines, then writes the
 * result back (emit, then CAS).
 *
 * The rules, from D2:
 *  - A signal fires after `fireAfter` consecutive breaching passes and clears
 *    after `clearAfter` clean ones.
 *  - It does not re-fire within `refireGapHours` of its last `resolved`.
 *  - While it fires it writes a `reminder` every 24 hours.
 *  - A signal whose check is `unknown`, or still waiting for a baseline or a
 *    held-for duration, HOLDS: it neither counts as a breach nor as clean
 *    (D1: unobservable never fires and never clears).
 *  - A state that starts empty never emits `resolved`: nothing that was not
 *    seen firing can recover. That is how a restarted process stays silent.
 */
import {
  ALERT_CATALOG,
  alertDamping,
  type AlertCondition,
  type AlertEvaluation,
  type AlertInputCheck,
  type AlertSeverity,
  type AppAlertLine,
  type CheckMatch,
} from './alertCatalog.js';

const HOUR_MS = 3_600_000;
export const REMINDER_MS = 24 * HOUR_MS;

/** The `__app_meta` key holding the install-scoped state (D2). */
export const ALERT_INSTALL_STATE_KEY = 'app-alerts:install-state';
export const ALERT_STATE_VERSION = 1;

/** Default pass interval, and its floor (D3: `OPENWOP_DATA_ALERTS_INTERVAL_MIN`, minimum 5). */
export const DEFAULT_INTERVAL_MIN = 15;
export const MIN_INTERVAL_MIN = 5;

export function alertIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENWOP_DATA_ALERTS_INTERVAL_MIN;
  const n = raw === undefined || raw.trim() === '' ? DEFAULT_INTERVAL_MIN : Number(raw);
  if (!Number.isInteger(n) || n < MIN_INTERVAL_MIN) {
    throw new Error(`OPENWOP_DATA_ALERTS_INTERVAL_MIN must be a whole number of minutes, at least ${MIN_INTERVAL_MIN}; got "${raw}" (ADR 1242 D3).`);
  }
  return n * 60_000;
}

/**
 * The slot's start in epoch ms (D3). Stored as a time, not as `now / interval`,
 * so a changed interval still compares correctly against the stored slot.
 */
export function slotStartMs(now: number, intervalMs: number): number {
  return Math.floor(now / intervalMs) * intervalMs;
}

/** One signal's edge. `phase` drives the transitions; the counts drive damping. */
export interface SignalEdge {
  phase: 'breaching' | 'firing' | 'clearing' | 'resolved';
  breaches: number;
  cleans: number;
  /** The condition last seen breaching, so a `resolved` line can name it. */
  cond?: AlertCondition;
  firedAt?: number;
  /** When the last `firing` or `reminder` line was written. */
  lastLineAt?: number;
  resolvedAt?: number;
}

export type SignalEdges = Record<string, SignalEdge>;

/** The stored install-scoped state (`__app_meta` `app-alerts:install-state`). */
export interface InstallAlertState {
  v: typeof ALERT_STATE_VERSION;
  /** The slot the last pass claimed. A request inside it does not run. */
  slotStartMs: number;
  /** When the last pass finished writing; null while only claimed. */
  passAt: number | null;
  edges: SignalEdges;
  /**
   * Numeric params per check id from the last pass (the `grew` cursor).
   * Kept here rather than in a second key (`app-alerts:delete-diff-cursor` in
   * the ADR text) so one CAS moves the cursor and the edges together: two keys
   * could tear, and a torn cursor fires or swallows a `grew` signal.
   */
  previous: Record<string, Record<string, number>>;
  /** First pass that saw each `held-for` signal's condition. */
  since: Record<string, number>;
  /**
   * P1b — the last deep-only census the pass ran (today `secret-keys`) and
   * when. Reused between runs, so damping still counts every pass while the
   * census itself runs at most every `OPENWOP_DATA_ALERTS_CENSUS_HOURS`.
   */
  census?: { at: number; checks: AlertInputCheck[] };
}

/** How often the pass reruns its deep-only census (default 6 h, minimum 1). */
export function alertCensusMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENWOP_DATA_ALERTS_CENSUS_HOURS;
  const n = raw === undefined || raw.trim() === '' ? 6 : Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`OPENWOP_DATA_ALERTS_CENSUS_HOURS must be a whole number of hours, at least 1; got "${raw}" (ADR 1242 P1b).`);
  }
  return n * HOUR_MS;
}

export function emptyInstallState(): InstallAlertState {
  return { v: ALERT_STATE_VERSION, slotStartMs: 0, passAt: null, edges: {}, previous: {}, since: {} };
}

/**
 * Parse the stored value. Anything unreadable, or of another version, starts
 * empty: an empty state can only fail to emit a `resolved`, never invent one.
 * `corrupt` lets the caller log it.
 */
export function parseInstallState(raw: string | null): { state: InstallAlertState; corrupt: boolean } {
  if (raw === null) return { state: emptyInstallState(), corrupt: false };
  try {
    const v = JSON.parse(raw) as Partial<InstallAlertState> | null;
    if (v === null || typeof v !== 'object' || v.v !== ALERT_STATE_VERSION || typeof v.slotStartMs !== 'number'
      || typeof v.edges !== 'object' || v.edges === null) {
      return { state: emptyInstallState(), corrupt: true };
    }
    return {
      state: {
        v: ALERT_STATE_VERSION,
        slotStartMs: v.slotStartMs,
        passAt: typeof v.passAt === 'number' ? v.passAt : null,
        edges: v.edges as SignalEdges,
        previous: (typeof v.previous === 'object' && v.previous !== null ? v.previous : {}) as InstallAlertState['previous'],
        since: (typeof v.since === 'object' && v.since !== null ? v.since : {}) as InstallAlertState['since'],
        ...(v.census && typeof v.census.at === 'number' && Array.isArray(v.census.checks) ? { census: v.census } : {}),
      },
      corrupt: false,
    };
  } catch {
    return { state: emptyInstallState(), corrupt: true };
  }
}

/** The catalog match a condition came from, for its damping. */
function matchFor(cond: Pick<AlertCondition, 'signal' | 'checkId' | 'code'>): { fireAfter: number; clearAfter: number; refireGapHours: number } {
  const signal = ALERT_CATALOG.find((s) => s.name === cond.signal);
  if (!signal) return { fireAfter: 2, clearAfter: 2, refireGapHours: 6 };
  let match: CheckMatch | undefined;
  if (signal.source.kind === 'check') {
    match = signal.source.match.find((m) => m.checkId === cond.checkId && (m.codes as readonly string[]).includes(cond.code));
  }
  return alertDamping(signal, match);
}

/** A transition the caller turns into one `app_alert` line. */
export interface AlertTransition {
  readonly cond: AlertCondition;
  readonly state: AppAlertLine['state'];
}

const RANK: Readonly<Record<AlertSeverity, number>> = { ticket: 1, page: 2 };

/**
 * Signals that hold this pass: their check is `unknown`, or their condition
 * matched but waits for a baseline or a held-for duration.
 */
export function heldSignals(evaluation: AlertEvaluation): Set<string> {
  const held = new Set<string>(evaluation.pending.map((p) => p.signal));
  const unknownChecks = new Set(evaluation.unobservable.map((u) => u.checkId));
  if (unknownChecks.size > 0) {
    for (const s of ALERT_CATALOG) {
      if (s.source.kind === 'check' && s.source.match.some((m) => unknownChecks.has(m.checkId))) held.add(s.name);
    }
  }
  return held;
}

/**
 * ADR 1242 D2 — one pass of damping. Returns the next edges and the
 * transitions to emit, in catalog order of first appearance.
 *
 * `firing` is the pass's breaching conditions (one per signal). `held` names
 * signals that neither breach nor clear this pass (see `heldSignals`).
 */
export function stepAlertEdges(
  prev: SignalEdges,
  firing: readonly AlertCondition[],
  held: ReadonlySet<string>,
  now: number,
): { edges: SignalEdges; transitions: AlertTransition[] } {
  const edges: SignalEdges = {};
  const transitions: AlertTransition[] = [];
  const breaching = new Map(firing.map((c) => [c.signal, c] as const));

  for (const cond of firing) {
    const before = prev[cond.signal];
    const d = matchFor(cond);
    const e: SignalEdge = { ...(before ?? { phase: 'breaching', breaches: 0, cleans: 0 }) };
    e.breaches += 1;
    e.cleans = 0;
    if (e.phase === 'firing' || e.phase === 'clearing') {
      const escalated = e.cond !== undefined && RANK[cond.severity] > RANK[e.cond.severity];
      e.phase = 'firing';
      if (escalated) {
        // A ticket that became a page is a new incident at a new route.
        transitions.push({ cond, state: 'firing' });
        e.lastLineAt = now;
      } else if (e.lastLineAt === undefined || now - e.lastLineAt >= REMINDER_MS) {
        transitions.push({ cond, state: 'reminder' });
        e.lastLineAt = now;
      }
      e.cond = cond;
    } else {
      const inGap = e.resolvedAt !== undefined && now - e.resolvedAt < d.refireGapHours * HOUR_MS;
      if (e.breaches >= d.fireAfter && !inGap) {
        e.phase = 'firing';
        e.firedAt = now;
        e.lastLineAt = now;
        transitions.push({ cond, state: 'firing' });
      } else {
        e.phase = 'breaching';
      }
      e.cond = cond;
    }
    edges[cond.signal] = e;
  }

  for (const [name, before] of Object.entries(prev)) {
    if (breaching.has(name)) continue;
    if (held.has(name)) { edges[name] = before; continue; }
    const d = before.cond ? matchFor(before.cond) : { clearAfter: 2, refireGapHours: 6 };
    const e: SignalEdge = { ...before, breaches: 0, cleans: before.cleans + 1 };
    if (before.phase === 'firing' || before.phase === 'clearing') {
      if (e.cleans >= d.clearAfter) {
        if (before.cond) transitions.push({ cond: before.cond, state: 'resolved' });
        e.phase = 'resolved';
        e.resolvedAt = now;
        edges[name] = e;
      } else {
        e.phase = 'clearing';
        edges[name] = e;
      }
    } else if (e.resolvedAt !== undefined && now - e.resolvedAt < d.refireGapHours * HOUR_MS) {
      // Keep the resolve time while the re-fire gap runs.
      edges[name] = { phase: 'resolved', breaches: 0, cleans: e.cleans, resolvedAt: e.resolvedAt, ...(e.cond ? { cond: e.cond } : {}) };
    }
    // A breaching signal that never fired, or a resolved one past its gap, is dropped.
  }

  return { edges, transitions };
}

/** The signals currently firing in a set of edges, with when each fired. */
export function firingEdges(edges: SignalEdges): Array<{ cond: AlertCondition; firedAt?: number }> {
  const out: Array<{ cond: AlertCondition; firedAt?: number }> = [];
  for (const e of Object.values(edges)) {
    if ((e.phase === 'firing' || e.phase === 'clearing') && e.cond) out.push({ cond: e.cond, ...(e.firedAt !== undefined ? { firedAt: e.firedAt } : {}) });
  }
  return out;
}

/** The signals currently firing in a set of edges. */
export function firingFrom(edges: SignalEdges): AlertCondition[] {
  return firingEdges(edges).map((f) => f.cond);
}

/**
 * The next `previous` cursor and `since` map from one evaluation. `previous`
 * keeps every numeric param of every check; `since` keeps the first time each
 * held-for signal was seen matching, and drops a signal that stopped matching.
 */
export function nextCursors(
  report: { readonly checks: ReadonlyArray<{ readonly id: string; readonly params?: Readonly<Record<string, string | number | boolean>> }> },
  evaluation: AlertEvaluation,
  prevSince: Readonly<Record<string, number>>,
  now: number,
): { previous: InstallAlertState['previous']; since: InstallAlertState['since'] } {
  const previous: InstallAlertState['previous'] = {};
  for (const c of report.checks) {
    if (!c.params) continue;
    const nums: Record<string, number> = {};
    for (const [k, v] of Object.entries(c.params)) if (typeof v === 'number') nums[k] = v;
    if (Object.keys(nums).length > 0) previous[c.id] = nums;
  }
  const matching = new Set<string>([
    ...evaluation.firing.map((f) => f.signal),
    ...evaluation.pending.filter((p) => p.waitingFor === 'held-for').map((p) => p.signal),
    ...evaluation.quietOnTier.map((q) => q.signal),
  ]);
  const since: InstallAlertState['since'] = {};
  for (const s of ALERT_CATALOG) {
    if (s.source.kind !== 'check' || !s.source.match.some((m) => m.when?.kind === 'held-for')) continue;
    if (matching.has(s.name)) since[s.name] = prevSince[s.name] ?? now;
  }
  return { previous, since };
}
