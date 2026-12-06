/**
 * `/data-health` (Settings → Deployment → Data health) — superadmin view of how
 * this install's data layer stands (ADR 1167): database, backups, object
 * storage, the secret-wrapping key, retention, background data conversions,
 * media placement and, on a full count, the feature store's shape per
 * namespace (ADR 1180 P1). The recovery tier (ADR 1201) shows what the operator
 * declared, what the app could observe, and the tier's targets, side by side;
 * none of it is marked fine, because the app cannot see backups.
 *
 * Everything shown is the backend's report, the same one `scripts/doctor.mjs`
 * prints. A check the app cannot observe (backups) is shown as "can't check
 * from here", never as fine. The only write is pausing or resuming background
 * data conversions, which is audited.
 *
 * @see docs/adr/1167-data-health.md
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { PageHeader } from '../ui/PageHeader.js';
import { Notice } from '../ui/Notice.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StateCard } from '../ui/StateCard.js';
import { DataTable, type DataColumn } from '../ui/DataTable.js';
import { toast } from '../ui/toast.js';
import { formatBytes, formatDateTime, formatList, formatNumber } from '../i18n/format.js';
import {
  getDataHealth,
  setConversionsPaused,
  DataHealthRequestError,
  type DataConversion,
  type DataHealthCheck,
  type DataHealthReport,
  type DataHealthStatus,
  type StoreShapeGroup,
  type StoreShapeReport,
  type RecoveryReport,
  type RecoveryTier,
} from '../client/dataHealthClient.js';
import { useEffectiveAccessState } from '../client/useEffectiveAccess.js';

// DESIGN.md §5.3: success = fine, warning = act, muted = inert/unobservable.
// `chip--accent` means "working/running" app-wide, so a plain note is the
// neutral chip, not accent. Every chip carries its label (never colour alone).
const CHIP: Record<DataHealthStatus, string> = {
  ok: 'chip chip--success',
  attention: 'chip chip--warning',
  unknown: 'chip chip--muted',
  info: 'chip',
};

function jobChip(j: DataConversion): string {
  if (j.status === 'done') return 'chip chip--success';
  if (j.lastError) return 'chip chip--warning';
  return j.status === 'running' ? 'chip chip--accent' : 'chip chip--muted';
}

type T = (key: string, opts?: Record<string, unknown>) => string;

/** DH3-11 — every secondary count is locale-formatted (`count` itself stays a
 *  number: i18next selects the plural from it). */
const n = (v: unknown): string => formatNumber(Number(v ?? 0));

/** DH3-8 — attention first, then what cannot be checked, then fine, then notes.
 *  `Array.prototype.sort` is stable, so the backend's order holds inside a group. */
const STATUS_ORDER: Record<DataHealthStatus, number> = { attention: 0, unknown: 1, ok: 2, info: 3 };
function sortChecks(checks: readonly DataHealthCheck[]): DataHealthCheck[] {
  return [...checks].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
}

/** DH3-11 — a teardown step id is a code name; show its localized label. Literal
 *  keys so the i18n gate checks them; an id this page predates is shown as is. */
function stepLabel(id: string, t: T): string {
  switch (id) {
    case 'usage-buckets': return t('dhStepUsageBuckets');
    case 'sql-tables': return t('dhStepSqlTables');
    case 'secret-cache': return t('dhStepSecretCache');
    case 'kanban': return t('dhStepKanban');
    case 'owned-workflow-defs': return t('dhStepOwnedWorkflowDefs');
    case 'approval-index': return t('dhStepApprovalIndex');
    case 'hostext': return t('dhStepHostext');
    case 'durable-surfaces': return t('dhStepDurableSurfaces');
    case 'vectors': return t('dhStepVectors');
    case 'active-workspace': return t('dhStepActiveWorkspace');
    case 'toggle-overrides': return t('dhStepToggleOverrides');
    case 'memberships': return t('dhStepMemberships');
    case 'none': return t('dhStepNone');
    default: return id;
  }
}

/** The orphan scan's caveat sentences, each only when it says something: a clean
 *  scan must not end in "0 references could not be checked" (DH-4). Cross-tenant
 *  hits and suspect references (ADR 1181 ORS-4) come first. */
function orphanCaveats(p: Record<string, unknown>, t: T): string[] {
  const out: string[] = [];
  const cross = Number(p.crossTenant ?? 0);
  const suspect = Number(p.suspect ?? 0);
  if (cross > 0) out.push(t('dhOrphansCrossTenant', { count: cross, references: n(p.crossTenantReferences) }));
  if (suspect > 0) out.push(t('dhOrphansSuspect', { count: suspect }));
  // Review (PR #6455): `unchecked` references (rows with no checkable id) could
  // not be checked either. Absent from a report written before it existed.
  const notChecked = Number(p.unresolvable ?? 0) + Number(p.unchecked ?? 0);
  if (notChecked > 0) out.push(t('dhOrphansUnchecked', { count: notChecked }));
  if (Number(p.truncated) > 0) out.push(t('dhOrphansSampled', { count: Number(p.truncated) }));
  return out;
}

/** ADR 1188 review HIGH-1: how many delete compares actually finished. Absent
 *  from a report written before the counters existed. */
function deleteEngineExtras(p: Record<string, unknown>, t: T): string {
  if (typeof p.incomplete !== 'number' || typeof p.complete !== 'number') return '';
  // ADR 1188 grade fix — why a compare stayed incomplete, only when one did.
  const unverified = Number(p.unverified ?? 0);
  return ` ${t('dhDeleteEngineCompleteness', { complete: n(p.complete), incomplete: n(p.incomplete) })}`
    + `${unverified > 0 ? ` ${t('dhDeleteEngineUnverifiedRefs', { count: unverified })}` : ''}`;
}

/** ADR 1189 review: the most frequent untenanted call sites (names from the
 *  code, not translated), then the work that bound no tenant for a counted
 *  reason. Each bucket is absent from a report written before it existed. */
function tenantContextExtras(p: Record<string, unknown>, t: T): string {
  const sites = typeof p.untenantedStatementSites === 'string' ? p.untenantedStatementSites : '';
  const after = Number(p.txAfterResponse ?? 0) + Number(p.stmtAfterResponse ?? 0);
  const nul = Number(p.txUnbindable ?? 0) + Number(p.stmtUnbindable ?? 0);
  // TXC-3 — the client went away mid-request; the tenant was kept and bound.
  const aborted = Number(p.txAborted ?? 0) + Number(p.stmtAborted ?? 0);
  // TXC-8 — foreign-database sites that refused the tenant setting (bare transactions there).
  const foreign = typeof p.foreignLatchedSites === 'string' ? p.foreignLatchedSites : '';
  return `${sites ? ` ${t('dhTenantContextTopSites', { sites })}` : ''}`
    + `${after > 0 || nul > 0 ? ` ${t('dhTenantContextUnbound', { afterResponse: formatNumber(after), unbindable: formatNumber(nul) })}` : ''}`
    + `${aborted > 0 ? ` ${t('dhTenantContextAborted', { count: aborted })}` : ''}`
    + `${foreign ? ` ${t('dhTenantContextForeignLatched', { sites: foreign })}` : ''}`;
}

/** ADR 1185 ISO-6: the app layer (6a), the BYOK global-row census, then the
 *  database layer (6b): its state and what its policies reported. */
function rlsShadowDetail(p: Record<string, unknown>, t: T): string {
  const parts: string[] = [];
  if (p.appLayer === 'log') {
    const cross = Number(p.crossTenant ?? 0);
    if (cross > 0) {
      parts.push(t('dhRlsShadowViolations', { count: cross, since: formatDateTime(String(p.since)), last: formatDateTime(String(p.lastAt || p.since)), tables: String(p.tables ?? '') }));
      if (p.statements) parts.push(t('dhRlsShadowStatements', { statements: String(p.statements) }));
    } else {
      parts.push(t('dhRlsShadowClean', { count: Number(p.inspected ?? 0), since: formatDateTime(String(p.since)) }));
    }
    const global = Number(p.globalRead ?? 0);
    if (global > 0) parts.push(t('dhRlsShadowGlobalRead', { count: global }));
  } else {
    parts.push(t('dhRlsShadowAppOff'));
  }
  switch (p.dbLayer) {
    case 'not-applicable': parts.push(p.backend === 'postgres' ? t('dhRlsShadowDbNoRls') : t('dhRlsShadowDbNotApplicable')); break;
    case 'off': parts.push(t('dhRlsShadowDbOff')); break;
    case 'not-observable': parts.push(t('dhRlsShadowDbNotObservable')); break;
    case 'pending': parts.push(t('dhRlsShadowDbPending', { count: Number(p.dbPending ?? 0), tables: String(p.dbPendingTables ?? '') })); break;
    case 'failed': parts.push(t('dhRlsShadowDbFailed', { count: Number(p.dbPending ?? 0), tables: String(p.dbPendingTables ?? '') })); break;
    case 'shadow': parts.push(t('dhRlsShadowDbShadow', { count: Number(p.dbShadowed ?? 0), tables: String(p.dbShadowedTables ?? '') })); break;
    default: break;
  }
  if (p.dbLayer === 'shadow' || p.dbLayer === 'pending' || p.dbLayer === 'failed') {
    const cross = Number(p.dbCrossTenant ?? 0);
    const since = formatDateTime(String(p.dbSince ?? p.since));
    parts.push(cross > 0
      ? t('dhRlsShadowDbViolations', { count: cross, since, tables: String(p.dbTables ?? ''), sites: String(p.dbSites ?? '') })
      : t('dhRlsShadowDbClean', { since }));
    const nullRow = Number(p.dbNullRow ?? 0);
    if (nullRow > 0) parts.push(t('dhRlsShadowDbNullRow', { count: nullRow }));
  }
  parts.push(t('dhRlsShadowOnlyCounts'));
  return parts.join(' ');
}

/** ADR 1182 P5 — the `collection-schemas` top list arrives indexed
 *  (`ns0`/`nsInvalid0` …), so each count is formatted in the reader's locale,
 *  and the list is joined by the locale's list format (CS-5). */
function schemaNamespaces(p: Record<string, unknown>): string {
  const out: string[] = [];
  for (let i = 0; i < Number(p.topCount ?? 0); i += 1) out.push(`${String(p[`ns${i}`] ?? '')} (${n(p[`nsInvalid${i}`])})`);
  return formatList(out, { type: 'unit' });
}

/** ADR 1191: how many teardown compares finished, the stores the hand
 *  teardown touches that the catalog does not declare, and (TDW-4) the stores
 *  the walk cannot read. */

function teardownExtras(p: Record<string, unknown>, t: T): string {
  return ` ${t('dhTeardownCompleteness', { complete: n(p.complete), incomplete: n(p.incomplete) })}`
    + `${Number(p.undeclared) > 0 ? ` ${t('dhTeardownUndeclared', { count: Number(p.undeclared) })}` : ''}`
    + `${Number(p.unprobed ?? 0) > 0 ? ` ${t('dhTeardownUnprobed', { count: Number(p.unprobed) })}` : ''}`;
}

/** TDW-1: anonymous teardowns out of retries, shown only when there are some. */
function progressPermanent(p: Record<string, unknown>, t: T): string {
  const count = Number(p.failedPermanent ?? 0);
  return count > 0 ? ` ${t('dhTeardownProgressFailedPermanent', { count, attempts: n(p.maxAttempts ?? 5) })}` : '';
}

/** ADR 1191 review: a progress list cut at its bound says its counts are a floor. */
function progressTruncated(p: Record<string, unknown>, t: T): string {
  return Number(p.truncated ?? 0) > 0 ? ` ${t('dhTeardownProgressTruncated')}` : '';
}

/** ADR 1191 review H2/M3: what an operator can do, per lane. DH3-9 — a FAILED
 *  account deletion answered with an error; a STALLED one may not have answered
 *  at all, so it never claims the person saw one. A report from before the split
 *  (no `accountFailed`/`accountStalled`) uses the stalled wording, which claims
 *  nothing. DH3-10 — the crash window is part of the finding (see
 *  `progressCrash`), not an action. Undefined when there is nothing to do. */
function progressAction(p: Record<string, unknown>, t: T): string | undefined {
  const parts: string[] = [];
  const anon = Number(p.anon ?? 0);
  const account = Number(p.account ?? 0);
  const split = typeof p.accountFailed === 'number' || typeof p.accountStalled === 'number';
  const failed = split ? Number(p.accountFailed ?? 0) : 0;
  const stalled = split ? Number(p.accountStalled ?? 0) : account;
  // TDW-1 — a failed-permanent anonymous record is not retried; never promise it.
  const permanent = Number(p.failedPermanent ?? 0);
  const retried = Math.max(0, anon - permanent);
  if (retried > 0) parts.push(t('dhTeardownProgressActionAnon', { count: retried }));
  if (permanent > 0) parts.push(t('dhTeardownProgressActionPermanent'));
  if (failed > 0) parts.push(t('dhTeardownProgressActionAccountFailed', { count: failed }));
  if (stalled > 0) parts.push(t('dhTeardownProgressActionAccountStalled', { count: stalled }));
  const steps = typeof p.accountSteps === 'string' && p.accountSteps ? p.accountSteps.split(',').map((x) => stepLabel(x.trim(), t)).join(', ') : '';
  if (account > 0 && steps) parts.push(t('dhTeardownProgressAccountSteps', { steps }));
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/** DH3-10: why a record reads as stalled, shown only when one does. */
function progressCrash(p: Record<string, unknown>, t: T): string {
  return Number(p.stalled ?? 0) > 0 ? ` ${t('dhTeardownProgressCrashWindow')}` : '';
}

/** DH3-7: the last export error, when the backend says it is recent. */
function analyticsError(p: Record<string, unknown>, t: T): string {
  return typeof p.lastError === 'string' && p.lastError ? ` ${t('dhAnalyticsLastError', { error: p.lastError })}` : '';
}

/** The localized label, finding and action for one check. Every key is a
 *  literal so the i18n gate verifies it exists in all four catalogs; an unknown
 *  id or code falls back to the backend's English text rather than a raw key. */
function describe(c: DataHealthCheck, t: T): { label: string; detail: string; action?: string } {
  const p = c.params ?? {};
  const fallback = { label: c.label, detail: c.detail, ...(c.action ? { action: c.action } : {}) };
  switch (`${c.id}/${c.code}`) {
    case 'database/postgres': return { label: t('dhDatabase'), detail: t('dhDatabasePostgres') };
    case 'database/sqlite': return { label: t('dhDatabase'), detail: t('dhDatabaseSqlite'), action: t('dhDatabaseSqliteAction') };
    case 'backups/unobservable': return { label: t('dhBackups'), detail: t('dhBackupsUnobservable'), action: t('dhBackupsUnobservableAction') };
    // ADR 1201 — still unobservable, now with the tier's targets and drill command.
    case 'backups/unobservable-targets': return {
      label: t('dhBackups'),
      detail: `${t('dhBackupsUnobservable')} ${t('dhBackupsTargets', { tier: tierNameInline(String(p.tier), t), rpo: minutes(Number(p.rpoMinutes), t), rto: minutes(Number(p.rtoMinutes), t) })}`,
      // The command is code, not prose: it is built from the params, never translated.
      action: t('dhBackupsTargetsAction', {
        command: `scripts/restore-drill.sh --tier ${String(p.tier)}${p.pitr === 'on' || p.pitr === 'off' ? ` --pitr ${p.pitr}` : ''}`,
        budget: minutes(Number(p.drillBudgetMinutes), t),
      }),
    };
    case 'recovery-tier/declared': return {
      label: t('dhRecoveryTier'),
      detail: `${t('dhRecoveryDeclared', { tier: tierNameInline(String(p.tier), t) })} ${t('dhRecoveryUnobservable')}`,
    };
    case 'recovery-tier/assumed': return { label: t('dhRecoveryTier'), detail: t('dhRecoveryAssumed', { tier: tierNameInline(String(p.tier), t) }), action: t('dhRecoveryAssumedAction') };
    // UX RT-1 — an evaluation install already on Postgres is told to declare a tier, not to "use Postgres".
    case 'recovery-tier/evaluation': return {
      label: t('dhRecoveryTier'),
      detail: t('dhRecoveryEvaluation'),
      action: p.database === 'postgres' ? t('dhRecoveryEvaluationActionPostgres') : t('dhRecoveryEvaluationAction'),
    };
    case 'recovery-tier/production-unmet': return { label: t('dhRecoveryTier'), detail: t('dhRecoveryProductionUnmet', { missing: String(p.missing ?? '') }), action: t('dhRecoveryProductionUnmetAction') };
    case 'recovery-tier/small-team-sqlite': return { label: t('dhRecoveryTier'), detail: t('dhRecoverySmallTeamSqlite'), action: t('dhRecoverySmallTeamSqliteAction') };
    case 'object-storage/configured': return { label: t('dhObjectStorage'), detail: t('dhObjectStorageConfigured', { backend: p.backend }) };
    case 'object-storage/none': return { label: t('dhObjectStorage'), detail: t('dhObjectStorageNone'), action: t('dhObjectStorageNoneAction') };
    case 'secret-wrapping/kms': return { label: t('dhSecretWrapping'), detail: t('dhSecretWrappingKms') };
    case 'secret-wrapping/local': return { label: t('dhSecretWrapping'), detail: t('dhSecretWrappingLocal'), action: t('dhSecretWrappingLocalAction') };
    case 'run-retention/bounded': return { label: t('dhRunRetention'), detail: t('dhRunRetentionBounded', { count: Number(p.days) }) };
    case 'run-retention/bounded-default': return { label: t('dhRunRetention'), detail: t('dhRunRetentionDefault', { count: Number(p.days) }), action: t('dhRunRetentionDefaultAction') };
    case 'run-retention/forever': return { label: t('dhRunRetention'), detail: t('dhRunRetentionForever'), action: t('dhRunRetentionForeverAction') };
    case 'conversions/paused': return { label: t('dhConversions'), detail: t('dhConversionsPaused'), action: t('dhConversionsPausedAction') };
    case 'conversions/failing': return { label: t('dhConversions'), detail: t('dhConversionsFailing', { count: Number(p.count), ids: p.ids }), action: t('dhConversionsFailingAction') };
    case 'conversions/running': return { label: t('dhConversions'), detail: t('dhConversionsRunning', { open: n(p.open), total: n(p.total) }), action: t('dhConversionsRunningAction') };
    case 'conversions/done': return { label: t('dhConversions'), detail: t('dhConversionsDone', { count: Number(p.total) }) };
    case 'conversions/none': return { label: t('dhConversions'), detail: t('dhConversionsNone') };
    case 'media-bytes/all-external': return { label: t('dhMedia'), detail: t('dhMediaAllExternal', { count: Number(p.external) }) };
    case 'media-bytes/none-stored': return { label: t('dhMedia'), detail: t('dhMediaNoneStored') };
    case 'media-bytes/moving': return { label: t('dhMedia'), detail: t('dhMediaMoving', { count: Number(p.rows), kb: formatNumber(Number(p.kb)) }) };
    case 'media-bytes/in-database': return { label: t('dhMedia'), detail: t('dhMediaInDatabase', { count: Number(p.rows), kb: formatNumber(Number(p.kb)) }), action: t('dhMediaInDatabaseAction') };
    case 'media-bytes/target-blob': return { label: t('dhMedia'), detail: t('dhMediaTargetBlob') };
    case 'media-bytes/target-inline': return { label: t('dhMedia'), detail: t('dhMediaTargetInline'), action: t('dhMediaTargetInlineAction') };
    case 'tenant-keys/complete': return { label: t('dhTenantKeys'), detail: t('dhTenantKeysComplete') };
    case 'tenant-keys/filling': return { label: t('dhTenantKeys'), detail: t('dhTenantKeysFilling', { count: Number(p.total) }) };
    // ADR 1181 — the nightly reference (orphan) scan. Report only: nothing is deleted.
    case 'orphans/not-run': return { label: t('dhOrphans'), detail: t('dhOrphansNotRun') };
    case 'orphans/clean': return {
      label: t('dhOrphans'),
      detail: [
        t('dhOrphansClean', { count: Number(p.checked), at: formatDateTime(String(p.at)) }),
        ...orphanCaveats(p, t),
      ].join(' '),
    };
    case 'orphans/found': return {
      label: t('dhOrphans'),
      detail: [
        t('dhOrphansFound', { count: Number(p.orphans), at: formatDateTime(String(p.at)) }),
        t('dhOrphansFoundRefs', { count: Number(p.references) }),
        ...orphanCaveats(p, t),
      ].join(' '),
      action: t('dhOrphansFoundAction'),
    };
    // No missing records, but some references held rows with no checkable id:
    // never `clean` (review, PR #6455). The caveat names how many.
    case 'orphans/unchecked': return {
      label: t('dhOrphans'),
      detail: [
        t('dhOrphansClean', { count: Number(p.checked), at: formatDateTime(String(p.at)) }),
        ...orphanCaveats(p, t),
      ].join(' '),
      action: t('dhOrphansUncheckedAction'),
    };
    // No missing records, but rows point at another tenant's records: never `clean`.
    case 'orphans/cross-tenant': return {
      label: t('dhOrphans'),
      detail: [t('dhOrphansNoneMissing', { at: formatDateTime(String(p.at)) }), ...orphanCaveats(p, t)].join(' '),
      action: t('dhOrphansCrossTenantAction'),
    };
    // ADR 1192 — the analytics tier (exporter + embedded engine).
    case 'analytics-export/off': return { label: t('dhAnalytics'), detail: t('dhAnalyticsOff', { count: Number(p.pending) }), action: t('dhAnalyticsOffAction') };
    case 'analytics-export/outbox-off': return { label: t('dhAnalytics'), detail: t('dhAnalyticsOutboxOff'), action: t('dhAnalyticsOutboxOffAction') };
    case 'analytics-export/store-ephemeral': return { label: t('dhAnalytics'), detail: t('dhAnalyticsStoreEphemeral', { count: Number(p.pending), kind: String(p.kind ?? ''), location: String(p.location ?? '') }), action: t('dhAnalyticsStoreEphemeralAction') };
    case 'analytics-export/engine-unavailable': return { label: t('dhAnalytics'), detail: t('dhAnalyticsEngineUnavailable', { count: Number(p.pending) }), action: t('dhAnalyticsEngineUnavailableAction') };
    case 'analytics-export/behind': return { label: t('dhAnalytics'), detail: `${t('dhAnalyticsBehind', { count: Number(p.pending), hours: n(p.hours) })}${analyticsError(p, t)}`, action: t('dhAnalyticsBehindAction') };
    case 'analytics-export/dead-lettered': return { label: t('dhAnalytics'), detail: `${t('dhAnalyticsDeadLettered', { count: Number(p.deadLettered), pending: n(p.pending) })}${analyticsError(p, t)}`, action: t('dhAnalyticsDeadLetteredAction') };
    case 'analytics-export/current': return {
      label: t('dhAnalytics'),
      detail: `${typeof p.lastExportAt === 'string'
        ? t('dhAnalyticsCurrent', { count: Number(p.pending), at: formatDateTime(p.lastExportAt) })
        : t('dhAnalyticsCurrentNone', { count: Number(p.pending) })}${analyticsError(p, t)}`,
    };
    case 'analytics-export/unreadable': return { label: t('dhAnalytics'), detail: t('dhAnalyticsUnreadable'), action: t('dhAnalyticsUnreadableAction') };
    // ADR 1188 — the catalog delete engine in compare mode. Info only: nothing is deleted.
    case 'delete-engine/not-run': return { label: t('dhDeleteEngine'), detail: t('dhDeleteEngineNotRun') };
    case 'delete-engine/clean': return { label: t('dhDeleteEngine'), detail: `${t('dhDeleteEngineClean', { count: Number(p.compares), since: formatDateTime(String(p.since)) })}${deleteEngineExtras(p, t)}` };
    case 'delete-engine/diff': return {
      label: t('dhDeleteEngine'),
      detail: `${t('dhDeleteEngineDiff', { count: Number(p.withDiff), compares: n(p.compares), references: n(p.references), days: n(p.days), since: formatDateTime(String(p.since)) })}${deleteEngineExtras(p, t)}`,
      action: t('dhDeleteEngineDiffAction'),
    };
    // TDW-3 — compares that found nothing but were never fully checked: not `clean`.
    case 'delete-engine/unverified': return { label: t('dhDeleteEngine'), detail: `${t('dhDeleteEngineUnverified', { count: Number(p.compares), since: formatDateTime(String(p.since)) })}${deleteEngineExtras(p, t)}` };
    // ADR 1189 — the tenant setting on database transactions. Info, except when
    // the boot probe latched it off without anyone asking (attention).
    case 'tenant-context/not-applicable': return { label: t('dhTenantContext'), detail: t('dhTenantContextNotApplicable') };
    case 'tenant-context/off': return { label: t('dhTenantContext'), detail: t('dhTenantContextOff'), action: t('dhTenantContextOffAction') };
    case 'tenant-context/latched-off': return {
      label: t('dhTenantContext'),
      detail: t('dhTenantContextLatchedOff', { at: formatDateTime(String(p.at)), error: String(p.error ?? '') }),
      action: t('dhTenantContextLatchedOffAction'),
    };
    // TXC-2 — the probe could not reach the database (not a refusal): off until a re-probe succeeds.
    case 'tenant-context/deferred': return {
      label: t('dhTenantContext'),
      detail: t('dhTenantContextDeferred', { at: formatDateTime(String(p.at)), attempts: n(p.attempts), error: String(p.error ?? '') }),
      action: t('dhTenantContextDeferredAction'),
    };
    case 'tenant-context/counting': return {
      label: t('dhTenantContext'),
      detail: `${t('dhTenantContextCounting', {
        since: formatDateTime(String(p.since)),
        tenant: formatNumber(Number(p.txTenant ?? 0)),
        bypass: formatNumber(Number(p.txBypass ?? 0)),
        none: formatNumber(Number(p.txNone ?? 0)),
        stmtNone: formatNumber(Number(p.stmtNone ?? 0)),
        stmtTotal: formatNumber(Number(p.stmtTenant ?? 0) + Number(p.stmtBypass ?? 0) + Number(p.stmtNone ?? 0)),
        sites: formatNumber(Number(p.untenantedStatementSiteCount ?? 0)),
      })}${tenantContextExtras(p, t)} ${t('dhTenantContextNotEnforced')}`,
    };
    // ADR 1182 P5 (DOC-7) — values that did not match their collection's declared
    // schema. Info in warn mode (the write was stored anyway); a warning under
    // enforce, where the write was refused (CS-3). `unchecked`: schemas are
    // declared but no write was checked yet, so nothing is proven (DATA-SCH-1).
    case 'collection-schemas/off': return { label: t('dhCollectionSchemas'), detail: t('dhCollectionSchemasOff'), action: t('dhCollectionSchemasOffAction') };
    case 'collection-schemas/none': return { label: t('dhCollectionSchemas'), detail: t('dhCollectionSchemasNone') };
    case 'collection-schemas/unchecked': return {
      label: t('dhCollectionSchemas'),
      detail: t('dhCollectionSchemasUnchecked', { since: formatDateTime(String(p.since)), declared: n(p.declared) }),
    };
    case 'collection-schemas/clean': return {
      label: t('dhCollectionSchemas'),
      detail: t('dhCollectionSchemasClean', { since: formatDateTime(String(p.since)), declared: n(p.declared), checked: n(p.writesChecked) }),
    };
    case 'collection-schemas/invalid': return {
      label: t('dhCollectionSchemas'),
      detail: t('dhCollectionSchemasInvalid', { since: formatDateTime(String(p.since)), writes: n(p.writesInvalid), checked: n(p.writesChecked), reads: n(p.readsInvalid), namespaces: schemaNamespaces(p) })
        + (p.mode === 'warn' ? ` ${t('dhCollectionSchemasStoredAnyway')}` : ''),
      // Under enforce the writes were refused, so "not lost data" would be false.
      action: t(p.mode === 'enforce' ? 'dhCollectionSchemasInvalidEnforceAction' : 'dhCollectionSchemasInvalidAction'),
    };
    // ADR 1185 ISO-12 (observe half) — whether the database login could ever be
    // held to row-level security. Attention only for a superuser or BYPASSRLS login.
    case 'db-isolation-posture/not-applicable': return { label: t('dhIsolationPosture'), detail: t('dhIsolationPostureNotApplicable') };
    // The driver's error stays in the server log; the page says only that the read failed.
    case 'db-isolation-posture/unreadable': return { label: t('dhIsolationPosture'), detail: t('dhIsolationPostureUnreadable'), action: t('dhIsolationPostureUnreadableAction') };
    case 'db-isolation-posture/superuser': return { label: t('dhIsolationPosture'), detail: t('dhIsolationPostureSuperuser', { role: String(p.role ?? '') }), action: t('dhIsolationPostureSuperuserAction') };
    // The action is copyable SQL, so the role is quoted as an identifier ("" escapes a quote).
    case 'db-isolation-posture/bypassrls': return { label: t('dhIsolationPosture'), detail: t('dhIsolationPostureBypass', { role: String(p.role ?? '') }), action: t('dhIsolationPostureBypassAction', { role: String(p.role ?? '').replace(/"/g, '""') }) };
    case 'db-isolation-posture/observed': {
      const tables = Number(p.tables ?? 0);
      const unmapped = Number(p.unmapped ?? 0);
      return {
        label: t('dhIsolationPosture'),
        detail: t('dhIsolationPostureObserved', { role: String(p.role ?? '') })
          + ` ${t('dhIsolationPostureOwned', { count: tables, owned: n(p.owned) })}`
          + ` ${t('dhIsolationPostureRls', { count: tables, rls: n(p.rls), force: n(p.force) })}`
          + ` ${Number(p.inherit ?? 0) === 1 ? t('dhIsolationPostureInherits') : t('dhIsolationPostureNoInherit')}`
          + `${Number(p.missing ?? 0) > 0 ? ` ${t('dhIsolationPostureMissing', { count: Number(p.missing) })}` : ''}`
          + `${unmapped > 0 ? ` ${t('dhIsolationPostureUnmapped', { count: unmapped })}` : ''}`
          + ` ${t('dhIsolationPostureNotEnforced')}`,
      };
    }
    // ADR 1185 ISO-6 — the log-only tenant isolation shadow. Attention at one
    // cross-tenant row; table names and statement shapes come from the code.
    case 'rls-shadow/off': return {
      label: t('dhRlsShadow'),
      detail: `${t('dhRlsShadowOff')}${p.dbLayer === 'not-applicable' ? ` ${p.backend === 'postgres' ? t('dhRlsShadowDbNoRls') : t('dhRlsShadowDbNotApplicable')}` : ''}`,
      action: p.backend === 'postgres' ? t('dhRlsShadowOffActionPg') : t('dhRlsShadowOffAction'),
    };
    case 'rls-shadow/shadow': return { label: t('dhRlsShadow'), detail: rlsShadowDetail(p, t) };
    case 'rls-shadow/violations': return { label: t('dhRlsShadow'), detail: rlsShadowDetail(p, t), action: t('dhRlsShadowViolationsAction') };
    case 'rls-shadow/not-observable': return { label: t('dhRlsShadow'), detail: rlsShadowDetail(p, t), action: t('dhRlsShadowNotObservableAction') };
    case 'rls-shadow/pending': return { label: t('dhRlsShadow'), detail: rlsShadowDetail(p, t), action: t('dhRlsShadowPendingAction') };
    case 'rls-shadow/failed': return { label: t('dhRlsShadow'), detail: rlsShadowDetail(p, t), action: t('dhRlsShadowFailedAction') };
    // ADR 1191 — tenant teardown compared against the catalog walk. Info only.
    case 'teardown-walk/not-run': return { label: t('dhTeardown'), detail: t('dhTeardownNotRun') };
    case 'teardown-walk/clean': return { label: t('dhTeardown'), detail: `${t('dhTeardownClean', { count: Number(p.compares), since: formatDateTime(String(p.since)) })}${teardownExtras(p, t)}` };
    case 'teardown-walk/leftover': return {
      label: t('dhTeardown'),
      detail: `${t('dhTeardownLeftover', { count: Number(p.withLeftover), compares: n(p.compares), stores: n(p.stores), since: formatDateTime(String(p.since)) })}${teardownExtras(p, t)}`,
      action: t('dhTeardownLeftoverAction'),
    };
    // TDW-3 — compares that found nothing but were never fully checked: not `clean`.
    case 'teardown-walk/unverified': return { label: t('dhTeardown'), detail: `${t('dhTeardownUnverified', { count: Number(p.compares), since: formatDateTime(String(p.since)) })}${teardownExtras(p, t)}` };
    case 'teardown-progress/none': return { label: t('dhTeardownProgress'), detail: `${t('dhTeardownProgressNone')}${progressTruncated(p, t)}` };
    case 'teardown-progress/running': return { label: t('dhTeardownProgress'), detail: `${t('dhTeardownProgressRunning', { count: Number(p.running) })}${progressTruncated(p, t)}` };
    case 'teardown-progress/stalled': return withAction({
      label: t('dhTeardownProgress'),
      detail: `${t('dhTeardownProgressStalled', { count: Number(p.stalled) + Number(p.failed), stalled: n(p.stalled), failed: n(p.failed) })}${progressPermanent(p, t)}${progressCrash(p, t)}${progressTruncated(p, t)}`,
    }, progressAction(p, t));
    // TDW-1 — anonymous teardowns that used up their retries: an operator needs to look.
    case 'teardown-progress/failed-permanent': return withAction({
      label: t('dhTeardownProgress'),
      detail: `${t('dhTeardownProgressStalled', { count: Number(p.stalled) + Number(p.failed), stalled: n(p.stalled), failed: n(p.failed) })}${progressPermanent(p, t)}${progressCrash(p, t)}${progressTruncated(p, t)}`,
    }, progressAction(p, t));
    // Every unfinished record is older than 7 days: info, not attention.
    case 'teardown-progress/stalled-old': return withAction({
      label: t('dhTeardownProgress'),
      detail: `${t('dhTeardownProgressStalledOld', { count: Number(p.stalled) + Number(p.failed), stalled: n(p.stalled), failed: n(p.failed) })}${progressCrash(p, t)}${progressTruncated(p, t)}`,
    }, progressAction(p, t));
    // DH3-1 — every recent unfinished record is an anonymous tenant: the next sweep retries it.
    case 'teardown-progress/retrying': return {
      label: t('dhTeardownProgress'),
      detail: `${t('dhTeardownProgressRetrying', { count: Number(p.stalled) + Number(p.failed), stalled: n(p.stalled), failed: n(p.failed) })}${progressCrash(p, t)}${progressTruncated(p, t)}`,
    };
    case 'teardown-progress/unreadable': return { label: t('dhTeardownProgress'), detail: t('dhTeardownProgressUnreadable'), action: t('dhTeardownProgressUnreadableAction') };
    // ADR 1191 (REF-4 step 1) — org-delete subscribers the catalog implies vs the hand-registered ones.
    case 'org-subscribers/clean': return {
      label: t('dhOrgSubscribers'),
      detail: `${t('dhOrgSubscribersClean', { count: Number(p.generated) })}${Number(p.coveredByKey ?? 0) > 0 ? ` ${t('dhOrgSubscribersCoveredByKey', { count: Number(p.coveredByKey) })}` : ''}`,
    };
    case 'org-subscribers/diff': return {
      label: t('dhOrgSubscribers'),
      detail: t('dhOrgSubscribersDiff', { count: Number(p.generated), missing: n(p.missing), undeclared: n(p.undeclared), unmapped: n(p.unmapped) }),
      action: t('dhOrgSubscribersDiffAction'),
    };
    // DH3-2 — a failed compare is shown as unreadable, never dropped.
    case 'org-subscribers/unreadable': return { label: t('dhOrgSubscribers'), detail: t('dhOrgSubscribersUnreadable'), action: t('dhOrgSubscribersUnreadableAction') };
    default: return fallback;
  }
}

/** `action` only when there is one (DH3-10: no empty action line). */
function withAction(d: { label: string; detail: string }, action: string | undefined): { label: string; detail: string; action?: string } {
  return action ? { ...d, action } : d;
}

function statusLabel(s: DataHealthStatus, t: T): string {
  return s === 'ok' ? t('dhStatusOk') : s === 'attention' ? t('dhStatusAttention') : s === 'unknown' ? t('dhStatusUnknown') : t('dhStatusInfo');
}

/** ADR 1201 — a tier's name. Literal keys; an unknown tier shows its code. */
function tierName(tier: RecoveryTier | string, t: T): string {
  switch (tier) {
    case 'evaluation': return t('dhTierEvaluation');
    case 'small-team': return t('dhTierSmallTeam');
    case 'production': return t('dhTierProduction');
    default: return tier;
  }
}

/** UX RT-3 — a tier's name inside a sentence ("the small team tier"), where the
 *  title-case label would read as a stray capital. Literal keys. */
function tierNameInline(tier: RecoveryTier | string, t: T): string {
  switch (tier) {
    case 'evaluation': return t('dhTierEvaluationInline');
    case 'small-team': return t('dhTierSmallTeamInline');
    case 'production': return t('dhTierProductionInline');
    default: return tier;
  }
}

/** A duration in whole hours when it is one, else minutes. Plural-aware. */
function minutes(min: number, t: T): string {
  return min >= 60 && min % 60 === 0 ? t('dhDurationHours', { count: min / 60 }) : t('dhDurationMinutes', { count: min });
}

/** ADR 1201 — a stated limit of the tier. An unknown code is not shown as a raw key. */
function limitText(code: string, t: T): string | null {
  switch (code) {
    case 'zone-outage-downtime': return t('dhLimitZoneOutage');
    case 'day-of-writes': return t('dhLimitDayOfWrites');
    case 'no-backup-assumed': return t('dhLimitNoBackup');
    case 'no-targets': return t('dhLimitNoTargets');
    default: return null;
  }
}

/**
 * ADR 1201 D2a — declared, observed and targets, side by side. Nothing here
 * carries a success chip: the tier is a declaration, and the app cannot see the
 * backups, point-in-time recovery or standby it describes.
 */
function RecoverySection({ recovery, t }: { recovery: RecoveryReport | undefined; t: T }): JSX.Element | null {
  if (!recovery) return null;
  const r = recovery;
  const tg = r.targets;
  const limits = r.limits.map((c) => limitText(c, t)).filter((x): x is string => x !== null);
  return (
    <section className="surface-card u-mt-3" aria-labelledby="dh-recovery">
      <h2 id="dh-recovery">{t('dhRecoveryHeading')}</h2>
      <p className="u-text-sm">
        <strong>{tierName(r.tier, t)}</strong>{' '}
        <span className={r.declared ? 'chip' : 'chip chip--muted'}>{r.declared ? t('dhRecoveryChipDeclared') : t('dhRecoveryChipAssumed')}</span>
        {r.tier === 'small-team' ? <>{' '}<span className="chip">{r.pitr ? t('dhRecoveryPitrOn') : t('dhRecoveryPitrOff')}</span></> : null}
      </p>
      <dl className="run-stats u-mt-2">
        <div className="run-stat">
          <dt className="run-stat-label">{t('dhRecoveryObservedDb')}</dt>
          <dd className="run-stat-value">{r.observed.database === 'postgres' ? t('dhRecoveryDbPostgres') : t('dhRecoveryDbSqlite')}</dd>
        </div>
        {tg ? (
          <>
            <div className="run-stat">
              <dt className="run-stat-label">{t('dhRecoveryRpo')}</dt>
              <dd className="run-stat-value">{minutes(Math.round(tg.rpoSeconds / 60), t)}</dd>
            </div>
            <div className="run-stat">
              <dt className="run-stat-label">{t('dhRecoveryRto')}</dt>
              <dd className="run-stat-value">{minutes(tg.rtoMinutes, t)}</dd>
            </div>
            <div className="run-stat">
              <dt className="run-stat-label">{t('dhRecoveryZoneOutage')}</dt>
              {/* RT-4 — ADR 1201 D2 states "minutes" and invents no figure: whether there is a standby is `ha`. */}
              <dd className="run-stat-value">{tg.ha ? t('dhRecoveryFailover') : t('dhRecoveryNoStandby')}</dd>
            </div>
            <div className="run-stat">
              <dt className="run-stat-label">{t('dhRecoveryDrillBudget')}</dt>
              <dd className="run-stat-value">{minutes(tg.drillRestoreBudgetMinutes, t)}</dd>
            </div>
            <div className="run-stat">
              <dt className="run-stat-label">{t('dhRecoveryRetention')}</dt>
              <dd className="run-stat-value">{t('dhRecoveryDays', { count: tg.backupRetentionDays })}</dd>
            </div>
          </>
        ) : null}
      </dl>
      {/* UX RT-4 — the limits list already says "no target is promised"; say it once. */}
      {tg === null && !r.limits.includes('no-targets') ? <p className="u-text-sm u-mt-2">{t('dhRecoveryNoTargets')}</p> : null}
      {limits.length > 0 ? (
        <>
          <h3 className="u-text-sm u-mt-3">{t('dhRecoveryLimitsHeading')}</h3>
          <ul className="u-text-sm">
            {limits.map((l) => <li key={l}>{l}</li>)}
          </ul>
        </>
      ) : null}
      {/* UX RT-2 — the command carries the tier (code, never translated); data RT-7 — an assumed tier is not "declared". */}
      {tg ? (
        <p className="u-text-sm muted u-mt-2">
          {t(r.declared ? 'dhRecoveryProof' : 'dhRecoveryProofAssumed', { command: `scripts/restore-drill.sh --tier ${r.tier}${r.tier === 'small-team' ? ` --pitr ${r.pitr ? 'on' : 'off'}` : ''}` })}
        </p>
      ) : null}
    </section>
  );
}

/** The localized name of a conversion. Literal keys, so the i18n gate checks
 *  them; an id this page predates shows the backend's own description. */
function conversionName(j: DataConversion, t: T): string {
  switch (j.id) {
    case 'audit-tenant-column': return t('dhJobAuditTenant');
    case 'run-children-tenant-column': return t('dhJobRunChildrenTenant');
    case 'media-bytes-to-object-storage': return t('dhJobMediaBytes');
    case 'media-legacy-asset-rows': return t('dhJobMediaLegacyRows');
    case 'kv-json-copy': return t('dhJobKvJsonCopy');
    case 'secret-envelope': return t('dhJobSecretEnvelope');
    default: return j.description;
  }
}

/** DH3-3 — the conversion details the page knows how to say (ADR 1190's
 *  quarantine counts). Present only when the backend sends `details`; a key this
 *  page predates is not shown. */
function conversionDetails(j: DataConversion, t: T): string[] {
  const d = j.details;
  if (!d) return [];
  const out: string[] = [];
  const num = (k: string): number => { const v = d[k]; return typeof v === 'number' && Number.isFinite(v) ? v : 0; };
  if (num('quarantined') > 0) out.push(t('dhJobDetailQuarantined', { count: num('quarantined') }));
  if (num('legacySecrets') > 0) out.push(t('dhJobDetailLegacySecrets', { count: num('legacySecrets') }));
  if (num('duplicateCopies') > 0) out.push(t('dhJobDetailDuplicateCopies', { count: num('duplicateCopies') }));
  return out;
}

// Registered = a declared collection; unregistered = a `hostext:` namespace
// nothing declares (worth a look, so the warning tone); other = outside
// `hostext:`. A kind is a category, not a status, so only the one worth acting
// on takes a status colour (DESIGN.md §3).
const KIND_CHIP: Record<StoreShapeGroup['kind'], string> = {
  registered: 'chip',
  unregistered: 'chip chip--warning',
  other: 'chip chip--muted',
};

function kindLabel(k: StoreShapeGroup['kind'], t: T): string {
  return k === 'registered' ? t('dhStoreKindRegistered') : k === 'unregistered' ? t('dhStoreKindUnregistered') : t('dhStoreKindOther');
}

/** The feature store section (ADR 1180 P1). The measurement reads the whole
 *  table, so it only exists on a full count; until then the section says so
 *  rather than showing zeros. */
function StoreShapeSection({ shape, loading, t }: { shape: StoreShapeReport | undefined; loading: boolean; t: T }): JSX.Element {
  const columns: DataColumn<StoreShapeGroup>[] = [
    { key: 'prefix', header: t('dhStoreColPrefix'), rowHeader: true, render: (g) => <code>{g.keyPrefix}</code>, sortValue: (g) => g.keyPrefix },
    { key: 'kind', header: t('dhStoreColKind'), render: (g) => <span className={KIND_CHIP[g.kind]}>{kindLabel(g.kind, t)}</span>, sortValue: (g) => g.kind },
    { key: 'rows', header: t('dhStoreColRows'), align: 'right', render: (g) => formatNumber(g.rows), sortValue: (g) => g.rows },
    { key: 'bytes', header: t('dhStoreColBytes'), align: 'right', render: (g) => formatBytes(g.bytes), sortValue: (g) => g.bytes },
    { key: 'max', header: t('dhStoreColLargest'), align: 'right', render: (g) => formatBytes(g.maxBytes), sortValue: (g) => g.maxBytes },
    { key: 'oldest', header: t('dhStoreColOldest'), render: (g) => (g.oldestUpdatedAt ? formatDateTime(g.oldestUpdatedAt) : t('dhStoreNotRecorded')), sortValue: (g) => g.oldestUpdatedAt },
  ];

  let body: JSX.Element;
  if (shape === undefined) {
    body = loading ? <SkeletonRows rows={3} columns={['40%', '20%', '20%', '20%']} /> : <p className="u-text-sm">{t('dhStoreNotMeasured')}</p>;
  } else if (shape.status === 'unsupported') {
    body = <p className="u-text-sm">{t('dhStoreUnsupported')}</p>;
  } else if (shape.status === 'failed') {
    // Follows a user-started full count, so it is spoken (DESIGN.md §4.6 r8).
    body = <Notice variant="warning" announce={t('dhStoreFailed')}>{t('dhStoreFailed')}</Notice>;
  } else {
    body = (
      <>
        <dl className="run-stats u-mt-2">
          <div className="run-stat">
            <dt className="run-stat-label">{t('dhStoreTableSize')}</dt>
            <dd className="run-stat-value">{shape.tableBytes === null ? t('dhStoreNotReported') : formatBytes(shape.tableBytes)}</dd>
          </div>
          <div className="run-stat">
            <dt className="run-stat-label">{t('dhStoreRows')}</dt>
            <dd className="run-stat-value">{formatNumber(shape.totalRows)}</dd>
          </div>
          <div className="run-stat">
            <dt className="run-stat-label">{t('dhStoreValueBytes')}</dt>
            <dd className="run-stat-value">{formatBytes(shape.totalBytes)}</dd>
          </div>
          <div className="run-stat">
            <dt className="run-stat-label">{t('dhStoreGroups')}</dt>
            <dd className="run-stat-value">{formatNumber(shape.groupCount)}</dd>
          </div>
        </dl>
        <div className="u-mt-3">
          <DataTable
            columns={columns}
            rows={shape.top}
            rowKey={(g) => `${g.kind}:${g.keyPrefix}`}
            caption={t('dhStoreCaption', { count: shape.top.length })}
            density="compact"
            stack
            empty={<p className="u-text-sm">{t('dhStoreEmpty')}</p>}
          />
        </div>
      </>
    );
  }

  return (
    <section className="surface-card u-mt-3" aria-labelledby="dh-store" aria-busy={loading}>
      <h2 id="dh-store">{t('dhStoreHeading')}</h2>
      <p className="u-text-sm muted">{t('dhStorePurpose')}</p>
      {body}
    </section>
  );
}

function conversionStatus(j: DataConversion, t: T): string {
  return j.status === 'done' ? t('dhJobDone') : j.status === 'running' ? t('dhJobRunning') : t('dhJobPending');
}

export function DataHealthPage(): JSX.Element {
  const { t } = useTranslation('settings');
  // Wait for the access read to resolve before fetching: a fetch on mount runs
  // before the session binds its identity and reads as a 403 (the ADR 0742
  // defect the runtime-posture page documents).
  const { access, resolved } = useEffectiveAccessState();
  const [report, setReport] = useState<DataHealthReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [deep, setDeep] = useState(false);
  const [loading, setLoading] = useState(false);
  // DH4-2 — whether the read in flight is the deep count: "Counting…" is said
  // only for that, never for the cheap re-read after Pause or a stale Retry.
  const [loadingDeep, setLoadingDeep] = useState(false);
  const [busy, setBusy] = useState(false);
  // DH-1 — a reload that fails AFTER a report loaded keeps that report on screen
  // and says so. `seq` remounts the notice so a repeat failure is spoken again.
  const [stale, setStale] = useState<{ kind: 'failed' | 'denied'; seq: number } | null>(null);
  const hasReport = useRef(false);
  const lastDepth = useRef(false);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const refocusRetry = useRef(false);

  const load = useCallback(async (withDeep: boolean) => {
    lastDepth.current = withDeep;
    if (!hasReport.current) {
      setError(null);
      setDenied(false);
    }
    setLoading(true);
    setLoadingDeep(withDeep);
    try {
      const next = await getDataHealth(withDeep);
      hasReport.current = true;
      setReport(next);
      setDeep(withDeep);
      setError(null);
      setDenied(false);
      setStale(null);
    } catch (err) {
      const isDenied = err instanceof DataHealthRequestError && (err.status === 401 || err.status === 403);
      if (hasReport.current) {
        // The notice remounts, so put focus back on its Retry if that is where it was.
        refocusRetry.current = retryRef.current !== null && document.activeElement === retryRef.current;
        setStale((s) => ({ kind: isDenied ? 'denied' : 'failed', seq: (s?.seq ?? 0) + 1 }));
        return;
      }
      if (isDenied) {
        setDenied(true);
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (stale && refocusRetry.current) {
      refocusRetry.current = false;
      retryRef.current?.focus();
    }
  }, [stale]);

  useEffect(() => {
    if (!resolved) return;
    void load(false);
  }, [load, resolved, access.superadmin]);

  const onTogglePause = useCallback(async (paused: boolean) => {
    // aria-disabled, not `disabled`, keeps focus on the button while busy, so
    // the handler refuses a second press itself (DH-2, the SignInButton pattern).
    if (busy) return;
    setBusy(true);
    try {
      await setConversionsPaused(paused);
      toast.success(paused ? t('dhPausedToast') : t('dhResumedToast'));
      // UI-2 (grade-code) — one flag changed, so re-read the cheap report; a
      // deep re-read would re-run every full scan just to show it.
      await load(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [busy, load, t]);

  // A plain-string view of `t` for the helpers above: catalog keys are not
  // compile-time typed in this app (ADR 0065), the i18n gate checks them.
  const tt: T = (key, opts) => String(t(key, opts ?? {}));
  const staleText = report && stale
    ? (stale.kind === 'denied'
        ? t('dhStaleDenied', { at: formatDateTime(report.generatedAt) })
        : t('dhStaleFailed', { at: formatDateTime(report.generatedAt) }))
    : '';

  return (
    <div className="page-shell" data-walkthrough="data-health.page">
      <PageHeader eyebrow={t('dhEyebrow')} title={t('dhTitle')} lede={t('dhLede')} />
      {report === null && !resolved ? (
        <SkeletonRows rows={4} columns={['30%', '70%']} />
      ) : report === null && denied ? (
        <StateCard
          title={t('dhDeniedTitle')}
          body={t('dhDeniedBody')}
          action={<Button variant="secondary" onClick={() => void load(false)}>{t('dhRetry')}</Button>}
        />
      ) : report === null && error ? (
        <StateCard
          announce
          title={t('dhLoadFailedTitle')}
          body={t('dhLoadFailedBody')}
          action={<Button variant="secondary" onClick={() => void load(false)}>{t('dhRetry')}</Button>}
        />
      ) : report === null ? (
        <SkeletonRows rows={4} columns={['30%', '70%']} />
      ) : (
        <>
          {/* DH-1 — a refresh that fails after a good load keeps the last report
              on screen, so it must say that it is the last one (DESIGN.md §4.6). */}
          {stale ? (
            <Notice key={stale.seq} variant="warning" announce={staleText}>
              {staleText}{' '}
              <Button
                ref={retryRef}
                variant="quiet"
                size="sm"
                className={loading ? 'is-disabled' : undefined}
                aria-disabled={loading}
                aria-busy={loading}
                onClick={() => { if (!loading) void load(lastDepth.current); }}
              >{t('dhRetry')}</Button>
            </Notice>
          ) : null}
          <Notice variant={report.summary.attention > 0 ? 'warning' : 'info'}>
            {/* DH4-1 — each count is its own plural phrase ("1 needs attention"). */}
            {t('dhSummary', {
              ok: t('dhSummaryOk', { count: report.summary.ok }),
              attention: t('dhSummaryAttention', { count: report.summary.attention }),
              unknown: t('dhSummaryUnknown', { count: report.summary.unknown }),
              profile: report.profile === 'production' ? t('dhProfileProduction') : t('dhProfileEvaluation'),
            })}
          </Notice>

          <section className="surface-card u-mt-3" aria-labelledby="dh-checks" aria-busy={loading}>
            <h2 id="dh-checks">{t('dhChecksHeading')}</h2>
            <ul role="list" className="u-list-plain u-m-0 u-p-0 u-grid u-gap-2">
              {sortChecks(report.checks).map((c) => {
                const d = describe(c, tt);
                return (
                  <li key={c.id}>
                    <span className={CHIP[c.status]}>{statusLabel(c.status, tt)}</span>{' '}
                    <strong>{d.label}</strong>
                    <p className="u-text-sm">{d.detail}</p>
                    {d.action ? <p className="u-text-sm muted">{d.action}</p> : null}
                  </li>
                );
              })}
            </ul>
            <div className="action-bar u-mt-3">
              <Button
                variant="secondary"
                className={loading ? 'is-disabled' : undefined}
                aria-disabled={loading}
                aria-busy={loading}
                aria-describedby="dh-count-help"
                onClick={() => { if (!loading) void load(true); }}
              >
                {loading && loadingDeep ? t('dhCounting') : deep ? t('dhRecount') : t('dhCountAll')}
              </Button>
              <span id="dh-count-help" className="u-text-sm muted">{t('dhCountAllHelp')}</span>
            </div>
          </section>

          <section className="surface-card u-mt-3" aria-labelledby="dh-conversions">
            <h2 id="dh-conversions">{t('dhConversionsHeading')}</h2>
            {report.conversions.jobs.length === 0 ? (
              <p className="u-text-sm">{t('dhConversionsEmpty')}</p>
            ) : (
              <ul role="list" className="u-list-plain u-m-0 u-p-0 u-grid u-gap-2">
                {report.conversions.jobs.map((j) => (
                  <li key={j.id}>
                    <span className={jobChip(j)}>{conversionStatus(j, tt)}</span>{' '}
                    <strong>{conversionName(j, tt)}</strong>
                    <p className="u-text-sm">
                      {j.remaining === null
                        ? t('dhJobProgress', { count: j.processed })
                        : t('dhJobProgressRemaining', { count: j.processed, remaining: formatNumber(j.remaining) })}
                    </p>
                    {conversionDetails(j, tt).map((line) => <p key={line} className="u-text-sm">{line}</p>)}
                    {j.lastError ? <p className="u-text-sm muted">{t('dhJobLastError', { error: j.lastError })}</p> : null}
                  </li>
                ))}
              </ul>
            )}
            <div className="action-bar u-mt-3">
              {report.conversions.paused ? (
                <Button variant="accent-solid" className={busy ? 'is-disabled' : undefined} aria-disabled={busy} aria-busy={busy} aria-describedby="dh-pause-help" onClick={() => void onTogglePause(false)}>{t('dhResume')}</Button>
              ) : report.conversions.jobs.every((j) => j.status === 'done') ? null : (
                <Button variant="secondary" className={busy ? 'is-disabled' : undefined} aria-disabled={busy} aria-busy={busy} aria-describedby="dh-pause-help" onClick={() => void onTogglePause(true)}>{t('dhPause')}</Button>
              )}
              <span id="dh-pause-help" className="u-text-sm muted">
                {!report.conversions.paused && report.conversions.jobs.every((j) => j.status === 'done') ? t('dhNothingToPause') : t('dhPauseHelp')}
              </span>
            </div>
          </section>

          <RecoverySection recovery={report.recovery} t={tt} />

          <StoreShapeSection shape={report.storeShape} loading={loading} t={tt} />

          <p className="u-text-sm muted u-mt-2">
            {t('dhFooter', {
              at: formatDateTime(report.generatedAt),
              version: report.appVersion,
              install: report.install.stamp === null
                ? t('dhInstallUnknown')
                : report.install.predatesStamp
                  ? t('dhInstallPredates', { version: report.install.version })
                  : t('dhInstallCreated', { version: report.install.version }),
            })}
          </p>
        </>
      )}
    </div>
  );
}
