/**
 * ADR 1167 — Data Health: what this install's data layer looks like against the
 * Data A+ plan, as far as the app itself can see.
 *
 * ONE service, two readers: the superadmin page and `scripts/doctor.mjs` both
 * render what `buildDataHealthReport` returns, so the page and the script cannot
 * disagree.
 *
 * HONESTY RULE. A check reports `ok` only for something this process can
 * actually observe. Whether the operator's database has backups, point-in-time
 * recovery or a standby is NOT observable from inside the app, so those checks
 * are `unknown` and say what to run instead. A green tick the app cannot back
 * would be worse than no page.
 *
 * Read-only, and cheap by default. The counts that scan a whole table or
 * namespace (`rows missing a tenant`, `media bytes still inline`, and the
 * feature-store measurement `storeShape`, ADR 1180 P1) are behind `deep: true`.
 */
import type { Storage } from '../../storage/storage.js';
import { APP_VERSION } from '../../version.js';
import { readInstallProvenance, type InstallProvenance } from '../../host/appVersion.js';
import { defaultRetentionDays } from '../../storage/runRetentionStamp.js';
import { reportBackfills, type BackfillReport } from '../../host/backfill/backfillRunner.js';
import { resolveBackendId, MEMORY_BACKEND, surfaceProfile } from '../../host/surfaceBackends.js';
import { readPgVectorIndexState } from '../../host/vector/pgVectorVector.js';
import { largestScannedVectorNamespace, vectorScanLimitMode, vectorScanMaxRows, vectorScanWarnRows } from '../../host/durable/vectorScanLimit.js';
import { parseHostEmbedderConfig } from '../../host/headlessAi.js';
import { readLatestRetentionClassReport, type RetentionClassReport } from '../../host/retentionClassReport.js';
import { countInlineMediaBytes, mediaBytesTarget } from '../../host/inMemorySurfaces.js';
import { assetScopeMode } from '../../host/assetAccess.js';
import { readAssetScopeBackfillProgress } from '../../host/assetOwnerBackfill.js';
import { subjectExportCoverage } from '../../host/subjectExport.js';
import { dsarDueCounts } from '../../host/dsarRequestLog.js';
import { readLastOrphanReport } from '../../host/orphanScan.js';
import { readRunCostReconcile } from '../../host/runCostReconcile.js';
import { readRunChildGaugeState, runChildTableComplete, runChildTableOrphans } from '../../host/runChildGauge.js';
import { readTenantIndexAgreement, tenantIndexAgrees } from '../../host/tenantIndexAgreement.js';
import { RUN_CHILD_TABLES } from '../../storage/runChildren.js';
import { lastRunChildFkReconcile } from '../../storage/postgres/runChildFks.js';
import { countRowsByKeyId, LEGACY_V1_UNOPENED } from '../../byok/localKeyRewrap.js';
import { getLocalKeyring } from '../../byok/secretResolver.js';
import {
  readDeleteEngineSummary, daysWithoutDiff, daysSinceLastDiff, deleteEngineCompareEnabled, ref2bReadiness, ref2bState, REF2B_MIN_COMPLETE_COMPARES, REF2B_REASON_KIND,
  ref2bOwnedRegressions, logOwnedRegressions, DELETE_ENGINE_SWITCHED_SEAMS,
  type Ref2bReasonCode, type Ref2bReasonKind,
} from '../../host/deleteEngine.js';
import { measureStoreShape, type StoreShapeSection } from '../../host/storeShape.js';
import { loadAnalyticsEngine } from '../../host/analytics/analyticsEngine.js';
import { analyticsExportLag, analyticsExportSettings, analyticsExportSwitch, readAnalyticsExportState } from '../../host/analytics/analyticsExporter.js';
import { resolveAnalyticsStorePlan } from '../../host/analytics/analyticsFileStore.js';
import { analyticsOutboxEnabled } from '../../storage/analyticsOutbox.js';
import {
  listTeardownProgress, readTeardownSummary, summarizeTeardownProgress, teardownCompareVerdict, teardownDaysWithoutLeftover, REF5B_MIN_COMPLETE_COMPARES,
  TEARDOWN_MAX_ATTEMPTS, TEARDOWN_PROGRESS_OLD_MS, TEARDOWN_STALL_MS,
} from '../../host/tenantTeardownWalk.js';
import { compareOrgDeletedSubscribers } from '../../host/orgDeleteSubscribers.js';
import { buildDataCatalog } from '../../host/dataCatalog.js';
import { listOrgDeletedHooks, ORG_DELETE_OWN_CASCADE } from '../../host/accessControlService.js';
import { createLogger } from '../../observability/logger.js';
import { dbTenantContextSwitchOn, tenantContextLatch, tenantTxCounts } from '../../storage/tenantTxContext.js';
import { tenantRowShadowSnapshot, type TenantRowShadowSnapshot } from '../../storage/tenantRowShadow.js';
import { dbShadowSnapshot, effectivePgRlsMode, lastRlsShadowReconcile, readPgRlsMode, rlsShadowGroup1, rlsShadowSelectedTables, targetEnforceTables, targetShadowTables, type DbShadowSnapshot, type PgRlsMode, type RlsShadowReconcileResult } from '../../storage/postgres/rlsShadowPolicies.js';
import { parsePersistedCensus, parseRlsEnforceState, readinessKnobs, RLS_CENSUS_META_KEY, RLS_STATE_META_KEY, rlsEnforceReadiness, type PersistedCensus, type RlsEnforceState, type TableReadiness } from '../../storage/rlsEnforce.js';
import type { DbIsolationPosture } from '../../storage/isolationPosture.js';
import { resolveRecoveryTier, type RecoveryTargets, type RecoveryTier, type ResolvedRecoveryTier } from '../../host/recoveryTier.js';
import { hostExtSchemaSnapshot, type HostExtSchemaSnapshot } from '../../host/hostExtSchema.js';
import { hostExtValueCapSnapshot, type HostExtValueCapSnapshot } from '../../host/hostExtPersistence.js';
import { readLatestNamespaceSnapshot, storageGrowthGaugeOff, BUDGETS_PROVISIONAL, type NamespaceOverBudget } from '../../host/storageGrowthGauge.js';
import { DRILL_OVERDUE_DAYS, readAlertTestObservation, readRecoveryObservations, type AlertTestObservation, type RecoveryObservations } from './recoveryObservations.js';
import { instanceAlertsReport, type InstanceAlertsReport } from './instanceAlertState.js';
import { ALERT_INSTALL_STATE_KEY, DEFAULT_INTERVAL_MIN, alertIntervalMs, firingEdges, parseInstallState, type InstallAlertState } from './alertState.js';
import type { AlertSeverity } from './alertCatalog.js';
import { tenantOpFenceStats } from '../../host/tenantOpLock.js';

const log = createLogger('data-health');

export type DataHealthStatus = 'ok' | 'attention' | 'unknown' | 'info';

/**
 * ADR 1242 D9 item 1 — every check id this service reports, every code each id
 * can take, and the status (or statuses, when the status is computed) each code
 * is reported with. `DataHealthCheck` is a union over this map, so `tsc`
 * refuses a code its id does not declare. `test/adr1242-alert-coverage.test.ts`
 * also parses this file and asserts the map equals the `id` / `code` / `status`
 * literals the checks actually build, ternaries included, so a declared code
 * nothing builds is red too.
 *
 * A new code here is a new UI string AND, when it can be `attention`, a new
 * alert-catalog entry or exemption (`alertCatalog.ts`, ADR 1242 D5).
 */
export const CHECK_CODES = {
  database: { postgres: ['ok'], sqlite: ['attention'] },
  backups: {
    'unobservable-targets': ['unknown'], unobservable: ['unknown'], 'reported-fresh': ['info'],
    // ADR 1242 D4 (P0b): "the backup is old" and "the report stopped" are different facts.
    'backup-stale': ['attention'], 'report-stale': ['attention'],
  },
  // ADR 1242 D4 (P0b): the drill is its own check, so a failed drill never hides a stale backup.
  'restore-drill': { 'drill-failed': ['attention'], 'drill-overdue': ['attention'], 'none-reported': ['info'], fresh: ['info'] },
  'object-storage': { configured: ['ok'], none: ['attention'] },
  'secret-wrapping': { kms: ['ok'], local: ['attention'] },
  'run-retention': { 'bounded-default': ['ok'], bounded: ['ok'], forever: ['info'] },
  conversions: { paused: ['attention'], failing: ['attention'], stalled: ['attention'], running: ['info'], none: ['ok'], done: ['ok'] },
  'media-bytes': { 'all-external': ['ok'], 'none-stored': ['info'], moving: ['info'], 'in-database': ['attention'], 'target-blob': ['info'], 'target-inline': ['info'], 'in-table': ['info'], 'moving-to-table': ['info'], 'target-table': ['info'] },
  'tenant-keys': { complete: ['ok'], filling: ['info'], unfillable: ['info'] },
  'secret-keys': { failed: ['unknown'], 'missing-key': ['attention'], unreadable: ['attention'], none: ['info'], complete: ['ok'] },
  'asset-owner-scope': { unreadable: ['unknown'], off: ['info'], running: ['info'], residue: ['info'], complete: ['ok'] },
  orphans: { 'not-run': ['info'], found: ['info'], 'cross-tenant': ['info'], unchecked: ['info'], clean: ['ok'] },
  'analytics-export': {
    off: ['info'], 'outbox-off': ['info'], 'store-ephemeral': ['attention'], 'engine-unavailable': ['attention', 'info'],
    behind: ['attention'], 'dead-lettered': ['attention'], current: ['ok'], unreadable: ['unknown'],
  },
  'delete-engine': { 'not-run': ['info'], diff: ['info'], clean: ['info'], unverified: ['info'], 'owned-regressed': ['attention'] },
  'tenant-context': { 'not-applicable': ['info'], off: ['info'], 'latched-off': ['attention'], deferred: ['attention'], counting: ['info'] },
  'collection-schemas': { off: ['info'], invalid: ['attention', 'info'], unchecked: ['info'], clean: ['ok'], none: ['info'] },
  // ADR 1220 D2 / P1: over-cap writes on this process. Attention only when enforce refused one.
  'value-cap': { off: ['info'], refused: ['attention'], 'over-cap': ['info'], clean: ['ok'] },
  // ADR 1217 D3: an operator's own store is reported, never red.
  'undeclared-collections': { none: ['ok'], found: ['info'] },
  // ADR 1225 D5 (VEC-10): how a vector search runs here, and what embeds new collections.
  'vector-search': {
    ann: ['ok'], exact: ['ok'], indexed: ['ok'], 'extension-missing': ['attention'], scan: ['info'],
    'scan-large': ['attention'], 'process-local': ['attention'], unreadable: ['unknown'],
  },
  'search-embedder': { operator: ['ok'], keyword: ['info'] },
  // ADR 1221 P2b: the class report, stored daily. Counts only; nothing is deleted.
  'class-retention': { 'not-run': ['info'], reported: ['info'], 'holds-unreadable': ['unknown'] },
  'db-isolation-posture': { 'not-applicable': ['info'], unreadable: ['unknown'], superuser: ['attention'], bypassrls: ['attention'], observed: ['info'] },
  'rls-shadow': { violations: ['attention'], 'not-observable': ['attention'], failed: ['attention'], pending: ['attention'], shadow: ['info'], off: ['info'] },
  'rls-enforce': {
    'not-applicable': ['info'], unreadable: ['unknown'], 'marker-ambient': ['attention'], 'other-login-has-access': ['attention'],
    'other-policies': ['attention'], 'probe-unreadable': ['unknown'], mixed: ['attention'], blocked: ['attention'],
    enforcing: ['ok'], off: ['info'], ready: ['info'], rehearsing: ['info'],
  },
  'teardown-walk': { 'not-run': ['info'], leftover: ['info'], clean: ['info'], unverified: ['info'] },
  'teardown-progress': {
    unreadable: ['unknown'], stalled: ['attention'], 'failed-permanent': ['attention'], retrying: ['info'], 'stalled-old': ['info'],
    running: ['ok'], none: ['ok'],
  },
  'org-subscribers': { diff: ['info'], clean: ['info'], unreadable: ['unknown'] },
  'recovery-tier': { evaluation: ['info'], 'production-unmet': ['attention'], 'small-team-sqlite': ['attention'], assumed: ['info'], declared: ['info'] },
  'run-child-integrity': { 'not-run': ['info'], orphans: ['info'], scanning: ['info'], clean: ['ok'] },
  // ADR 1220 D5 / P10: index markers against the rows' tenant_id. Info, not attention: the counts name no entry to act
  // on. A projected list can show a stale or misfiled entry, which the hourly reconcile (it only adds missing markers)
  // does not remove (ADR 1220 D3).
  'tenant-index-agreement': { 'not-run': ['info'], unsupported: ['info'], differ: ['info'], agree: ['ok'] },
  'run-cost': { 'not-run': ['info'], clean: ['ok'], mismatch: ['attention'], 'legacy-forks': ['info'], unreadable: ['unknown'] },
  'lock-fence': { none: ['ok'], refused: ['info'] },
  // ADR 1227 D7: subject rights — exporters for every eraser, and requests on time.
  'subject-rights': { clean: ['ok'], uncovered: ['attention'], 'requests-due': ['attention'], 'tenant-only': ['info'], unreadable: ['unknown'] },
  // over-budget is info while the budgets are provisional (ADR 1221 D8), attention after.
  'storage-growth': { off: ['info'], unmeasured: ['info', 'unknown'], 'within-budget': ['ok'], 'over-budget': ['attention', 'info'] },
  // ADR 1242 D7. `tested` and `test-stale` arrive with P5's alert-test report.
  alerting: { off: ['info'], unobservable: ['unknown'], declared: ['info'], tested: ['info'], 'test-stale': ['attention'], 'evaluator-stalled': ['attention'] },
} as const satisfies Readonly<Record<string, Readonly<Record<string, readonly DataHealthStatus[]>>>>;

/** Every check id this service reports (ADR 1242 D9 item 1). */
export type DataHealthCheckId = keyof typeof CHECK_CODES;
/** The codes one check id may report. */
export type DataHealthCheckCode<I extends DataHealthCheckId> = keyof (typeof CHECK_CODES)[I] & string;

/** The fields every check carries, whatever its id. */
export interface DataHealthCheckFields {
  /** Short name, in the operator's words. */
  label: string;
  status: DataHealthStatus;
  /** Values the localized text interpolates. Numbers and plain identifiers only.
   *  Never a composed sentence or a list: a list is its own typed field (`seams`). */
  params?: Record<string, string | number | boolean>;
  /** `delete-engine` only (ADR 1188 P2 / REF-2b): every bespoke delete path and
   *  whether it meets the evidence bar. Codes and names from the code, no ids;
   *  the page localizes each code. */
  seams?: DataHealthSeam[];
  /** `storage-growth` only (ADR 1221 D8): the namespaces over their class
   *  budget, at most five, most bytes first. Namespace names, never tenant ids. */
  overBudget?: NamespaceOverBudget[];
  /** One sentence: what was observed. */
  detail: string;
  /** What to do about it. Present for `attention` and `unknown`. */
  action?: string;
}

/**
 * One check. `id` is one of `CHECK_CODES`' keys and `code` one of that id's
 * codes: a stable machine code for WHICH outcome this is. The page localizes
 * from `id` + `code` + `params`; `detail`/`action` are the English rendering
 * the doctor script prints. A new code is a new UI string, and a new
 * `CHECK_CODES` entry (ADR 1242 D9 item 1).
 */
export type DataHealthCheck = {
  [I in DataHealthCheckId]: { id: I; code: DataHealthCheckCode<I> } & DataHealthCheckFields;
}[DataHealthCheckId];

/** One delete path's standing against the REF-2b evidence bar. */
export interface DataHealthSeam {
  /** The collection (namespace) the delete path owns. */
  collection: string;
  /** `ready`; `ready-vacuous` (ADR 1235 A1: no reason holds it back, but no row
   *  on this install references it yet, so it is ready on CI evidence only); or
   *  the most blocking kind among `reasons`. */
  state: 'ready' | 'ready-vacuous' | Ref2bReasonKind;
  reasons: Array<{
    code: Ref2bReasonCode;
    kind: Ref2bReasonKind;
    /** `source.field` of each reference the reason is about; empty when it is
     *  about the whole collection. */
    references: string[];
  }>;
  /** ADR 1235 A3 — present and true only on a seam already moved to the
   *  engine that no longer meets the bar (the `owned-regressed` rows). */
  regressed?: true;
}

const CENSUS_BLOCKED: readonly Ref2bReasonCode[] = ['census-blind', 'census-polymorphic'];
const CENSUS_ACTION: readonly Ref2bReasonCode[] = ['census-orphans', 'census-sampled', 'census-unchecked'];
const CENSUS_WAIT: readonly Ref2bReasonCode[] = ['census-missing', 'census-not-read', 'census-stale', 'census-unverified'];

/**
 * The census part of the REF-2b bar, ONE count per seam, the most blocking
 * first, so a seam no scan can clear is never said to be "waiting for the scan".
 *  - `blocked`: cannot be checked yet; needs a code change.
 *  - `needsAction`: the scan looked and an operator can act (clean up orphans,
 *    or raise the row cap).
 *  - `waitingOnScan`: only the nightly scan settles it.
 */
export function censusBuckets(seams: readonly DataHealthSeam[]): { blocked: number; needsAction: number; waitingOnScan: number } {
  const has = (c: DataHealthSeam, codes: readonly Ref2bReasonCode[]): boolean => c.reasons.some((r) => codes.includes(r.code));
  const open = seams.filter((c) => c.state !== 'ready' && c.state !== 'ready-vacuous');
  return {
    blocked: open.filter((c) => has(c, CENSUS_BLOCKED)).length,
    needsAction: open.filter((c) => !has(c, CENSUS_BLOCKED) && has(c, CENSUS_ACTION)).length,
    waitingOnScan: open.filter((c) => !has(c, CENSUS_BLOCKED) && !has(c, CENSUS_ACTION) && has(c, CENSUS_WAIT)).length,
  };
}

/** ADR 1180 P1 — the feature store (`host_ext_kv`) per namespace, measured on
 *  the deep pass only. `unsupported`: this storage cannot measure it (no
 *  `kvNamespaceStats`). `failed`: the measurement threw; the rest of the report
 *  still stands, and the error is in the server log (`store_shape_failed`). */
export type StoreShapeReport =
  | ({ status: 'measured' } & StoreShapeSection)
  | { status: 'unsupported' }
  | { status: 'failed'; message: string };

export interface DataHealthReport {
  generatedAt: string;
  appVersion: string;
  install: InstallProvenance;
  profile: 'production' | 'evaluation';
  conversions: { paused: boolean; jobs: BackfillReport[] };
  checks: DataHealthCheck[];
  summary: Record<DataHealthStatus, number>;
  /** ADR 1201 D2a — the declared recovery tier, its targets, and what the app
   *  could observe. A declaration, never a measurement of backups. */
  recovery: RecoveryReport;
  /** Present on the deep pass only. */
  storeShape?: StoreShapeReport;
  /** ADR 1242 D2 — the last install alert pass, read from its stored state,
   *  never recomputed ("readers see the last pass"). */
  alerts: AlertsReport;
  /** ADR 1217 D6 — whether the shell may show the "needs an operator" banner.
   *  `OPENWOP_DATA_HEALTH_BANNER=off` hides it; the page is unaffected. */
  banner: boolean;
}

export interface AlertsReport {
  /** When the last pass finished; null if none has run. */
  lastPassAt: string | null;
  intervalMinutes: number;
  firing: Array<{ signal: string; alertSeverity: AlertSeverity; checkId: string; code: string; since: string | null }>;
  /** ADR 1242 D2 (P1c) — the serving instance's own instance-scoped state
   *  (scope: instance), from process memory. Another instance may differ. */
  instance: InstanceAlertsReport;
}

export interface RecoveryReport {
  tier: RecoveryTier;
  /** False when OPENWOP_RECOVERY_TIER is unset and the default applies. */
  declared: boolean;
  pitr: boolean;
  pitrDeclared: boolean;
  /** Null for the evaluation tier, which promises nothing. */
  targets: RecoveryTargets | null;
  /** What this process can see. Backups, PITR and a standby are not in it. */
  observed: { database: 'postgres' | 'sqlite'; profile: 'production' | 'evaluation' };
  /** Codes for the tier's stated limits (ADR 1201 D1). */
  limits: readonly string[];
}

export interface DataHealthDeps {
  storage: Storage;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** ADR 1235 A3 — the seams already moved to the engine. Defaults to
   *  `DELETE_ENGINE_SWITCHED_SEAMS`; a test passes its own. */
  deleteEngineSwitched?: readonly string[];
}

const storageKind = (env: NodeJS.ProcessEnv): 'postgres' | 'sqlite' => {
  const dsn = env.OPENWOP_STORAGE_DSN ?? '';
  return dsn.startsWith('postgres://') || dsn.startsWith('postgresql://') ? 'postgres' : 'sqlite';
};
/** The storage kind from the environment (ADR 1242 P1c: the instance tick reads no storage). */
export const storageKindOf = storageKind;

/**
 * ADR 1242 P1c — the isolation posture this process last read for a report, so
 * the instance tick (which reads no storage) can still say `not-observable`
 * once a report has run here. Undefined before the first report.
 */
let lastPosture: DbIsolationPosture | undefined;
export function lastReadIsolationPosture(): DbIsolationPosture | undefined {
  return lastPosture;
}

/** Measure the feature store without letting a failure take the report down. */
export async function readStoreShape(storage: Storage): Promise<StoreShapeReport> {
  if (!storage.kvNamespaceStats) return { status: 'unsupported' };
  try {
    const shape = await measureStoreShape(storage);
    return shape.measured ? { status: 'measured', ...shape } : { status: 'unsupported' };
  } catch (err) {
    log.error('store_shape_failed', { error: err instanceof Error ? err.message : String(err) });
    return { status: 'failed', message: 'The feature store could not be measured. See store_shape_failed in the server log.' };
  }
}

export async function buildDataHealthReport(deps: DataHealthDeps, opts: { deep?: boolean } = {}): Promise<DataHealthReport> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();
  const checks: DataHealthCheck[] = [];
  const kind = storageKind(env);
  const blobBackend = resolveBackendId('blob');
  const durableBlob = blobBackend !== MEMORY_BACKEND;

  // ── database ──
  // RT-10 (grade fix) — `memory://` / `:memory:` is SQLite held in the process:
  // nothing survives a restart. Same code (a configuration state, ADR 1242 D5
  // exempts it), with a `memory` param so the page says so.
  const dsn = env.OPENWOP_STORAGE_DSN ?? '';
  const inMemory = dsn === ':memory:' || dsn.startsWith('memory://');
  checks.push(kind === 'postgres'
    ? { id: 'database', label: 'Database', status: 'ok', code: 'postgres', detail: 'Running on Postgres.' }
    : inMemory
      ? { id: 'database', label: 'Database', status: 'attention', code: 'sqlite', params: { memory: 1 }, detail: 'Running on an in-memory SQLite database: everything is lost when the process stops.', action: 'For production, point OPENWOP_STORAGE_DSN at a Postgres database.' }
      : { id: 'database', label: 'Database', status: 'attention', code: 'sqlite', detail: 'Running on SQLite, the evaluation database.', action: 'For production, point OPENWOP_STORAGE_DSN at a Postgres database.' });

  // ── recovery: NOT observable from inside the app ──
  // ADR 1201 — the check still never turns green; it now carries the tier's
  // targets so the operator knows what the drill must show. ADR 1218 D4 — an
  // operator's report of a backup or a drill moves it to `info` or `attention`,
  // never to `ok`.
  const recovery = resolveRecoveryTier(env);
  const observations = recovery.targets ? await readRecoveryObservations(deps.storage) : { backup: null, drill: null };
  checks.push(backupsCheck(recovery, observations, now));
  // ADR 1242 D4 — only a tier with targets has a drill schedule to check against.
  if (recovery.targets) checks.push(restoreDrillCheck(recovery, observations, now));

  // ── object storage ──
  checks.push(durableBlob
    ? { id: 'object-storage', label: 'Object storage', status: 'ok', code: 'configured', params: { backend: blobBackend }, detail: `Files use the "${blobBackend}" object store.` }
    : { id: 'object-storage', label: 'Object storage', status: 'attention', code: 'none', detail: 'No object store is configured, so files are kept in the database.', action: 'Set OPENWOP_SURFACE_BLOB to s3 or gcs. See deploy/README.md.' });

  // ── vector search + the search embedder (ADR 1225 D5) ──
  checks.push(await vectorSearchCheck(env));
  checks.push(searchEmbedderCheck(env));
  // ── retention classes (ADR 1221 P2b) ──
  checks.push(classRetentionCheck(await readLatestRetentionClassReport(deps.storage).catch(() => null)));

  // ── secret wrapping ──
  const kms = (env.OPENWOP_BYOK_KMS_KEY ?? '').trim();
  checks.push(kms
    ? { id: 'secret-wrapping', label: 'Secret wrapping key', status: 'ok', code: 'kms', detail: 'Stored credentials are wrapped by a managed KMS key.' }
    : { id: 'secret-wrapping', label: 'Secret wrapping key', status: 'attention', code: 'local', detail: 'Stored credentials are wrapped by a local key, not a managed KMS key.', action: 'Set OPENWOP_BYOK_KMS_KEY, and keep a second copy of OPENWOP_BYOK_ENCRYPTION_KEY. Losing it makes every stored credential unreadable.' });

  // ── run retention ──
  // ADR 1172 — the EFFECTIVE value: the env var when the report reads the live
  // environment, else the install-level default resolved at boot.
  const envDays = env.OPENWOP_RUN_RETENTION_DAYS;
  const retentionDays = envDays !== undefined && envDays !== '' ? Number(envDays) : (env === process.env ? defaultRetentionDays() : 0);
  const fromDefault = (envDays === undefined || envDays === '') && retentionDays > 0;
  checks.push(Number.isFinite(retentionDays) && retentionDays > 0
    ? fromDefault
      ? { id: 'run-retention', label: 'Run history retention', status: 'ok', code: 'bounded-default', params: { days: retentionDays }, detail: `Finished runs are removed after ${retentionDays} days (the default for new installs).`, action: 'Set OPENWOP_RUN_RETENTION_DAYS to change it, or to 0 to keep runs forever.' }
      : { id: 'run-retention', label: 'Run history retention', status: 'ok', code: 'bounded', params: { days: retentionDays }, detail: `Finished runs are removed after ${retentionDays} days.` }
    : { id: 'run-retention', label: 'Run history retention', status: 'info', code: 'forever', detail: 'Finished runs are kept forever, so run history grows without limit.', action: 'Set OPENWOP_RUN_RETENTION_DAYS to bound it.' });

  // ── conversions (ADR 1164) ──
  const conversions = await reportBackfills(deps.storage, { withRemaining: opts.deep === true });
  // ADR 1235 E1 — a `not-applicable` job is neither open nor done: it does not
  // apply to this install, and the runner re-asks at every pass.
  const notApplicable = conversions.jobs.filter((j) => j.status === 'not-applicable');
  const open = conversions.jobs.filter((j) => j.status !== 'done' && j.status !== 'not-applicable');
  const failing = open.filter((j) => j.lastError !== null);
  // ADR 1235 E1 (grade) — started under a revision where it applied, not applicable
  // here: nothing advances it, and the removal gate still reads it as open.
  const stalled = open.filter((j) => j.stalledHere !== undefined);
  if (conversions.paused) {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'attention', code: 'paused', detail: 'Data conversions are paused.', action: 'Resume them here, or clear OPENWOP_BACKFILL_PAUSED.' });
  } else if (failing.length > 0) {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'attention', code: 'failing', params: { count: failing.length, ids: failing.map((j) => j.id).join(', ') }, detail: `${failing.length} conversion(s) are failing: ${failing.map((j) => j.id).join(', ')}.`, action: 'Check the server log for backfill_batch_failed. They retry automatically.' });
  } else if (stalled.length > 0) {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'attention', code: 'stalled', params: { count: stalled.length, ids: stalled.map((j) => j.id).join(', ') }, detail: `${stalled.length} conversion(s) started under an earlier setup and do not apply to this install now, so nothing advances them: ${stalled.map((j) => j.id).join(', ')}.`, action: 'They block the next required upgrade stop until they apply again (restore the setting they need, such as object storage) and finish, or a release retires them.' });
  } else if (open.length > 0) {
    const applicable = conversions.jobs.length - notApplicable.length;
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'info', code: 'running', params: { open: open.length, total: applicable }, detail: `${open.length} of ${applicable} conversion(s) are still running in the background.`, action: 'Do not upgrade past a required stop until they finish.' });
  } else {
    const done = conversions.jobs.length - notApplicable.length;
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'ok', code: conversions.jobs.length === 0 ? 'none' : 'done', params: { total: done, notApplicable: notApplicable.length }, detail: conversions.jobs.length === 0 ? 'No conversions are registered.' : notApplicable.length > 0 ? `All ${done} conversion(s) that apply here are complete; ${notApplicable.length} do not apply to this install.` : `All ${done} conversion(s) are complete.` });
  }

  // ── media placement ──
  const target = mediaBytesTarget();
  if (opts.deep) {
    const media = await countInlineMediaBytes();
    if (media.rows === 0 && media.inTable > 0) {
      // ADR 1219 D3 — out of the feature store, still in the database (and its backup).
      checks.push({ id: 'media-bytes', label: 'Media files', status: 'info', code: 'in-table', params: { rows: media.inTable, kb: Math.round(media.inTableBytes / 1024), external: media.external }, detail: `${media.inTable} media file(s) (${Math.round(media.inTableBytes / 1024)} KB) are in the database's media table.`, action: 'Configure object storage to move them out of the database.' });
    } else if (media.rows === 0) {
      checks.push({ id: 'media-bytes', label: 'Media files', status: target === 'blob' ? 'ok' : 'info', code: target === 'blob' ? 'all-external' : 'none-stored', params: { external: media.external }, detail: target === 'blob' ? `All ${media.external} media file(s) are in object storage.` : 'No media files are stored.' });
    } else if (target === 'table') {
      // ADR 1219 P5 — `media-bytes-to-table` is moving the older inline rows.
      checks.push({ id: 'media-bytes', label: 'Media files', status: 'info', code: 'moving-to-table', params: { rows: media.rows, kb: Math.round(media.bytes / 1024) }, detail: `${media.rows} media file(s) (${Math.round(media.bytes / 1024)} KB) are still in the feature store and are being moved to the database's media table.`, action: 'Configure object storage to move them out of the database.' });
    } else if (target === 'blob') {
      checks.push({ id: 'media-bytes', label: 'Media files', status: 'info', code: 'moving', params: { rows: media.rows, kb: Math.round(media.bytes / 1024) }, detail: `${media.rows} media file(s) (${Math.round(media.bytes / 1024)} KB) are still in the database and are being moved to object storage.` });
    } else {
      checks.push({ id: 'media-bytes', label: 'Media files', status: 'attention', code: 'in-database', params: { rows: media.rows, kb: Math.round(media.bytes / 1024) }, detail: `${media.rows} media file(s) (${Math.round(media.bytes / 1024)} KB) are stored in the database.`, action: 'Configure object storage. They move automatically once it is set.' });
    }

    // ── tenant keys (ADR 1165) ──
    const missing = await deps.storage.countRowsMissingTenant();
    // TK-W3-2 — `<table>.unfillable` rows have no tenant and nothing left to read
    // one from (their run, session or relay device is gone). The conversion
    // cannot reach them, so they are not "being tagged"; they are counted apart,
    // and `complete` is said only when both are zero.
    const entries = Object.entries(missing);
    const total = entries.filter(([k]) => !k.endsWith('.unfillable')).reduce((a, [, n]) => a + n, 0);
    const unfillable = entries.filter(([k]) => k.endsWith('.unfillable')).reduce((a, [, n]) => a + n, 0);
    const unfillableTables = entries.filter(([k, n]) => k.endsWith('.unfillable') && n > 0).map(([k]) => k.slice(0, -'.unfillable'.length)).join(', ');
    checks.push(total > 0
      ? { id: 'tenant-keys', label: 'Tenant keys on run data', status: 'info', code: 'filling', params: { total, unfillable }, detail: `${total} older record(s) are still being tagged with their tenant.${unfillable > 0 ? ` ${unfillable} more have no tenant and nothing left to read one from.` : ''}` }
      : unfillable > 0
        ? { id: 'tenant-keys', label: 'Tenant keys on run data', status: 'info', code: 'unfillable', params: { unfillable, tables: unfillableTables }, detail: `Every record the conversion can reach carries its tenant. ${unfillable} record(s) have no tenant and nothing left to read one from, because their run, chat session or relay device is gone (${unfillableTables}). Until they are removed, the tenant column cannot be made required.` }
        : { id: 'tenant-keys', label: 'Tenant keys on run data', status: 'ok', code: 'complete', detail: 'Every run record and audit record carries its tenant.' });

    // ── secrets under a removed key (grade KEY-2): ids and counts, never material ──
    const secretKeys = await secretKeysCensusCheck(deps.storage);
    if (secretKeys !== null) checks.push(secretKeys);
  } else {
    checks.push(target === 'table'
      ? { id: 'media-bytes', label: 'Media files', status: 'info', code: 'target-table', detail: "New media files go to the database's media table.", action: 'Configure object storage to move them out of the database.' }
      : { id: 'media-bytes', label: 'Media files', status: 'info', code: target === 'blob' ? 'target-blob' : 'target-inline', detail: target === 'blob' ? 'New media files go to object storage.' : 'New media files are stored in the database.', ...(target === 'blob' ? {} : { action: 'Configure object storage to move them out.' }) });
  }

  // ── asset owner scope (ADR 1211 D6): the backfill's progress, one host row ──
  checks.push(await assetOwnerScopeCheck());

  // ── namespace growth (ADR 1221 D8 / P6): the last daily snapshot, one kv row ──
  checks.push(await storageGrowthCheck(deps.storage, env, now));

  // ── references (ADR 1181): the last nightly orphan scan, read from one kv row ──
  const orphans = await readLastOrphanReport(deps.storage);
  if (!orphans) {
    checks.push({ id: 'orphans', label: 'Dangling references', status: 'info', code: 'not-run', detail: 'The nightly reference scan has not run on this install yet. It runs once a day with the retention sweep; OPENWOP_ORPHAN_SCAN=false turns it off.' });
  } else {
    const t = orphans.totals;
    const sampled = t.truncated > 0 ? ` ${t.truncated} reference(s) were sampled, not read whole, so their counts are a floor.` : '';
    // Cross-tenant hits and suspect references are shown, never folded into `clean`
    // (grade-data ORS-4/OBS-2): a row pointing at another tenant's record is a
    // tenant-isolation signal, and a suspect reference was not really checked.
    const crossTenantRefs = t.referencesCrossTenant ?? 0;
    // Review (PR #6455): an `unchecked` reference (rows read, no id checkable) is
    // in `resolvable` but was not checked, the same as a suspect one. It is
    // subtracted from `checked`, counted in "could not be checked", and a scan
    // with any is never `ok`. Absent on a report stored before it existed.
    const uncheckedRefs = t.unchecked ?? 0;
    const checkedRefs = Math.max(0, t.resolvable - t.suspect - uncheckedRefs);
    const params = { truncated: t.truncated, orphans: t.orphans, references: t.referencesWithOrphans, checked: checkedRefs, unresolvable: t.unresolvable + t.unsupported, unchecked: uncheckedRefs, crossTenant: t.crossTenant, crossTenantReferences: crossTenantRefs, suspect: t.suspect, at: orphans.generatedAt };
    const extra = `${t.crossTenant > 0 ? ` ${t.crossTenant} referenced row(s) belong to another tenant, across ${crossTenantRefs} reference(s).` : ''}${t.suspect > 0 ? ` ${t.suspect} reference(s) look misdeclared (none of their ids resolved) and were not counted.` : ''}`;
    const unchecked = `${t.unresolvable + t.unsupported + uncheckedRefs} reference(s) could not be checked.`;
    checks.push(t.orphans > 0
      ? { id: 'orphans', label: 'Dangling references', status: 'info', code: 'found', params, detail: `The last scan (${orphans.generatedAt}) found ${t.orphans} row(s) pointing at missing records, across ${t.referencesWithOrphans} reference(s).${extra} ${unchecked}${sampled}`, action: 'Nothing was deleted. Review the orphan_scan_report log line; cleanup is a later phase (ADR 1181).' }
      : t.crossTenant > 0
        ? { id: 'orphans', label: 'Dangling references', status: 'info', code: 'cross-tenant', params, detail: `The last scan (${orphans.generatedAt}) found no rows pointing at missing records, but${extra} ${unchecked}${sampled}`, action: 'Nothing was changed. Review the orphan_scan_report log line: a row pointing at another tenant\'s record is a tenant-isolation question.' }
        : uncheckedRefs > 0
          ? { id: 'orphans', label: 'Dangling references', status: 'info', code: 'unchecked', params, detail: `The last scan (${orphans.generatedAt}) found no rows pointing at missing records in ${checkedRefs} checked reference(s), but ${uncheckedRefs} reference(s) held rows with no id that could be checked.${extra} ${unchecked}${sampled}`, action: 'Nothing was changed. Review the orphan_scan_report log line: an unchecked reference usually means its declared field or value prefix does not match how the rows store the id.' }
          : { id: 'orphans', label: 'Dangling references', status: 'ok', code: 'clean', params, detail: `The last scan (${orphans.generatedAt}) found no rows pointing at missing records in ${checkedRefs} checked reference(s).${extra} ${unchecked}${sampled}` });
  }

  // ── run children (ADR 1222 D2–D4): the nightly run-child gauge, one kv row ──
  checks.push(await runChildIntegrityCheck(deps.storage, kind));
  // ── tenant-index agreement (ADR 1220 D5 / P10): the daily gauge's stored result. ──
  checks.push(await tenantIndexAgreementCheck(deps.storage));
  checks.push(await runCostCheck(deps.storage));
  checks.push(lockFenceCheck());
  checks.push(await subjectRightsCheck(now.getTime()));

  // ── analytics export (ADR 1192): engine, backlog, last export ──
  checks.push(await analyticsExportCheck(deps.storage, env, now));

  // ── deletes (ADR 1188): the catalog delete engine in COMPARE mode, one kv row ──
  // Info-level only: compare mode deletes nothing, so a diff is evidence for the
  // REF-2b switch-over, not an alarm.
  const del = await readDeleteEngineSummary(deps.storage);
  // ADR 1188 P2 / REF-2b (correction 2026-12-03) — the switch-over bar is
  // evidence, not a calendar: per seam collection, the reference scan's census
  // is whole, clean and fresh, and no compare since has differed or stayed
  // incomplete. `orphans` is the report read above. The third part of the bar
  // (the CI edge-coverage test) is carried by the build as REF2B_EDGE_COVERED.
  const readiness = ref2bReadiness(buildDataCatalog().entries, orphans, del, now.getTime(), deleteEngineCompareEnabled(env));
  const seams: DataHealthSeam[] = readiness.collections.map((c) => ({
    collection: c.collection, state: ref2bState(c),
    reasons: c.reasons.map((r) => ({ code: r.code, kind: REF2B_REASON_KIND[r.code], references: r.references })),
  }));
  const notReady = seams.filter((c) => c.state !== 'ready' && c.state !== 'ready-vacuous');
  const having = (test: (code: Ref2bReasonCode) => boolean): number => notReady.filter((c) => c.reasons.some((r) => test(r.code))).length;
  const { blocked, needsAction, waitingOnScan } = censusBuckets(notReady);
  // The other parts of the bar; a seam can be in several of these.
  const waitingOnCompare = having((code) => code === 'live-diff' || code === 'live-incomplete');
  const waitingOnCoverage = having((code) => code === 'edge-uncovered');
  const needsDecision = having((code) => code === 'behaviour-change');
  // Compare mode off: no delete is observed, so no path can be ready.
  const compareEnabled = having((code) => code === 'live-unobserved') === 0;
  const readyParams = {
    seams: readiness.collections.length, ready: readiness.ready.length, vacuous: readiness.vacuous.length, blocked, needsAction, waitingOnScan, waitingOnCompare, waitingOnCoverage, needsDecision, compareEnabled,
    censusMaxAgeHours: readiness.censusMaxAgeHours,
  };
  // The doctor script prints `detail`, so the per-path result is said here too.
  const notReadyTail = notReady.length > 0
    ? ` Not ready: ${notReady.map((c) => `${c.collection} (${c.state}: ${c.reasons.map((r) => r.code).join(', ')})`).join('; ')}.`
    : '';
  const readyTail = ` Ready to move to the catalog delete engine: ${readiness.ready.length} of ${readiness.collections.length} delete path(s).`
    // ADR 1235 A1 — ready on CI evidence alone; the switch needs the operator's list.
    + `${readiness.vacuous.length > 0 ? ` ${readiness.vacuous.length} more pass(es) every check, but no row on this install references it yet, so it is ready on the delete tests that ship with this build alone; moving it needs it listed in OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS.` : ''}`
    + `${!compareEnabled ? ' Delete comparing is off (OPENWOP_DELETE_ENGINE_COMPARE=false), so no delete path can be ready.' : ''}`
    + `${blocked > 0 ? ` ${blocked} cannot be checked yet and need(s) a code change.` : ''}`
    + `${needsAction > 0 ? ` ${needsAction} need(s) action: remove the rows the reference scan found pointing at missing records, or raise OPENWOP_ORPHAN_SCAN_ROWS_PER_REF so the scan reads every row.` : ''}`
    + `${waitingOnScan > 0 ? ` ${waitingOnScan} wait for the nightly reference scan to read every reference in full within the last ${readiness.censusMaxAgeHours} hours.` : ''}`
    + `${waitingOnCompare > 0 ? ` ${waitingOnCompare} had a compared delete that left rows or could not be fully checked since that scan.` : ''}`
    + `${waitingOnCoverage > 0 ? ` ${waitingOnCoverage} have a reference the automated delete test does not show handled in this version.` : ''}`
    + `${needsDecision > 0 ? ` ${needsDecision} would delete differently under the catalog engine and need(s) a decision first.` : ''}`
    + notReadyTail;
  if (!del) {
    checks.push({ id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'not-run', params: readyParams, seams, detail: `No delete has been compared against the data catalog on this install yet. Each delete is compared after it finishes; OPENWOP_DELETE_ENGINE_COMPARE=false turns it off.${readyTail}` });
  } else {
    const days = daysSinceLastDiff(del, now.getTime());
    const references = Object.keys(del.byReference).length;
    // Review HIGH-1: how many compares actually finished. An incomplete compare
    // (a reference not reached, suspect, or cut short) is never evidence of a
    // clean cascade, and `cleanDays` (the FIRST REF-2b bar, display only since
    // 2026-12-03) stays 0 until REF2B_MIN_COMPLETE_COMPARES complete compares
    // land in its window.
    const cleanDays = daysWithoutDiff(del, now.getTime());
    const params = {
      compares: del.compares, withDiff: del.withDiff, references, days, since: del.since, skipped: del.skipped,
      complete: del.complete, incomplete: del.incomplete, completeInWindow: del.completeInWindow, cleanDays,
      minComplete: REF2B_MIN_COMPLETE_COMPARES, ...(del.lastIncompleteAt ? { lastIncompleteAt: del.lastIncompleteAt } : {}),
      unverified: del.withUnverified, ...(del.lastUnverifiedAt ? { lastUnverifiedAt: del.lastUnverifiedAt } : {}),
      ...readyParams,
    };
    // ADR 1188 grade fix — a reference the nightly orphan scan has not marked
    // verified keeps its compare incomplete; say why, only when it happened.
    const unverifiedTail = del.withUnverified > 0
      ? ` ${del.withUnverified} compare(s) had references not yet marked verified; they stay incomplete until the nightly orphan scan has marked those references verified.`
      : '';
    const finished = ` ${del.complete} of them fully checked, ${del.incomplete} incomplete (a reference not reached, suspect or cut short), which never count as clean.${unverifiedTail}${readyTail}`;
    // DEL-11 — `clean` only when a compare actually finished a full check, and
    // none was incomplete since (the TDW-3 rule): zero diffs over compares that
    // never fully checked is `unverified`, never `clean`.
    const fullyChecked = del.complete > 0 && del.completeInWindow > 0;
    checks.push(del.withDiff > 0
      ? { id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'diff', params, seams, detail: `${del.withDiff} of ${del.compares} compared delete(s) since ${del.since} left rows the data catalog says should have been deleted, cleared or refused, across ${references} reference(s). Last difference ${days} day(s) ago.${finished}`, action: 'Nothing was deleted. Read the delete_engine_compare log lines (ADR 1188).' }
      : fullyChecked
        ? { id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'clean', params, seams, detail: `${del.compares} compared delete(s) since ${del.since} left nothing the data catalog's declared cascades forbid.${finished}` }
        : { id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'unverified', params, seams, detail: `${del.compares} compared delete(s) since ${del.since} found no difference, but none was fully checked since the last incomplete one, so they do not count as clean.${finished}` });
  }

  // ADR 1235 A3 (EVB-6) — a seam already moved to the engine that no longer
  // meets the bar is the post-switch mismatch signal: warn, name the flag to
  // turn off, never revert by itself. No seam is moved yet (P2), so this is
  // empty until the switch PR fills DELETE_ENGINE_SWITCHED_SEAMS.
  const regressions = ref2bOwnedRegressions(readiness, deps.deleteEngineSwitched ?? DELETE_ENGINE_SWITCHED_SEAMS, env);
  if (regressions.length > 0) {
    // Emitted when Data Health is built (the page, the doctor). The P2 switch PR
    // also emits it from the nightly pass, so an alert does not wait for a reader.
    logOwnedRegressions(regressions);
    const regressedSet = new Set(regressions.map((r) => r.collection));
    for (const seam of seams) if (regressedSet.has(seam.collection)) seam.regressed = true;
    const i = checks.findIndex((c) => c.id === 'delete-engine');
    const prior = checks[i];
    if (prior) {
      // ADR 1242 D9 item 1 — `id` is restated so the typed union accepts the new
      // code; `prior` is the delete-engine check (found by that id above), so the
      // value is unchanged.
      checks[i] = {
        ...prior, id: 'delete-engine', status: 'attention', code: 'owned-regressed', params: { ...(prior.params ?? {}), regressed: regressions.length },
        detail: `${regressions.length} delete path(s) already moved to the catalog delete engine no longer meet the evidence bar: ${regressions.map((r) => `${r.collection} (${r.reasons.map((x) => x.code).join(', ')})`).join('; ')}. ${prior.detail}`,
        action: 'Remove those paths from OPENWOP_DELETE_ENGINE_OWNS (scripts/update-env.sh), which restores their own delete, then read the delete_engine_owned_regressed log line.',
      };
    }
  }

  // ── tenant context on transactions (ADR 1189, ISO-5) ──
  checks.push(tenantContextCheck(kind, env));
  // ── collection schemas (ADR 1182 P5, plan DOC-7): writes and reads that did not match. ──
  checks.push(collectionSchemaCheck(hostExtSchemaSnapshot()));
  // ── value-size cap (ADR 1220 D2 / P1): over-cap writes on this process. ──
  checks.push(valueCapCheck(hostExtValueCapSnapshot()));
  // ── undeclared collections (ADR 1217 D3, WL-11): an operator's own store, reported ──
  checks.push(undeclaredCollectionsCheck(buildDataCatalog().entries));

  // ── database isolation posture (ADR 1185 ISO-12, observe half): catalog only ──
  // One catalog read serves both checks below.
  const posture: DbIsolationPosture = deps.storage.dbIsolationPosture ? await deps.storage.dbIsolationPosture() : { backend: 'sqlite' };
  lastPosture = posture;
  checks.push(await dbIsolationPostureCheck({ dbIsolationPosture: async () => posture }));

  // ── tenant isolation shadow (ADR 1185 ISO-6): log-only, changes no result ──
  checks.push(rlsShadowCheck(kind, { posture, env }));

  // ── tenant isolation enforcement (ADR 1185 correction 2026-12-03): the entry bar, per table ──
  let census: PersistedCensus | null = null;
  let rlsState: RlsEnforceState | null = null;
  try {
    census = kind === 'postgres' ? parsePersistedCensus(await deps.storage.getAppMeta(RLS_CENSUS_META_KEY)) : null;
    rlsState = kind === 'postgres' ? parseRlsEnforceState(await deps.storage.getAppMeta(RLS_STATE_META_KEY)) : null;
  } catch {
    census = null;
  }
  checks.push(rlsEnforceCheck(kind, { posture, env, census, state: rlsState, now: new Date() }));

  // ── tenant teardown (ADR 1191): the catalog walk in COMPARE mode, one kv row ──
  // Info-level: the hand-sequenced teardown stays authoritative, so a leftover is
  // evidence for the REF-5b switch, read from the teardown_compare log lines.
  const td = await readTeardownSummary(deps.storage);
  if (!td) {
    checks.push({ id: 'teardown-walk', label: 'Tenant teardown', status: 'info', code: 'not-run', detail: 'No tenant teardown has been compared against the data catalog on this install yet. Each account delete and anonymous-tenant teardown is compared after it finishes; OPENWOP_TEARDOWN_COMPARE=false turns it off.' });
  } else {
    const stores = Object.keys(td.byStore).length;
    const undeclared = Object.keys(td.undeclared).length;
    // TDW-4 — stores a compare could not read (external, or a probe that threw).
    const unprobed = Object.keys(td.unprobed).length;
    const params = {
      compares: td.compares, withLeftover: td.withLeftover, stores, undeclared, unprobed, since: td.since, skipped: td.skipped,
      complete: td.complete, incomplete: td.incomplete, completeInWindow: td.completeInWindow,
      cleanDays: teardownDaysWithoutLeftover(td, now.getTime()), minComplete: REF5B_MIN_COMPLETE_COMPARES,
      ...(td.lastLeftoverAt ? { lastLeftoverAt: td.lastLeftoverAt } : {}),
      ...(undeclared > 0 ? { undeclaredStores: Object.keys(td.undeclared).sort().slice(0, 20).join(', ') } : {}),
      ...(unprobed > 0 ? { unprobedStores: Object.keys(td.unprobed).sort().slice(0, 20).join(', ') } : {}),
    };
    const tail = ` ${td.complete} fully checked, ${td.incomplete} incomplete. ${undeclared} store(s) the teardown touches are not declared in the data catalog.${unprobed > 0 ? ` ${unprobed} store(s) the walk cannot read.` : ''}`;
    // TDW-3 (grade fix) — `clean` only when a compare actually finished; no
    // leftover from compares that never fully checked is `unverified`.
    const verdict = teardownCompareVerdict(td);
    checks.push(verdict === 'leftover'
      ? { id: 'teardown-walk', label: 'Tenant teardown', status: 'info', code: 'leftover', params, detail: `${td.withLeftover} of ${td.compares} compared teardown(s) since ${td.since} left rows in ${stores} declared store(s).${tail}`, action: 'Nothing was deleted by the compare. Read the teardown_compare log lines (ADR 1191).' }
      : verdict === 'clean'
        ? { id: 'teardown-walk', label: 'Tenant teardown', status: 'info', code: 'clean', params, detail: `${td.compares} compared teardown(s) since ${td.since} left no rows in any declared store.${tail}` }
        : { id: 'teardown-walk', label: 'Tenant teardown', status: 'info', code: 'unverified', params, detail: `${td.compares} compared teardown(s) since ${td.since} found no leftover rows, but no compare has finished a full check since the last incomplete one, so finding no leftovers is not proof yet.${tail}` });
  }
  // Progress records: a teardown that crashed (or threw) left one behind.
  // Review M2: a read that fails is `unknown`, never `ok`; a list cut at its
  // bound says so. Review H2: records older than a week are `info`, and the
  // action names what an operator can actually do per lane.
  let progress: Awaited<ReturnType<typeof listTeardownProgress>> | null = null;
  try { progress = await listTeardownProgress(deps.storage, 100, now.getTime()); } catch (err) {
    log.warn('teardown_progress_read_failed', { error: err instanceof Error ? err.message : String(err) });
  }
  if (!progress) {
    checks.push({ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'unknown', code: 'unreadable', detail: 'The teardown progress records could not be read.', action: 'Check the server log for teardown_progress_read_failed, then reload this page.' });
  } else {
    const pc = summarizeTeardownProgress(progress.rows, now.getTime());
    const truncated = progress.truncated ? 1 : 0;
    const more = truncated ? ' More records exist than were read; these counts are a floor.' : '';
    const unfinished = pc.stalled + pc.failed;
    if (unfinished > 0) {
      // DH3-1 / DH3-9 (grade fixes) — per lane, from the same records. Only an
      // ACCOUNT record is something an operator can act on (the anon lane is
      // retried by the next retention sweep), and only a FAILED one was answered
      // with an error: a stalled one (its instance crashed mid-step) may never
      // have answered the request at all.
      const t = now.getTime();
      let accountFailed = 0; let accountStalled = 0; let recentAccount = 0; let recentAnon = 0;
      for (const r of progress.rows) {
        const updated = Date.parse(r.updatedAt);
        const state = r.status === 'failed' ? 'failed' : t - updated >= TEARDOWN_STALL_MS ? 'stalled' : 'running';
        if (state === 'running') continue;
        const recent = t - updated < TEARDOWN_PROGRESS_OLD_MS;
        if (r.lane === 'account') {
          if (state === 'failed') accountFailed += 1; else accountStalled += 1;
          if (recent) recentAccount += 1;
        } else if (recent) {
          recentAnon += 1;
        }
      }
      const params = {
        stalled: pc.stalled, failed: pc.failed, running: pc.running, anon: pc.anon, account: pc.account, old: pc.old, truncated,
        accountFailed, accountStalled, recentAccount, recentAnon, failedPermanent: pc.failedPermanent, maxAttempts: TEARDOWN_MAX_ATTEMPTS,
        ...(pc.accountSteps.length > 0 ? { accountSteps: pc.accountSteps.join(', ') } : {}),
      };
      const actions: string[] = [];
      // TDW-1 — a failed-permanent anon record is NOT retried; never promise it.
      const anonRetried = Math.max(0, pc.anon - pc.failedPermanent);
      if (anonRetried > 0) actions.push(`${anonRetried} anonymous-tenant teardown(s) are retried automatically by the next retention sweep.`);
      if (pc.failedPermanent > 0) actions.push('Search the server log for "anon tenant teardown retry failed" to see why each attempt failed.');
      if (accountFailed > 0) actions.push(`${accountFailed} account deletion(s) failed, so their data may be partly deleted. Each person was shown an error and can delete the account again from their settings; every step is safe to repeat.`);
      if (accountStalled > 0) actions.push(`${accountStalled} account deletion(s) stopped without finishing, so their data may be partly deleted. Those requests may have ended without an answer; each person can delete the account again from their settings, and every step is safe to repeat.`);
      if (pc.account > 0 && pc.accountSteps.length > 0) actions.push(`Last finished steps: ${pc.accountSteps.join(', ')}.`);
      // DH3-10 — the crash window explains "stalled"; it is part of the finding, not an action.
      const crash = pc.stalled > 0 ? ' A teardown reads as stalled when its instance crashed mid-step: no progress for 15 minutes.' : '';
      const counts = `(${pc.stalled} stalled, ${pc.failed} failed)`;
      // TDW-1 (grade fix) — anon teardowns out of retries need an operator.
      const permanent = pc.failedPermanent > 0 ? ` ${pc.failedPermanent} anonymous teardown(s) failed ${TEARDOWN_MAX_ATTEMPTS} times and are no longer retried; an operator needs to look.` : '';
      if (recentAccount > 0) {
        checks.push({ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'attention', code: 'stalled', params, detail: `${unfinished} tenant teardown(s) did not finish ${counts}; their data may be partly deleted.${permanent}${crash}${more}`, action: actions.join(' ') });
      } else if (pc.failedPermanent > 0) {
        checks.push({ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'attention', code: 'failed-permanent', params, detail: `${unfinished} tenant teardown(s) did not finish ${counts}; their data may be partly deleted.${permanent}${crash}${more}`, action: actions.join(' ') });
      } else if (recentAnon > 0) {
        // DH3-1 — only anonymous tenants, which the next sweep retries: info, not attention.
        checks.push({ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'info', code: 'retrying', params, detail: `${unfinished} tenant teardown(s) did not finish ${counts}; every recent one is an anonymous tenant, which the next retention sweep retries.${crash}${more}` });
      } else {
        checks.push({ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'info', code: 'stalled-old', params, detail: `${unfinished} tenant teardown(s) did not finish ${counts}, none updated in the last 7 days.${crash}${more}`, action: actions.join(' ') });
      }
    } else {
      checks.push({ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'ok', code: pc.running > 0 ? 'running' : 'none', params: { running: pc.running, truncated }, detail: `${pc.running > 0 ? `${pc.running} tenant teardown(s) are running.` : 'No tenant teardown is unfinished.'}${more}` });
    }
  }

  // ── org delete (ADR 1191, REF-4 step 1): generated subscribers vs hand-registered ──
  try {
    const od = compareOrgDeletedSubscribers(buildDataCatalog().entries, { ownCascade: ORG_DELETE_OWN_CASCADE, hooks: listOrgDeletedHooks() });
    const params = {
      generated: od.generated.length, covered: od.covered.length, missing: od.missing.length, undeclared: od.undeclared.length,
      unmapped: od.unmapped.length, refuseGuarded: od.refuseGuarded, coveredByKey: od.coveredByKey.length,
      ...(od.missing.length > 0 ? { missingStores: od.missing.map((m) => m.source).join(', ') } : {}),
      ...(od.undeclared.length > 0 ? { undeclaredStores: od.undeclared.map((u) => u.collection).join(', ') } : {}),
    };
    checks.push(od.diffs > 0
      ? { id: 'org-subscribers', label: 'Org delete cascades', status: 'info', code: 'diff', params, detail: `The data catalog implies ${od.generated.length} org-delete subscriber(s); ${od.missing.length} have no hand-registered handler, ${od.undeclared.length} handled store(s) declare no org cascade, ${od.unmapped.length} hook(s) name no store.`, action: 'This comparison deletes nothing. Declare the missing references or hooks (ADR 1191 REF-4).' }
      : { id: 'org-subscribers', label: 'Org delete cascades', status: 'info', code: 'clean', params, detail: `All ${od.generated.length} org-delete subscriber(s) the data catalog implies have a handler, and every handler matches a declaration${od.coveredByKey.length > 0 ? ` or is keyed by org (${od.coveredByKey.length} store(s))` : ''}.` });
  } catch (err) {
    log.warn('org_subscriber_compare_failed', { error: err instanceof Error ? err.message : String(err) });
    // DH3-2 (grade fix) — a failed compare is `unknown`, never a check that
    // silently disappears (the page then showed one check fewer and looked clean).
    checks.push({ id: 'org-subscribers', label: 'Org delete cascades', status: 'unknown', code: 'unreadable', detail: 'The org-delete handlers could not be compared with the data catalog.', action: 'Check the server log for org_subscriber_compare_failed, then reload this page.' });
  }

  const profile: DataHealthReport['profile'] = kind === 'postgres' && durableBlob && kms ? 'production' : 'evaluation';

  // ── alerting (ADR 1242 D7): what delivery is declared, and whether the passes run ──
  let alertState: InstallAlertState;
  try {
    alertState = parseInstallState(await deps.storage.kvGet(ALERT_INSTALL_STATE_KEY)).state;
  } catch {
    alertState = parseInstallState(null).state;
  }
  let intervalMs = DEFAULT_INTERVAL_MIN * 60_000;
  try { intervalMs = alertIntervalMs(env); } catch { /* the boot check refuses a bad interval */ }
  checks.push(alertingCheck(env, alertState, now, intervalMs, await readAlertTestObservation(deps.storage)));
  // ── recovery tier (ADR 1201 D2a): declared vs observed vs targets. Never `ok`. ──
  checks.push(recoveryTierCheck(recovery, { kind, profile, durableBlob, kms: kms !== '' }));

  const summary: Record<DataHealthStatus, number> = { ok: 0, attention: 0, unknown: 0, info: 0 };
  for (const c of checks) summary[c.status] += 1;

  return {
    generatedAt: now.toISOString(),
    appVersion: APP_VERSION,
    banner: (env.OPENWOP_DATA_HEALTH_BANNER ?? '').trim().toLowerCase() !== 'off',
    install: await readInstallProvenance(deps.storage),
    profile,
    conversions,
    checks,
    summary,
    recovery: {
      tier: recovery.tier, declared: recovery.declared, pitr: recovery.pitr, pitrDeclared: recovery.pitrDeclared,
      targets: recovery.targets, observed: { database: kind, profile }, limits: recovery.limits,
    },
    alerts: {
      lastPassAt: alertState.passAt === null ? null : new Date(alertState.passAt).toISOString(),
      intervalMinutes: intervalMs / 60_000,
      firing: firingEdges(alertState.edges).map(({ cond, firedAt }) => ({
        signal: cond.signal, alertSeverity: cond.severity, checkId: cond.checkId, code: cond.code,
        since: firedAt === undefined ? null : new Date(firedAt).toISOString(),
      })),
      instance: instanceAlertsReport(),
    },
    ...(opts.deep ? { storeShape: await readStoreShape(deps.storage) } : {}),
  };
}

/** How many over-budget namespaces the `storage-growth` check names. */
export const STORAGE_GROWTH_TOP = 5;
/** A latest snapshot older than this many days means the daily pass is not running. */
const STORAGE_GROWTH_STALE_DAYS = 2;

/**
 * ADR 1221 D8 / P6 — rows and bytes per namespace against the class budgets,
 * from the last daily snapshot (`storageGrowthGauge.ts`). Never throws. While
 * the budgets are provisional an over-budget namespace is `info`, not
 * `attention`. A day that could not be measured is `unmeasured`, never a pass.
 */
export async function storageGrowthCheck(storage: Storage, env: NodeJS.ProcessEnv, now: Date): Promise<DataHealthCheck> {
  const label = 'Feature store growth';
  if (storageGrowthGaugeOff(env)) {
    return { id: 'storage-growth', label, status: 'info', code: 'off', detail: 'The daily namespace measurement is switched off (OPENWOP_STORAGE_GROWTH_GAUGE=false).', action: 'Unset OPENWOP_STORAGE_GROWTH_GAUGE to measure rows and bytes per namespace once a day.' };
  }
  let snap;
  try {
    snap = await readLatestNamespaceSnapshot(storage);
  } catch (err) {
    log.error('storage_growth_check_failed', { error: err instanceof Error ? err.message : String(err) });
    return { id: 'storage-growth', label, status: 'unknown', code: 'unmeasured', params: { reason: 'unreadable' }, detail: 'The last namespace measurement could not be read.', action: 'Read storage_growth_check_failed in the server log.' };
  }
  if (!snap) {
    return { id: 'storage-growth', label, status: 'info', code: 'unmeasured', params: { reason: 'not-run' }, detail: 'Rows and bytes per namespace have not been measured on this install yet. The retention loop measures them once a day.' };
  }
  const ageDays = Math.floor((now.getTime() - Date.parse(`${snap.day}T00:00:00Z`)) / 86_400_000);
  if (ageDays > STORAGE_GROWTH_STALE_DAYS) {
    return { id: 'storage-growth', label, status: 'unknown', code: 'unmeasured', params: { reason: 'stale', day: snap.day, days: ageDays }, detail: `The last namespace measurement is from ${snap.day}, ${ageDays} day(s) ago.`, action: 'Check that the retention loop is running (namespace_growth_gauge in the server log).' };
  }
  if (snap.status === 'unmeasured') {
    return snap.reason === 'unsupported'
      ? { id: 'storage-growth', label, status: 'info', code: 'unmeasured', params: { reason: 'unsupported', day: snap.day }, detail: 'This database cannot measure rows and bytes per namespace.' }
      : { id: 'storage-growth', label, status: 'unknown', code: 'unmeasured', params: { reason: snap.reason, day: snap.day }, detail: `The namespace measurement on ${snap.day} did not finish (${snap.reason}), so that day has no counts.`, action: 'Read namespace_growth_unmeasured in the server log. The next day measures again.' };
  }
  const rows = snap.groups.reduce((n, g) => n + g.rows, 0);
  const bytes = snap.groups.reduce((n, g) => n + g.bytes, 0);
  const params = { day: snap.day, namespaces: snap.groups.length, rows, bytes, provisional: snap.provisional };
  if (snap.overBudget.length > 0) {
    const top = snap.overBudget.slice(0, STORAGE_GROWTH_TOP);
    return {
      id: 'storage-growth', label,
      // Provisional budgets are a signal, not a finding (ADR 1221 D8).
      status: snap.provisional || BUDGETS_PROVISIONAL ? 'info' : 'attention',
      code: 'over-budget', params: { ...params, over: snap.overBudget.length }, overBudget: top,
      detail: `${snap.overBudget.length} namespace(s) are over their retention class's budget on ${snap.day}: ${top.map((o) => o.namespace).join(', ')}. The budgets are provisional.`,
      action: 'Nothing was deleted. Read the namespace_over_budget log lines (ADR 1221).',
    };
  }
  return { id: 'storage-growth', label, status: 'ok', code: 'within-budget', params, detail: `Every measured namespace was within its retention class's budget on ${snap.day} (${snap.groups.length} group(s), ${rows} row(s)).` };
}

/**
 * ADR 1192 — the analytics tier: is the exporter on, is anything recorded, is
 * the store durable, is the embedded engine installed, how big and how old is
 * the outbox backlog, how many rows were dead-lettered, when did it last
 * export. Never throws: a failed read is `unknown`, not a broken report.
 *
 * Order matters (review L3): the cheap env and database reads come first, so
 * an install that records no analytics events never loads the native engine
 * just to render this page.
 */
/**
 * grade KEY-2 — stored secrets counted by the key id that sealed them
 * (`countRowsByKeyId`), against the keys this process has. A row under an id the
 * keyring lacks cannot be decrypted; it used to show only as a boot-time log line.
 * A legacy v1 row names no key, so the census trial-opens it against the keyring:
 * one no configured key opens arrives as `legacy-v1-unopened` and counts as
 * missing under the id `legacy-v1`; one that opens arrives as `legacy-v1` and is
 * present. Zero rows is `info`/`none`, never an `ok` "All 0" (grade KEY-W4-1). Pure.
 */
export function secretKeysCheck(counts: Readonly<Record<string, number>>, configured: readonly string[]): DataHealthCheck {
  const have = new Set(configured);
  let missingRows = 0; const missingKeys: string[] = []; let total = 0;
  for (const [kid, n] of Object.entries(counts)) {
    total += n;
    if (kid === 'unreadable' || kid === 'legacy-v1') continue;
    if (kid === LEGACY_V1_UNOPENED) { missingRows += n; missingKeys.push('legacy-v1'); continue; }
    if (!have.has(kid)) { missingRows += n; missingKeys.push(kid); }
  }
  const unreadable = counts.unreadable ?? 0;
  const label = 'Encryption keys for stored secrets';
  if (missingRows > 0) {
    // Review LOW — unreadable rows are reported here too, not hidden behind the missing key.
    return { id: 'secret-keys', label, status: 'attention', code: 'missing-key', params: { rows: missingRows, keys: missingKeys.length, ids: missingKeys.sort().join(', '), unreadable },
      detail: `${missingRows} stored secret(s) are sealed under ${missingKeys.length} key(s) this server no longer has (${missingKeys.join(', ')}), so they cannot be decrypted.${unreadable > 0 ? ` ${unreadable} more row(s) are not a readable sealed record.` : ''}`,
      action: 'Put the old key back in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS so the re-wrap job can move them, or re-enter those secrets.' };
  }
  if (unreadable > 0) {
    return { id: 'secret-keys', label, status: 'attention', code: 'unreadable', params: { rows: unreadable },
      detail: `${unreadable} stored secret row(s) are not a readable sealed record.`, action: 'Re-enter or delete those secrets.' };
  }
  if (total === 0) {
    return { id: 'secret-keys', label, status: 'info', code: 'none', params: { rows: 0 }, detail: 'No secrets are stored on this server yet, so there is nothing to check.' };
  }
  return { id: 'secret-keys', label, status: 'ok', code: 'complete', params: { rows: total }, detail: `All ${total} stored secret(s) are sealed under a key this server has.` };
}

/**
 * ADR 1222 D2–D4 — the run-child orphan gauge, and how the cascade is enforced.
 * Info until cleanup exists (P7): an orphan here is old debt the operator has
 * not yet been offered a way to remove, not an alarm. `ok` only when every
 * table has been read whole with no orphan (`runChildTableComplete`).
 * `enforcement` is `keys` when Postgres carries at least one run-child foreign
 * key (NOT VALID), else `application` (SQLite always: ADR 1222 D4).
 */
/** ADR 1220 D5 / P10 — days in the current run of clean agreement passes. */
const AGREEMENT_GATE_DAYS = 30;

/**
 * ADR 1220 D5 / P10 — the `tenant-index-agreement` check: the daily gauge's
 * stored counts. Info, not attention: the counts name no entry to act on. Since
 * ADR 1220 P9 no list reads a marker's projection (D3's projected read replaced
 * `listForTenantProjected`), so a stale or misfiled marker no longer shows in a
 * list; the hourly reconcile (which only adds missing markers) still does not
 * remove it, and thirty clean days is the evidence the Wave 4 marker removal
 * waits for. Counts only, never a tenant id.
 */
export async function tenantIndexAgreementCheck(storage: Pick<Storage, 'kvGet'>): Promise<DataHealthCheck> {
  const label = 'Tenant index agreement';
  const s = await readTenantIndexAgreement(storage);
  if (!s) {
    return { id: 'tenant-index-agreement', label, status: 'info', code: 'not-run', detail: 'The nightly tenant-index check has not run on this install yet.' };
  }
  if (!s.supported) {
    return { id: 'tenant-index-agreement', label, status: 'info', code: 'unsupported', params: { at: s.at }, detail: 'This storage cannot count rows per tenant, so the tenant index cannot be compared with them.' };
  }
  const params = {
    at: s.at, collections: s.collections, tenantsDiffering: s.tenantsDiffering, missingMarkers: s.missingMarkers,
    extraMarkers: s.extraMarkers, strayMarkers: s.strayMarkers, unstampedRows: s.unstampedRows,
    truncatedCollections: s.truncatedCollections, failedCollections: s.failedCollections,
    zeroSince: s.zeroSince ?? '', gateDays: AGREEMENT_GATE_DAYS,
    cleanDays: s.zeroSince ? Math.max(0, Math.floor((Date.parse(s.at) - Date.parse(s.zeroSince)) / 86_400_000)) : 0,
  };
  if (!tenantIndexAgrees(s)) {
    return {
      id: 'tenant-index-agreement', label, status: 'info', code: 'differ', params,
      detail: `The last check (${s.at}) over ${s.collections} indexed collection(s): ${s.tenantsDiffering} tenant(s) whose index entries and rows differ (${s.missingMarkers} entries missing, ${s.extraMarkers} extra), ${s.strayMarkers} entries of tenants with no rows, ${s.truncatedCollections} collection(s) not read whole, ${s.failedCollections} that failed. A list read from stored projections can show a stale or misfiled entry (the hourly reconcile adds missing entries but does not remove these); the index cannot be retired until this reads zero for ${AGREEMENT_GATE_DAYS} days.`,
    };
  }
  return {
    id: 'tenant-index-agreement', label, status: 'ok', code: 'agree', params,
    detail: `Every tenant's index entries match its rows in ${s.collections} indexed collection(s) (last check ${s.at}), every check since ${s.zeroSince}: ${params.cleanDays} of the ${AGREEMENT_GATE_DAYS} days the index's retirement waits for.`,
  };
}

export async function runChildIntegrityCheck(storage: Pick<Storage, 'kvGet'>, kind: 'postgres' | 'sqlite'): Promise<DataHealthCheck> {
  const fk = kind === 'postgres' ? lastRunChildFkReconcile() : null;
  const keyedTables = fk?.applicable ? fk.tables.filter((t) => t.present).length : 0;
  const enforcement = keyedTables > 0 ? 'keys' : 'application';
  const enforced = enforcement === 'keys'
    ? ` ${keyedTables} table(s) carry a database foreign key to runs (NOT VALID: new rows are checked, existing rows are not validated yet).`
    : ' The cascade is enforced by the application, not by database foreign keys.';
  const label = 'Run history integrity';
  const state = await readRunChildGaugeState(storage);
  if (!state) {
    return { id: 'run-child-integrity', label, status: 'info', code: 'not-run', params: { enforcement, keyedTables }, detail: `The nightly run-child check has not run on this install yet. It runs once a day with the retention sweep.${enforced}` };
  }
  const tables = RUN_CHILD_TABLES.map((t) => state.tables[t]);
  const orphanRuns = tables.reduce((a, t) => a + runChildTableOrphans(t), 0);
  const orphanTables = tables.filter((t) => runChildTableOrphans(t) > 0).length;
  const completeTables = tables.filter(runChildTableComplete).length;
  const params = { enforcement, keyedTables, orphanRuns, orphanTables, completeTables, tables: RUN_CHILD_TABLES.length, at: state.at };
  if (orphanRuns > 0) {
    return { id: 'run-child-integrity', label, status: 'info', code: 'orphans', params, detail: `The last check (${state.at}) found ${orphanRuns} deleted run(s) whose rows remain in ${orphanTables} table(s).${enforced}`, action: 'Nothing was deleted. Cleanup is a later phase (ADR 1222 P7).' };
  }
  if (completeTables < RUN_CHILD_TABLES.length) {
    return { id: 'run-child-integrity', label, status: 'info', code: 'scanning', params, detail: `No leftover rows found so far (last check ${state.at}). ${completeTables} of ${RUN_CHILD_TABLES.length} tables have been read whole; the rest are read a little each night.${enforced}` };
  }
  return { id: 'run-child-integrity', label, status: 'ok', code: 'clean', params, detail: `Every run-child table was read whole with no leftover rows (last check ${state.at}).${enforced}` };
}

/** ADR 1223 D4 (P5) — writes the tenant-operation lock fence refused in THIS
 *  process since it started. A refusal is the fence working (a holder whose
 *  lease passed to another writer was stopped), so it is info, never attention. */
export function lockFenceCheck(): DataHealthCheck {
  const label = 'Tenant operation lock';
  const { refused } = tenantOpFenceStats();
  if (refused === 0) {
    return { id: 'lock-fence', label, status: 'ok', code: 'none', detail: 'No write has been refused by the tenant operation lock on this server since it started.' };
  }
  return {
    id: 'lock-fence', label, status: 'info', code: 'refused', params: { refused },
    detail: `${refused} write(s) on this server were refused because their tenant operation lock had passed to another holder. The operation stopped and nothing was half-written by the old holder.`,
    action: 'Nothing to repair. Re-run the operation that failed with merge_lock_lost.',
  };
}

/**
 * ADR 1226 D6 (P5b) — the daily run-cost reconcile's stored summary: does each
 * sampled version-2 cost stamp equal a fresh fold of its own events? Read from
 * the job's summary, never computed on the page. Params carry counts, the day
 * and amounts, never a tenant id or a run id.
 */
export async function runCostCheck(storage: Pick<Storage, 'kvGet'>): Promise<DataHealthCheck> {
  const label = 'Run cost';
  let s: Awaited<ReturnType<typeof readRunCostReconcile>>;
  try {
    s = await readRunCostReconcile(storage);
  } catch {
    return { id: 'run-cost', label, status: 'unknown', code: 'unreadable', detail: 'The last run-cost check could not be read.' };
  }
  if (!s) {
    return { id: 'run-cost', label, status: 'info', code: 'not-run', detail: 'The daily run-cost check has not run on this install yet. It runs once a day with the retention sweep.' };
  }
  const params = { at: s.at, day: s.day, compared: s.compared, mismatches: s.mismatches, maxDiffUsd: s.maxDiffUsd, legacyForks: s.legacyForks, cancelled: s.cancelled, noEvents: s.noEvents, reoffered: s.reoffered, tenantsCapped: s.tenantsCapped, truncated: s.truncated };
  if (s.mismatches > 0) {
    return { id: 'run-cost', label, status: 'attention', code: 'mismatch', params, detail: `On ${s.day}, ${s.mismatches} of ${s.compared} run cost(s) checked differ from the spend recorded in their events, by up to $${s.maxDiffUsd}.`, action: 'Read the run_cost reconcile line (integrity_gauge, gauge run-cost) and the runbook "data run-cost mismatch". Spend dashboards and budgets read the stored cost.' };
  }
  if (s.legacyForks > 0) {
    return { id: 'run-cost', label, status: 'info', code: 'legacy-forks', params, detail: `On ${s.day}, ${s.compared} run cost(s) checked match their events. ${s.legacyForks} older fork run(s) carry their source run's spend in their cost; spend totals skip them.` };
  }
  return { id: 'run-cost', label, status: 'ok', code: 'clean', params, detail: `On ${s.day}, every one of the ${s.compared} run cost(s) checked matches the spend recorded in its events.` };
}

export async function analyticsExportCheck(storage: Storage, env: NodeJS.ProcessEnv, now: Date): Promise<DataHealthCheck> {
  const label = 'Analytics export';
  try {
    const sw = analyticsExportSwitch(env);
    const backlog = await storage.analyticsOutboxBacklog();
    const state = await readAnalyticsExportState(storage);
    const base: Record<string, string | number> = {
      pending: backlog.pending,
      deadLettered: backlog.deadLettered,
      ...(state.lastExportAt ? { lastExportAt: state.lastExportAt } : {}),
    };
    if (sw === 'off') {
      return { id: 'analytics-export', label, status: 'info', code: 'off', params: base, detail: `Analytics export is switched off. ${backlog.pending} event(s) are waiting in the outbox.`, action: 'Unset OPENWOP_ANALYTICS_EXPORT (or set it to on) to export them.' };
    }
    if (!analyticsOutboxEnabled() && backlog.pending === 0 && backlog.deadLettered === 0) {
      return { id: 'analytics-export', label, status: 'info', code: 'outbox-off', params: base, detail: 'No analytics events are being recorded, so there is nothing to export.', action: 'Set OPENWOP_ANALYTICS_OUTBOX=on to record them.' };
    }
    // H2 — `auto` exports only to a store that survives a restart.
    const plan = resolveAnalyticsStorePlan(env);
    if (!plan.durable && sw === 'auto') {
      return { id: 'analytics-export', label, status: 'attention', code: 'store-ephemeral', params: { ...base, kind: plan.store.kind, location: plan.store.location }, detail: `Analytics events are not exported: the only store available is ${plan.store.kind} storage at ${plan.store.location}, which a restart wipes. ${backlog.pending} event(s) are waiting.`, action: 'Set OPENWOP_SURFACE_BLOB to s3 or gcs, or OPENWOP_ANALYTICS_DIR to a mounted volume. OPENWOP_ANALYTICS_EXPORT=on exports to it anyway.' };
    }
    const engine = await loadAnalyticsEngine();
    const params: Record<string, string | number> = { ...base, engine: engine.available ? 'available' : 'unavailable' };
    // DH3-7 / PQ-4 (grade fixes) — a RECENT last error rides as a param, so the
    // localized line keeps the one clue the action asks the operator to find.
    const settings = analyticsExportSettings(env);
    const recentErrorMs = Math.max(2 * settings.intervalMs, 3_600_000);
    const lastErrorRecent = state.lastError !== null && state.lastErrorAt !== null && now.getTime() - Date.parse(state.lastErrorAt) <= recentErrorMs;
    if (lastErrorRecent && state.lastError !== null) params.lastError = state.lastError.slice(0, 300);
    const errTail = typeof params.lastError === 'string' ? ` Last error: ${params.lastError}` : '';
    if (!engine.available) {
      // PQ-4 — events are being recorded and cannot be exported: the outbox
      // grows toward its cap (ADR 1186 D6). That is attention, not a note.
      const growing = analyticsOutboxEnabled() && backlog.pending > 0;
      return { id: 'analytics-export', label, status: growing ? 'attention' : 'info', code: 'engine-unavailable', params, detail: `The embedded analytics engine is not installed, so analytics events are not exported. ${backlog.pending} event(s) are waiting.`, action: 'Install the optional @duckdb/node-api package (it ships in the standard image) to turn on the analytics tier. The rest of the app is unaffected.' };
    }
    // PQ-4 — lag is measured on the oldest NON-anon pending row against twice
    // the export interval (those rows are never held). `anon:` rows wait out the
    // fold hold on purpose, so for them "behind" means older than the hold plus
    // two intervals. An adapter that does not report the non-anon age falls back
    // to the old rule (oldest row vs the hold plus an hour).
    const { behind, waitedMs } = analyticsExportLag(backlog, settings, now);
    if (behind) {
      const hours = Math.floor(Math.max(0, waitedMs) / 3_600_000);
      return { id: 'analytics-export', label, status: 'attention', code: 'behind', params: { ...params, hours }, detail: `${backlog.pending} analytics event(s) are waiting; the oldest has waited ${hours} hour(s) past its export time.${errTail}`, action: 'Check the server log for analytics_export_batch_failed and analytics_export_partition_failed, and that the object store accepts writes.' };
    }
    // M2 — rows that failed export repeatedly were set aside, not lost.
    if (backlog.deadLettered > 0) {
      return { id: 'analytics-export', label, status: 'attention', code: 'dead-lettered', params, detail: `${backlog.deadLettered} analytics event(s) failed to export ${settings.maxAttempts} times and were set aside. ${backlog.pending} event(s) are waiting.${errTail}`, action: 'They are kept, not lost, and are not retried on their own. Check the server log for analytics_export_dead_lettered and fix the cause, then re-drive them as ADR 1192 describes (dead letters).' };
    }
    return { id: 'analytics-export', label, status: 'ok', code: 'current', params, detail: `Analytics events are exported. ${backlog.pending} event(s) are waiting; ${state.lastExportAt ? `last export ${state.lastExportAt}` : 'nothing has been exported yet'}.${errTail}` };
  } catch (err) {
    log.error('analytics_export_check_failed', { error: err instanceof Error ? err.message : String(err) });
    return { id: 'analytics-export', label, status: 'unknown', code: 'unreadable', detail: 'The analytics outbox could not be read.', action: 'See analytics_export_check_failed in the server log.' };
  }
}

/**
 * ADR 1185 ISO-12 (observe half) — whether this install's database login could
 * ever be held to row-level security, read from the catalog. Nothing enforces
 * anything yet; this says, before any policy exists, what an operator would
 * have to change for one to bind.
 *  - `superuser` / `bypassrls` (attention): row-level security never applies to
 *    this login, so the database can neither enforce nor observe isolation.
 *  - `observed` (info): the login, how many mapped tables it owns (an owner
 *    bypasses its own policies without FORCE, ADR 1185 D4), and how many have
 *    row-level security on.
 *  - `not-applicable` (SQLite, memory, or a storage without the probe), and
 *    `unreadable` (the catalog could not be read, e.g. pg-mem).
 */
export async function dbIsolationPostureCheck(storage: Pick<Storage, 'dbIsolationPosture'>): Promise<DataHealthCheck> {
  const id = 'db-isolation-posture';
  const label = 'Database isolation posture';
  const p = storage.dbIsolationPosture ? await storage.dbIsolationPosture() : { backend: 'sqlite' as const };
  if (p.backend === 'sqlite') {
    return { id, label, status: 'info', code: 'not-applicable', detail: 'SQLite has no row-level security. Tenant isolation is enforced by the app only.' };
  }
  if (!p.observable) {
    // The driver's message stays in the server log: it can name hosts, roles or
    // paths, and the report is shown to every admin.
    log.warn('db_isolation_posture_unreadable', { error: p.error });
    return { id, label, status: 'unknown', code: 'unreadable', detail: 'The database catalog could not be read.', action: 'See db_isolation_posture_unreadable in the server log. The app works as before; only this reading is missing.' };
  }
  const owned = p.tables.filter((t) => t.ownedByLogin).length;
  const rls = p.tables.filter((t) => t.rowSecurity).length;
  const force = p.tables.filter((t) => t.forceRowSecurity).length;
  const params = {
    role: p.role, tables: p.tables.length, owned, rls, force,
    inherit: p.inherit ? 1 : 0, missing: p.missingTables.length, unmapped: p.unmappedTables,
  };
  if (p.superuser) {
    return { id, label, status: 'attention', code: 'superuser', params, detail: `The database login "${p.role}" is a superuser. Row-level security never applies to a superuser, so the database can neither enforce nor observe tenant isolation on this install.`, action: 'Run the app as an ordinary login role, not a superuser (ADR 1185 D4). Create it, grant it the tables (or run the migrations as it), and point OPENWOP_STORAGE_DSN at it.' };
  }
  if (p.bypassRls) {
    return { id, label, status: 'attention', code: 'bypassrls', params, detail: `The database login "${p.role}" has BYPASSRLS. Row-level security never applies to it, so the database can neither enforce nor observe tenant isolation on this install.`, action: `Remove the attribute as a superuser: ALTER ROLE "${p.role.replace(/"/g, '""')}" NOBYPASSRLS; (ADR 1185 D4).` };
  }
  return {
    id, label, status: 'info', code: 'observed', params,
    detail: `The database login "${p.role}" is not a superuser and does not bypass row-level security. It owns ${owned} of ${p.tables.length} mapped table(s); an owner bypasses its own policies unless the table has FORCE ROW LEVEL SECURITY (ADR 1185 D4). ${rls} table(s) have row-level security on, ${force} with FORCE. It ${p.inherit ? 'inherits' : 'does not inherit'} the privileges of roles it is a member of.${p.missingTables.length > 0 ? ` ${p.missingTables.length} mapped table(s) are missing from the database.` : ''}${p.unmappedTables > 0 ? ` ${p.unmappedTables} table(s) in the schema are not in the RLS shape map.` : ''} Nothing enforces tenant isolation in the database yet (ADR 1185 ISO-6 onward).`,
  };
}

/** How many tables and statement shapes the rls-shadow check names. */
export const RLS_SHADOW_TOP = 5;

/** The database layer of `rls-shadow`, as the check reads it. */
export type RlsShadowDbLayer = 'not-applicable' | 'off' | 'shadow' | 'not-observable' | 'pending' | 'failed';

export interface RlsShadowInputs {
  /** The isolation posture reading (superuser / BYPASSRLS make the database layer not-observable). */
  posture?: DbIsolationPosture;
  env?: NodeJS.ProcessEnv;
  app?: TenantRowShadowSnapshot;
  reconcile?: RlsShadowReconcileResult | null;
  notices?: DbShadowSnapshot;
}

function dbLayerOf(kind: 'postgres' | 'sqlite', mode: PgRlsMode, reconcile: RlsShadowReconcileResult | null, posture: DbIsolationPosture | undefined): RlsShadowDbLayer {
  if (kind !== 'postgres') return 'not-applicable';
  const failed = reconcile?.tables.some((t) => t.state === 'failed') ?? false;
  const pending = reconcile?.tables.some((t) => t.state === 'pending') ?? false;
  if (mode === 'off') return failed ? 'failed' : pending ? 'pending' : 'off';
  if (reconcile && !reconcile.applicable) return 'not-applicable';
  if (posture?.backend === 'postgres' && posture.observable && (posture.superuser || posture.bypassRls)) return 'not-observable';
  if (failed) return 'failed';
  if (!reconcile || pending) return 'pending';
  return 'shadow';
}

/**
 * ADR 1185 ISO-6 — the log-only tenant isolation shadow, both layers.
 *
 * - App layer (6a, `OPENWOP_TENANT_SHADOW=log`): rows of another tenant
 *   returned to a tenant's statement, counted in process.
 * - Database layer (6b, `OPENWOP_PG_RLS=shadow`): the group-1 shadow policies'
 *   WARNINGs, counted by the adapter's notice listener, plus the reconciler's
 *   per-table state. `not-observable` when the login is a superuser or has
 *   BYPASSRLS (the policies never run for it); `failed` when a table's change
 *   failed with a SQLSTATE (needs a fix and a restart); `pending` while a
 *   table's change waits on a lock (retried); `not-applicable` on SQLite and on
 *   a database with no row-level security.
 *
 * Every count is THIS INSTANCE's since it started: the counters are in process
 * and are not persisted (so ISO-7's 28-day enforce-readiness reading is not
 * built: it needs persisted counters).
 *
 * Codes, first match wins: `violations` (attention at one cross-tenant row in
 * either layer, the plan's "alert at one"), `not-observable`, `failed`,
 * `pending` (each attention), `shadow` (info: a layer is on, nothing found), `off`.
 * A `global_read` (the BYOK `'__global__'` sentinel) and a database `null_row`
 * are counted, not violations. Nothing here changes a result.
 */
export function rlsShadowCheck(kind: 'postgres' | 'sqlite', inputs: RlsShadowInputs = {}): DataHealthCheck {
  const id = 'rls-shadow';
  const label = 'Tenant isolation shadow';
  const app = inputs.app ?? tenantRowShadowSnapshot();
  const reconcile = inputs.reconcile === undefined ? lastRlsShadowReconcile() : inputs.reconcile;
  const notices = inputs.notices ?? dbShadowSnapshot();
  let mode: PgRlsMode = 'off';
  try { mode = readPgRlsMode(inputs.env ?? process.env); } catch { /* refused at boot; an instance running here has a valid mode */ }
  const dbLayer = dbLayerOf(kind, mode, reconcile, inputs.posture);
  const appOn = app.mode === 'log';
  const top = (xs: string[]): string => xs.slice(0, RLS_SHADOW_TOP).join(', ');
  const shadowed = (reconcile?.tables ?? []).filter((t) => t.state === 'shadow').map((t) => t.table);
  const unsettled = (reconcile?.tables ?? []).filter((t) => t.state === (dbLayer === 'failed' ? 'failed' : 'pending'));
  const appTables = top(app.tables.filter((t) => t.crossTenant > 0).map((t) => `${t.table}=${t.crossTenant}`));
  const statements = app.tables.filter((t) => t.crossTenant > 0)
    .flatMap((t) => t.samples.map((x) => ({ s: `${t.table}: ${x.statement.slice(0, 100)}`, n: x.count })))
    .sort((a, b) => b.n - a.n).slice(0, RLS_SHADOW_TOP).map((x) => x.s).join(' | ');
  const dbTables = top(notices.tables.filter((t) => t.crossTenant > 0).map((t) => `${t.table}=${t.crossTenant}`));
  const dbSites = top(notices.tables.filter((t) => t.crossTenant > 0)
    .flatMap((t) => t.sites.map((x) => ({ s: `${t.table}: ${x.site}=${x.count}`, n: x.count })))
    .sort((a, b) => b.n - a.n).map((x) => x.s));
  const dbOn = dbLayer === 'shadow' || dbLayer === 'pending' || dbLayer === 'failed';
  const params: Record<string, string | number> = {
    backend: kind, appLayer: appOn ? 'log' : 'off', dbLayer,
    since: app.since, inspected: app.inspected, crossTenant: app.crossTenant, globalRead: app.globalRead,
    tables: appTables, statements, lastAt: app.lastCrossTenantAt ?? '',
    dbShadowed: shadowed.length, dbShadowedTables: shadowed.join(', '),
    dbPending: unsettled.length, dbPendingTables: unsettled.map((t) => `${t.table} (${t.error ?? t.state})`).join(', '),
    dbSince: notices.since, dbCrossTenant: notices.crossTenant, dbNullRow: notices.nullRow,
    dbTables, dbSites, dbLastAt: notices.lastAt ?? '',
  };
  const appText = !appOn
    ? 'App layer: off (OPENWOP_TENANT_SHADOW=log turns it on).'
    : app.crossTenant > 0
      ? `App layer: on this instance since ${app.since}, ${app.crossTenant} row(s) of another tenant were returned to a tenant's statement (last ${app.lastCrossTenantAt ?? 'unknown'}). By table: ${appTables}. Statements: ${statements}.`
      : `App layer: on this instance since ${app.since}, ${app.inspected} query result(s) returned to a tenant were checked, and none held another tenant's row.`;
  const global = appOn && app.globalRead > 0 ? ` ${app.globalRead} row(s) with the shared '__global__' tenant were read by a tenant's statement (the BYOK global keys; counted, not a violation).` : '';
  const dbText = {
    'not-applicable': kind === 'postgres' ? ' Database layer: not applicable (this database has no row-level security).' : ' Database layer: not applicable (SQLite has no row-level security).',
    off: ' Database layer: off (OPENWOP_PG_RLS=shadow turns it on).',
    'not-observable': ' Database layer: cannot observe; the database login is a superuser or has BYPASSRLS, so the policies never apply to it.',
    pending: ` Database layer: ${unsettled.length} table change(s) waiting on a lock (${params.dbPendingTables || 'not reconciled yet'}); retried in the background.`,
    failed: ` Database layer: ${unsettled.length} table change(s) failed (${params.dbPendingTables}, by SQLSTATE); each needs a fix and a restart.`,
    shadow: ` Database layer: shadow policies on ${shadowed.length} table(s) (${shadowed.join(', ')}).`,
  }[dbLayer];
  const dbCounts = dbOn
    ? ` On this instance since ${notices.since} the database reported ${notices.crossTenant} row(s) of another tenant${dbTables ? ` (${dbTables}; sites ${dbSites})` : ''} and ${notices.nullRow} row(s) with no tenant.`
    : '';
  const detail = `${appText}${global}${dbText}${dbCounts} The shadow only counts: nothing is blocked and no result changes.`;
  if (app.crossTenant > 0 || notices.crossTenant > 0) {
    return {
      id, label, status: 'attention', code: 'violations', params, detail,
      action: 'Read the rls_shadow_violation log lines (layer app or db). Each names the table and the statement or transaction; make that query filter by tenant, or run it as a named host job if it is meant to cross tenants (ADR 1185 D2a).',
    };
  }
  if (dbLayer === 'not-observable') {
    return { id, label, status: 'attention', code: 'not-observable', params, detail, action: 'Run the app as an ordinary login role (see Database isolation posture), or set OPENWOP_PG_RLS=off: the policies cannot see anything for this login.' };
  }
  if (dbLayer === 'failed') {
    return { id, label, status: 'attention', code: 'failed', params, detail, action: 'Read pg_rls_shadow_failed in the server log: it names the table, the stage and the SQLSTATE (42501: the login does not own the table). It needs a fix and a restart.' };
  }
  if (dbLayer === 'pending') {
    return { id, label, status: 'attention', code: 'pending', params, detail, action: 'A table change is waiting on a lock: read pg_rls_shadow_pending in the server log. It retries every few minutes by itself, each try waiting at most 2 s for the lock.' };
  }
  if (appOn || dbLayer === 'shadow') return { id, label, status: 'info', code: 'shadow', params, detail };
  return {
    id, label, status: 'info', code: 'off', params, detail,
    action: kind === 'postgres'
      ? 'Set OPENWOP_TENANT_SHADOW=log (app layer) and OPENWOP_PG_RLS=shadow (database layer, group-1 tables) to count rows of another tenant. Both only count: no result changes and nothing is blocked.'
      : 'Set OPENWOP_TENANT_SHADOW=log and restart to count them. It only counts: no result changes and nothing is blocked.',
  };
}

export interface RlsEnforceInputs {
  posture?: DbIsolationPosture;
  env?: NodeJS.ProcessEnv;
  /** The stored rehearsal census; null when it could not be read. */
  census: PersistedCensus | null;
  /** The cluster-wide enforcement record (`rls-enforce-state:v1`): each table's last rollback. */
  state?: RlsEnforceState | null;
  reconcile?: RlsShadowReconcileResult | null;
  now: Date;
}

/**
 * ADR 1185, correction 2026-12-03 — whether each table can be ENFORCED, and why
 * not. The bar is evidence an install can produce in hours:
 *
 *  1. the build classifies every storage method on the table and has run each
 *     under enforcement on a real Postgres in CI (`unclassified-methods`,
 *     `replay-uncovered`: read from the build, the same on every install);
 *  2. this install has rehearsed the table (`OPENWOP_PG_RLS=rehearse`): every
 *     statement sent with its scope, every call enforcement would refuse
 *     counted, for at least the minimum window with none, with real traffic
 *     seen, and still reporting (`census-*`);
 *  3. the login is one row-level security applies to.
 *
 * Codes, first match wins: `not-applicable` (SQLite, or a database with no
 * row-level security: isolation is the app's own checks), `unreadable` (the
 * census row could not be read), `blocked` (attention: `enforce` is asked for
 * and a table's gate does not pass, so it is still only rehearsed),
 * `enforcing` (ok: every targeted table carries the enforcing policy),
 * `ready` (info: every rehearsed table passes; the operator may set
 * `enforce`), `rehearsing` (info), `off` (info).
 *
 * `tables` is `<table>=<state>[:<blocker>+<blocker>]` joined by `;`, where
 * state is `enforced`, `ready` or `blocked`. `progress` is
 * `<table> <clean hours>/<min hours> h <seen>/<methods>` for the page.
 */
export function rlsEnforceCheck(kind: 'postgres' | 'sqlite', inputs: RlsEnforceInputs): DataHealthCheck {
  const id = 'rls-enforce';
  const label = 'Tenant isolation enforcement';
  if (kind !== 'postgres') {
    return { id, label, status: 'info', code: 'not-applicable', params: { backend: kind }, detail: 'SQLite has no row-level security. Tenant isolation is enforced by the app only, on every install that uses it.' };
  }
  const env = inputs.env ?? process.env;
  const reconcile = inputs.reconcile === undefined ? lastRlsShadowReconcile() : inputs.reconcile;
  if (reconcile && !reconcile.applicable) {
    return { id, label, status: 'info', code: 'not-applicable', params: { backend: kind }, detail: 'This database has no row-level security. Tenant isolation is enforced by the app only.' };
  }
  let asked: PgRlsMode = 'off';
  let mode: PgRlsMode = 'off';
  try { asked = readPgRlsMode(env); mode = effectivePgRlsMode(env); } catch { /* refused at boot; an instance running here has a valid mode */ }
  const posture = inputs.posture;
  const observed = posture?.backend === 'postgres' && posture.observable ? posture : null;
  // Review MEDIUM-7: what the DATABASE enforces, read from its catalog on every
  // Data Health read, not what this instance's last reconcile thought. Only when
  // the catalog cannot be read does the reconcile's view stand in.
  const fromCatalog = observed !== null && observed.tables.some((t) => t.enforcePolicy !== undefined);
  const enforcedNow = new Set(fromCatalog
    ? (observed?.tables ?? []).filter((t) => t.enforcePolicy === true).map((t) => t.table)
    : (reconcile?.tables ?? []).filter((t) => t.enforcedInDb === true).map((t) => t.table));
  if (inputs.census === null) {
    // Computed first, so a census that cannot be read never hides what IS enforced.
    const dbEnforced = [...enforcedNow].sort().join(',');
    return {
      id, label, status: 'unknown', code: 'unreadable', params: { mode, dbEnforced, enforced: enforcedNow.size },
      detail: `The rehearsal census (one row in __app_meta) could not be read, so readiness is not known.${enforcedNow.size > 0 ? ` The database enforces ${enforcedNow.size} table(s): ${dbEnforced}.` : ''}`,
      action: 'Check the database connection and reload. Nothing is enforced on the strength of a census that cannot be read.',
    };
  }
  // RLS-3: a probe that could not be read is UNKNOWN, never "none". The posture
  // itself unread (a postgres backend that is not observable) means none of the
  // three probes is known; otherwise each absent field is one probe not read.
  const postureUnread = posture?.backend === 'postgres' && !posture.observable;
  const ambientUnread = postureUnread || (observed !== null && observed.ambientMarker === undefined);
  const othersUnread = (table: string): boolean => postureUnread || (observed !== null && observed.tables.find((t) => t.table === table)?.otherLogins === undefined);
  const loginBypassesRls = observed !== null && (observed.superuser || observed.bypassRls);
  const knobs = readinessKnobs(env);
  const ambient = observed?.ambientMarker ?? '';
  const othersOf = (table: string): string[] => observed?.tables.find((t) => t.table === table)?.otherLogins ?? [];
  const otherPoliciesOf = (table: string): number => observed?.tables.find((t) => t.table === table)?.otherPolicies ?? 0;
  let targeted: string[] = [];
  let enforceAsked: string[] = [];
  try { targeted = targetShadowTables(env).tables; enforceAsked = targetEnforceTables(env); } catch { targeted = []; enforceAsked = []; }
  // ADR 1185 group 2, step two: the selected groups (group 1 when unset). A
  // refused group list is reported by the boot; here it falls back to group 1.
  let selected: string[];
  try { selected = rlsShadowSelectedTables(env); } catch { selected = rlsShadowGroup1(); }
  const consider = [...new Set([...(mode === 'off' || mode === 'shadow' ? selected : targeted), ...enforcedNow])].sort();
  const rows: TableReadiness[] = consider.map((t) => rlsEnforceReadiness(t, inputs.census ?? { v: 1, tables: {} }, inputs.now, {
    tenantContextOn: tenantContextLatch() === null && dbTenantContextSwitchOn(env), loginBypassesRls,
    ambientMarker: ambient !== '', otherLogins: othersOf(t), otherPolicies: otherPoliciesOf(t),
    probeUnreadable: ambientUnread || othersUnread(t),
    ...(inputs.state?.escapedAt[t] !== undefined ? { escapedAt: inputs.state.escapedAt[t] } : {}),
  }, knobs));
  // Review LOW-12: under `enforce`, a table OPENWOP_PG_RLS_ENFORCE_TABLES leaves
  // out is rehearsed on purpose. It is reported as rehearsing, never blocked.
  const stateOf = (r: TableReadiness): string => enforcedNow.has(r.table) ? 'enforced'
    : r.ready ? 'ready'
      : mode === 'enforce' && !enforceAsked.includes(r.table) ? 'rehearsing' : 'blocked';
  const tables = rows.map((r) => `${r.table}=${stateOf(r)}${stateOf(r) === 'blocked' || stateOf(r) === 'rehearsing' ? `:${r.blockers.join('+')}` : ''}`).join(';');
  const progress = rows.filter((r) => !enforcedNow.has(r.table))
    .map((r) => `${r.table} ${r.cleanHours ?? 0}/${r.minHours} h ${r.observedMethods}/${r.methods}`).join('; ');
  const denials = rows.flatMap((r) => r.lastDenials.map((d) => `${r.table}: ${d.key} (${d.count})`)).slice(0, RLS_SHADOW_TOP).join(' | ');
  const enforced = rows.filter((r) => stateOf(r) === 'enforced').length;
  const ready = rows.filter((r) => stateOf(r) === 'ready').length;
  const blocked = rows.filter((r) => stateOf(r) === 'blocked').length;
  const params: Record<string, string | number> = {
    backend: kind, mode, asked, tables, progress, denials, enforced, ready, blocked, total: rows.length,
    minHours: knobs.minHours, minCoveragePct: knobs.minCoveragePct,
    dbEnforced: [...enforcedNow].sort().join(','),
  };
  const summary = `${enforced} of ${rows.length} table(s) enforced, ${ready} ready, ${blocked} blocked (${tables}).`;
  const how = 'A table is ready when the build has classified and replayed every storage method on it, and this install has rehearsed it with no call enforcement would refuse'
    + ` for ${knobs.minHours} hour(s), with at least ${knobs.minCoveragePct}% of its methods seen.`;
  if (enforcedNow.size > 0 && ambient !== '') {
    return {
      id, label, status: 'attention', code: 'marker-ambient', params,
      detail: `${enforcedNow.size} table(s) are enforced, and a new database session already carries app.tenant_bypass. Every statement without a tenant then sees every row, so enforcement protects nothing it was meant to. ${summary}`,
      action: 'Find where the marker is set by default (ALTER DATABASE / ALTER ROLE … SET app.tenant_bypass, or PGOPTIONS / options in the DSN) and remove it, then reload (ADR 1185 condition b).',
    };
  }
  const othersEnforced = [...enforcedNow].flatMap((t) => othersOf(t).map((r) => `${t}: ${r}`));
  if (othersEnforced.length > 0) {
    params.otherLogins = othersEnforced.slice(0, RLS_SHADOW_TOP).join(' | ');
    return {
      id, label, status: 'attention', code: 'other-login-has-access', params,
      detail: `${enforcedNow.size} table(s) are enforced, and a role other than this login and the owner holds privileges on them (${params.otherLogins}). The host scope is a session setting, so that role can set it as well: marker-based enforcement supports exactly one database login. ${summary}`,
      action: 'Revoke the other role\'s privileges on these tables, or roll back (OPENWOP_PG_RLS_ESCAPE=1) until the separate host login (ADR 1185 ISO-5b) exists.',
    };
  }
  // RLS-2: permissive policies OR together; another one on an enforced table cancels enforcement.
  const policiesEnforced = [...enforcedNow].filter((t) => otherPoliciesOf(t) > 0).sort();
  if (policiesEnforced.length > 0) {
    params.otherPolicies = policiesEnforced.map((t) => `${t} (${otherPoliciesOf(t)})`).join(', ');
    return {
      id, label, status: 'attention', code: 'other-policies', params,
      detail: `${enforcedNow.size} table(s) carry the enforcing policy, and another permissive policy is on ${params.otherPolicies}. Permissive policies combine with OR, so every row the other policy admits is visible to any tenant: enforcement protects nothing on those tables. ${summary}`,
      action: 'List them with SELECT polname FROM pg_policy WHERE polrelid = \'<table>\'::regclass; drop the other policy, or make it AS RESTRICTIVE, then reload (ADR 1185 RLS-2).',
    };
  }
  // RLS-3: enforcement in place, but a probe that would show it is undermined could not be read.
  const unreadProbes = [...(ambientUnread ? ['ambient-marker'] : []), ...([...enforcedNow].some(othersUnread) || (postureUnread && enforcedNow.size > 0) ? ['other-logins'] : [])];
  if (enforcedNow.size > 0 && unreadProbes.length > 0) {
    params.unreadProbes = unreadProbes.join(',');
    return {
      id, label, status: 'unknown', code: 'probe-unreadable', params,
      detail: `${enforcedNow.size} table(s) are enforced, and ${unreadProbes.join(' and ')} could not be read, so whether something undermines enforcement is not known. ${summary}`,
      action: 'Check the database connection and the login\'s catalog access, then reload. A probe that cannot be read is never reported as none.',
    };
  }
  if (enforcedNow.size > 0 && (mode !== 'enforce' || [...enforcedNow].some((t) => !enforceAsked.includes(t)))) {
    return {
      id, label, status: 'attention', code: 'mixed', params,
      detail: `The database enforces ${[...enforcedNow].sort().join(', ')}, and this instance runs OPENWOP_PG_RLS=${mode}${mode === 'enforce' ? ' with some of those tables not asked for' : ''}. The tables stay enforced: only OPENWOP_PG_RLS_ESCAPE=1 rolls a table back, and this instance binds them from the catalog. ${summary}`,
      action: 'Set every instance to the same OPENWOP_PG_RLS (and OPENWOP_PG_RLS_ENFORCE_TABLES). To roll back on purpose, set OPENWOP_PG_RLS_ESCAPE=1 and restart.',
    };
  }
  if (mode === 'enforce' && blocked > 0) {
    return {
      id, label, status: 'attention', code: 'blocked', params,
      detail: `OPENWOP_PG_RLS=enforce is set, and ${blocked} table(s) are still only rehearsed because their gate does not pass. ${summary}${denials ? ` Last would-be refusals: ${denials}.` : ''}`,
      action: 'Read the blocker next to each table. census-* clears by itself as rehearsal runs clean; a would-be refusal names the storage method to fix (rls_enforce_would_refuse in the log); unclassified-methods and replay-uncovered need a newer build.',
    };
  }
  if (mode === 'enforce' && enforced > 0 && blocked === 0) {
    return { id, label, status: 'ok', code: 'enforcing', params, detail: `Row-level security is enforced on ${enforced} table(s): a statement sees only its tenant's rows, and a call with no tenant is refused. ${summary} OPENWOP_PG_RLS_ESCAPE=1 turns it back into rehearsal at the next restart.` };
  }
  if (mode === 'off' || mode === 'shadow') {
    return {
      id, label, status: 'info', code: 'off', params,
      detail: `Row-level security is not enforced, and no rehearsal is running (OPENWOP_PG_RLS=${mode}). Tenant isolation is enforced by the app. ${how}`,
      action: 'Set OPENWOP_PG_RLS=rehearse and restart to start the census. Rehearsal blocks nothing and changes no result; it sends each statement on the rehearsed tables in its own short transaction, which costs up to three more round trips per statement.',
    };
  }
  if (rows.length > 0 && blocked === 0 && mode === 'rehearse' && ready === rows.length) {
    return {
      id, label, status: 'info', code: 'ready', params,
      detail: `Every rehearsed table passes the entry bar. ${summary}`,
      action: asked === 'enforce'
        ? 'OPENWOP_PG_RLS_ESCAPE is holding enforcement back. Unset it and restart to enforce.'
        : 'Set OPENWOP_PG_RLS=enforce and restart. To go one table at a time, name them in OPENWOP_PG_RLS_ENFORCE_TABLES. OPENWOP_PG_RLS_ESCAPE=1 turns enforcement back into rehearsal.',
    };
  }
  return {
    id, label, status: 'info', code: 'rehearsing', params,
    detail: `Rehearsing (${progress || 'no table targeted'}). ${summary}${denials ? ` Last would-be refusals: ${denials}.` : ''} ${how}`,
  };
}

/** How many untenanted call sites the tenant-context check names. */
export const TENANT_CONTEXT_TOP_SITES = 10;

/**
 * ADR 1189 (ISO-5) — what share of this instance's database work carries a
 * tenant. Info only: nothing enforces it yet (RLS is ISO-6 onward). The
 * untenanted call sites are ISO-5c's to-do list and ISO-7's gap. The counters are
 * in-process, so they cover this instance since it started (`since`).
 */
export function tenantContextCheck(kind: 'postgres' | 'sqlite', env: NodeJS.ProcessEnv): DataHealthCheck {
  const label = 'Tenant on database transactions';
  if (kind !== 'postgres') {
    return { id: 'tenant-context', label, status: 'info', code: 'not-applicable', detail: 'SQLite has no per-transaction tenant setting. Tenant isolation is enforced by the app only.' };
  }
  if (!dbTenantContextSwitchOn(env)) {
    return { id: 'tenant-context', label, status: 'info', code: 'off', detail: 'Transactions do not carry the tenant (OPENWOP_DB_TENANT_CONTEXT=off).', action: 'Unset OPENWOP_DB_TENANT_CONTEXT to turn it back on. Nothing reads the setting yet, so it changes no result.' };
  }
  // ADR 1189 review — the boot probe found set_config refused and turned the
  // feature off for this instance. Attention: it is off without anyone asking.
  const latched = tenantContextLatch();
  if (latched) {
    return {
      id: 'tenant-context', label, status: 'attention', code: 'latched-off', params: { at: latched.at, error: latched.error },
      detail: `Transactions do not carry the tenant: at boot (${latched.at}) the database refused set_config('app.tenant_id', …): ${latched.error}`,
      // DH3-6 (grade fix) — copy that fits the warning chip: the setting becomes
      // load-bearing at ISO-6, and the operator can act now.
      action: 'Transactions run without the tenant setting on this instance. Tenant enforcement (ISO-6) will need it. Read the pg_tenant_context_latched_off log line, fix the database or proxy that refuses set_config, then restart.',
    };
  }
  const c = tenantTxCounts();
  // TXC-2 (grade fix) — the boot probe could not REACH the database (a connect,
  // BEGIN or transient failure), so the feature is off until a re-probe
  // succeeds. Not a refusal: that latches (above) and needs a fix and restart.
  if (c.probeDeferred) {
    const d = c.probeDeferred;
    return {
      id: 'tenant-context', label, status: 'attention', code: 'deferred', params: { at: d.at, error: d.error, attempts: d.attempts },
      detail: `Could not reach the database to probe tenant context (last try ${d.at}, attempt ${d.attempts}: ${d.error}); it stays off until a re-probe succeeds.`,
      action: 'Read the pg_tenant_context_probe_deferred log lines. If the database is reachable again and the re-probes have stopped, restart the instance to probe again.',
    };
  }
  const fmt = (sites: Array<{ site: string; count: number }>): string =>
    sites.slice(0, TENANT_CONTEXT_TOP_SITES).map((x) => `${x.site}=${x.count}`).join(', ');
  const params = {
    since: c.since,
    txTenant: c.transactions.tenant, txBypass: c.transactions.bypass, txNone: c.transactions.none,
    stmtTenant: c.statements.tenant, stmtBypass: c.statements.bypass, stmtNone: c.statements.none,
    mismatches: c.mismatches,
    untenantedTxSites: fmt(c.untenantedTxSites),
    untenantedStatementSites: fmt(c.untenantedStatementSites),
    untenantedStatementSiteCount: c.untenantedStatementSites.length,
    txAfterResponse: c.afterResponse.transactions, stmtAfterResponse: c.afterResponse.statements,
    afterResponseSites: fmt(c.afterResponseSites),
    txUnbindable: c.unbindableTenantIds.transactions, stmtUnbindable: c.unbindableTenantIds.statements,
    txAborted: c.abortedRequests.transactions, stmtAborted: c.abortedRequests.statements,
    // TXC-8 — foreign-database sites latched off (bare transactions there).
    foreignLatchedSites: c.foreignLatchedSites.map((x) => x.site).join(', '),
    // TXC-N8 — transactions on a foreign database, counted apart from the main buckets.
    foreignTxTenant: c.foreignTransactions.tenant, foreignTxBypass: c.foreignTransactions.bypass, foreignTxNone: c.foreignTransactions.none,
    foreignTxAfterResponse: c.foreignTransactions.afterResponse, foreignTxUnbindable: c.foreignTransactions.unbindable, foreignTxAborted: c.foreignTransactions.aborted,
    // TXC-5 (grade-data) — the counters are this process's; on Cloud Run name the
    // revision, so counts read after a deploy are not mistaken for the old one's.
    ...(env.K_REVISION?.trim() ? { revision: env.K_REVISION.trim() } : {}),
  };
  const aborted = c.abortedRequests.transactions + c.abortedRequests.statements;
  const stmtTotal = c.statements.tenant + c.statements.bypass + c.statements.none;
  const f = c.foreignTransactions;
  const foreignTotal = f.tenant + f.bypass + f.none + f.afterResponse + f.unbindable + f.aborted;
  return {
    id: 'tenant-context', label, status: 'info', code: 'counting', params,
    detail: `Since ${c.since}: ${c.transactions.tenant} transaction(s) carried a tenant, ${c.transactions.bypass} ran as a host job and ${c.transactions.none} carried neither. ${c.statements.none} of ${stmtTotal} single statement(s) outside a transaction had no tenant and no host job, from ${c.untenantedStatementSites.length} call site(s).${params.untenantedStatementSites ? ` Most frequent: ${params.untenantedStatementSites}.` : ''} ${c.afterResponse.transactions + c.afterResponse.statements} ran after their request's response had finished${params.afterResponseSites ? ` (${params.afterResponseSites})` : ''}, and ${c.unbindableTenantIds.transactions + c.unbindableTenantIds.statements} carried a tenant id with a NUL byte; neither was given a tenant.${aborted > 0 ? ` ${aborted} ran for a request whose client disconnected before the response finished (aborted requests, tenant kept).` : ''}${params.foreignLatchedSites ? ` A surface backend's own database refused the tenant setting, so these sites open transactions without it on this instance: ${params.foreignLatchedSites} (read the pg_tenant_context_foreign_latched_off log line).` : ''}${foreignTotal > 0 ? ` On a surface backend's own database, counted apart from the totals above: ${f.tenant} transaction(s) carried a tenant, ${f.bypass} ran as a host job, ${f.none} carried neither, ${f.afterResponse} ran after their request's response, ${f.unbindable} carried a tenant id with a NUL byte and ${f.aborted} ran for a disconnected client.` : ''} Nothing enforces the tenant yet (ADR 1185 ISO-6 onward); these counts are the gap ISO-5c closes.${params.revision ? ` Counted on revision ${params.revision}, on this instance only.` : ''}`,
  };
}

/** How many namespaces the `collection-schemas` check names. */
export const COLLECTION_SCHEMA_TOP = 5;

/** At most this many undeclared namespaces travel in the check (ADR 1217 D3). */
export const UNDECLARED_COLLECTIONS_SHOWN = 20;

/**
 * ADR 1217 D3 (P2, plan WL-11) — a collection that no declaration covers. In
 * this repo the steward ratchet holds the count at 0, so on an install a
 * non-zero count is an operator's own feature. Such a store works: what it
 * lacks is a declared erasure and retention, so this is `info`, never
 * `attention`. Namespace names only (code identifiers, never tenant ids),
 * indexed `ns0`… because `params` is flat.
 */
export function undeclaredCollectionsCheck(entries: readonly { namespace: string; declared: boolean }[]): DataHealthCheck {
  const label = 'Undeclared collections';
  const undeclared = entries.filter((e) => !e.declared).map((e) => e.namespace).sort();
  if (undeclared.length === 0) {
    return { id: 'undeclared-collections', label, status: 'ok', code: 'none', params: { count: 0 }, detail: 'Every collection has a declaration.' };
  }
  const shown = undeclared.slice(0, UNDECLARED_COLLECTIONS_SHOWN);
  const params: Record<string, string | number> = { count: undeclared.length, shown: shown.length };
  shown.forEach((ns, i) => { params[`ns${i}`] = ns; });
  return {
    id: 'undeclared-collections', label, status: 'info', code: 'found', params,
    detail: `${undeclared.length} collection(s) have no declaration: ${shown.join(', ')}${undeclared.length > shown.length ? ', …' : ''}. They work, but nothing declares how a subject erasure or the retention sweep treats them.`,
    action: 'Declare each one with declareCollection (ADR 1182), naming its owner, personal-data fields, erasure and retention.',
  };
}

/**
 * ADR 1182 P5 (plan DOC-7) — values that did not match their collection's
 * declared schema, on this instance since it started. In `warn` mode (the
 * default outside the test runner) each was written anyway, so a count here is
 * a writer bug to report, not data the operator lost, so it is `info`. Under
 * `enforce` the writes were refused, so data was not saved and it is
 * `attention` (grade fix CS-3). The counts are this instance's, since it
 * started (CS-2). Schemas declared but no write checked yet is `unchecked`,
 * never `clean` (DATA-SCH-1).
 */
export function collectionSchemaCheck(snap: HostExtSchemaSnapshot): DataHealthCheck {
  const label = 'Collection schemas';
  if (snap.mode === 'off') {
    return { id: 'collection-schemas', label, status: 'info', code: 'off', params: { declared: snap.declared }, detail: 'Collection schemas are not checked (OPENWOP_HOSTEXT_SCHEMA_MODE=off).', action: 'Unset OPENWOP_HOSTEXT_SCHEMA_MODE to count values that do not match.' };
  }
  const invalid = snap.writesInvalid + snap.readsInvalid;
  const topRows = snap.namespaces.slice(0, COLLECTION_SCHEMA_TOP);
  const top = topRows.map((n) => `${n.namespace}=${n.writesInvalid + n.readsInvalid}`).join(', ');
  // Review LOW 10 — the namespaces travel structured, so the page formats each
  // count in the reader's locale. `params` is flat (strings and numbers only),
  // so the list is indexed: `ns0`/`nsInvalid0` … `ns{topCount-1}`.
  const params: Record<string, string | number> = {
    since: snap.since, mode: snap.mode, declared: snap.declared, writesChecked: snap.writesChecked,
    writesInvalid: snap.writesInvalid, readsInvalid: snap.readsInvalid, topCount: topRows.length,
  };
  topRows.forEach((n, i) => { params[`ns${i}`] = n.namespace; params[`nsInvalid${i}`] = n.writesInvalid + n.readsInvalid; });
  if (invalid > 0) {
    return {
      id: 'collection-schemas', label, status: snap.mode === 'enforce' ? 'attention' : 'info', code: 'invalid', params,
      detail: `On this server, since it started at ${snap.since}: ${snap.writesInvalid} of ${snap.writesChecked} checked write(s) and ${snap.readsInvalid} read(s) did not match their collection's declared schema (${top}).${snap.mode === 'warn' ? ' The writes were stored anyway.' : ''}`,
      // Review LOW 9 — under enforce the writes were REFUSED, so "not lost data" would be false.
      action: snap.mode === 'enforce'
        ? 'This is an app bug, and the writes were refused (OPENWOP_HOSTEXT_SCHEMA_MODE=enforce), so that data was not saved. Read the hostext_value_schema_invalid log lines (path and rule, never the value) and report them, or unset the mode to store such writes and only count them.'
        : 'This is an app bug, not lost data. Read the hostext_value_schema_invalid log lines (path and rule, never the value) and report them.',
    };
  }
  if (snap.declared > 0 && snap.writesChecked === 0) {
    return {
      id: 'collection-schemas', label, status: 'info', code: 'unchecked', params,
      detail: `On this server, since it started at ${snap.since}: no write to the ${snap.declared} collection(s) with a declared schema has been checked yet.`,
    };
  }
  return {
    id: 'collection-schemas', label, status: snap.declared > 0 ? 'ok' : 'info', code: snap.declared > 0 ? 'clean' : 'none', params,
    detail: snap.declared > 0
      ? `On this server, since it started at ${snap.since}: all ${snap.writesChecked} checked write(s) to the ${snap.declared} collection(s) with a declared schema matched it.`
      : 'No collection declares a schema yet.',
  };
}

/** ADR 1220 D2 — how many namespaces the `value-cap` check names. */
export const VALUE_CAP_TOP = 5;

/**
 * ADR 1220 D2 / P1 — the `value-cap` check: this process's over-cap writes
 * since it started. `refused` (attention) only under `enforce`; `over-cap`
 * (info) lists the top namespaces, exempt ones included and marked.
 */
export function valueCapCheck(snap: HostExtValueCapSnapshot): DataHealthCheck {
  const label = 'Value size cap';
  if (snap.mode === 'off') {
    return {
      id: 'value-cap', label, status: 'info', code: 'off', params: { cap: snap.cap },
      detail: 'Value sizes are not checked (OPENWOP_HOSTEXT_VALUE_CAP_MODE=off).',
    };
  }
  const topRows = snap.namespaces.slice(0, VALUE_CAP_TOP);
  const params: Record<string, string | number> = {
    since: snap.since, mode: snap.mode, cap: snap.cap, overCap: snap.overCap, refused: snap.refused, topCount: topRows.length,
  };
  topRows.forEach((n, i) => {
    params[`ns${i}`] = n.namespace; params[`nsCount${i}`] = n.overCap; params[`nsExempt${i}`] = n.exempt ? 1 : 0;
  });
  const top = topRows.map((n) => `${n.namespace}=${n.overCap}${n.exempt ? ' (exempt)' : ''}`).join(', ');
  if (snap.refused > 0) {
    return {
      id: 'value-cap', label, status: 'attention', code: 'refused', params,
      detail: `On this server, since it started at ${snap.since}: ${snap.refused} write(s) over the ${snap.cap}-byte cap were refused (OPENWOP_HOSTEXT_VALUE_CAP_MODE=enforce). Collections: ${top}.`,
      action: 'That data was not saved. Read the hostext_value_over_cap errors (collection and size, never the value) and report the writer; set OPENWOP_HOSTEXT_VALUE_CAP_MODE=warn to store such writes again.',
    };
  }
  if (snap.overCap > 0) {
    return {
      id: 'value-cap', label, status: 'info', code: 'over-cap', params,
      detail: `On this server, since it started at ${snap.since}: ${snap.overCap} write(s) over the ${snap.cap}-byte cap, all stored. Collections: ${top}.`,
    };
  }
  return {
    id: 'value-cap', label, status: 'ok', code: 'clean', params,
    detail: `On this server, since it started at ${snap.since}: no write was over the ${snap.cap}-byte cap.`,
  };
}

/** "5 minutes", "24 hours", "4 hours", "90 minutes". */
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * ADR 1167 D2 + ADR 1201 + ADR 1218 D4 + ADR 1242 D4 — the `backups` check.
 *
 * With no report (or on the evaluation tier, which has no targets) it is
 * today's `unknown`. With an operator's backup report it is `info`
 * (`reported-fresh`) or `attention`: `report-stale` when no report has arrived
 * within the tier's window (the reporting job stopped, so the backup is
 * unobservable), else `backup-stale` when the reported backup is too old. It is
 * NEVER `ok`: a report is the operator's statement, not something this process
 * observed. Drills are the separate `restore-drill` check (ADR 1242 D4), so a
 * failed drill can no longer hide a stale backup.
 */
export function backupsCheck(recovery: ResolvedRecoveryTier, obs: RecoveryObservations, now: Date): DataHealthCheck {
  const rt = recovery.targets;
  const label = 'Backups and restore';
  if (!rt) {
    return {
      id: 'backups', label, status: 'unknown', code: 'unobservable',
      detail: 'The app cannot see whether your database is backed up, or whether a restore works.',
      action: 'Run scripts/restore-drill.sh against a scratch database and keep the report. See deploy/RESTORE.md.',
    };
  }
  const drillCommand = restoreDrillCommand(recovery);
  const maxAgeHours = rt.newestBackupMaxAgeHours;
  const hoursSince = (iso: string): number => Math.floor((now.getTime() - Date.parse(iso)) / HOUR_MS);
  const { backup } = obs;

  if (backup) {
    const ageHours = hoursSince(backup.newestBackupAt);
    const reportAgeHours = hoursSince(backup.reportedAt);
    const backupOld = now.getTime() - Date.parse(backup.newestBackupAt) > maxAgeHours * HOUR_MS;
    const reportOld = now.getTime() - Date.parse(backup.reportedAt) > maxAgeHours * HOUR_MS;
    // A report that stopped arriving is named first: it means the scheduled
    // check itself stopped, and the backup's age is then only as old as the
    // last report (a backup is never newer than the report that carried it).
    if (reportOld) {
      return {
        id: 'backups', label, status: 'attention', code: 'report-stale',
        params: { ageHours, reportAgeHours, maxAgeHours, source: backup.source, newestBackupAt: backup.newestBackupAt },
        detail: `No backup has been reported for ${reportAgeHours} hours. The last report named a backup from ${backup.newestBackupAt}, and the ${recovery.tier} tier allows at most ${maxAgeHours} hours.`,
        action: `Check that the daily scripts/backup-age.sh --pack ${backup.source} --report-to job still runs.`,
      };
    }
    if (backupOld) {
      return {
        id: 'backups', label, status: 'attention', code: 'backup-stale',
        params: { ageHours, reportAgeHours, maxAgeHours, source: backup.source, newestBackupAt: backup.newestBackupAt },
        detail: `The newest backup reported (by ${backup.source}) is ${ageHours} hours old. The ${recovery.tier} tier allows at most ${maxAgeHours} hours.`,
        action: 'Check that your backups are still being taken, then run scripts/backup-age.sh --report-to again.',
      };
    }
    return {
      id: 'backups', label, status: 'info', code: 'reported-fresh',
      params: { ageHours, maxAgeHours, source: backup.source, newestBackupAt: backup.newestBackupAt },
      detail: `You reported a backup (by ${backup.source}) taken ${ageHours} hours ago, within the ${maxAgeHours} hours the ${recovery.tier} tier allows. This is your report; the app cannot see backups itself.`,
    };
  }
  // No backup report. A drill report alone says nothing about how old the newest backup is.
  return {
    id: 'backups', label, status: 'unknown', code: 'unobservable-targets',
    params: { tier: recovery.tier, rpoMinutes: Math.round(rt.rpoSeconds / 60), rtoMinutes: rt.rtoMinutes, drillBudgetMinutes: rt.drillRestoreBudgetMinutes, ...(recovery.tier === 'small-team' ? { pitr: recovery.pitr ? 'on' : 'off' } : {}) },
    detail: `The app cannot see whether your database is backed up, or whether a restore works. The ${recovery.tier} tier targets at most ${formatMinutes(Math.round(rt.rpoSeconds / 60))} of lost data and serving again within ${formatMinutes(rt.rtoMinutes)}.`,
    action: `Run ${drillCommand} against a scratch database and keep the report. It fails if the restore takes longer than ${formatMinutes(rt.drillRestoreBudgetMinutes)}. See deploy/RESTORE.md.`,
  };
}

/** The drill command for this tier; a command is code, never translated. */
function restoreDrillCommand(recovery: ResolvedRecoveryTier): string {
  const pitrFlag = recovery.tier === 'small-team' ? ` --pitr ${recovery.pitr ? 'on' : 'off'}` : '';
  return `scripts/restore-drill.sh --tier ${recovery.tier}${pitrFlag}`;
}

/**
 * ADR 1242 D4 — the `restore-drill` check, split out of `backups`. Reported only
 * on a tier with targets (the evaluation tier has no drill schedule). A failed
 * newest drill is `drill-failed`; a drill older than DRILL_OVERDUE_DAYS is
 * `drill-overdue`; a recent passing drill is `fresh`; no report is
 * `none-reported`. It is never `ok`: a drill report is the operator's statement.
 */
export function restoreDrillCheck(recovery: ResolvedRecoveryTier, obs: RecoveryObservations, now: Date): DataHealthCheck {
  const label = 'Restore drill';
  const drillCommand = restoreDrillCommand(recovery);
  // The page builds the same command from these.
  const commandParams = { tier: recovery.tier, ...(recovery.tier === 'small-team' ? { pitr: recovery.pitr ? 'on' : 'off' } : {}) };
  const { drill } = obs;
  if (!drill) {
    return {
      id: 'restore-drill', label, status: 'info', code: 'none-reported',
      params: { ...commandParams, overdueDays: DRILL_OVERDUE_DAYS },
      detail: 'No restore drill has been reported. Drills are due every quarter.',
      action: `Run ${drillCommand} --newest-backup --report-to <url>. See deploy/RESTORE.md.`,
    };
  }
  if (drill.verdict === 'FAIL') {
    return {
      id: 'restore-drill', label, status: 'attention', code: 'drill-failed',
      params: { ...commandParams, drillAt: drill.at, drillTier: drill.tier },
      detail: `The last restore drill you reported, on ${drill.at}, failed.`,
      action: `Read that drill's report, fix what it names, and run ${drillCommand} --newest-backup again. See deploy/RESTORE.md.`,
    };
  }
  const days = Math.floor((now.getTime() - Date.parse(drill.at)) / DAY_MS);
  if (now.getTime() - Date.parse(drill.at) > DRILL_OVERDUE_DAYS * DAY_MS) {
    return {
      id: 'restore-drill', label, status: 'attention', code: 'drill-overdue',
      params: { ...commandParams, drillAt: drill.at, days, overdueDays: DRILL_OVERDUE_DAYS },
      detail: `The last restore drill you reported was ${days} days ago. Drills are due every quarter.`,
      action: `Run ${drillCommand} --newest-backup --report-to <url>. See deploy/RESTORE.md.`,
    };
  }
  return {
    id: 'restore-drill', label, status: 'info', code: 'fresh',
    params: { ...commandParams, drillAt: drill.at, days, overdueDays: DRILL_OVERDUE_DAYS, ...(drill.targetsMet ? { targetsMet: drill.targetsMet } : {}) },
    detail: `You reported a passing restore drill ${days} days ago. This is your report; the app did not observe the drill.`,
  };
}

export function formatMinutes(min: number): string {
  if (min >= 60 && min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'}`;
  return `${min} minute${min === 1 ? '' : 's'}`;
}

/**
 * ADR 1201 D2a — the `recovery-tier` check. It reports the declaration and
 * compares it only with what this process can observe (the database kind and
 * the ADR 1167 profile). The tier's substance is unobservable, so the check is
 * never `ok`.
 */
export function recoveryTierCheck(
  r: ReturnType<typeof resolveRecoveryTier>,
  o: { kind: 'postgres' | 'sqlite'; profile: 'production' | 'evaluation'; durableBlob: boolean; kms: boolean },
): DataHealthCheck {
  const id = 'recovery-tier';
  const label = 'Recovery tier';
  const pitrNote = r.tier === 'small-team' ? (r.pitr ? ' Point-in-time recovery is declared on.' : ' Point-in-time recovery is off.') : '';
  if (r.tier === 'evaluation') {
    return {
      // UX grade fix RT-1 — `database` lets the page pick the right action: an
      // evaluation install already on Postgres is not told to "use Postgres".
      id, label, status: 'info', code: 'evaluation', params: { declared: r.declared ? 'yes' : 'no', database: o.kind },
      detail: `${r.declared ? 'This install declares' : 'This install runs at'} the evaluation tier. No backup is assumed and no recovery target is promised: a lost disk is lost data.`,
      action: o.kind === 'postgres'
        ? 'Declare OPENWOP_RECOVERY_TIER=small-team (daily backups, no extra spend) or production. See deploy/RESTORE.md.'
        : 'For a team that keeps its data, move to Postgres and declare OPENWOP_RECOVERY_TIER=small-team. See deploy/RESTORE.md.',
    };
  }
  if (r.tier === 'production' && o.profile !== 'production') {
    const missing = [!o.kms ? 'OPENWOP_BYOK_KMS_KEY' : null, !o.durableBlob ? 'OPENWOP_SURFACE_BLOB' : null].filter((x): x is string => x !== null);
    return {
      id, label, status: 'attention', code: 'production-unmet', params: { missing: missing.join(', ') },
      detail: `This install declares the production tier, but the app sees the evaluation profile: ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set.`,
      action: 'Configure the missing settings, or declare OPENWOP_RECOVERY_TIER=small-team until you do. A production backup is no use without the key and the files it refers to.',
    };
  }
  if (r.tier === 'small-team' && o.kind !== 'postgres') {
    return {
      id, label, status: 'attention', code: 'small-team-sqlite',
      detail: 'This install declares the small-team tier, but runs on SQLite. The tier\'s backups, targets and restore drill all assume Postgres.',
      action: 'Point OPENWOP_STORAGE_DSN at Postgres, or declare OPENWOP_RECOVERY_TIER=evaluation.',
    };
  }
  if (!r.declared) {
    return {
      id, label, status: 'info', code: 'assumed', params: { tier: r.tier },
      detail: `No recovery tier is declared, so the ${r.tier} tier is assumed.${pitrNote}`,
      action: 'Declare it: set OPENWOP_RECOVERY_TIER to small-team or production, to match how your database is set up. See deploy/RESTORE.md.',
    };
  }
  return {
    id, label, status: 'info', code: 'declared', params: { tier: r.tier, pitr: r.pitr ? 'on' : 'off' },
    detail: `This install declares the ${r.tier} tier.${pitrNote} The app cannot see your backups, point-in-time recovery or standby, so the restore drill is the proof.`,
    ...(r.tier === 'small-team' ? { action: `This tier's limits: a zone outage keeps the database down until the zone returns or the last backup is restored elsewhere${r.pitr ? '' : ', and up to a day of writes can be lost'}.` } : {}),
  };
}

/**
 * ADR 1211 D6 — `asset-owner-scope`: whether the owner backfill has completed a pass,
 * and that pass's counts (stamped by source, ambiguous, unresolved). Off while
 * `OPENWOP_ASSET_SCOPE` is `off` (the backfill does not run). Unresolved and
 * ambiguous rows stay readable by the whole workspace; the residue is the input to
 * the ADR's OQ-1 decision. A row that cannot be read is `unknown`, not a failure.
 */
export async function assetOwnerScopeCheck(): Promise<DataHealthCheck> {
  const label = 'Asset owner scope';
  const mode = assetScopeMode();
  let p: Awaited<ReturnType<typeof readAssetScopeBackfillProgress>>;
  try { p = await readAssetScopeBackfillProgress(); } catch {
    return { id: 'asset-owner-scope', label, status: 'unknown', code: 'unreadable', detail: 'The asset owner backfill progress could not be read.', action: 'Check the server log, then reload this page.' };
  }
  if (mode === 'off') {
    return { id: 'asset-owner-scope', label, status: 'info', code: 'off', detail: 'OPENWOP_ASSET_SCOPE is off: asset reads are not scoped to their org or project, and the owner backfill does not run.' };
  }
  const last = p?.lastPass;
  if (!last) {
    const c = p?.counts;
    return { id: 'asset-owner-scope', label, status: 'info', code: 'running', params: { mode, stamped: c ? c.stamped.library + c.stamped.run + c.stamped.refs : 0 }, detail: `The asset owner backfill has not completed a pass yet (OPENWOP_ASSET_SCOPE=${mode}).` };
  }
  const c = last.counts;
  const stamped = c.stamped.library + c.stamped.run + c.stamped.refs;
  const params = { mode, stamped, library: c.stamped.library, run: c.stamped.run, refs: c.stamped.refs, ambiguous: c.ambiguous, unresolved: c.unresolved, completedAt: last.completedAt };
  const residue = c.ambiguous + c.unresolved;
  return residue > 0
    ? { id: 'asset-owner-scope', label, status: 'info', code: 'residue', params, detail: `The last pass (completed ${last.completedAt}) stamped ${stamped} file(s) (${c.stamped.library} from the library, ${c.stamped.run} from runs, ${c.stamped.refs} from references); ${c.unresolved} could not be resolved and ${c.ambiguous} were ambiguous. Those stay readable by the whole workspace.` }
    : { id: 'asset-owner-scope', label, status: 'ok', code: 'complete', params, detail: `The last pass (completed ${last.completedAt}) stamped ${stamped} file(s); none was left unresolved or ambiguous.` };
}

/**
 * The `secret-keys` census (grade KEY-2): reads and opens every stored secret,
 * so it is deep-only on the page. The alert pass runs it on its own, longer
 * cadence (ADR 1242 P1b, `alertPass.ts`). Null when no local keyring is
 * configured: there is nothing to check.
 */
export async function secretKeysCensusCheck(storage: Storage): Promise<DataHealthCheck | null> {
  let ring: ReturnType<typeof getLocalKeyring> | null = null;
  try { ring = getLocalKeyring(); } catch { /* resolver not configured: no check */ }
  if (ring === null) return null;
  try {
    return secretKeysCheck(await countRowsByKeyId(storage, ring), [...ring.keys.keys()]);
  } catch (err) {
    log.warn('data_health_secret_keys_failed', { error: err instanceof Error ? err.message : String(err) });
    return { id: 'secret-keys', label: 'Encryption keys for stored secrets', status: 'unknown', code: 'failed', detail: 'The stored secrets could not be counted by key.', action: 'Read the server log (data_health_secret_keys_failed).' };
  }
}

/** ADR 1242 D6/D7 — the delivery forms an install may declare. */
export const ALERT_DELIVERY_FORMS = ['gcp-monitoring', 'cloudwatch', 'azure-monitor', 'notifier', 'notifier-home', 'otel'] as const;

/** The declared delivery, or null when unset. Throws on a value that is not a
 *  known form, so the boot check fails closed rather than reporting a guess. */
export function parseAlertDelivery(env: NodeJS.ProcessEnv): (typeof ALERT_DELIVERY_FORMS)[number] | null {
  const raw = env.OPENWOP_ALERT_DELIVERY?.trim() ?? '';
  if (raw === '') return null;
  const form = ALERT_DELIVERY_FORMS.find((f) => f === raw);
  if (form === undefined) throw new Error(`OPENWOP_ALERT_DELIVERY must be one of ${ALERT_DELIVERY_FORMS.join(', ')}; got "${raw}" (ADR 1242 D7).`);
  return form;
}

/** A test receipt older than this is stale (D7): ADR 1218 D4's quarterly line. */
export const ALERT_TEST_STALE_DAYS = DRILL_OVERDUE_DAYS;

/** Passes older than this many intervals mean the driver stopped (D7). */
export const EVALUATOR_STALL_INTERVALS = 3;

/**
 * ADR 1242 D7 — the `alerting` check. Never `ok`: the app cannot see whether a
 * platform policy exists or whether anyone received an alert.
 */
export function alertingCheck(
  env: NodeJS.ProcessEnv,
  state: Pick<InstallAlertState, 'passAt'>,
  now: Date,
  intervalMs: number,
  alertTest: AlertTestObservation | null = null,
): DataHealthCheck {
  const label = 'Alerting';
  if (env.OPENWOP_DATA_ALERTS === 'off') {
    return { id: 'alerting', label, status: 'info', code: 'off', detail: 'Data alerts are switched off (OPENWOP_DATA_ALERTS=off), so no alert lines are written.' };
  }
  let delivery: (typeof ALERT_DELIVERY_FORMS)[number] | null = null;
  try { delivery = parseAlertDelivery(env); } catch { /* the boot check refuses an unknown form */ }
  if (delivery === null) {
    return { id: 'alerting', label, status: 'unknown', code: 'unobservable', detail: 'No alert delivery is declared, so nobody is told when a check here needs attention.', action: 'Run your deploy pack\'s alert step, then set OPENWOP_ALERT_DELIVERY to the delivery it set up.' };
  }
  const intervalMinutes = Math.round(intervalMs / 60_000);
  if (state.passAt !== null && now.getTime() - state.passAt > EVALUATOR_STALL_INTERVALS * intervalMs) {
    const minutes = Math.floor((now.getTime() - state.passAt) / 60_000);
    return {
      id: 'alerting', label, status: 'attention', code: 'evaluator-stalled',
      params: { delivery, lastPassAt: new Date(state.passAt).toISOString(), minutes, intervalMinutes },
      detail: `The last alert pass ran ${minutes} minute(s) ago; passes are due every ${intervalMinutes} minute(s).`,
      action: 'Check the scheduler that calls the alerts evaluate endpoint.',
    };
  }
  // P5 — a person's report that both test alerts arrived. The older of the two
  // receipts dates the test: both must be recent for `tested`.
  if (alertTest !== null) {
    const receivedAt = Math.min(Date.parse(alertTest.receivedAt.page), Date.parse(alertTest.receivedAt.ticket));
    const days = Math.floor((now.getTime() - receivedAt) / 86_400_000);
    const params = {
      delivery, intervalMinutes, testedAt: new Date(receivedAt).toISOString(), days,
      pageSeconds: Math.round((Date.parse(alertTest.receivedAt.page) - Date.parse(alertTest.at)) / 1000),
      ticketSeconds: Math.round((Date.parse(alertTest.receivedAt.ticket) - Date.parse(alertTest.at)) / 1000),
    };
    if (days > ALERT_TEST_STALE_DAYS) {
      return {
        id: 'alerting', label, status: 'attention', code: 'test-stale', params,
        detail: `The last test alert was reported received ${days} day(s) ago; tests are due every quarter.`,
        action: 'Run scripts/alert-test.sh, then report when each alert arrived.',
      };
    }
    return {
      id: 'alerting', label, status: 'info', code: 'tested', params,
      detail: `An operator reported receiving both test alerts ${days} day(s) ago (page after ${params.pageSeconds} s, ticket after ${params.ticketSeconds} s). This is their report: the app has not seen an alert arrive.`,
    };
  }
  return {
    id: 'alerting', label, status: 'info', code: 'declared',
    params: { delivery, intervalMinutes, ...(state.passAt !== null ? { lastPassAt: new Date(state.passAt).toISOString() } : {}) },
    detail: state.passAt === null
      ? `Alerts are declared as delivered by ${delivery}. No alert pass has run yet.`
      : `Alerts are declared as delivered by ${delivery}. This is your declaration: the app has not seen an alert arrive.`,
  };
}

/**
 * ADR 1225 D5 (VEC-10) — how a vector search runs on this server. Cheap: env,
 * in-process counters and, on pgvector, one catalog read (never a scan).
 *  - pgvector: `ann` with a valid HNSW index, `exact` without one,
 *    `extension-missing` under the `keyword` fallback.
 *  - a backend whose declared profile is `indexed` (an operator adapter): `indexed`.
 *  - a full-scan backend: `process-local` when it is not shared across instances
 *    and the host scales out (Cloud Run); else `scan-large` once a namespace this
 *    process scanned reached the warn size, `scan` below it.
 */
async function vectorSearchCheck(env: NodeJS.ProcessEnv): Promise<DataHealthCheck> {
  const label = 'Vector search';
  try {
    const backend = resolveBackendId('vector');
    if (backend === 'pgvector') {
      const st = await readPgVectorIndexState();
      if (!st) return { id: 'vector-search', label, status: 'unknown', code: 'unreadable', detail: 'The pgvector backend is selected but its state could not be read.', action: 'Check the server log for the vector backend, and that OPENWOP_SURFACE_VECTOR names a registered backend.' };
      if (!st.denseAvailable) {
        return { id: 'vector-search', label, status: 'attention', code: 'extension-missing', detail: 'The vector extension is missing, so search matches keywords only (OPENWOP_VECTOR_PG_ON_MISSING_EXTENSION=keyword).', action: 'Run "CREATE EXTENSION vector;" once as a database superuser, or use a Postgres image that ships pgvector, then restart the server.' };
      }
      return st.validHnswIndexes > 0
        ? { id: 'vector-search', label, status: 'ok', code: 'ann', params: { indexes: st.validHnswIndexes }, detail: `pgvector, with ${st.validHnswIndexes} approximate-nearest-neighbour index(es).` }
        : { id: 'vector-search', label, status: 'ok', code: 'exact', detail: 'pgvector, exact search: no approximate index yet (collections are below the size that builds one, or it is turned off).' };
    }
    const profile = surfaceProfile('vector', backend);
    if (!profile) return { id: 'vector-search', label, status: 'unknown', code: 'unreadable', params: { backend }, detail: `The "${backend}" vector backend declares no query cost.`, action: 'Check the server log for the vector backend, and that OPENWOP_SURFACE_VECTOR names a registered backend.' };
    if (profile.queryCost === 'indexed') return { id: 'vector-search', label, status: 'ok', code: 'indexed', params: { backend }, detail: `The "${backend}" vector backend searches an index.` };
    if (!profile.sharedAcrossInstances && Boolean(env.K_SERVICE)) {
      return { id: 'vector-search', label, status: 'attention', code: 'process-local', params: { backend }, detail: `Vectors are kept in each server instance's memory ("${backend}"), and this host runs several instances, so each sees different vectors and all are lost on restart.`, action: 'Set OPENWOP_SURFACE_VECTOR=pgvector (or durable).' };
    }
    const rows = largestScannedVectorNamespace();
    const warnRows = vectorScanWarnRows();
    if (rows >= warnRows) {
      const maxRows = vectorScanMaxRows();
      const limit = vectorScanLimitMode();
      return { id: 'vector-search', label, status: 'attention', code: 'scan-large', params: { backend, rows, warnRows, maxRows, limit }, detail: `Every search on the "${backend}" vector backend reads a whole collection, and one has ${rows} vectors (warning at ${warnRows}; writes past ${maxRows} are ${limit === 'enforce' ? 'refused' : 'only logged'}).`, action: 'Use pgvector (OPENWOP_SURFACE_VECTOR=pgvector) for collections this large.' };
    }
    return { id: 'vector-search', label, status: 'info', code: 'scan', params: { backend, rows, warnRows }, detail: `Every search on the "${backend}" vector backend reads a whole collection; the largest this server has searched has ${rows} vectors (warning at ${warnRows}).` };
  } catch {
    return { id: 'vector-search', label, status: 'unknown', code: 'unreadable', detail: 'The vector backend state could not be read.', action: 'Check the server log for the vector backend, and that OPENWOP_SURFACE_VECTOR names a registered backend.' };
  }
}

/** ADR 1225 D5 — what embeds a new collection when its workspace picks no provider. */
function searchEmbedderCheck(env: NodeJS.ProcessEnv): DataHealthCheck {
  const label = 'Search embedder';
  let configured = false;
  try { configured = parseHostEmbedderConfig(env) !== null; } catch { /* an unsupported value: boot reports it; no operator embedder here */ }
  return configured
    ? { id: 'search-embedder', label, status: 'ok', code: 'operator', detail: 'An operator embedding provider is configured, so new collections search by meaning.' }
    : { id: 'search-embedder', label, status: 'info', code: 'keyword', detail: 'No operator embedding provider is configured: new collections match keywords unless a workspace picks its own provider.' };
}

/**
 * ADR 1221 P2b — the latest daily class report: what a sweep by retention class
 * would select. Never attention: nothing is deleted until an operator confirms
 * (P3–P4), so a large count is information, not an incident.
 */
export function classRetentionCheck(report: RetentionClassReport | null): DataHealthCheck {
  const label = 'Retention classes';
  if (!report) return { id: 'class-retention', label, status: 'info', code: 'not-run', detail: 'The daily retention-class report has not run yet. It runs once a UTC day and deletes nothing.' };
  if (report.holdsUnreadable) {
    return { id: 'class-retention', label, status: 'unknown', code: 'holds-unreadable', params: { at: report.generatedAt }, detail: 'The last retention-class report could not read the legal holds, so it counted no expired rows.', action: 'Check the server log for retention_class_report_failed and the retention-hold store.' };
  }
  const sum = (k: 'expired' | 'heldKept' | 'unresolved'): number => report.rows.reduce((a, r) => a + (r[k] ?? 0), 0);
  const expired = sum('expired');
  const heldKept = sum('heldKept');
  const unresolved = sum('unresolved');
  const withExpired = report.rows.filter((r) => (r.expired ?? 0) > 0).length;
  return {
    id: 'class-retention', label, status: 'info', code: 'reported',
    params: { at: report.generatedAt, namespaces: report.rows.length, withExpired, expired, heldKept, unresolved },
    detail: `${report.rows.length} namespaces have a retention class. ${expired} rows in ${withExpired} of them are past their class's window; ${heldKept} are kept by a legal hold and ${unresolved} need their tenant resolved first. Nothing has been deleted.`,
  };
}

/**
 * ADR 1227 D7 — subject rights. From the live registries (every registered
 * eraser has an exporter or a named exemption), the request log (open requests
 * past day 20 or overdue, across workspaces) and the catalog (stores whose
 * personal data leaves only when the workspace is deleted). Counts only: no
 * subject key, tenant id or email. The request counts are read from the log
 * itself, the watch's own read, rather than from a stored copy that could lag it.
 */
export async function subjectRightsCheck(now: number = Date.now()): Promise<DataHealthCheck> {
  const label = 'Subject rights';
  let uncovered: number; let due: { overdue: number; dueSoon: number }; let tenantOnly: number;
  try {
    uncovered = subjectExportCoverage().uncovered.length;
    due = await dsarDueCounts(now);
    tenantOnly = buildDataCatalog().entries.filter((e) => e.declaration?.erasure === 'tenant-only' && e.declaration.pii.length > 0).length;
  } catch {
    return { id: 'subject-rights', label, status: 'unknown', code: 'unreadable', detail: 'The eraser and exporter registries or the request log could not be read.', action: 'Load the page again; if it stays, read the server log for the error.' };
  }
  const params = { uncovered, overdue: due.overdue, dueSoon: due.dueSoon, tenantOnly };
  if (uncovered > 0) {
    return { id: 'subject-rights', label, status: 'attention', code: 'uncovered', params, detail: `${uncovered} registered eraser(s) have no exporter and no named exemption: a person can have that data deleted but cannot see it first.`, action: 'Register an exporter for each (registerSubjectExporter) or name the exemption with its reason. See the runbook "data subject-rights uncovered".' };
  }
  if (due.overdue + due.dueSoon > 0) {
    return { id: 'subject-rights', label, status: 'attention', code: 'requests-due', params, detail: `${due.overdue} data subject request(s) are past their due date and ${due.dueSoon} are past day 20.`, action: 'Answer them from each workspace\'s privacy requests. See the runbook "data subject-rights requests-due".' };
  }
  if (tenantOnly > 0) {
    return { id: 'subject-rights', label, status: 'info', code: 'tenant-only', params, detail: `Every eraser has an exporter and no request is past day 20. ${tenantOnly} store(s) hold personal data that is removed only when the workspace is deleted.` };
  }
  return { id: 'subject-rights', label, status: 'ok', code: 'clean', params, detail: 'Every eraser has an exporter and no request is past day 20.' };
}
