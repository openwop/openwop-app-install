/**
 * ADR 1242 D1 — the alert catalog: the ONE closed, reviewed list of signals
 * the data layer can raise, and the ONE pure function that turns a Data Health
 * report into alert conditions.
 *
 * There is no second monitoring system. A signal is an entry here, derived from
 * a Data Health check outcome (`source.kind: 'check'`), a log line counted per
 * instance (`'log'`), or an objective the platform evaluates (`'platform'`).
 * Every entry names its severity per recovery tier, its threshold and where that
 * threshold comes from, and a heading in `docs/runbooks/data-alerts.md`.
 *
 * P0a (this file's first phase) holds the catalog for the checks and log lines
 * on `main`, the exemptions, `evaluateAlerts`, the `app_alert` line SHAPE and
 * the override parser. It emits nothing and keeps no state: the emitter, the
 * install state, damping and the routes are P1 and later. Signals whose source
 * is not on `main` yet (ADR 1216 `contract-steps`,
 * ADR 1223 `tenant_op_lock_fenced`, and P1's own `alerting` check and
 * heartbeat) land with their source, or `test/adr1242-alert-coverage.test.ts`
 * goes red.
 *
 * @see docs/adr/1242-observed-data-alerts.md
 */
import type { RecoveryTier } from '../../host/recoveryTier.js';
import { SLO_CATALOG, githubAnchor, type SloSeverity } from '../../observability/sloProjection.js';
import type { DataHealthCheckCode, DataHealthCheckId, DataHealthStatus } from './service.js';

/** `docs/SLO.md`'s severity vocabulary, reused (ADR 1242 boundaries audit). */
export type AlertSeverity = SloSeverity;
/** `install`: one truth for the whole install, evaluated once per pass.
 *  `instance`: a fact about one process (in-process counters, a latch). */
export type AlertScope = 'install' | 'instance';
export type AlertOwner = 'data-health' | 'slo';
/** Per tier. `null` = the signal does not fire on that tier. */
export type TierSeverity = Readonly<Record<RecoveryTier, AlertSeverity | null>>;

/** A condition on the check's params, beyond its code (ADR 1242 D1 `when`). */
export type ParamPredicate =
  /** The numeric param is above `value`. */
  | { readonly kind: 'param-above'; readonly param: string; readonly value: number }
  /** The numeric param grew since the previous pass (`AlertEvalContext.previous`).
   *  With no previous reading the first pass is the baseline: pending, not firing. */
  | { readonly kind: 'grew'; readonly param: string }
  /** The condition has held for at least the signal's threshold, in hours, timed
   *  from `AlertEvalContext.since` (the first pass that saw it). */
  | { readonly kind: 'held-for' };

interface CheckMatchFields {
  readonly when?: ParamPredicate;
  /** Overrides the signal's severity for these codes (one signal, two rows in D5). */
  readonly severity?: TierSeverity;
  /** Required for a code that is never `attention`: why an `info` outcome is
   *  raised to an alert (ADR 1242 D1, "upward only, with a reason"). */
  readonly raise?: string;
  /** Overrides the signal's `fireAfter` for these codes (P1 damping). */
  readonly fireAfter?: number;
}

/** Which check outcomes a check-sourced signal reads. Codes are typed per id. */
export type CheckMatch = {
  [I in DataHealthCheckId]: CheckMatchFields & { readonly checkId: I; readonly codes: readonly DataHealthCheckCode<I>[] };
}[DataHealthCheckId];

export type AlertSource =
  | { readonly kind: 'check'; readonly match: readonly CheckMatch[] }
  /** A log line counted per instance (P4). The count to reach is the threshold's
   *  `value`; `field`, when set, counts only lines whose numeric field is above 0. */
  | { readonly kind: 'log'; readonly msg: string; readonly window: '15m' | '1h'; readonly field?: string }
  /** Evaluated by the platform from `SLO_CATALOG` (P2). */
  | { readonly kind: 'platform'; readonly sloId: string };

export interface AlertThreshold {
  /** `null` for a status signal: the code itself is the breach. */
  readonly value: number | null;
  readonly unit: 'status' | 'count' | 'hours' | 'windows' | 'ratio';
  /** True only when this ADR picked the number (D5 "chosen"). Only a chosen
   *  threshold may be overridden by `OPENWOP_DATA_ALERT_<SIGNAL>`. */
  readonly chosen: boolean;
  /** Where the number (or the status) comes from. */
  readonly source: string;
}

export interface AlertSignal {
  /** Stable, dotted, lower-case. Never renamed; a rename is a new signal plus a removal. */
  readonly name: `data.${string}` | `slo.${string}`;
  readonly owner: AlertOwner;
  readonly scope: AlertScope;
  readonly source: AlertSource;
  readonly severity: TierSeverity;
  /** Damping (D2). Defaults: fireAfter 2, clearAfter 2, refireGapHours 6. */
  readonly fireAfter?: number;
  readonly clearAfter?: number;
  readonly refireGapHours?: number;
  readonly threshold: AlertThreshold;
  /** A `##` heading in `docs/runbooks/data-alerts.md`, verbatim. */
  readonly runbook: string;
}

/** The runbook every signal points into (D10). */
export const ALERT_RUNBOOK_DOC = 'docs/runbooks/data-alerts.md';

/** A1 read from `SLO_CATALOG`, never retyped: the availability signal is owned
 *  by the SLO catalog (ADR 1242 D5, platform-scoped). */
function sloA1(): { severity: SloSeverity; maxFiveXxShare: number } {
  const spec = SLO_CATALOG.find((s) => s.id === 'A1');
  if (!spec) throw new Error('ADR 1242: SLO_CATALOG has no A1, so slo.http.availability cannot be derived');
  const o = spec.objective;
  if (o.kind !== 'ratio_min') throw new Error('ADR 1242: SLO_CATALOG A1 is no longer a ratio_min objective');
  return { severity: spec.severity, maxFiveXxShare: Math.round((1 - o.value) * 1e6) / 1e6 };
}
const A1 = sloA1();

const T = (evaluation: AlertSeverity | null, smallTeam: AlertSeverity | null, production: AlertSeverity | null): TierSeverity =>
  ({ evaluation, 'small-team': smallTeam, production });
const status = (source: string): AlertThreshold => ({ value: null, unit: 'status', chosen: false, source });

const CATALOG = [
  /* ── install-scoped, from checks (D5) ──────────────────────────────────── */
  {
    name: 'data.conversions.failing', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'conversions', codes: ['failing', 'stalled'] }] },
    // D5's row says ticket on evaluation; D5's tier rule keeps evaluation tickets
    // for isolation and unreadable secrets only. The rule wins (P0a note in the ADR).
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the status; ADR 1164, ADR 1167 D3'),
    runbook: 'data conversions failing',
  },
  {
    name: 'data.conversions.paused', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'conversions', codes: ['paused'], when: { kind: 'held-for' } }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 168, unit: 'hours', chosen: true, source: 'chosen (ADR 1242 D5): paused for more than 7 days, timed from the first pass that saw it' },
    runbook: 'data conversions paused',
  },
  // ADR 1242 D4 (P0b): `backups` and `restore-drill` are separate checks, and the
  // two age facts have separate codes, so no signal hides another.
  {
    name: 'data.backups.stale', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'backups', codes: ['backup-stale'] }] },
    severity: T(null, 'page', 'page'),
    threshold: status('newest reported backup older than the tier allows (25 h); deploy/recovery-tiers.json, ADR 1201 D2, ADR 1218 D4'),
    runbook: 'data backups stale',
  },
  {
    name: 'data.backups.report-missing', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'backups', codes: ['report-stale'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('no backup report for more than the tier allows (25 h) after one was made; ADR 1218 D4'),
    runbook: 'data backups report-missing',
  },
  {
    name: 'data.drill.failed', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'restore-drill', codes: ['drill-failed'] }] },
    severity: T(null, 'ticket', 'page'),
    threshold: status('the newest reported restore drill is FAIL; ADR 1218 D4'),
    runbook: 'data drill failed',
  },
  {
    name: 'data.drill.overdue', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'restore-drill', codes: ['drill-overdue'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the newest reported restore drill is more than 100 days old; ADR 1218 D6'),
    runbook: 'data drill overdue',
  },
  // ADR 1242 D7/D5 (P5) — nobody has reported receiving a test alert for over
  // 100 days. Reuses ADR 1218 D4's quarterly line.
  {
    name: 'data.alerting.test-stale', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'alerting', codes: ['test-stale'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the last reported receipt of both test alerts is more than 100 days old; ADR 1242 D7, reusing ADR 1218 D4'),
    runbook: 'data alerting test-stale',
  },
  // ADR 1221 D8 / RET-6. Silent while BUDGETS_PROVISIONAL is true: the check
  // reports over-budget as info until 30 days of snapshots set the budgets.
  {
    name: 'data.storage.over-budget', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'storage-growth', codes: ['over-budget'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('a namespace is over its retention class budget on the last daily snapshot, with the budgets no longer provisional; ADR 1221 D8'),
    runbook: 'data storage over budget',
  },
  // ADR 1226 D6 (P5b) — a cost stamp disagrees with its own events.
  {
    name: 'data.cost.run-mismatch', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'run-cost', codes: ['mismatch'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('a sampled run cost stamp differs from a fresh fold of its events on the last daily check; ADR 1226 D6'),
    runbook: 'data run-cost mismatch',
  },
  {
    name: 'data.privacy.uncovered-erasers', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'subject-rights', codes: ['uncovered'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('a registered eraser has no exporter and no named exemption; ADR 1227 D7'),
    runbook: 'data subject-rights uncovered',
  },
  {
    name: 'data.privacy.requests-due', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'subject-rights', codes: ['requests-due'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 0, unit: 'count', chosen: false, source: 'at least 1 open request past day 20 of its 30; ADR 1178 D4' },
    runbook: 'data subject-rights requests-due',
  },
  {
    name: 'data.secrets.unreadable', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'secret-keys', codes: ['missing-key', 'unreadable'] }] },
    severity: T('ticket', 'page', 'page'),
    threshold: status('the status; ADR 1183'),
    runbook: 'data secrets unreadable',
  },
  {
    name: 'data.teardown.unfinished', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'teardown-progress', codes: ['stalled', 'failed-permanent'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the status; ADR 1191'),
    runbook: 'data teardown unfinished',
  },
  {
    name: 'data.analytics.behind', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'analytics-export', codes: ['behind', 'dead-lettered', 'store-ephemeral', 'engine-unavailable'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the status; ADR 1192'),
    runbook: 'data analytics behind',
  },
  {
    name: 'data.vector.degraded', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'vector-search', codes: ['extension-missing', 'scan-large', 'process-local'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the status; ADR 1225 D5'),
    runbook: 'data vector degraded',
  },
  {
    name: 'data.delete.regressed', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'delete-engine', codes: ['owned-regressed'] }] },
    severity: T(null, 'ticket', 'page'),
    threshold: status('the status; ADR 1235 A3 via ADR 1188'),
    runbook: 'data delete regressed',
  },
  {
    name: 'data.isolation.posture', owner: 'data-health', scope: 'install',
    source: {
      kind: 'check',
      match: [
        { checkId: 'db-isolation-posture', codes: ['superuser', 'bypassrls'] },
        // Same fact: rls-shadow is `not-observable` exactly when the posture read
        // in the same report is superuser or BYPASSRLS (`dbLayerOf`).
        { checkId: 'rls-shadow', codes: ['not-observable'] },
      ],
    },
    severity: T(null, 'ticket', 'page'),
    threshold: status('the status; ADR 1185 D4'),
    runbook: 'data isolation posture',
  },
  {
    name: 'data.rls.enforce-blocked', owner: 'data-health', scope: 'install',
    // The single source: the `pg_rls_enforce_blocked` log line is the same fact and is exempt.
    source: { kind: 'check', match: [{ checkId: 'rls-enforce', codes: ['blocked'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the status; ADR 1185'),
    runbook: 'data rls enforce-blocked',
  },
  {
    name: 'data.rls.enforce-integrity', owner: 'data-health', scope: 'install',
    source: {
      kind: 'check',
      match: [
        { checkId: 'rls-enforce', codes: ['other-login-has-access'], severity: T(null, 'page', 'page') },
        { checkId: 'rls-enforce', codes: ['marker-ambient', 'other-policies', 'mixed'] },
      ],
    },
    severity: T(null, 'ticket', 'page'),
    threshold: status('the status; ADR 1185 (another login can read tenant tables: page on small-team too)'),
    runbook: 'data rls enforce-integrity',
  },
  {
    name: 'data.recovery.tier-unmet', owner: 'data-health', scope: 'install',
    source: { kind: 'check', match: [{ checkId: 'recovery-tier', codes: ['production-unmet', 'small-team-sqlite'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the declared tier\'s promise is not met; ADR 1201 D2a'),
    runbook: 'data recovery tier-unmet',
  },
  {
    name: 'data.orphans.found', owner: 'data-health', scope: 'install',
    source: {
      kind: 'check',
      match: [{ checkId: 'orphans', codes: ['found', 'unchecked'], raise: 'An integrity finding the page shows as info is a ticket on a tier that keeps its data (ADR 1242 D1, D5).' }],
    },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 0, unit: 'count', chosen: false, source: 'at least 1 row in the last scan; ADR 1181' },
    runbook: 'data orphans found',
  },
  {
    name: 'data.orphans.cross-tenant', owner: 'data-health', scope: 'install',
    source: {
      kind: 'check',
      // `found` wins first in the check, so a scan with both orphans and
      // cross-tenant rows reports `found`. Matching it on `crossTenant` keeps one
      // signal from hiding the other (the D4 rule, applied here; P0a note).
      match: [{
        checkId: 'orphans', codes: ['cross-tenant', 'found'], when: { kind: 'param-above', param: 'crossTenant', value: 0 },
        raise: 'A row pointing at another tenant\'s record is a tenant-isolation question (ADR 1181).',
      }],
    },
    severity: T('ticket', 'page', 'page'),
    threshold: { value: 0, unit: 'count', chosen: false, source: 'at least 1 cross-tenant row in the last scan; ADR 1181' },
    runbook: 'data orphans cross-tenant',
  },
  {
    name: 'data.delete.diff', owner: 'data-health', scope: 'install',
    source: {
      kind: 'check',
      match: [
        { checkId: 'delete-engine', codes: ['diff'], when: { kind: 'grew', param: 'withDiff' }, raise: 'A compared delete that left rows grew since the last pass (ADR 1188).' },
        { checkId: 'teardown-walk', codes: ['leftover'], when: { kind: 'grew', param: 'withLeftover' }, raise: 'A compared teardown that left rows grew since the last pass (ADR 1191).' },
      ],
    },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 0, unit: 'count', chosen: false, source: 'withDiff or withLeftover grew since the last pass (cursor app-alerts:delete-diff-cursor, P1); ADR 1188, ADR 1191' },
    runbook: 'data delete diff',
  },

  /* ── instance-scoped, from checks (D5) ─────────────────────────────────── */
  {
    // D5 listed it as install-scoped; its counts are this process's since it
    // started (`collectionSchemaCheck`, CS-2), so it is an instance fact (P0a note).
    name: 'data.schemas.invalid', owner: 'data-health', scope: 'instance',
    source: { kind: 'check', match: [{ checkId: 'collection-schemas', codes: ['invalid'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('attention only under enforce; ADR 1217 D3'),
    runbook: 'data schemas invalid',
  },
  {
    // ADR 1220 D2 / P1: a write over the value cap was refused (enforce only).
    name: 'data.values.too-large', owner: 'data-health', scope: 'instance',
    source: { kind: 'check', match: [{ checkId: 'value-cap', codes: ['refused'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('attention only under enforce; ADR 1220 D2'),
    runbook: 'data values too-large',
  },
  {
    name: 'data.tenant.context-latched', owner: 'data-health', scope: 'instance',
    source: { kind: 'check', match: [{ checkId: 'tenant-context', codes: ['latched-off'] }] },
    severity: T('ticket', 'page', 'page'),
    fireAfter: 1,
    threshold: status('the latch is set: this process stopped stamping tenant context, an isolation failure; ADR 1189'),
    runbook: 'data tenant context-latched',
  },
  {
    name: 'data.tenant.context-deferred', owner: 'data-health', scope: 'instance',
    source: { kind: 'check', match: [{ checkId: 'tenant-context', codes: ['deferred'] }] },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('the status; ADR 1189'),
    runbook: 'data tenant context-deferred',
  },
  {
    name: 'data.rls.violations', owner: 'data-health', scope: 'instance',
    source: { kind: 'check', match: [{ checkId: 'rls-shadow', codes: ['violations'] }] },
    severity: T('ticket', 'ticket', 'page'),
    threshold: { value: 0, unit: 'count', chosen: false, source: 'at least 1 cross-tenant row on this instance ("alert at one", rlsShadowCheck); ADR 1185 ISO-6' },
    runbook: 'data rls violations',
  },
  {
    name: 'data.rls.reconcile', owner: 'data-health', scope: 'instance',
    source: {
      kind: 'check',
      match: [
        { checkId: 'rls-shadow', codes: ['failed'], fireAfter: 1 },
        // `pending` retries by itself; only a run of them is worth a ticket.
        { checkId: 'rls-shadow', codes: ['pending'], fireAfter: 4 },
      ],
    },
    severity: T(null, 'ticket', 'ticket'),
    threshold: status('failed at once, pending after 4 consecutive evaluations; ADR 1185'),
    runbook: 'data rls reconcile',
  },

  /* ── instance-scoped, from log lines (D5; counted from P4) ─────────────── */
  {
    name: 'data.tenant.scope-refused', owner: 'data-health', scope: 'instance',
    source: { kind: 'log', msg: 'tenant_scope_refused', window: '1h' },
    severity: T('ticket', 'page', 'page'),
    fireAfter: 1,
    threshold: { value: 1, unit: 'count', chosen: false, source: 'at least 1 in 1 h; ADR 1185' },
    runbook: 'data tenant scope-refused',
  },
  {
    name: 'data.pool.pressure', owner: 'data-health', scope: 'instance',
    source: { kind: 'log', msg: 'pg_pool_pressure', window: '15m' },
    severity: T(null, 'ticket', 'ticket'),
    // Correction 2026-12-26 (ADR 1242 D5): was 3 windows with fireAfter 2. A
    // window now means a caller waited ≥ 100 ms (saturationProbe.ts), and prod's
    // real bursts (maxWaiting 179–526) each filled ONE window, ~30 min apart, so
    // neither 3 windows nor two consecutive 15-min passes would ever see one.
    fireAfter: 1,
    threshold: { value: 1, unit: 'windows', chosen: true, source: 'chosen (ADR 1242 D5, corrected 2026-12-26): at least 1 window of 30 s in 15 min in which a caller waited at least 100 ms for a connection; a real burst fills one window' },
    runbook: 'data pool pressure',
  },
  {
    name: 'data.delete.shutdown-cap', owner: 'data-health', scope: 'instance',
    source: { kind: 'log', msg: 'delete_engine_shutdown_cap_hit', window: '1h' },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 1, unit: 'count', chosen: false, source: 'at least 1; ADR 1188' },
    runbook: 'data delete shutdown-cap',
  },
  {
    name: 'data.integrity.gauge-failed', owner: 'data-health', scope: 'instance',
    source: { kind: 'log', msg: 'integrity_gauge_failed', window: '1h' },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 1, unit: 'count', chosen: false, source: 'at least 1; ADR 1104' },
    runbook: 'data integrity gauge-failed',
  },
  {
    name: 'data.storage.tenant-over-trigger', owner: 'data-health', scope: 'instance',
    source: { kind: 'log', msg: 'surface_rows_gauge', window: '1h', field: 'tenantsAtOrOverTrigger' },
    severity: T(null, 'ticket', 'ticket'),
    threshold: { value: 1, unit: 'count', chosen: false, source: 'a gauge line with tenantsAtOrOverTrigger above 0, against OPENWOP_SURFACE_ROW_TRIGGER; ADR 0871' },
    runbook: 'data storage tenant-over-trigger',
  },

  /* ── platform-scoped (D5) ──────────────────────────────────────────────── */
  {
    name: 'slo.http.availability', owner: 'slo', scope: 'install',
    source: { kind: 'platform', sloId: 'A1' },
    severity: T(null, A1.severity, A1.severity),
    threshold: {
      value: A1.maxFiveXxShare, unit: 'ratio', chosen: false,
      source: '5xx share above 1 minus SLO_CATALOG A1 (docs/SLO.md); the 15-minute window and the 50-request floor are chosen (ADR 1242 D5)',
    },
    runbook: 'slo http availability',
  },
] as const satisfies readonly AlertSignal[];

/** The closed catalog (ADR 1242 D1). */
export const ALERT_CATALOG: readonly AlertSignal[] = CATALOG;
/** Every signal name in the catalog. */
export type AlertSignalName = (typeof CATALOG)[number]['name'];

/** The damping a signal (or one of its check matches) runs with (D2). */
export function alertDamping(signal: AlertSignal, match?: CheckMatch): { fireAfter: number; clearAfter: number; refireGapHours: number } {
  return {
    fireAfter: match?.fireAfter ?? signal.fireAfter ?? 2,
    clearAfter: signal.clearAfter ?? 2,
    refireGapHours: signal.refireGapHours ?? 6,
  };
}

/** `docs/runbooks/data-alerts.md#<anchor>`, derived from the heading (`githubAnchor`). */
export function alertRunbookLink(signal: Pick<AlertSignal, 'runbook'>): string {
  return `${ALERT_RUNBOOK_DOC}#${githubAnchor(signal.runbook)}`;
}

/**
 * ADR 1242 D7 — the two test alerts `POST …/data-health/test-alert` writes.
 * Two, because a page and a ticket take different routes on most packs. They
 * are not catalog signals: nothing evaluates them, and they never resolve.
 * They are ordinary `app_alert` lines, so the platform delivers them exactly
 * as it would a real one.
 */
export const ALERT_TEST_SIGNALS = [
  { name: 'data.alerting.test-page', severity: 'page', runbook: 'data alerting test' },
  { name: 'data.alerting.test-ticket', severity: 'ticket', runbook: 'data alerting test' },
] as const satisfies ReadonlyArray<{ name: `data.${string}`; severity: AlertSeverity; runbook: string }>;

/** The `app_alert` line for one test alert. Pure: it builds, never logs. */
export function toTestAlertLine(t: (typeof ALERT_TEST_SIGNALS)[number], tier: RecoveryTier): AppAlertLine {
  return {
    source: 'data-health',
    signal: t.name,
    alertSeverity: t.severity,
    scope: 'install',
    state: 'firing',
    tier,
    runbook: alertRunbookLink(t),
  };
}

/* ── exemptions (D5, D9 item 3) ───────────────────────────────────────────── */

interface ExemptionWhy {
  readonly reason: string;
  readonly adr: string;
}

/** A check outcome, log line or gauge that deliberately raises no alert. */
export type AlertExemption =
  | ({ [I in DataHealthCheckId]: { readonly kind: 'check'; readonly checkId: I; readonly code: DataHealthCheckCode<I> } }[DataHealthCheckId] & ExemptionWhy)
  | ({ readonly kind: 'log'; readonly msg: string } & ExemptionWhy)
  | ({ readonly kind: 'gauge'; readonly name: string } & ExemptionWhy);

/**
 * SHRINK-ONLY. Pinned by name in `test/adr1242-alert-coverage.test.ts`: an entry
 * may be removed, never added, without a new ADR row that raises the pin.
 */
export const ALERT_EXEMPTIONS: readonly AlertExemption[] = [
  { kind: 'check', checkId: 'database', code: 'sqlite', adr: 'ADR 1242 D5', reason: 'A configuration state, shown by the page and the ADR 1217 D6 banner, not an incident.' },
  { kind: 'check', checkId: 'object-storage', code: 'none', adr: 'ADR 1242 D5', reason: 'A configuration state, shown by the page and the ADR 1217 D6 banner, not an incident.' },
  { kind: 'check', checkId: 'secret-wrapping', code: 'local', adr: 'ADR 1242 D5', reason: 'A configuration state, shown by the page and the ADR 1217 D6 banner, not an incident.' },
  { kind: 'check', checkId: 'alerting', code: 'evaluator-stalled', adr: 'ADR 1242 D5', reason: 'Circular: a stalled evaluator cannot emit. The platform-side heartbeat absence, data.evaluator.silent, carries it.' },
  { kind: 'check', checkId: 'media-bytes', code: 'in-database', adr: 'ADR 1242 D5', reason: 'Deep-only, so the shallow pass never reaches it; its configuration half is object-storage/none, already exempt.' },
  { kind: 'log', msg: 'pg_rls_enforce_blocked', adr: 'ADR 1242 D5', reason: 'The same fact as rls-enforce/blocked, which is the single source (data.rls.enforce-blocked).' },
  { kind: 'gauge', name: 'commerce-catalog-index', adr: 'ADR 1242 D5', reason: 'ADR 1104 declares no failing value for this gauge yet.' },
  { kind: 'gauge', name: 'cms', adr: 'ADR 1242 D5', reason: 'ADR 1104 declares no failing value for this gauge yet.' },
  { kind: 'gauge', name: 'tutorials', adr: 'ADR 1242 D5', reason: 'ADR 1104 declares no failing value for this gauge yet.' },
  { kind: 'gauge', name: 'run-cost', adr: 'ADR 1242 D5', reason: 'Its result is the run-cost check, the single source, whose mismatch code carries data.cost.run-mismatch (ADR 1226 P5b). A gauge signal would raise the same fact twice.' },
  { kind: 'gauge', name: 'tenant-index-agreement', adr: 'ADR 1242 D5', reason: 'Its result is the tenant-index-agreement check, the single source. ADR 1220 D5 keeps its differ code info until the index has agreed for 30 days, so the gauge has no failing value yet.' },
  { kind: 'gauge', name: 'run-children', adr: 'ADR 1242 D5', reason: 'Its result is the run-child-integrity check, the single source. ADR 1222 reports leftover rows as info until its P7 cleanup and P8 validation, so the gauge has no failing value yet.' },
];

/** A stable key per exemption: `check:<id>/<code>`, `log:<msg>`, `gauge:<name>`. */
export function exemptionKey(e: AlertExemption): string {
  if (e.kind === 'check') return `check:${e.checkId}/${e.code}`;
  if (e.kind === 'log') return `log:${e.msg}`;
  return `gauge:${e.name}`;
}

function isExemptCheck(checkId: string, code: string): boolean {
  return ALERT_EXEMPTIONS.some((e) => e.kind === 'check' && e.checkId === checkId && e.code === code);
}

/* ── evaluation (D1) ──────────────────────────────────────────────────────── */

/** The part of a Data Health check the evaluator reads. A `DataHealthCheck` is
 *  one; the type is structural so a report read back from storage or the wire
 *  needs no cast. The codes are typed where they are produced (`CHECK_CODES`). */
export interface AlertInputCheck {
  readonly id: string;
  readonly code: string;
  readonly status: DataHealthStatus;
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

/** What one pass knows beyond the report. P1 fills it from the stored state. */
export interface AlertEvalContext {
  /** Numeric params from the previous pass, per check id (the `grew` cursor). */
  readonly previous?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Epoch ms of the first pass that saw each signal's condition (`held-for`). */
  readonly since?: Readonly<Record<string, number>>;
  /** Parsed `OPENWOP_DATA_ALERT_<SIGNAL>` overrides (`parseAlertOverrides`). */
  readonly overrides?: ReadonlyMap<string, number>;
  /** ADR 1242 P4 — how many times a log line was counted in a window, in this
   *  process (`alertLogCount`). Absent ⇒ log-sourced signals are not judged
   *  (the install pass: they are instance-scoped). */
  readonly logCount?: (msg: string, window: '15m' | '1h') => number;
}

export interface AlertCondition {
  readonly signal: string;
  readonly owner: AlertOwner;
  readonly scope: AlertScope;
  readonly severity: AlertSeverity;
  readonly checkId: string;
  readonly code: string;
  /** The number the condition was judged on (1 for a status signal). */
  readonly observed: number;
  /** The effective threshold, after overrides; `null` for a status signal. */
  readonly threshold: number | null;
}

export interface CheckRef {
  readonly checkId: string;
  readonly code: string;
}

export interface AlertEvaluation {
  readonly tier: RecoveryTier;
  /** One entry per signal, at the highest severity any of its matches reached. */
  readonly firing: readonly AlertCondition[];
  /** The code matches, but a `grew` has no baseline yet or a `held-for` has not held long enough. */
  readonly pending: ReadonlyArray<{ readonly signal: string; readonly checkId: string; readonly code: string; readonly waitingFor: 'baseline' | 'held-for' }>;
  /** The condition holds, and the signal does not fire on this tier. */
  readonly quietOnTier: ReadonlyArray<{ readonly signal: string; readonly checkId: string; readonly code: string }>;
  /** `attention` outcomes a reviewed exemption silences. */
  readonly exempt: readonly CheckRef[];
  /** `unknown` outcomes: never fire, never clear (D1). */
  readonly unobservable: readonly CheckRef[];
  /** `attention` with neither a signal nor an exemption. The coverage ratchet
   *  keeps this empty; it is reported, never guessed into a severity. */
  readonly unmapped: readonly CheckRef[];
}

const HOUR_MS = 3_600_000;
const RANK: Readonly<Record<AlertSeverity, number>> = { ticket: 1, page: 2 };

/** The threshold a signal runs with: an override, else the catalog's value. */
export function effectiveThreshold(signal: AlertSignal, overrides?: ReadonlyMap<string, number>): number | null {
  return overrides?.get(signal.name) ?? signal.threshold.value;
}

/**
 * ADR 1242 D1 — the only place a check outcome becomes an alert condition.
 *
 *  - `ok` never fires.
 *  - `info` is quiet unless a catalog match for that `(id, code)` carries `raise`.
 *  - `attention` fires at the signal's severity for the tier, unless a reviewed
 *    exemption names it.
 *  - `unknown` is unobservable: it never fires and never clears.
 *
 * Pure: no clock (`now` is passed), no storage, no emission. Damping, the stored
 * state and the lines are P1. `opts.scope` limits the result to one scope's
 * signals: the install pass asks for `install`, each process for `instance`.
 */
export function evaluateAlerts(
  report: { readonly checks: readonly AlertInputCheck[] },
  tier: RecoveryTier,
  now: number,
  ctx: AlertEvalContext = {},
  opts: { scope?: AlertScope } = {},
): AlertEvaluation {
  const firing = new Map<string, AlertCondition>();
  const pending: Array<AlertEvaluation['pending'][number]> = [];
  const quietOnTier: Array<AlertEvaluation['quietOnTier'][number]> = [];
  const exempt: CheckRef[] = [];
  const unobservable: CheckRef[] = [];
  const unmapped: CheckRef[] = [];

  for (const c of report.checks) {
    if (c.status === 'ok') continue;
    const ref: CheckRef = { checkId: c.id, code: c.code };
    if (c.status === 'unknown') { unobservable.push(ref); continue; }

    const matches: Array<{ signal: AlertSignal; match: CheckMatch }> = [];
    for (const signal of ALERT_CATALOG) {
      if (signal.source.kind !== 'check') continue;
      for (const match of signal.source.match) {
        const codes: readonly string[] = match.codes;
        if (match.checkId === c.id && codes.includes(c.code)) matches.push({ signal, match });
      }
    }

    if (c.status === 'attention' && matches.length === 0) {
      (isExemptCheck(c.id, c.code) ? exempt : unmapped).push(ref);
      continue;
    }

    for (const { signal, match } of matches) {
      if (opts.scope !== undefined && signal.scope !== opts.scope) continue;
      // `info` is raised only by a match that says why.
      if (c.status === 'info' && match.raise === undefined) continue;

      const threshold = effectiveThreshold(signal, ctx.overrides);
      let observed = 1;
      const when = match.when;
      if (when !== undefined) {
        if (when.kind === 'param-above') {
          const v = c.params?.[when.param];
          if (typeof v !== 'number' || !(v > when.value)) continue;
          observed = v;
        } else if (when.kind === 'grew') {
          const v = c.params?.[when.param];
          if (typeof v !== 'number') continue;
          const before = ctx.previous?.[c.id]?.[when.param];
          if (before === undefined) { pending.push({ signal: signal.name, checkId: c.id, code: c.code, waitingFor: 'baseline' }); continue; }
          if (!(v > before)) continue;
          observed = v;
        } else {
          const since = ctx.since?.[signal.name];
          const heldHours = since === undefined ? 0 : (now - since) / HOUR_MS;
          if (since === undefined || heldHours < (threshold ?? 0)) {
            pending.push({ signal: signal.name, checkId: c.id, code: c.code, waitingFor: 'held-for' });
            continue;
          }
          observed = Math.floor(heldHours * 10) / 10;
        }
      }

      const severity = (match.severity ?? signal.severity)[tier];
      if (severity === null) {
        quietOnTier.push({ signal: signal.name, checkId: c.id, code: c.code });
        continue;
      }
      const prior = firing.get(signal.name);
      if (prior === undefined || RANK[severity] > RANK[prior.severity]) {
        firing.set(signal.name, { signal: signal.name, owner: signal.owner, scope: signal.scope, severity, checkId: c.id, code: c.code, observed, threshold });
      }
    }
  }

  // ADR 1242 P4 — log-sourced signals: the count of their line in the window, at
  // or over the threshold. `checkId` is 'log' and `code` the message, so the
  // app_alert line names the source without an id, path or tenant.
  if (ctx.logCount !== undefined) {
    for (const signal of ALERT_CATALOG) {
      if (signal.source.kind !== 'log') continue;
      if (opts.scope !== undefined && signal.scope !== opts.scope) continue;
      const threshold = effectiveThreshold(signal, ctx.overrides);
      const observed = ctx.logCount(signal.source.msg, signal.source.window);
      if (observed < (threshold ?? 1)) continue;
      const severity = signal.severity[tier];
      if (severity === null) {
        quietOnTier.push({ signal: signal.name, checkId: 'log', code: signal.source.msg });
        continue;
      }
      firing.set(signal.name, { signal: signal.name, owner: signal.owner, scope: signal.scope, severity, checkId: 'log', code: signal.source.msg, observed, threshold });
    }
  }

  return { tier, firing: [...firing.values()], pending, quietOnTier, exempt, unobservable, unmapped };
}

/* ── the `app_alert` line shape (D2, D9 item 6) ───────────────────────────── */

/** One `app_alert` log line's fields. No tenant id, user id, row id, path or
 *  free text. `alertSeverity`, because `severity` is the logger's own field. */
export interface AppAlertLine {
  source: AlertOwner;
  signal: string;
  alertSeverity: AlertSeverity;
  scope: AlertScope;
  state: 'firing' | 'reminder' | 'resolved';
  tier: RecoveryTier;
  checkId?: string;
  code?: string;
  observed?: number;
  threshold?: number;
  runbook: string;
}

/** The closed allow-list of `app_alert` fields; `satisfies` keeps it equal to `AppAlertLine`. */
export const APP_ALERT_LINE_FIELDS = {
  source: true, signal: true, alertSeverity: true, scope: true, state: true, tier: true,
  checkId: true, code: true, observed: true, threshold: true, runbook: true,
} as const satisfies Record<keyof AppAlertLine, true>;

/** The line P1's emitter writes for a condition. Pure: it builds, never logs. */
export function toAppAlertLine(cond: AlertCondition, tier: RecoveryTier, state: AppAlertLine['state']): AppAlertLine {
  const signal = ALERT_CATALOG.find((s) => s.name === cond.signal);
  return {
    source: cond.owner,
    signal: cond.signal,
    alertSeverity: cond.severity,
    scope: cond.scope,
    state,
    tier,
    checkId: cond.checkId,
    code: cond.code,
    observed: cond.observed,
    ...(cond.threshold !== null ? { threshold: cond.threshold } : {}),
    runbook: signal ? alertRunbookLink(signal) : ALERT_RUNBOOK_DOC,
  };
}

/* ── overrides (D5) ───────────────────────────────────────────────────────── */

export const ALERT_OVERRIDE_PREFIX = 'OPENWOP_DATA_ALERT_';

/** `OPENWOP_DATA_ALERT_<SIGNAL>`: upper-cased, dots AND dashes to underscores. */
export function alertOverrideEnvName(signal: Pick<AlertSignal, 'name'>): string {
  return `${ALERT_OVERRIDE_PREFIX}${signal.name.toUpperCase().replace(/[.-]/g, '_')}`;
}

/**
 * ADR 1242 D5 — read the operator's overrides of CHOSEN thresholds. Throws, with
 * the valid names, on an unknown `OPENWOP_DATA_ALERT_*` name, on an override of
 * a sourced threshold, and on a value that is not a positive finite number, so
 * the boot check (P1) fails closed like an unknown recovery tier. An empty value
 * is unset. `OPENWOP_DATA_ALERTS*` (plural) is a different family and ignored.
 */
export function parseAlertOverrides(env: NodeJS.ProcessEnv): Map<string, number> {
  const byEnv = new Map(ALERT_CATALOG.map((s) => [alertOverrideEnvName(s), s] as const));
  const valid = ALERT_CATALOG.filter((s) => s.threshold.chosen).map((s) => alertOverrideEnvName(s)).sort();
  const out = new Map<string, number>();
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith(ALERT_OVERRIDE_PREFIX)) continue;
    const signal = byEnv.get(key);
    if (!signal) throw new Error(`${key} names no alert signal (ADR 1242 D5). Overridable: ${valid.join(', ')}.`);
    if (!signal.threshold.chosen) throw new Error(`${key}: ${signal.name}'s threshold is sourced (${signal.threshold.source}), not chosen, so it cannot be overridden (ADR 1242 D5). Overridable: ${valid.join(', ')}.`);
    if (raw === undefined || raw.trim() === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} must be a positive number, got "${raw}" (ADR 1242 D5).`);
    out.set(signal.name, n);
  }
  return out;
}

