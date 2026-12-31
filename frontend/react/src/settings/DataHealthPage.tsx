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
import { formatBytes, formatCurrency, formatDateTime, formatList, formatNumber } from '../i18n/format.js';
import {
  getDataHealth,
  setConversionsPaused,
  DataHealthRequestError,
  type DataConversion,
  type DataHealthCheck,
  type DataHealthReport,
  type DataHealthSeam,
  type DataHealthStatus,
  type StoreShapeGroup,
  type StoreShapeReport,
  type AlertFiring, type AlertsReport,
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

/** ADR 1235 E1 — why a conversion does not apply, per job (the backend's reason is English-only). */
const NOT_APPLICABLE_HELP: Readonly<Record<string, string>> = {
  'kv-json-copy': 'dhJobNaHelpKvJsonCopy',
  'media-bytes-to-object-storage': 'dhJobNaHelpMediaBytes',
};

/** ADR 1235 E1 — done, or does not apply to this install: nothing left to do. */
const settled = (j: DataConversion): boolean => j.status === 'done' || j.status === 'not-applicable';

function jobChip(j: DataConversion): string {
  if (j.stalledHere) return 'chip chip--warning'; // an operator can act (ADR 1235 E1)
  if (j.status === 'done') return 'chip chip--success';
  if (j.status === 'not-applicable') return 'chip chip--muted';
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

/** ADR 1222 D3/D4 — how the run-child cascade is enforced on this install. */
function runChildEnforcement(p: Record<string, unknown>, t: T): string {
  return p.enforcement === 'keys'
    ? t('dhRunChildrenEnforcedKeys', { count: Number(p.keyedTables) })
    : t('dhRunChildrenEnforcedApp');
}

/** ADR 1188 review HIGH-1: how many delete compares actually finished. Absent
 *  from a report written before the counters existed. */
function deleteEngineExtras(p: Record<string, unknown>, t: T): string {
  if (typeof p.incomplete !== 'number' || typeof p.complete !== 'number') return '';
  // ADR 1188 grade fix — why a compare stayed incomplete, only when one did.
  const unverified = Number(p.unverified ?? 0);
  return ` ${t('dhDeleteEngineCompleteness', { complete: n(p.complete), incomplete: n(p.incomplete) })}`
    + `${unverified > 0 ? ` ${t('dhDeleteEngineUnverifiedRefs', { count: unverified })}` : ''}`
    + deleteEngineReadiness(p, t);
}

/** ADR 1188 P2 / REF-2b (2026-12-03): how many delete paths meet the evidence
 *  bar to move to the catalog engine, and what the others wait for. Absent from
 *  a report written before the bar existed. */
function deleteEngineReadiness(p: Record<string, unknown>, t: T): string {
  if (typeof p.seams !== 'number' || typeof p.ready !== 'number') return '';
  // Review (2026-12-03): three census sentences, not one. A path no scan can
  // clear (`blocked`) or one an operator must act on (`needsAction`) is never
  // said to be waiting for the scan.
  const blocked = Number(p.blocked ?? 0);
  const action = Number(p.needsAction ?? 0);
  const scan = Number(p.waitingOnScan ?? 0);
  const compare = Number(p.waitingOnCompare ?? 0);
  const coverage = Number(p.waitingOnCoverage ?? 0);
  const decision = Number(p.needsDecision ?? 0);
  const vacuous = Number(p.vacuous ?? 0);
  return ` ${t('dhDeleteEngineReady', { ready: n(p.ready), total: n(p.seams) })}`
    + `${vacuous > 0 ? ` ${t('dhDeleteEngineVacuous', { count: vacuous })}` : ''}`
    + `${p.compareEnabled === false ? ` ${t('dhDeleteEngineCompareOff')}` : ''}`
    + `${blocked > 0 ? ` ${t('dhDeleteEngineBlocked', { count: blocked })}` : ''}`
    + `${action > 0 ? ` ${t('dhDeleteEngineNeedsAction', { count: action })}` : ''}`
    + `${scan > 0 ? ` ${t('dhDeleteEngineWaitScan', { count: scan, hours: n(p.censusMaxAgeHours) })}` : ''}`
    + `${compare > 0 ? ` ${t('dhDeleteEngineWaitCompare', { count: compare })}` : ''}`
    + `${coverage > 0 ? ` ${t('dhDeleteEngineWaitCoverage', { count: coverage })}` : ''}`
    + `${decision > 0 ? ` ${t('dhDeleteEngineNeedsDecision', { count: decision })}` : ''}`;
}

// A delete path's state. Same tones as the checks above (DESIGN.md §5.3):
// success = ready, warning = an operator can act, muted = nothing to do here
// until the code changes, plain = waiting or ready on CI evidence only (ADR 1235
// A1: an info state; accent means "running" on this page). Every chip carries
// its label.
function seamChip(state: string): string {
  return state === 'ready' ? 'chip chip--success' : state === 'needs-action' ? 'chip chip--warning' : state === 'blocked' ? 'chip chip--muted' : 'chip';
}

function seamStateLabel(state: string, t: T): string {
  return state === 'ready' ? t('dhSeamReady') : state === 'ready-vacuous' ? t('dhSeamReadyVacuous') : state === 'needs-action' ? t('dhSeamNeedsAction') : state === 'blocked' ? t('dhSeamBlocked') : t('dhSeamWaiting');
}

/** Why a delete path is not ready. Literal keys so the i18n gate checks them;
 *  a code this page predates is shown as is. */
function seamReason(code: string, hours: string, t: T): string {
  switch (code) {
    case 'census-missing': return t('dhSeamReasonCensusMissing');
    case 'census-not-read': return t('dhSeamReasonCensusNotRead');
    case 'census-stale': return t('dhSeamReasonCensusStale', { hours });
    case 'census-unverified': return t('dhSeamReasonCensusUnverified');
    case 'census-orphans': return t('dhSeamReasonCensusOrphans');
    case 'census-sampled': return t('dhSeamReasonCensusSampled');
    case 'census-unchecked': return t('dhSeamReasonCensusUnchecked');
    case 'census-blind': return t('dhSeamReasonCensusBlind');
    case 'census-polymorphic': return t('dhSeamReasonCensusPolymorphic');
    case 'edge-uncovered': return t('dhSeamReasonEdgeUncovered');
    case 'behaviour-change': return t('dhSeamReasonBehaviourChange');
    case 'live-diff': return t('dhSeamReasonLiveDiff');
    case 'live-incomplete': return t('dhSeamReasonLiveIncomplete');
    case 'live-unobserved': return t('dhSeamReasonLiveUnobserved');
    default: return code;
  }
}

/** At most this many reference names per reason; the rest are counted. */
const SEAM_REFS_SHOWN = 3;

/** The references a reason is about (`source.field`, names from the code). */
function seamReferences(references: readonly string[], t: T): string {
  if (references.length === 0) return '';
  const shown = formatList(references.slice(0, SEAM_REFS_SHOWN), { type: 'unit' });
  const more = references.length - SEAM_REFS_SHOWN;
  return ` ${t('dhSeamRefs', { references: more > 0 ? t('dhSeamRefsMore', { count: more, list: shown }) : shown })}`;
}

/**
 * ADR 1188 P2 / REF-2b — every bespoke delete path and where it stands against
 * the evidence bar, as the backend sent it (`check.seams`). The collection is a
 * code name; the state is a chip with its label; each reason is localized.
 */
function SeamList({ seams, hours, t }: { seams: readonly DataHealthSeam[]; hours: string; t: T }): JSX.Element {
  return (
    <>
      <p id="dh-seams" className="u-text-sm muted u-mt-2">{t('dhSeamsHeading')}</p>
      <ul role="list" aria-labelledby="dh-seams" className="u-list-plain u-m-0 u-p-0 u-grid u-gap-1">
        {seams.map((s) => (
          <li key={s.collection} className="u-text-sm">
            <code>{s.collection}</code>{' '}
            {/* A moved path that regressed shows that, not a plain state chip that under-sells it. */}
            {s.regressed
              ? <span className="chip chip--warning">{t('dhSeamRegressed')}</span>
              : <span className={seamChip(s.state)}>{seamStateLabel(s.state, t)}</span>}
            {s.state === 'ready-vacuous' ? <span>{' '}{t('dhSeamReadyVacuousWhy')}</span> : null}
            {s.state === 'ready' || s.state === 'ready-vacuous' ? null : s.reasons.map((r) => (
              <span key={r.code}>{' '}{seamReason(r.code, hours, t)}{seamReferences(r.references, t)}</span>
            ))}
          </li>
        ))}
      </ul>
    </>
  );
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
  // TXC-N8 — transactions on a foreign database, counted apart from the main buckets.
  const fx = {
    tenant: Number(p.foreignTxTenant ?? 0), bypass: Number(p.foreignTxBypass ?? 0), none: Number(p.foreignTxNone ?? 0),
    afterResponse: Number(p.foreignTxAfterResponse ?? 0), unbindable: Number(p.foreignTxUnbindable ?? 0), aborted: Number(p.foreignTxAborted ?? 0),
  };
  const foreignTotal = Object.values(fx).reduce((a, b) => a + b, 0);
  return `${sites ? ` ${t('dhTenantContextTopSites', { sites })}` : ''}`
    + `${after > 0 || nul > 0 ? ` ${t('dhTenantContextUnbound', { afterResponse: formatNumber(after), unbindable: formatNumber(nul) })}` : ''}`
    + `${aborted > 0 ? ` ${t('dhTenantContextAborted', { count: aborted })}` : ''}`
    + `${foreign ? ` ${t('dhTenantContextForeignLatched', { sites: foreign })}` : ''}`
    + `${foreignTotal > 0 ? ` ${t('dhTenantContextForeignCounts', {
      tenant: formatNumber(fx.tenant), bypass: formatNumber(fx.bypass), none: formatNumber(fx.none),
      afterResponse: formatNumber(fx.afterResponse), unbindable: formatNumber(fx.unbindable), aborted: formatNumber(fx.aborted),
    })}` : ''}`
    // TXC-5 — the Cloud Run revision these per-instance counters belong to.
    + `${typeof p.revision === 'string' && p.revision ? ` ${t('dhTenantContextRevision', { revision: p.revision })}` : ''}`;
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

/** ADR 1185 correction 2026-12-03: one blocker code from the backend, in words. */
function rlsEnforceBlocker(code: string, t: T): string {
  switch (code) {
    case 'not-eligible': return t('dhRlsEnforceBlockerNotEligible');
    case 'unclassified-methods': return t('dhRlsEnforceBlockerUnclassified');
    case 'replay-uncovered': return t('dhRlsEnforceBlockerReplay');
    case 'tenant-context-off': return t('dhRlsEnforceBlockerTenantContext');
    case 'login-bypasses-rls': return t('dhRlsEnforceBlockerLogin');
    case 'census-missing': return t('dhRlsEnforceBlockerCensusMissing');
    case 'census-stale': return t('dhRlsEnforceBlockerCensusStale');
    case 'census-short': return t('dhRlsEnforceBlockerCensusShort');
    case 'census-no-traffic': return t('dhRlsEnforceBlockerNoTraffic');
    case 'census-coverage': return t('dhRlsEnforceBlockerCoverage');
    case 'census-escaped': return t('dhRlsEnforceBlockerEscaped');
    case 'marker-ambient': return t('dhRlsEnforceBlockerMarker');
    case 'other-login-has-access': return t('dhRlsEnforceBlockerOtherLogin');
    case 'other-policies': return t('dhRlsEnforceBlockerOtherPolicies');
    case 'probe-unreadable': return t('dhRlsEnforceBlockerProbeUnreadable');
    case 'no-gate':
    case 'gate-unreadable': return t('dhRlsEnforceBlockerNoGate');
    default: return code;
  }
}

/** B6UX-3: a table's blockers in words, joined by the locale's list format (as the delete-path list is). */
function rlsEnforceReasons(blockers: string, t: T): string {
  return formatList(blockers.split('+').filter((b) => b.length > 0).map((b) => rlsEnforceBlocker(b, t)), { type: 'unit' });
}

/** ADR 1185 correction 2026-12-03: the enforce entry bar, per table. `tables`
 *  arrives as `<table>=<state>[:<blocker>+<blocker>]` joined by `;`. */
function rlsEnforceDetail(p: Record<string, unknown>, t: T, lead: string): string {
  const parts: string[] = [lead];
  parts.push(t('dhRlsEnforceSummary', { count: Number(p.total ?? 0), enforced: Number(p.enforced ?? 0), ready: Number(p.ready ?? 0), blocked: Number(p.blocked ?? 0) }));
  for (const item of String(p.tables ?? '').split(';').filter((x) => x.length > 0)) {
    const [table = '', rest = ''] = item.split('=');
    const [state = '', blockers = ''] = rest.split(':');
    if (state === 'enforced') parts.push(t('dhRlsEnforceTableEnforced', { table }));
    else if (state === 'ready') parts.push(t('dhRlsEnforceTableReady', { table }));
    else if (state === 'rehearsing') parts.push(t('dhRlsEnforceTableRehearsing', { table, reasons: rlsEnforceReasons(blockers, t) }));
    else parts.push(t('dhRlsEnforceTableBlocked', { table, reasons: rlsEnforceReasons(blockers, t) }));
  }
  if (p.progress) parts.push(t('dhRlsEnforceProgress', { progress: String(p.progress) }));
  if (p.denials) parts.push(t('dhRlsEnforceDenials', { denials: String(p.denials) }));
  parts.push(t('dhRlsEnforceBar', { hours: formatNumber(Number(p.minHours ?? 0)), pct: formatNumber(Number(p.minCoveragePct ?? 0)) }));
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

/** ADR 1220 D2 — the over-cap namespaces arrive indexed (`ns0`/`nsCount0`/`nsExempt0` …). */
function valueCapNamespaces(p: Record<string, unknown>, exemptTag: string): string {
  const out: string[] = [];
  for (let i = 0; i < Number(p.topCount ?? 0); i += 1) {
    const exempt = Number(p[`nsExempt${i}`] ?? 0) === 1 ? `, ${exemptTag}` : '';
    out.push(`${String(p[`ns${i}`] ?? '')} (${n(p[`nsCount${i}`])}${exempt})`);
  }
  return formatList(out, { type: 'unit' });
}

/** ADR 1217 D3 — the undeclared namespaces arrive indexed (`ns0`…), at most
 *  20; a longer list ends with an ellipsis. */
function undeclaredNames(p: Record<string, unknown>): string {
  const out: string[] = [];
  for (let i = 0; i < Number(p.shown ?? 0); i += 1) out.push(String(p[`ns${i}`] ?? ''));
  if (Number(p.count ?? 0) > out.length) out.push('…');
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
    case 'database/sqlite': return { label: t('dhDatabase'), detail: Number(p.memory ?? 0) > 0 ? t('dhDatabaseMemory') : t('dhDatabaseSqlite'), action: t('dhDatabaseSqliteAction') };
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
    // ADR 1218 D4 — an operator's report of a backup or a drill. Never `ok`.
    case 'backups/reported-fresh': return {
      label: t('dhBackups'),
      detail: `${t('dhBackupsReportedFresh', { when: formatDateTime(String(p.newestBackupAt)), age: hoursText(p.ageHours, t), max: hoursText(p.maxAgeHours, t) })} ${t('dhBackupsReportNote')}`,
    };
    // ADR 1242 D4 — two age facts, two codes.
    case 'backups/report-stale': return {
      label: t('dhBackups'),
      detail: t('dhBackupsStaleReport', { age: hoursText(p.reportAgeHours, t), when: formatDateTime(String(p.newestBackupAt)), max: hoursText(p.maxAgeHours, t) }),
      action: t('dhBackupsStaleReportAction', { command: `scripts/backup-age.sh --pack ${String(p.source)} --report-to` }),
    };
    case 'backups/backup-stale': return {
      label: t('dhBackups'),
      detail: t('dhBackupsStaleBackup', { when: formatDateTime(String(p.newestBackupAt)), age: hoursText(p.ageHours, t), max: hoursText(p.maxAgeHours, t) }),
      action: t('dhBackupsStaleBackupAction'),
    };
    // ADR 1242 D4 — the restore drill is its own check, so a failed drill never hides a stale backup.
    case 'restore-drill/none-reported': return {
      label: t('dhRestoreDrill'),
      detail: t('dhRestoreDrillNone'),
      action: t('dhBackupsDrillOverdueAction', { command: drillCommand(p) }),
    };
    // ADR 1242 D7 — never ok: the app cannot see a platform policy or a delivered alert.
    case 'alerting/off': return { label: t('dhAlerting'), detail: t('dhAlertingOff') };
    case 'alerting/unobservable': return { label: t('dhAlerting'), detail: t('dhAlertingUnobservable'), action: t('dhAlertingUnobservableAction') };
    case 'alerting/declared': return {
      label: t('dhAlerting'),
      detail: p.lastPassAt === undefined
        ? t('dhAlertingDeclaredNoPass', { delivery: String(p.delivery) })
        : t('dhAlertingDeclared', { delivery: String(p.delivery), when: formatDateTime(String(p.lastPassAt)) }),
    };
    // P5 — an operator's report of receiving both test alerts, never the app's observation.
    case 'alerting/tested': return {
      label: t('dhAlerting'),
      detail: t('dhAlertingTested', { count: Number(p.days), page: Number(p.pageSeconds), ticket: Number(p.ticketSeconds) }),
    };
    case 'alerting/test-stale': return {
      label: t('dhAlerting'),
      detail: t('dhAlertingTestStale', { count: Number(p.days) }),
      action: t('dhAlertingTestStaleAction'),
    };
    case 'alerting/evaluator-stalled': return {
      label: t('dhAlerting'),
      detail: t('dhAlertingStalled', { count: Number(p.minutes), interval: Number(p.intervalMinutes) }),
      action: t('dhAlertingStalledAction'),
    };
    case 'restore-drill/fresh': return {
      label: t('dhRestoreDrill'),
      detail: `${t('dhRestoreDrillFresh', { when: formatDateTime(String(p.drillAt)), count: Number(p.days) })} ${t('dhRestoreDrillReportNote')}`,
    };
    case 'restore-drill/drill-overdue': return {
      label: t('dhRestoreDrill'),
      detail: t('dhBackupsDrillOverdue', { when: formatDateTime(String(p.drillAt)), count: Number(p.days) }),
      action: t('dhBackupsDrillOverdueAction', { command: drillCommand(p) }),
    };
    case 'restore-drill/drill-failed': return {
      label: t('dhRestoreDrill'),
      detail: t('dhBackupsDrillFailed', { when: formatDateTime(String(p.drillAt)) }),
      action: t('dhBackupsDrillFailedAction', { command: drillCommand(p) }),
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
    case 'conversions/stalled': return { label: t('dhConversions'), detail: t('dhConversionsStalled', { count: Number(p.count), ids: p.ids }), action: t('dhConversionsStalledAction') };
    case 'conversions/running': return { label: t('dhConversions'), detail: t('dhConversionsRunning', { open: n(p.open), total: n(p.total) }), action: t('dhConversionsRunningAction') };
    case 'conversions/done': return {
      label: t('dhConversions'),
      // Grade-ux: with some not applicable, the first sentence says "that apply here".
      detail: Number(p.notApplicable ?? 0) > 0
        ? `${Number(p.total) > 0 ? `${t('dhConversionsDoneApplicable', { count: Number(p.total) })} ` : ''}${t('dhConversionsNa', { count: Number(p.notApplicable) })}`
        : t('dhConversionsDone', { count: Number(p.total) }),
    };
    case 'conversions/none': return { label: t('dhConversions'), detail: t('dhConversionsNone') };
    case 'media-bytes/all-external': return { label: t('dhMedia'), detail: t('dhMediaAllExternal', { count: Number(p.external) }) };
    case 'media-bytes/none-stored': return { label: t('dhMedia'), detail: t('dhMediaNoneStored') };
    case 'media-bytes/moving': return { label: t('dhMedia'), detail: t('dhMediaMoving', { count: Number(p.rows), kb: formatNumber(Number(p.kb)) }) };
    case 'media-bytes/in-database': return { label: t('dhMedia'), detail: t('dhMediaInDatabase', { count: Number(p.rows), kb: formatNumber(Number(p.kb)) }), action: t('dhMediaInDatabaseAction') };
    case 'media-bytes/target-blob': return { label: t('dhMedia'), detail: t('dhMediaTargetBlob') };
    case 'media-bytes/target-inline': return { label: t('dhMedia'), detail: t('dhMediaTargetInline'), action: t('dhMediaTargetInlineAction') };
    case 'media-bytes/in-table': return { label: t('dhMedia'), detail: t('dhMediaInTable', { count: Number(p.rows), kb: formatNumber(Number(p.kb)) }), action: t('dhMediaInTableAction') };
    // ADR 1219 P5 — the media table is the target with no object storage.
    case 'media-bytes/moving-to-table': return { label: t('dhMedia'), detail: t('dhMediaMovingToTable', { count: Number(p.rows), kb: formatNumber(Number(p.kb)) }), action: t('dhMediaInTableAction') };
    case 'media-bytes/target-table': return { label: t('dhMedia'), detail: t('dhMediaTargetTable'), action: t('dhMediaInTableAction') };
    case 'tenant-keys/complete': return { label: t('dhTenantKeys'), detail: t('dhTenantKeysComplete') };
    case 'tenant-keys/filling': return { label: t('dhTenantKeys'), detail: `${t('dhTenantKeysFilling', { count: Number(p.total) })}${Number(p.unfillable ?? 0) > 0 ? ` ${t('dhTenantKeysUnfillableMore', { count: Number(p.unfillable) })}` : ''}` };
    // TK-W3-2 — rows whose run, session or relay device is gone: no conversion can fill them.
    case 'tenant-keys/unfillable': return { label: t('dhTenantKeys'), detail: t('dhTenantKeysUnfillable', { count: Number(p.unfillable), tables: String(p.tables ?? '') }) };
    // grade KEY-2 — stored secrets sealed under a key this server no longer has.
    case 'secret-keys/complete': return { label: t('dhSecretKeys'), detail: Number(p.rows) === 0 ? t('dhSecretKeysNone') : t('dhSecretKeysComplete', { count: Number(p.rows) }) };
    // KEY-W4-1 — no stored secrets is its own code; an older backend sent complete with 0 rows.
    case 'secret-keys/none': return { label: t('dhSecretKeys'), detail: t('dhSecretKeysNone') };
    case 'secret-keys/missing-key': {
      const missing = t('dhSecretKeysMissing', { count: Number(p.rows), ids: String(p.ids) });
      const unreadable = Number(p.unreadable ?? 0);
      // B6UX-4 — damaged rows ride along with the missing key, so their action does too.
      return unreadable > 0
        ? { label: t('dhSecretKeys'), detail: `${missing} ${t('dhSecretKeysUnreadable', { count: unreadable })}`, action: `${t('dhSecretKeysMissingAction')} ${t('dhSecretKeysUnreadableAction')}` }
        : { label: t('dhSecretKeys'), detail: missing, action: t('dhSecretKeysMissingAction') };
    }
    case 'secret-keys/unreadable': return { label: t('dhSecretKeys'), detail: t('dhSecretKeysUnreadable', { count: Number(p.rows) }), action: t('dhSecretKeysUnreadableAction') };
    case 'secret-keys/failed': return { label: t('dhSecretKeys'), detail: t('dhSecretKeysFailed'), action: t('dhSecretKeysFailedAction') };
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
    // ADR 1220 D5 / P10 — tenant-index entries against the rows' own tenant column. Never a warning.
    case 'tenant-index-agreement/not-run': return { label: t('dhIndexAgreement'), detail: t('dhIndexAgreementNotRun') };
    case 'tenant-index-agreement/unsupported': return { label: t('dhIndexAgreement'), detail: t('dhIndexAgreementUnsupported') };
    case 'tenant-index-agreement/agree': return {
      label: t('dhIndexAgreement'),
      detail: t('dhIndexAgreementAgree', { collections: n(p.collections), at: formatDateTime(String(p.at)), since: formatDateTime(String(p.zeroSince)), days: n(p.cleanDays), gate: n(p.gateDays) }),
    };
    case 'tenant-index-agreement/differ': return {
      label: t('dhIndexAgreement'),
      detail: t('dhIndexAgreementDiffer', {
        at: formatDateTime(String(p.at)), collections: n(p.collections), tenants: n(p.tenantsDiffering), missing: n(p.missingMarkers),
        extra: n(p.extraMarkers), stray: n(p.strayMarkers), truncated: n(p.truncatedCollections), failed: n(p.failedCollections), gate: n(p.gateDays),
      }),
    };
    // ADR 1222 D2–D4 — the nightly run-child gauge, and how the cascade is enforced.
    case 'run-child-integrity/not-run': return { label: t('dhRunChildren'), detail: [t('dhRunChildrenNotRun'), runChildEnforcement(p, t)].join(' ') };
    case 'run-child-integrity/scanning': return {
      label: t('dhRunChildren'),
      detail: [t('dhRunChildrenScanning', { at: formatDateTime(String(p.at)), complete: n(p.completeTables), total: n(p.tables) }), runChildEnforcement(p, t)].join(' '),
    };
    case 'run-child-integrity/orphans': return {
      label: t('dhRunChildren'),
      detail: [
        t('dhRunChildrenOrphans', { count: Number(p.orphanRuns), at: formatDateTime(String(p.at)) }),
        t('dhRunChildrenOrphanTables', { count: Number(p.orphanTables) }),
        runChildEnforcement(p, t),
      ].join(' '),
      action: t('dhRunChildrenOrphansAction'),
    };
    case 'run-child-integrity/clean': return { label: t('dhRunChildren'), detail: [t('dhRunChildrenClean', { at: formatDateTime(String(p.at)) }), runChildEnforcement(p, t)].join(' ') };
    // ADR 1226 D6 — the daily run-cost reconcile (stamps against their events).
    case 'run-cost/not-run': return { label: t('dhRunCost'), detail: t('dhRunCostNotRun') };
    case 'run-cost/unreadable': return { label: t('dhRunCost'), detail: t('dhRunCostUnreadable') };
    case 'run-cost/clean': return { label: t('dhRunCost'), detail: t('dhRunCostClean', { count: Number(p.compared), day: String(p.day) }) };
    case 'lock-fence/none': return { label: t('dhLockFence'), detail: t('dhLockFenceNone') };
    case 'lock-fence/refused': return { label: t('dhLockFence'), detail: t('dhLockFenceRefused', { count: Number(p.refused) }), action: t('dhLockFenceRefusedAction') };
    case 'run-cost/legacy-forks': return {
      label: t('dhRunCost'),
      detail: [t('dhRunCostClean', { count: Number(p.compared), day: String(p.day) }), t('dhRunCostLegacyForks', { count: Number(p.legacyForks) })].join(' '),
    };
    case 'run-cost/mismatch': return {
      label: t('dhRunCost'),
      detail: t('dhRunCostMismatch', { count: Number(p.mismatches), compared: n(p.compared), day: String(p.day), amount: formatCurrency(Number(p.maxDiffUsd), 'USD', { minimumFractionDigits: 6, maximumFractionDigits: 6 }) }),
      action: t('dhRunCostMismatchAction'),
    };
    // ADR 1227 D7 — subject rights: exporters for every eraser, requests on time.
    case 'subject-rights/clean': return { label: t('dhSubjectRights'), detail: t('dhSubjectRightsClean') };
    case 'subject-rights/tenant-only': return { label: t('dhSubjectRights'), detail: [t('dhSubjectRightsClean'), t('dhSubjectRightsTenantOnly', { count: Number(p.tenantOnly) })].join(' ') };
    case 'subject-rights/uncovered': return { label: t('dhSubjectRights'), detail: t('dhSubjectRightsUncovered', { count: Number(p.uncovered) }), action: t('dhSubjectRightsUncoveredAction') };
    case 'subject-rights/requests-due': return {
      label: t('dhSubjectRights'),
      detail: [t('dhSubjectRightsOverdue', { count: Number(p.overdue) }), t('dhSubjectRightsDueSoon', { count: Number(p.dueSoon) })].join(' '),
      action: t('dhSubjectRightsRequestsDueAction'),
    };
    case 'subject-rights/unreadable': return { label: t('dhSubjectRights'), detail: t('dhSubjectRightsUnreadable') };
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
    // ADR 1221 D8 — rows and bytes per namespace against the class budgets
    // (provisional, so over-budget is info). Namespace names come from the code.
    case 'storage-growth/within-budget': return {
      label: t('dhStorageGrowth'),
      detail: t('dhStorageGrowthWithin', { count: Number(p.namespaces), day: String(p.day ?? ''), rows: n(p.rows), bytes: formatBytes(Number(p.bytes ?? 0)) }),
    };
    case 'storage-growth/over-budget': return {
      label: t('dhStorageGrowth'),
      detail: t('dhStorageGrowthOver', { count: Number(p.over), day: String(p.day ?? ''), names: formatList((c.overBudget ?? []).map((o) => o.namespace), { type: 'unit' }) }),
      action: t('dhStorageGrowthOverAction'),
    };
    case 'storage-growth/unmeasured':
      switch (p.reason) {
        case 'not-run': return { label: t('dhStorageGrowth'), detail: t('dhStorageGrowthNotRun') };
        case 'unsupported': return { label: t('dhStorageGrowth'), detail: t('dhStorageGrowthUnsupported') };
        case 'stale': return { label: t('dhStorageGrowth'), detail: t('dhStorageGrowthStale', { count: Number(p.days), day: String(p.day ?? '') }), action: t('dhStorageGrowthStaleAction') };
        case 'unreadable': return { label: t('dhStorageGrowth'), detail: t('dhStorageGrowthUnreadable'), action: t('dhStorageGrowthUnreadableAction') };
        default: return { label: t('dhStorageGrowth'), detail: t('dhStorageGrowthFailed', { day: String(p.day ?? '') }), action: t('dhStorageGrowthFailedAction') };
      }
    case 'storage-growth/off': return { label: t('dhStorageGrowth'), detail: t('dhStorageGrowthOff'), action: t('dhStorageGrowthOffAction') };
    // ADR 1188 — the catalog delete engine in compare mode. Info only: nothing is deleted.
    case 'delete-engine/not-run': return { label: t('dhDeleteEngine'), detail: `${t('dhDeleteEngineNotRun')}${deleteEngineReadiness(p, t)}` };
    case 'delete-engine/clean': return { label: t('dhDeleteEngine'), detail: `${t('dhDeleteEngineClean', { count: Number(p.compares), since: formatDateTime(String(p.since)) })}${deleteEngineExtras(p, t)}` };
    case 'delete-engine/diff': return {
      label: t('dhDeleteEngine'),
      detail: `${t('dhDeleteEngineDiff', { count: Number(p.withDiff), compares: n(p.compares), references: n(p.references), days: n(p.days), since: formatDateTime(String(p.since)) })}${deleteEngineExtras(p, t)}`,
      action: t('dhDeleteEngineDiffAction'),
    };
    // ADR 1235 A3 — a path already moved to the engine no longer meets the bar.
    // A diff the override replaced is still said.
    case 'delete-engine/owned-regressed': return {
      label: t('dhDeleteEngine'),
      detail: `${t('dhDeleteEngineOwnedRegressed', { count: Number(p.regressed) })}`
        + `${Number(p.withDiff ?? 0) > 0 ? ` ${t('dhDeleteEngineDiff', { count: Number(p.withDiff), compares: n(p.compares), references: n(p.references), days: n(p.days), since: formatDateTime(String(p.since)) })}` : ''}`
        // With no compare counters (not-run, unverified) the extras are empty:
        // keep the readiness summary either way.
        + (deleteEngineExtras(p, t) || deleteEngineReadiness(p, t)),
      action: t('dhDeleteEngineOwnedRegressedAction'),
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
    // ADR 1217 D3 (WL-11) — an operator's own store: reported, never a warning.
    // ADR 1225 D5 (VEC-10) — how a vector search runs here, and what embeds new collections.
    case 'vector-search/ann': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchAnn', { indexes: n(p.indexes) }) };
    case 'vector-search/exact': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchExact') };
    case 'vector-search/indexed': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchIndexed', { backend: String(p.backend ?? '') }) };
    case 'vector-search/extension-missing': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchExtensionMissing'), action: t('dhVectorSearchExtensionMissingAction') };
    case 'vector-search/scan': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchScan', { backend: String(p.backend ?? ''), rows: n(p.rows), warnRows: n(p.warnRows) }) };
    case 'vector-search/scan-large': return {
      label: t('dhVectorSearch'),
      detail: t('dhVectorSearchScanLarge', {
        backend: String(p.backend ?? ''), rows: n(p.rows), warnRows: n(p.warnRows), maxRows: n(p.maxRows),
        limit: p.limit === 'enforce' ? t('dhVectorSearchLimitEnforce') : t('dhVectorSearchLimitWarn'),
      }),
      action: t('dhVectorSearchUsePgvector'),
    };
    case 'vector-search/process-local': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchProcessLocal', { backend: String(p.backend ?? '') }), action: t('dhVectorSearchProcessLocalAction') };
    case 'vector-search/unreadable': return { label: t('dhVectorSearch'), detail: t('dhVectorSearchUnreadable'), action: t('dhVectorSearchUnreadableAction') };
    case 'search-embedder/operator': return { label: t('dhSearchEmbedder'), detail: t('dhSearchEmbedderOperator') };
    case 'search-embedder/keyword': return { label: t('dhSearchEmbedder'), detail: t('dhSearchEmbedderKeyword') };
    // ADR 1221 P2b — the daily retention-class report. Counts only; nothing is deleted.
    case 'class-retention/not-run': return { label: t('dhClassRetention'), detail: t('dhClassRetentionNotRun') };
    case 'class-retention/reported': return {
      label: t('dhClassRetention'),
      detail: t('dhClassRetentionReported', {
        at: formatDateTime(String(p.at)), namespaces: n(p.namespaces), withExpired: n(p.withExpired),
        expired: n(p.expired), heldKept: n(p.heldKept), unresolved: n(p.unresolved),
      }),
      // ADR 1221 D6 — the decision is made on the Data retention page.
      action: t('dhClassRetentionReportedAction'),
    };
    case 'class-retention/holds-unreadable': return { label: t('dhClassRetention'), detail: t('dhClassRetentionHoldsUnreadable', { at: formatDateTime(String(p.at)) }), action: t('dhClassRetentionHoldsUnreadableAction') };
    case 'undeclared-collections/none': return { label: t('dhUndeclaredCollections'), detail: t('dhUndeclaredCollectionsNone') };
    case 'undeclared-collections/found': return {
      label: t('dhUndeclaredCollections'),
      detail: t('dhUndeclaredCollectionsFound', { count: n(p.count), names: undeclaredNames(p) }),
      action: t('dhUndeclaredCollectionsFoundAction'),
    };
    // ADR 1220 D2 / P1 — over-cap writes on this process; attention only when enforce refused one.
    case 'value-cap/off': return { label: t('dhValueCap'), detail: t('dhValueCapOff') };
    case 'value-cap/clean': return { label: t('dhValueCap'), detail: t('dhValueCapClean', { since: formatDateTime(String(p.since)), cap: n(p.cap) }) };
    case 'value-cap/over-cap': return {
      label: t('dhValueCap'),
      detail: t('dhValueCapOverCap', { since: formatDateTime(String(p.since)), count: n(p.overCap), cap: n(p.cap), namespaces: valueCapNamespaces(p, t('dhValueCapExemptTag')) }),
    };
    case 'value-cap/refused': return {
      label: t('dhValueCap'),
      detail: t('dhValueCapRefused', { since: formatDateTime(String(p.since)), count: n(p.refused), cap: n(p.cap), namespaces: valueCapNamespaces(p, t('dhValueCapExemptTag')) }),
      action: t('dhValueCapRefusedAction'),
    };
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
    // ADR 1185 correction 2026-12-03 — the enforce entry bar. Table names, env
    // names and storage method names come from the code and stay as they are.
    case 'rls-enforce/not-applicable': return { label: t('dhRlsEnforce'), detail: p.backend === 'postgres' ? t('dhRlsEnforceNoRls') : t('dhRlsEnforceNotApplicable') };
    // A census that cannot be read never hides what the database already enforces.
    case 'rls-enforce/unreadable': return {
      label: t('dhRlsEnforce'),
      detail: p.dbEnforced ? `${t('dhRlsEnforceUnreadable')} ${t('dhRlsEnforceUnreadableEnforced', { tables: formatList(String(p.dbEnforced).split(','), { type: 'unit' }) })}` : t('dhRlsEnforceUnreadable'),
      action: t('dhRlsEnforceUnreadableAction'),
    };
    case 'rls-enforce/off': return {
      label: t('dhRlsEnforce'),
      detail: `${t('dhRlsEnforceOff', { mode: String(p.mode ?? 'off') })} ${t('dhRlsEnforceBar', { hours: formatNumber(Number(p.minHours ?? 0)), pct: formatNumber(Number(p.minCoveragePct ?? 0)) })}`,
      action: t('dhRlsEnforceOffAction'),
    };
    case 'rls-enforce/rehearsing': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceRehearsing')) };
    case 'rls-enforce/ready': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceReady')), action: p.asked === 'enforce' ? t('dhRlsEnforceReadyEscapeAction') : t('dhRlsEnforceReadyAction') };
    case 'rls-enforce/blocked': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceBlockedLead')), action: t('dhRlsEnforceBlockedAction') };
    case 'rls-enforce/enforcing': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceEnforcing')) };
    // ADR 1185 correction 2026-12-03, review: the database's own state disagrees with this instance, or enforcement is void.
    case 'rls-enforce/mixed': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceMixed', { tables: String(p.dbEnforced ?? ''), mode: String(p.mode ?? 'off') })), action: t('dhRlsEnforceMixedAction') };
    case 'rls-enforce/marker-ambient': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceMarkerAmbient')), action: t('dhRlsEnforceMarkerAmbientAction') };
    case 'rls-enforce/other-login-has-access': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceOtherLogin', { roles: String(p.otherLogins ?? '') })), action: t('dhRlsEnforceOtherLoginAction') };
    // RLS-2: another permissive policy cancels enforcement. RLS-3: a probe that could not be read is unknown, not none.
    case 'rls-enforce/other-policies': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceOtherPolicies', { tables: String(p.otherPolicies ?? '') })), action: t('dhRlsEnforceOtherPoliciesAction') };
    case 'rls-enforce/probe-unreadable': return { label: t('dhRlsEnforce'), detail: rlsEnforceDetail(p, t, t('dhRlsEnforceProbeUnreadable')), action: t('dhRlsEnforceProbeUnreadableAction') };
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

/** ADR 1218 D4 — a whole number of hours, pluralized. */
function hoursText(h: unknown, t: T): string {
  return t('dhDurationHours', { count: Number(h) });
}

/** ADR 1218 D4 — the drill command for the install's tier. Code, never translated. */
function drillCommand(p: Record<string, unknown>): string {
  return `scripts/restore-drill.sh --tier ${String(p.tier)}${p.pitr === 'on' || p.pitr === 'off' ? ` --pitr ${p.pitr}` : ''}`;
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

function AlertList({ firing, t }: { firing: AlertFiring[]; t: T }): JSX.Element {
  return (
    <ul className="u-text-sm u-mt-2">
      {firing.map((f) => (
        <li key={f.signal}>
          <span className="chip">{f.alertSeverity === 'page' ? t('dhAlertsPage') : t('dhAlertsTicket')}</span>{' '}
          <code>{f.signal}</code>
          {f.since ? <>{' '}{t('dhAlertsSince', { when: formatDateTime(f.since) })}</> : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * ADR 1242 D2 — the alerts the last pass left firing, read from its stored
 * state, never recomputed here, then the serving instance's own (P1c). Hidden
 * until either has evaluated.
 */
function AlertsSection({ alerts, t }: { alerts: AlertsReport | undefined; t: T }): JSX.Element | null {
  const inst = alerts?.instance;
  if (!alerts || (alerts.lastPassAt === null && (inst === undefined || inst.evaluatedAt === null))) return null;
  return (
    <section className="surface-card u-mt-3" aria-labelledby="dh-alerts">
      <h2 id="dh-alerts">{t('dhAlertsHeading')}</h2>
      {alerts.lastPassAt !== null ? (
        <>
          <p className="u-text-sm">{t('dhAlertsLastPass', { when: formatDateTime(alerts.lastPassAt), interval: alerts.intervalMinutes })}</p>
          {alerts.firing.length === 0
            ? <p className="u-text-sm u-mt-2">{t('dhAlertsNoneFiring')}</p>
            : <AlertList firing={alerts.firing} t={t} />}
        </>
      ) : null}
      {inst !== undefined ? (
        inst.evaluatedAt === null
          ? <p className="u-text-sm u-mt-2 muted">{t('dhAlertsInstanceNotYet')}</p>
          : (
            <>
              <p className="u-text-sm u-mt-2">{t('dhAlertsInstance', { when: formatDateTime(inst.evaluatedAt) })}</p>
              {inst.firing.length === 0
                ? <p className="u-text-sm u-mt-2">{t('dhAlertsNoneFiring')}</p>
                : <AlertList firing={inst.firing} t={t} />}
            </>
          )
      ) : null}
    </section>
  );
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
    case 'kv-expiry-stamp': return t('dhJobKvExpiryStamp');
    case 'analytics-run-cost-history': return t('dhJobRunCostHistory');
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
  if (j.stalledHere) return t('dhJobStalled');
  if (j.status === 'not-applicable') return t('dhJobNotApplicable');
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
                    {c.id === 'delete-engine' && c.seams && c.seams.length > 0
                      ? <SeamList seams={c.seams} hours={n(c.params?.censusMaxAgeHours)} t={tt} />
                      : null}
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
                      {j.stalledHere
                        ? t('dhJobStalledHelp')
                        : j.status === 'not-applicable'
                        ? t(NOT_APPLICABLE_HELP[j.id] ?? 'dhJobNotApplicableHelp')
                        : j.remaining === null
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
              ) : report.conversions.jobs.every(settled) ? null : (
                <Button variant="secondary" className={busy ? 'is-disabled' : undefined} aria-disabled={busy} aria-busy={busy} aria-describedby="dh-pause-help" onClick={() => void onTogglePause(true)}>{t('dhPause')}</Button>
              )}
              <span id="dh-pause-help" className="u-text-sm muted">
                {!report.conversions.paused && report.conversions.jobs.every(settled)
                  ? t(report.conversions.jobs.some((j) => j.status === 'not-applicable') ? 'dhNothingToPauseNa' : 'dhNothingToPause')
                  : t('dhPauseHelp')}
              </span>
            </div>
          </section>

          <RecoverySection recovery={report.recovery} t={tt} />
          <AlertsSection alerts={report.alerts} t={tt} />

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
