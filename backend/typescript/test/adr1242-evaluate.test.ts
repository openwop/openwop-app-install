/**
 * ADR 1242 D1 / D5 (P0a) — `evaluateAlerts`, the one place a Data Health check
 * outcome becomes an alert condition.
 *
 *  - one case per D1 mapping row: `ok` never fires; `info` is quiet unless the
 *    catalog raises it; `attention` fires unless exempt; `unknown` is
 *    unobservable;
 *  - the D5 tier rules: evaluation never pages; small-team pages only for the
 *    D5 page set; `tenant-context/latched-off` pages on small-team and production;
 *  - the predicates (`held-for`, `grew`, `param-above`), dedupe, scope, overrides
 *    and the declared damping.
 *
 * Sabotages (recipe in `adr1242-alert-coverage.test.ts`): S2 reds
 * "tenant-context/latched-off pages…"; S3 reds "ok never fires".
 */
import { describe, expect, it } from 'vitest';
import {
  ALERT_CATALOG, alertDamping, evaluateAlerts, type AlertInputCheck, type AlertSignal, type CheckMatch,
} from '../src/features/data-health/alertCatalog.js';
import { CHECK_CODES, backupsCheck, restoreDrillCheck, type DataHealthCheck } from '../src/features/data-health/service.js';
import { RECOVERY_TIERS, resolveRecoveryTier } from '../src/host/recoveryTier.js';

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 3_600_000;

const signals = (r: ReturnType<typeof evaluateAlerts>): Array<[string, string]> => r.firing.map((f) => [f.signal, f.severity]);

describe('ADR 1242 D1 — the outcome mapping', () => {
  it('ok never fires', () => {
    // A code the catalog maps, reported `ok`: the status decides, never the code.
    const r = evaluateAlerts({ checks: [
      { id: 'conversions', code: 'failing', status: 'ok' },
      { id: 'tenant-context', code: 'latched-off', status: 'ok' },
      { id: 'database', code: 'postgres', status: 'ok' },
    ] }, 'production', NOW);
    expect(r.firing).toEqual([]);
    expect(r.pending).toEqual([]);
    expect(r.quietOnTier).toEqual([]);
    expect(r.exempt).toEqual([]);
    expect(r.unobservable).toEqual([]);
    expect(r.unmapped).toEqual([]);
  });

  it('info is quiet unless the catalog raises it', () => {
    const r = evaluateAlerts({ checks: [
      { id: 'run-retention', code: 'forever', status: 'info' },
      // mapped, but this code's `info` outcome (not growing) is not raised
      { id: 'analytics-export', code: 'engine-unavailable', status: 'info' },
      { id: 'collection-schemas', code: 'invalid', status: 'info' },
      // raised, with a reason in the catalog
      { id: 'orphans', code: 'found', status: 'info', params: { crossTenant: 0 } },
    ] }, 'small-team', NOW);
    expect(signals(r)).toEqual([['data.orphans.found', 'ticket']]);
  });

  it('attention fires unless exempt', () => {
    const r = evaluateAlerts({ checks: [
      { id: 'analytics-export', code: 'engine-unavailable', status: 'attention' },
      { id: 'database', code: 'sqlite', status: 'attention' },
      { id: 'object-storage', code: 'none', status: 'attention' },
    ] }, 'small-team', NOW);
    expect(signals(r)).toEqual([['data.analytics.behind', 'ticket']]);
    expect(r.exempt).toEqual([{ checkId: 'database', code: 'sqlite' }, { checkId: 'object-storage', code: 'none' }]);
  });

  it('unknown is counted as unobservable, even for a mapped code', () => {
    const r = evaluateAlerts({ checks: [
      { id: 'backups', code: 'unobservable', status: 'unknown' },
      { id: 'secret-keys', code: 'missing-key', status: 'unknown' },
    ] }, 'production', NOW);
    expect(r.firing).toEqual([]);
    expect(r.unobservable).toEqual([{ checkId: 'backups', code: 'unobservable' }, { checkId: 'secret-keys', code: 'missing-key' }]);
  });

  it('attention with neither a signal nor an exemption is reported unmapped, never given a severity', () => {
    const r = evaluateAlerts({ checks: [{ id: 'run-retention', code: 'forever', status: 'attention' }] }, 'production', NOW);
    expect(r.firing).toEqual([]);
    expect(r.unmapped).toEqual([{ checkId: 'run-retention', code: 'forever' }]);
  });

  it('accepts a typed report (a DataHealthCheck is an AlertInputCheck)', () => {
    // Typed: tsc refuses an id/code pair `CHECK_CODES` does not declare.
    const typed: DataHealthCheck[] = [{ id: 'conversions', label: 'Data conversions', status: 'attention', code: 'failing', params: { count: 1 }, detail: '' }];
    const input: readonly AlertInputCheck[] = typed;
    expect(signals(evaluateAlerts({ checks: input }, 'production', NOW))).toEqual([['data.conversions.failing', 'ticket']]);
  });
});

/** Every check-sourced (id, code) in the catalog, each outcome made to hold. */
function everything(): { checks: AlertInputCheck[]; previous: Record<string, Record<string, number>>; since: Record<string, number> } {
  const checks: AlertInputCheck[] = [];
  const codes: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = CHECK_CODES;
  for (const s of ALERT_CATALOG) {
    if (s.source.kind !== 'check') continue;
    for (const m of s.source.match) {
      const list: readonly string[] = m.codes;
      for (const code of list) {
        const st = codes[m.checkId]?.[code] ?? [];
        checks.push({ id: m.checkId, code, status: st.includes('attention') ? 'attention' : 'info', params: { crossTenant: 2, withDiff: 5, withLeftover: 5 } });
      }
    }
  }
  return {
    checks,
    previous: { 'delete-engine': { withDiff: 1 }, 'teardown-walk': { withLeftover: 1 } },
    since: { 'data.conversions.paused': NOW - 200 * HOUR },
  };
}

describe('ADR 1242 D5 — the tier rules', () => {
  const all = everything();
  const run = (tier: (typeof RECOVERY_TIERS)[number]) => evaluateAlerts({ checks: all.checks }, tier, NOW, { previous: all.previous, since: all.since });

  it('the fixture makes every check-sourced signal hold (anti-vacuity)', () => {
    const r = run('production');
    const held = new Set([...r.firing.map((f) => f.signal), ...r.quietOnTier.map((q) => q.signal)]);
    expect([...held].sort()).toEqual(ALERT_CATALOG.filter((s) => s.source.kind === 'check').map((s) => s.name).sort());
    expect(r.pending).toEqual([]);
    expect(r.unmapped).toEqual([]);
  });

  it('evaluation never pages, and its tickets are isolation and unreadable-secret findings only', () => {
    const r = run('evaluation');
    expect(r.firing.filter((f) => f.severity === 'page')).toEqual([]);
    expect(r.firing.map((f) => f.signal).sort()).toEqual([
      'data.orphans.cross-tenant', 'data.rls.violations', 'data.secrets.unreadable', 'data.tenant.context-latched',
    ]);
  });

  it('small-team pages only for the D5 page set', () => {
    expect(run('small-team').firing.filter((f) => f.severity === 'page').map((f) => f.signal).sort()).toEqual([
      'data.backups.stale', 'data.orphans.cross-tenant', 'data.rls.enforce-integrity', 'data.secrets.unreadable', 'data.tenant.context-latched',
    ]);
  });

  it('the catalog as a whole: evaluation never pages; small-team pages for lost data, isolation, secrets and availability', () => {
    const pagesOn = (tier: (typeof RECOVERY_TIERS)[number]) => ALERT_CATALOG.filter((s: AlertSignal) =>
      s.severity[tier] === 'page' || (s.source.kind === 'check' && s.source.match.some((m) => m.severity?.[tier] === 'page'))).map((s) => s.name).sort();
    expect(pagesOn('evaluation')).toEqual([]);
    expect(pagesOn('small-team')).toEqual([
      'data.backups.stale', 'data.orphans.cross-tenant', 'data.rls.enforce-integrity', 'data.secrets.unreadable', 'data.tenant.context-latched',
      'data.tenant.scope-refused', 'slo.http.availability',
    ]);
  });

  it('production also pages on enforcement integrity, posture, delete regressions and violations', () => {
    const pages = run('production').firing.filter((f) => f.severity === 'page').map((f) => f.signal).sort();
    expect(pages).toEqual([
      'data.backups.stale', 'data.delete.regressed', 'data.drill.failed', 'data.isolation.posture', 'data.orphans.cross-tenant', 'data.rls.enforce-integrity',
      'data.rls.violations', 'data.secrets.unreadable', 'data.tenant.context-latched',
    ]);
  });

  it('tenant-context/latched-off pages on small-team and production (and tickets on evaluation)', () => {
    const latched = { checks: [{ id: 'tenant-context', code: 'latched-off', status: 'attention' } satisfies AlertInputCheck] };
    expect(signals(evaluateAlerts(latched, 'small-team', NOW))).toEqual([['data.tenant.context-latched', 'page']]);
    expect(signals(evaluateAlerts(latched, 'production', NOW))).toEqual([['data.tenant.context-latched', 'page']]);
    expect(signals(evaluateAlerts(latched, 'evaluation', NOW))).toEqual([['data.tenant.context-latched', 'ticket']]);
  });

  it('a signal off on a tier is reported quiet, not dropped', () => {
    const r = evaluateAlerts({ checks: [{ id: 'teardown-progress', code: 'stalled', status: 'attention' }] }, 'evaluation', NOW);
    expect(r.firing).toEqual([]);
    expect(r.quietOnTier).toEqual([{ signal: 'data.teardown.unfinished', checkId: 'teardown-progress', code: 'stalled' }]);
  });
});

describe('ADR 1242 D1 / D5 — predicates, dedupe, scope', () => {
  const paused = { checks: [{ id: 'conversions', code: 'paused', status: 'attention' } satisfies AlertInputCheck] };

  it('held-for: pending until the pause has lasted 7 days, then fires; an override changes the hours', () => {
    expect(evaluateAlerts(paused, 'small-team', NOW).pending).toEqual([{ signal: 'data.conversions.paused', checkId: 'conversions', code: 'paused', waitingFor: 'held-for' }]);
    expect(evaluateAlerts(paused, 'small-team', NOW, { since: { 'data.conversions.paused': NOW - 100 * HOUR } }).firing).toEqual([]);
    const fired = evaluateAlerts(paused, 'small-team', NOW, { since: { 'data.conversions.paused': NOW - 169 * HOUR } });
    expect(fired.firing).toEqual([expect.objectContaining({ signal: 'data.conversions.paused', severity: 'ticket', observed: 169, threshold: 168 })]);
    const overridden = evaluateAlerts(paused, 'small-team', NOW, { since: { 'data.conversions.paused': NOW - 30 * HOUR }, overrides: new Map([['data.conversions.paused', 24]]) });
    expect(overridden.firing).toEqual([expect.objectContaining({ signal: 'data.conversions.paused', threshold: 24 })]);
  });

  it('grew: the first pass is a baseline; it fires only when the count grows', () => {
    const diff = { checks: [{ id: 'delete-engine', code: 'diff', status: 'info', params: { withDiff: 3 } } satisfies AlertInputCheck] };
    expect(evaluateAlerts(diff, 'small-team', NOW).pending).toEqual([{ signal: 'data.delete.diff', checkId: 'delete-engine', code: 'diff', waitingFor: 'baseline' }]);
    expect(evaluateAlerts(diff, 'small-team', NOW, { previous: { 'delete-engine': { withDiff: 3 } } }).firing).toEqual([]);
    expect(signals(evaluateAlerts(diff, 'small-team', NOW, { previous: { 'delete-engine': { withDiff: 2 } } }))).toEqual([['data.delete.diff', 'ticket']]);
  });

  it('one finding cannot hide another: orphans/found with cross-tenant rows raises both signals', () => {
    const r = evaluateAlerts({ checks: [{ id: 'orphans', code: 'found', status: 'info', params: { crossTenant: 2 } }] }, 'small-team', NOW);
    expect(signals(r).sort()).toEqual([['data.orphans.cross-tenant', 'page'], ['data.orphans.found', 'ticket']]);
    const clean = evaluateAlerts({ checks: [{ id: 'orphans', code: 'found', status: 'info', params: { crossTenant: 0 } }] }, 'small-team', NOW);
    expect(signals(clean)).toEqual([['data.orphans.found', 'ticket']]);
  });

  it('one signal, many checks: reported once, at the highest severity reached', () => {
    const r = evaluateAlerts({ checks: [
      { id: 'db-isolation-posture', code: 'superuser', status: 'attention' },
      { id: 'rls-shadow', code: 'not-observable', status: 'attention' },
      { id: 'rls-enforce', code: 'mixed', status: 'attention' },
      { id: 'rls-enforce', code: 'other-login-has-access', status: 'attention' },
    ] }, 'small-team', NOW);
    expect(signals(r).sort()).toEqual([['data.isolation.posture', 'ticket'], ['data.rls.enforce-integrity', 'page']]);
  });

  it('scope limits the result to one scope\'s signals', () => {
    const report = { checks: [
      { id: 'conversions', code: 'failing', status: 'attention' },
      { id: 'tenant-context', code: 'latched-off', status: 'attention' },
    ] satisfies AlertInputCheck[] };
    expect(signals(evaluateAlerts(report, 'production', NOW, {}, { scope: 'install' }))).toEqual([['data.conversions.failing', 'ticket']]);
    expect(signals(evaluateAlerts(report, 'production', NOW, {}, { scope: 'instance' }))).toEqual([['data.tenant.context-latched', 'page']]);
  });
});

describe('ADR 1242 D2 — the declared damping (applied from P1)', () => {
  const byName = (n: string): AlertSignal => {
    const s = ALERT_CATALOG.find((x) => x.name === n);
    if (!s) throw new Error(`no signal ${n}`);
    return s;
  };

  it('defaults: fireAfter 2, clearAfter 2, refireGapHours 6', () => {
    expect(alertDamping(byName('data.conversions.failing'))).toEqual({ fireAfter: 2, clearAfter: 2, refireGapHours: 6 });
  });

  it('zero-target signals fire on the first evaluation', () => {
    expect(alertDamping(byName('data.tenant.context-latched')).fireAfter).toBe(1);
    expect(alertDamping(byName('data.tenant.scope-refused')).fireAfter).toBe(1);
  });

  it('rls-shadow reconcile: failed at once, pending after 4 evaluations', () => {
    const s = byName('data.rls.reconcile');
    const matches: readonly CheckMatch[] = s.source.kind === 'check' ? s.source.match : [];
    const of = (code: string) => matches.find((m) => { const c: readonly string[] = m.codes; return c.includes(code); });
    expect(alertDamping(s, of('failed')).fireAfter).toBe(1);
    expect(alertDamping(s, of('pending')).fireAfter).toBe(4);
  });
});

describe('ADR 1242 D4 — no signal may hide another (P0b)', () => {
  // Built through the real checks, not a hand-written report, so a check that
  // folds the drill back into `backups` reds this.
  const smallTeam = resolveRecoveryTier({ OPENWOP_STORAGE_DSN: 'postgres://u:p@h/db' });
  const now = new Date(NOW);
  const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
  const obs = {
    backup: { kind: 'backup' as const, newestBackupAt: ago(30), source: 'gcp' as const, reportedAt: ago(1) },
    drill: { kind: 'drill' as const, at: ago(48), tier: 'small-team' as const, verdict: 'FAIL' as const, targetsMet: null, reportedAt: ago(48) },
  };

  it('a failed drill plus a backup 30 h old on small-team pages data.backups.stale and tickets data.drill.failed', () => {
    const checks = [backupsCheck(smallTeam, obs, now), restoreDrillCheck(smallTeam, obs, now)];
    expect(signals(evaluateAlerts({ checks }, 'small-team', NOW)).sort()).toEqual([
      ['data.backups.stale', 'page'], ['data.drill.failed', 'ticket'],
    ]);
  });

  it('a stopped report tickets data.backups.report-missing, not data.backups.stale', () => {
    const stopped = { backup: { ...obs.backup, newestBackupAt: ago(30), reportedAt: ago(26) }, drill: null };
    const checks = [backupsCheck(smallTeam, stopped, now), restoreDrillCheck(smallTeam, stopped, now)];
    expect(signals(evaluateAlerts({ checks }, 'small-team', NOW))).toEqual([['data.backups.report-missing', 'ticket']]);
  });
});
