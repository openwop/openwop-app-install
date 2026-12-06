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
import { resolveBackendId, MEMORY_BACKEND } from '../../host/surfaceBackends.js';
import { countInlineMediaBytes, mediaBytesTarget } from '../../host/inMemorySurfaces.js';
import { assetScopeMode } from '../../host/assetAccess.js';
import { readAssetScopeBackfillProgress } from '../../host/assetOwnerBackfill.js';
import { readLastOrphanReport } from '../../host/orphanScan.js';
import { readDeleteEngineSummary, daysWithoutDiff, daysSinceLastDiff, REF2B_MIN_COMPLETE_COMPARES } from '../../host/deleteEngine.js';
import { measureStoreShape, type StoreShapeSection } from '../../host/storeShape.js';
import { loadAnalyticsEngine } from '../../host/analytics/analyticsEngine.js';
import { analyticsExportSettings, analyticsExportSwitch, readAnalyticsExportState } from '../../host/analytics/analyticsExporter.js';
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
import { dbShadowSnapshot, lastRlsShadowReconcile, readPgRlsMode, type DbShadowSnapshot, type PgRlsMode, type RlsShadowReconcileResult } from '../../storage/postgres/rlsShadowPolicies.js';
import type { DbIsolationPosture } from '../../storage/isolationPosture.js';
import { resolveRecoveryTier, type RecoveryTargets, type RecoveryTier } from '../../host/recoveryTier.js';
import { hostExtSchemaSnapshot, type HostExtSchemaSnapshot } from '../../host/hostExtSchema.js';

const log = createLogger('data-health');

export type DataHealthStatus = 'ok' | 'attention' | 'unknown' | 'info';

export interface DataHealthCheck {
  id: string;
  /** Short name, in the operator's words. */
  label: string;
  status: DataHealthStatus;
  /** Stable machine code for WHICH outcome this is, per check id. The page
   *  localizes from `id` + `code` + `params`; `detail`/`action` are the English
   *  rendering the doctor script prints. A new code is a new UI string. */
  code: string;
  /** Values the localized text interpolates. Numbers and plain identifiers only. */
  params?: Record<string, string | number>;
  /** One sentence: what was observed. */
  detail: string;
  /** What to do about it. Present for `attention` and `unknown`. */
  action?: string;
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
}

const storageKind = (env: NodeJS.ProcessEnv): 'postgres' | 'sqlite' => {
  const dsn = env.OPENWOP_STORAGE_DSN ?? '';
  return dsn.startsWith('postgres://') || dsn.startsWith('postgresql://') ? 'postgres' : 'sqlite';
};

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
  checks.push(kind === 'postgres'
    ? { id: 'database', label: 'Database', status: 'ok', code: 'postgres', detail: 'Running on Postgres.' }
    : { id: 'database', label: 'Database', status: 'attention', code: 'sqlite', detail: 'Running on SQLite, the evaluation database.', action: 'For production, point OPENWOP_STORAGE_DSN at a Postgres database.' });

  // ── recovery: NOT observable from inside the app ──
  // ADR 1201 — the check still never turns green; it now carries the tier's
  // targets so the operator knows what the drill must show.
  const recovery = resolveRecoveryTier(env);
  const rt = recovery.targets;
  checks.push(rt
    ? {
      id: 'backups',
      label: 'Backups and restore',
      status: 'unknown',
      code: 'unobservable-targets',
      params: { tier: recovery.tier, rpoMinutes: Math.round(rt.rpoSeconds / 60), rtoMinutes: rt.rtoMinutes, drillBudgetMinutes: rt.drillRestoreBudgetMinutes, ...(recovery.tier === 'small-team' ? { pitr: recovery.pitr ? 'on' : 'off' } : {}) },
      detail: `The app cannot see whether your database is backed up, or whether a restore works. The ${recovery.tier} tier targets at most ${formatMinutes(Math.round(rt.rpoSeconds / 60))} of lost data and serving again within ${formatMinutes(rt.rtoMinutes)}.`,
      action: `Run scripts/restore-drill.sh --tier ${recovery.tier}${recovery.tier === 'small-team' ? ` --pitr ${recovery.pitr ? 'on' : 'off'}` : ''} against a scratch database and keep the report. It fails if the restore takes longer than ${formatMinutes(rt.drillRestoreBudgetMinutes)}. See deploy/RESTORE.md.`,
    }
    : {
      id: 'backups',
      label: 'Backups and restore',
      status: 'unknown',
      code: 'unobservable',
      detail: 'The app cannot see whether your database is backed up, or whether a restore works.',
      action: 'Run scripts/restore-drill.sh against a scratch database and keep the report. See deploy/RESTORE.md.',
    });

  // ── object storage ──
  checks.push(durableBlob
    ? { id: 'object-storage', label: 'Object storage', status: 'ok', code: 'configured', params: { backend: blobBackend }, detail: `Files use the "${blobBackend}" object store.` }
    : { id: 'object-storage', label: 'Object storage', status: 'attention', code: 'none', detail: 'No object store is configured, so files are kept in the database.', action: 'Set OPENWOP_SURFACE_BLOB to s3 or gcs. See deploy/README.md.' });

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
  const open = conversions.jobs.filter((j) => j.status !== 'done');
  const failing = open.filter((j) => j.lastError !== null);
  if (conversions.paused) {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'attention', code: 'paused', detail: 'Data conversions are paused.', action: 'Resume them here, or clear OPENWOP_BACKFILL_PAUSED.' });
  } else if (failing.length > 0) {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'attention', code: 'failing', params: { count: failing.length, ids: failing.map((j) => j.id).join(', ') }, detail: `${failing.length} conversion(s) are failing: ${failing.map((j) => j.id).join(', ')}.`, action: 'Check the server log for backfill_batch_failed. They retry automatically.' });
  } else if (open.length > 0) {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'info', code: 'running', params: { open: open.length, total: conversions.jobs.length }, detail: `${open.length} of ${conversions.jobs.length} conversion(s) are still running in the background.`, action: 'Do not upgrade past a required stop until they finish.' });
  } else {
    checks.push({ id: 'conversions', label: 'Data conversions', status: 'ok', code: conversions.jobs.length === 0 ? 'none' : 'done', params: { total: conversions.jobs.length }, detail: conversions.jobs.length === 0 ? 'No conversions are registered.' : `All ${conversions.jobs.length} conversion(s) are complete.` });
  }

  // ── media placement ──
  const target = mediaBytesTarget();
  if (opts.deep) {
    const media = await countInlineMediaBytes();
    if (media.rows === 0) {
      checks.push({ id: 'media-bytes', label: 'Media files', status: target === 'blob' ? 'ok' : 'info', code: target === 'blob' ? 'all-external' : 'none-stored', params: { external: media.external }, detail: target === 'blob' ? `All ${media.external} media file(s) are in object storage.` : 'No media files are stored.' });
    } else if (target === 'blob') {
      checks.push({ id: 'media-bytes', label: 'Media files', status: 'info', code: 'moving', params: { rows: media.rows, kb: Math.round(media.bytes / 1024) }, detail: `${media.rows} media file(s) (${Math.round(media.bytes / 1024)} KB) are still in the database and are being moved to object storage.` });
    } else {
      checks.push({ id: 'media-bytes', label: 'Media files', status: 'attention', code: 'in-database', params: { rows: media.rows, kb: Math.round(media.bytes / 1024) }, detail: `${media.rows} media file(s) (${Math.round(media.bytes / 1024)} KB) are stored in the database.`, action: 'Configure object storage. They move automatically once it is set.' });
    }

    // ── tenant keys (ADR 1165) ──
    const missing = await deps.storage.countRowsMissingTenant();
    const total = Object.values(missing).reduce((a, b) => a + b, 0);
    checks.push(total === 0
      ? { id: 'tenant-keys', label: 'Tenant keys on run data', status: 'ok', code: 'complete', detail: 'Every run record and audit record carries its tenant.' }
      : { id: 'tenant-keys', label: 'Tenant keys on run data', status: 'info', code: 'filling', params: { total }, detail: `${total} older record(s) are still being tagged with their tenant.` });
  } else {
    checks.push({ id: 'media-bytes', label: 'Media files', status: 'info', code: target === 'blob' ? 'target-blob' : 'target-inline', detail: target === 'blob' ? 'New media files go to object storage.' : 'New media files are stored in the database.', ...(target === 'blob' ? {} : { action: 'Configure object storage to move them out.' }) });
  }

  // ── asset owner scope (ADR 1211 D6): the backfill's progress, one host row ──
  checks.push(await assetOwnerScopeCheck());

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

  // ── analytics export (ADR 1192): engine, backlog, last export ──
  checks.push(await analyticsExportCheck(deps.storage, env, now));

  // ── deletes (ADR 1188): the catalog delete engine in COMPARE mode, one kv row ──
  // Info-level only: compare mode deletes nothing, so a diff is evidence for the
  // REF-2b switch-over (14 days with zero diff per collection), not an alarm.
  const del = await readDeleteEngineSummary(deps.storage);
  if (!del) {
    checks.push({ id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'not-run', detail: 'No delete has been compared against the data catalog on this install yet. Each delete is compared after it finishes; OPENWOP_DELETE_ENGINE_COMPARE=false turns it off.' });
  } else {
    const days = daysSinceLastDiff(del, now.getTime());
    const references = Object.keys(del.byReference).length;
    // Review HIGH-1: how many compares actually finished. An incomplete compare
    // (a reference not reached, suspect, or cut short) is never evidence of a
    // clean cascade, and `cleanDays` (the REF-2b bar) stays 0 until
    // REF2B_MIN_COMPLETE_COMPARES complete compares land in its window.
    const cleanDays = daysWithoutDiff(del, now.getTime());
    const params = {
      compares: del.compares, withDiff: del.withDiff, references, days, since: del.since, skipped: del.skipped,
      complete: del.complete, incomplete: del.incomplete, completeInWindow: del.completeInWindow, cleanDays,
      minComplete: REF2B_MIN_COMPLETE_COMPARES, ...(del.lastIncompleteAt ? { lastIncompleteAt: del.lastIncompleteAt } : {}),
      unverified: del.withUnverified, ...(del.lastUnverifiedAt ? { lastUnverifiedAt: del.lastUnverifiedAt } : {}),
    };
    // ADR 1188 grade fix — a reference the nightly orphan scan has not marked
    // verified keeps its compare incomplete; say why, only when it happened.
    const unverifiedTail = del.withUnverified > 0
      ? ` ${del.withUnverified} compare(s) had references not yet marked verified; they stay incomplete until the nightly orphan scan has marked those references verified.`
      : '';
    const finished = ` ${del.complete} of them fully checked, ${del.incomplete} incomplete (a reference not reached, suspect or cut short), which never count as clean.${unverifiedTail}`;
    // DEL-11 — `clean` only when a compare actually finished a full check, and
    // none was incomplete since (the TDW-3 rule): zero diffs over compares that
    // never fully checked is `unverified`, never `clean`.
    const fullyChecked = del.complete > 0 && del.completeInWindow > 0;
    checks.push(del.withDiff > 0
      ? { id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'diff', params, detail: `${del.withDiff} of ${del.compares} compared delete(s) since ${del.since} left rows the data catalog says should have been deleted, cleared or refused, across ${references} reference(s). Last difference ${days} day(s) ago.${finished}`, action: 'Nothing was deleted. Read the delete_engine_compare log lines (ADR 1188).' }
      : fullyChecked
        ? { id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'clean', params, detail: `${del.compares} compared delete(s) since ${del.since} left nothing the data catalog's declared cascades forbid.${finished}` }
        : { id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'unverified', params, detail: `${del.compares} compared delete(s) since ${del.since} found no difference, but none was fully checked since the last incomplete one, so they do not count as clean.${finished}` });
  }

  // ── tenant context on transactions (ADR 1189, ISO-5) ──
  checks.push(tenantContextCheck(kind, env));
  // ── collection schemas (ADR 1182 P5, plan DOC-7): writes and reads that did not match. ──
  checks.push(collectionSchemaCheck(hostExtSchemaSnapshot()));

  // ── database isolation posture (ADR 1185 ISO-12, observe half): catalog only ──
  // One catalog read serves both checks below.
  const posture: DbIsolationPosture = deps.storage.dbIsolationPosture ? await deps.storage.dbIsolationPosture() : { backend: 'sqlite' };
  checks.push(await dbIsolationPostureCheck({ dbIsolationPosture: async () => posture }));

  // ── tenant isolation shadow (ADR 1185 ISO-6): log-only, changes no result ──
  checks.push(rlsShadowCheck(kind, { posture, env }));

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
  // ── recovery tier (ADR 1201 D2a): declared vs observed vs targets. Never `ok`. ──
  checks.push(recoveryTierCheck(recovery, { kind, profile, durableBlob, kms: kms !== '' }));

  const summary: Record<DataHealthStatus, number> = { ok: 0, attention: 0, unknown: 0, info: 0 };
  for (const c of checks) summary[c.status] += 1;

  return {
    generatedAt: now.toISOString(),
    appVersion: APP_VERSION,
    install: await readInstallProvenance(deps.storage),
    profile,
    conversions,
    checks,
    summary,
    recovery: {
      tier: recovery.tier, declared: recovery.declared, pitr: recovery.pitr, pitrDeclared: recovery.pitrDeclared,
      targets: recovery.targets, observed: { database: kind, profile }, limits: recovery.limits,
    },
    ...(opts.deep ? { storeShape: await readStoreShape(deps.storage) } : {}),
  };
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
    const ageMs = (iso: string | null | undefined): number => (iso ? now.getTime() - Date.parse(iso) : 0);
    const nonAnonMs = ageMs(backlog.oldestNonAnonCreatedAt);
    const oldestMs = ageMs(backlog.oldestCreatedAt);
    const behind = backlog.oldestNonAnonCreatedAt !== undefined
      ? nonAnonMs > 2 * settings.intervalMs || oldestMs > settings.anonHoldHours * 3_600_000 + 2 * settings.intervalMs
      : oldestMs > (settings.anonHoldHours + 1) * 3_600_000;
    const waitedMs = Math.max(nonAnonMs, backlog.oldestNonAnonCreatedAt !== undefined ? oldestMs - settings.anonHoldHours * 3_600_000 : oldestMs);
    if (backlog.pending > 0 && behind) {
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
  };
  const aborted = c.abortedRequests.transactions + c.abortedRequests.statements;
  const stmtTotal = c.statements.tenant + c.statements.bypass + c.statements.none;
  return {
    id: 'tenant-context', label, status: 'info', code: 'counting', params,
    detail: `Since ${c.since}: ${c.transactions.tenant} transaction(s) carried a tenant, ${c.transactions.bypass} ran as a host job and ${c.transactions.none} carried neither. ${c.statements.none} of ${stmtTotal} single statement(s) outside a transaction had no tenant and no host job, from ${c.untenantedStatementSites.length} call site(s).${params.untenantedStatementSites ? ` Most frequent: ${params.untenantedStatementSites}.` : ''} ${c.afterResponse.transactions + c.afterResponse.statements} ran after their request's response had finished${params.afterResponseSites ? ` (${params.afterResponseSites})` : ''}, and ${c.unbindableTenantIds.transactions + c.unbindableTenantIds.statements} carried a tenant id with a NUL byte; neither was given a tenant.${aborted > 0 ? ` ${aborted} ran for a request whose client disconnected before the response finished (aborted requests, tenant kept).` : ''}${params.foreignLatchedSites ? ` A surface backend's own database refused the tenant setting, so these sites open transactions without it on this instance: ${params.foreignLatchedSites} (read the pg_tenant_context_foreign_latched_off log line).` : ''} Nothing enforces the tenant yet (ADR 1185 ISO-6 onward); these counts are the gap ISO-5c closes.`,
  };
}

/** How many namespaces the `collection-schemas` check names. */
export const COLLECTION_SCHEMA_TOP = 5;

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

/** "5 minutes", "24 hours", "4 hours", "90 minutes". */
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
