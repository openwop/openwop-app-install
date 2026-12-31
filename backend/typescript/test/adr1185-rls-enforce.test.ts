/**
 * ADR 1185, correction 2026-12-03 — the enforce entry bar and the method
 * scopes, without a database: the readiness computation (every blocker, and
 * the one state with none), the census merge, the per-table targets, the
 * storage wrapper (what it binds, counts and refuses), and the Data Health
 * `rls-enforce` codes. Row-level security itself is exercised only on real
 * Postgres (`adr1185-enforce-postgres-live`, `adr1185-enforce-replay-postgres-live`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  boundStatementScope, buildBlockers, cachedFor, mergeCensus, methodsOnTable, noteDenial, parsePersistedCensus, readinessKnobs, resetRlsEnforceForTests,
  nextRlsEnforceState, parseRlsEnforceState, RLS_CENSUS_GAP_MS, RLS_CENSUS_URGENT_FLUSH_MS, rlsCensusSnapshot, rlsEnforceReadiness, rlsRuntimeTables, scopeStorageMethods,
  setRlsCensusUrgentFlush, setRlsRuntimeTables, TenantScopeMismatchError, TenantScopeMissingError, type PersistedCensus, type ReadinessFacts,
} from '../src/storage/rlsEnforce.js';
import {
  createEnforcePolicySql, effectivePgRlsMode, ENFORCE_POLICY, ENFORCE_PREDICATE, enforcedTablesInCatalog, readEnforcedCatalog, reconcileRlsShadow,
  resetRlsShadowStateForTests, rlsRollbackAllowed, targetEnforceTables, type ReconcilePool,
} from '../src/storage/postgres/rlsShadowPolicies.js';
import type { DbIsolationPosture } from '../src/storage/isolationPosture.js';
import { runUnderContract, runUnderWorkerContract, withHostScope, withTenantScope } from '../src/storage/eventEraAdapter.js';
import { dbTenantContextEnabled, resolveTxScope } from '../src/storage/tenantTxContext.js';
import { rlsEnforceCheck } from '../src/features/data-health/service.js';
import { RLS_REPLAY_UNCOVERED_METHODS, STORAGE_METHOD_SCOPE } from '../src/storage/storageScopeMap.js';
import type { Storage } from '../src/storage/storage.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const FACTS = { tenantContextOn: true, loginBypassesRls: false };
const KNOBS = { minHours: 4, minCoveragePct: 25 };

/** A census in which `table` passes every install-side test. */
function cleanCensus(table: string, over: Partial<PersistedCensus['tables'][string]> = {}): PersistedCensus {
  const observed = Object.fromEntries(methodsOnTable(table).map((m) => [m, hoursAgo(1)]));
  return { v: 1, tables: { [table]: { rehearseSince: hoursAgo(10), lastFlushAt: hoursAgo(0.05), observed, denials: {}, ...over } } };
}
/** The install-side blockers only: the build's own lists are tested apart. */
const installBlockers = (table: string, c: PersistedCensus, facts: ReadinessFacts = FACTS): string[] =>
  rlsEnforceReadiness(table, c, NOW, facts, KNOBS).blockers.filter((b) => b !== 'replay-uncovered' && b !== 'unclassified-methods');

beforeEach(() => { resetRlsEnforceForTests(); });
afterEach(() => { resetRlsEnforceForTests(); });

describe('readiness — the install side', () => {
  it('a clean, fresh, long-enough census with traffic has no install blocker', () => {
    expect(installBlockers('runs', cleanCensus('runs'))).toEqual([]);
    const r = rlsEnforceReadiness('runs', cleanCensus('runs'), NOW, FACTS, KNOBS);
    expect(r.cleanHours).toBe(10);
    expect(r.observedMethods).toBe(r.methods);
    expect(r.methods).toBeGreaterThan(10);
  });

  it('never rehearsed is census-missing', () => {
    expect(installBlockers('runs', { v: 1, tables: {} })).toEqual(['census-missing']);
  });

  it('a window shorter than the minimum is census-short', () => {
    expect(installBlockers('runs', cleanCensus('runs', { rehearseSince: hoursAgo(3.9) }))).toEqual(['census-short']);
    expect(installBlockers('runs', cleanCensus('runs', { rehearseSince: hoursAgo(4.1) }))).toEqual([]);
  });

  it('a would-be refusal restarts the clean window from its own time', () => {
    const recent = cleanCensus('runs', { denials: { 'scope-missing:getRun': { lastAt: hoursAgo(1), count: 3 } } });
    const r = rlsEnforceReadiness('runs', recent, NOW, FACTS, KNOBS);
    expect(r.blockers).toContain('census-short');
    expect(r.cleanHours).toBe(1);
    expect(r.lastDenials).toEqual([{ key: 'scope-missing:getRun', lastAt: hoursAgo(1), count: 3 }]);
    // Fixed, then clean for longer than the minimum: ready again.
    expect(installBlockers('runs', cleanCensus('runs', { denials: { 'scope-missing:getRun': { lastAt: hoursAgo(5), count: 3 } } }))).toEqual([]);
    // A refusal from before this window began does not count against it.
    expect(installBlockers('runs', cleanCensus('runs', { denials: { 'mismatch:listRuns': { lastAt: hoursAgo(30), count: 1 } } }))).toEqual([]);
  });

  it('a census that stopped reporting more than an hour ago is stale: the window must be current (review HIGH-4)', () => {
    expect(installBlockers('runs', cleanCensus('runs', { lastFlushAt: hoursAgo(1.1) }))).toEqual(['census-stale']);
    expect(installBlockers('runs', cleanCensus('runs', { lastFlushAt: hoursAgo(0.9) }))).toEqual([]);
    expect(RLS_CENSUS_GAP_MS).toBe(3_600_000);
  });

  it('a rollback blocks the gate until a whole fresh window has passed after it (review HIGH-4)', () => {
    const c = cleanCensus('runs');
    // Rolled back an hour ago: the 10 h window before it no longer counts.
    const r = rlsEnforceReadiness('runs', c, NOW, { ...FACTS, escapedAt: hoursAgo(1) }, KNOBS);
    expect(r.blockers).toEqual(expect.arrayContaining(['census-escaped', 'census-short']));
    expect(r.cleanHours).toBe(1);
    // Five hours after the rollback, clean and seen since: ready again.
    const after = cleanCensus('runs', { observed: Object.fromEntries(methodsOnTable('runs').map((m) => [m, hoursAgo(0.5)])) });
    expect(installBlockers('runs', after, { ...FACTS, escapedAt: hoursAgo(5) })).toEqual([]);
    // Observations from before the rollback are not traffic for the new window.
    expect(installBlockers('runs', c, { ...FACTS, escapedAt: hoursAgo(0.5) })).toEqual(expect.arrayContaining(['census-escaped', 'census-no-traffic']));
  });

  it('an ambient marker and another login with access each block (conditions b and c)', () => {
    expect(installBlockers('runs', cleanCensus('runs'), { ...FACTS, ambientMarker: true })).toEqual(['marker-ambient']);
    expect(installBlockers('runs', cleanCensus('runs'), { ...FACTS, otherLogins: ['reporting'] })).toEqual(['other-login-has-access']);
    expect(installBlockers('runs', cleanCensus('runs'), { ...FACTS, ambientMarker: false, otherLogins: [] })).toEqual([]);
  });

  it('a zero with no traffic is not evidence, and thin traffic is not enough', () => {
    expect(installBlockers('runs', cleanCensus('runs', { observed: {} }))).toEqual(['census-no-traffic']);
    const few = Object.fromEntries(methodsOnTable('runs').slice(0, 2).map((m) => [m, hoursAgo(1)]));
    expect(installBlockers('runs', cleanCensus('runs', { observed: few }))).toEqual(['census-coverage']);
    // A method seen before this window began, or one the map does not classify, is not counted.
    expect(installBlockers('runs', cleanCensus('runs', { observed: { getRun: hoursAgo(20), notAMethod: hoursAgo(1) } }))).toEqual(['census-no-traffic']);
  });

  it('a login that bypasses row-level security, and a setting that is off, each block', () => {
    expect(installBlockers('runs', cleanCensus('runs'), { tenantContextOn: true, loginBypassesRls: true })).toEqual(['login-bypasses-rls']);
    expect(installBlockers('runs', cleanCensus('runs'), { tenantContextOn: false, loginBypassesRls: false })).toEqual(['tenant-context-off']);
  });

  it('a table outside group 1 is never eligible, whatever its census says', () => {
    for (const t of ['events', 'host_ext_kv', 'byok_secrets', 'notifications', 'no_such_table']) {
      expect(rlsEnforceReadiness(t, cleanCensus(t), NOW, FACTS, KNOBS).blockers, t).toContain('not-eligible');
    }
  });

  it('a database-shadow finding can be acknowledged up to a past time; a missing scope or a mismatch never can', () => {
    const db = cleanCensus('runs', { denials: { 'db-cross-tenant:stmt:getRun': { lastAt: hoursAgo(1), count: 2 } } });
    const blockersWith = (c: PersistedCensus, ackHoursAgo: number): string[] =>
      rlsEnforceReadiness('runs', c, NOW, FACTS, { ...KNOBS, ackDbBefore: NOW.getTime() - ackHoursAgo * 3_600_000 }).blockers.filter((b) => b.startsWith('census'));
    expect(installBlockers('runs', db)).toEqual(['census-short']);
    expect(blockersWith(db, 0.5)).toEqual([]);
    // Acknowledged BEFORE the finding happened: it still counts.
    expect(blockersWith(db, 2)).toEqual(['census-short']);
    for (const key of ['scope-missing:getRun', 'mismatch:listRuns', 'after-response:updateRun', 'unbindable-tenant-id:getRun']) {
      expect(blockersWith(cleanCensus('runs', { denials: { [key]: { lastAt: hoursAgo(1), count: 1 } } }), 0.5), key).toEqual(['census-short']);
    }
    // A time in the future acknowledges nothing.
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_ACK_BEFORE: '2999-01-01T00:00:00Z' }).ackDbBefore).toBeUndefined();
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_ACK_BEFORE: '2026-01-01T00:00:00Z' }).ackDbBefore).toBe(Date.parse('2026-01-01T00:00:00Z'));
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_ACK_BEFORE: 'yesterday' }).ackDbBefore).toBeUndefined();
  });

  it('the knobs have floors', () => {
    expect(readinessKnobs({})).toEqual({ minHours: 4, minCoveragePct: 25 });
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_MIN_HOURS: '0.1', OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT: '150' })).toEqual({ minHours: 4, minCoveragePct: 25 });
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_MIN_HOURS: '1', OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT: '60' })).toEqual({ minHours: 1, minCoveragePct: 60 });
    // Grade fix 9: the coverage bar has a floor. 0 % (or 5 %) would pass a table
    // on one method seen out of dozens.
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT: '0' }).minCoveragePct).toBe(10);
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT: '5' }).minCoveragePct).toBe(10);
    expect(readinessKnobs({ OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT: '10' }).minCoveragePct).toBe(10);
  });
});

describe('readiness — the build side', () => {
  it('a table with an unreplayed method is blocked on every install', () => {
    for (const t of ['runs', 'chat_sessions', 'workspace_files', 'dispatch_outbox', 'idempotent_response']) {
      const uncovered = buildBlockers(t).replayUncovered;
      const blockers = rlsEnforceReadiness(t, cleanCensus(t), NOW, FACTS, KNOBS).blockers;
      expect(blockers.includes('replay-uncovered'), t).toBe(uncovered.length > 0);
      expect(uncovered.every((m) => RLS_REPLAY_UNCOVERED_METHODS.includes(m) && methodsOnTable(t).includes(m)), t).toBe(true);
      expect(buildBlockers(t).unclassified, t).toEqual([]);
    }
  });
});

describe('the census merge', () => {
  it('is idempotent and keeps the later time and the larger count', () => {
    setRlsRuntimeTables({ bind: ['runs'], enforced: [] });
    noteDenial('scope-missing', 'getRun', ['runs']);
    noteDenial('scope-missing', 'getRun', ['runs']);
    // Relative to the real clock: the local record is stamped with it.
    const at = new Date();
    const ago = (h: number): string => new Date(at.getTime() - h * 3_600_000).toISOString();
    const stored: PersistedCensus = { v: 1, tables: { runs: { rehearseSince: ago(6), lastFlushAt: ago(0.02), observed: { listRuns: ago(2) }, denials: { 'scope-missing:getRun': { lastAt: ago(5), count: 9 } } } } };
    const once = mergeCensus(stored, ['runs'], at);
    const twice = mergeCensus(once, ['runs'], at);
    expect(twice).toEqual(once);
    expect(once.tables.runs?.rehearseSince).toBe(ago(6));
    expect(once.tables.runs?.lastFlushAt).toBe(at.toISOString());
    expect(once.tables.runs?.observed.listRuns).toBe(ago(2));
    expect(once.tables.runs?.denials['scope-missing:getRun']?.count).toBe(9);
    expect(Date.parse(once.tables.runs?.denials['scope-missing:getRun']?.lastAt ?? '')).toBeGreaterThan(Date.parse(ago(1)));
  });

  it('a gap in reporting starts a new window and drops what the old one saw', () => {
    setRlsRuntimeTables({ bind: ['runs'], enforced: [] });
    const at = new Date();
    const longAgo = new Date(at.getTime() - 100 * 86_400_000).toISOString();
    const stale: PersistedCensus = { v: 1, tables: { runs: { rehearseSince: longAgo, lastFlushAt: new Date(at.getTime() - RLS_CENSUS_GAP_MS - 1000).toISOString(), observed: { getRun: longAgo }, denials: {} } } };
    const merged = mergeCensus(stale, ['runs'], at);
    expect(Date.parse(merged.tables.runs?.rehearseSince ?? '')).toBeGreaterThan(at.getTime() - 3_600_000);
    expect(merged.tables.runs?.observed).toEqual({});
    // One second inside the gap: the window continues.
    const fresh: PersistedCensus = { v: 1, tables: { runs: { ...stale.tables.runs!, lastFlushAt: new Date(at.getTime() - RLS_CENSUS_GAP_MS + 1000).toISOString() } } };
    expect(mergeCensus(fresh, ['runs'], at).tables.runs?.rehearseSince).toBe(longAgo);
  });

  it('RLS-5: after a reporting gap the window restarts NOW, not at a process start days ago', () => {
    // The process started rehearsing ten days ago, and stopped reporting at some point.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(NOW.getTime() - 10 * 86_400_000));
      resetRlsEnforceForTests();
    } finally {
      vi.useRealTimers();
    }
    setRlsRuntimeTables({ bind: ['runs'], enforced: [] });
    const stale: PersistedCensus = { v: 1, tables: { runs: { rehearseSince: hoursAgo(240), lastFlushAt: hoursAgo(3), observed: { getRun: hoursAgo(4) }, denials: {} } } };
    const merged = mergeCensus(stale, ['runs'], NOW);
    expect(merged.tables.runs?.rehearseSince).toBe(NOW.toISOString());
    expect(merged.tables.runs?.observed).toEqual({});
    // A first record (nothing stored) still starts when this process began rehearsing.
    expect(mergeCensus({ v: 1, tables: {} }, ['runs'], NOW).tables.runs?.rehearseSince).toBe(new Date(NOW.getTime() - 10 * 86_400_000).toISOString());
  });

  it('the database shadow joins it, and a table not rehearsed here is left alone', () => {
    const at = new Date();
    const stored: PersistedCensus = { v: 1, tables: { chat_sessions: { rehearseSince: hoursAgo(9), lastFlushAt: hoursAgo(8), observed: {}, denials: {} } } };
    const merged = mergeCensus(stored, ['runs'], at, { tables: [{ table: 'runs', crossTenant: 2, nullRow: 0, lastAt: at.toISOString(), sites: [{ site: 'stmt:getRun', count: 2 }] }] });
    expect(merged.tables.chat_sessions).toEqual(stored.tables.chat_sessions);
    expect(merged.tables.runs?.denials).toEqual({ 'db-cross-tenant:stmt:getRun': { lastAt: at.toISOString(), count: 2 } });
  });

  it('a new kind of would-be refusal is flushed within ten seconds, once (review MEDIUM-5)', () => {
    vi.useFakeTimers();
    try {
      const flush = vi.fn();
      setRlsCensusUrgentFlush(flush);
      noteDenial('scope-missing', 'getRun', ['runs']);
      noteDenial('scope-missing', 'getRun', ['runs']);
      noteDenial('mismatch', 'listRuns', ['runs']);
      vi.advanceTimersByTime(RLS_CENSUS_URGENT_FLUSH_MS - 1);
      expect(flush).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(flush).toHaveBeenCalledTimes(1);
      // A key already seen schedules nothing.
      noteDenial('scope-missing', 'getRun', ['runs']);
      vi.advanceTimersByTime(RLS_CENSUS_URGENT_FLUSH_MS * 2);
      expect(flush).toHaveBeenCalledTimes(1);
    } finally {
      setRlsCensusUrgentFlush(null);
      vi.useRealTimers();
    }
  });

  it('the enforcement record: every change bumps the generation, a rollback records when', () => {
    const t0 = new Date('2026-12-03T10:00:00.000Z');
    const a = nextRlsEnforceState(parseRlsEnforceState(null), { table: 'runs', to: 'enforce', desired: 'enforce', now: t0 });
    expect(a).toMatchObject({ generation: 1, enforced: ['runs'], escapedAt: {} });
    const b = nextRlsEnforceState(a, { table: 'runs', to: 'not-enforced', desired: 'off', now: t0 });
    expect(b).toMatchObject({ generation: 2, enforced: [], escapedAt: { runs: t0.toISOString() }, desired: 'off' });
    expect(parseRlsEnforceState(JSON.stringify(b))).toEqual(b);
    expect(parseRlsEnforceState('garbage')).toMatchObject({ generation: 0, enforced: [], escapedAt: {} });
  });

  it('an unreadable stored value is an empty census, never a pass', () => {
    for (const raw of [null, '', 'not json', '[]', '{"v":2,"tables":{}}', '{"v":1,"tables":{"runs":{"rehearseSince":1}}}']) {
      expect(parsePersistedCensus(raw)).toEqual({ v: 1, tables: {} });
    }
    expect(installBlockers('runs', parsePersistedCensus('garbage'))).toEqual(['census-missing']);
  });
});

describe('modes, targets and the policy text', () => {
  it('the escape lever turns enforce into rehearse and nothing else', () => {
    expect(effectivePgRlsMode({ OPENWOP_PG_RLS: 'enforce' })).toBe('enforce');
    expect(effectivePgRlsMode({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ESCAPE: '1' })).toBe('rehearse');
    expect(effectivePgRlsMode({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_ESCAPE: '1' })).toBe('shadow');
    expect(effectivePgRlsMode({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ESCAPE: '0' })).toBe('enforce');
  });

  it('enforce covers the targeted tables, or the named stage', () => {
    expect(targetEnforceTables({ OPENWOP_PG_RLS: 'rehearse' })).toEqual([]);
    expect(targetEnforceTables({ OPENWOP_PG_RLS: 'enforce' })).toEqual(['chat_sessions', 'dispatch_outbox', 'idempotent_response', 'runs', 'workspace_files']);
    expect(targetEnforceTables({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs, events' })).toEqual(['runs']);
    expect(targetEnforceTables({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: '' })).toEqual([]);
    expect(targetEnforceTables({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_TABLES: 'runs', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs,chat_sessions' })).toEqual(['runs']);
    expect(targetEnforceTables({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ESCAPE: '1' })).toEqual([]);
  });

  it('only OPENWOP_PG_RLS_ESCAPE is the rollback lever (review HIGH-1)', () => {
    expect(rlsRollbackAllowed({})).toBe(false);
    expect(rlsRollbackAllowed({ OPENWOP_PG_RLS: 'off' })).toBe(false);
    expect(rlsRollbackAllowed({ OPENWOP_PG_RLS_ESCAPE: '1' })).toBe(true);
    expect(rlsRollbackAllowed({ OPENWOP_PG_RLS_ESCAPE: 'true' })).toBe(true);
  });

  it('the enforcing predicate checks the tenant FIRST, the marker only with no tenant (condition a)', () => {
    const tenantAt = ENFORCE_PREDICATE.indexOf(`NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL`);
    const markerAt = ENFORCE_PREDICATE.indexOf(`current_setting('app.tenant_bypass', true) = 'on'`);
    expect(tenantAt).toBeGreaterThanOrEqual(0);
    expect(markerAt).toBeGreaterThan(tenantAt);
  });

  it('the enforcing policy admits the tenant or the host marker, and refuses an unmapped table', () => {
    const [create] = createEnforcePolicySql('runs');
    expect(create).toContain(`CREATE POLICY ${ENFORCE_POLICY} ON runs AS PERMISSIVE FOR ALL TO PUBLIC`);
    expect(create).toContain(`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')`);
    expect(create).toContain(`current_setting('app.tenant_bypass', true) = 'on'`);
    expect(create).toContain('WITH CHECK');
    expect(() => createEnforcePolicySql('runs; DROP TABLE runs')).toThrow('not a mapped table');
  });
});

/** A Storage stand-in: each method records the scope a transaction inside it would resolve to. */
function fakeStorage(): { storage: Storage; seen: Array<{ method: string; scope: ReturnType<typeof resolveTxScope>; bound: string | undefined }> } {
  const seen: Array<{ method: string; scope: ReturnType<typeof resolveTxScope>; bound: string | undefined }> = [];
  const record = (method: string) => async (): Promise<null> => {
    seen.push({ method, scope: resolveTxScope({}, { countMismatch: false }), bound: boundStatementScope()?.method });
    return null;
  };
  const impl: Record<string, unknown> = {};
  for (const m of ['getRun', 'listRuns', 'claimDispatchOutbox', 'deleteAllTenantData', 'getChatSession', 'listNotifications', 'getAppMeta', 'appendAudit']) impl[m] = record(m);
  const storage: Storage = Object.assign(Object.create(null), impl);
  return { storage: scopeStorageMethods(storage), seen };
}

describe('the storage wrapper', () => {
  it('with nothing bound it calls straight through and declares nothing', async () => {
    const { storage, seen } = fakeStorage();
    await storage.getRun('r1');
    expect(seen).toEqual([{ method: 'getRun', scope: {}, bound: undefined }]);
    expect(rlsCensusSnapshot().observed).toEqual({});
  });

  it('binds the ambient tenant, the tenant argument and the host reason', async () => {
    const { storage, seen } = fakeStorage();
    setRlsRuntimeTables({ bind: ['runs', 'dispatch_outbox', 'chat_sessions'], enforced: [] });
    await runUnderContract(2, async () => {
      await storage.getRun('r1');
      await storage.listRuns({ tenantId: 'org:a' });
      await storage.claimDispatchOutbox('w', 1, 1, 1);
    }, () => 'org:a');
    await storage.deleteAllTenantData('org:gone');
    expect(seen.map((s) => [s.method, s.scope, s.bound])).toEqual([
      ['getRun', { tenantId: 'org:a' }, 'getRun'],
      ['listRuns', { tenantId: 'org:a' }, 'listRuns'],
      // A host method never takes the calling request's tenant.
      ['claimDispatchOutbox', { hostJob: 'dispatch-outbox-drain' }, 'claimDispatchOutbox'],
      ['deleteAllTenantData', { tenantId: 'org:gone', hostJob: 'tenant-teardown' }, 'deleteAllTenantData'],
    ]);
    expect(rlsCensusSnapshot().observed.runs).toEqual(['deleteAllTenantData', 'getRun', 'listRuns']);
    expect(rlsCensusSnapshot().denials.runs ?? []).toEqual([]);
  });

  it('an audit row that names no tenant is written as the host job audit-host-row, never as the request (ADR 1185 D3)', async () => {
    const { storage, seen } = fakeStorage();
    setRlsRuntimeTables({ bind: ['audit_log'], enforced: [] });
    await runUnderContract(2, async () => {
      await storage.appendAudit({ timestamp: 't', action: 'host.thing' });
      await storage.appendAudit({ timestamp: 't', action: 'org.thing', tenantId: 'org:a' });
      await storage.appendAudit({ timestamp: 't', action: 'org.thing', payload: { tenantId: 'org:a' } });
    }, () => 'org:a');
    expect(seen.map((s) => [s.method, s.scope])).toEqual([
      ['appendAudit', { hostJob: 'audit-host-row' }],
      ['appendAudit', { tenantId: 'org:a' }],
      ['appendAudit', { tenantId: 'org:a' }],
    ]);
  });

  it('a call admitted with a tenant keeps it when the response ends while it waits for a connection', async () => {
    const seen: Array<ReturnType<typeof resolveTxScope>> = [];
    let ended = false;
    const impl: Storage = Object.assign(Object.create(null), {
      // Like the Postgres adapter: wait for a connection, then resolve the scope for BEGIN.
      getRun: async (): Promise<null> => {
        await Promise.resolve();
        ended = true;
        seen.push(resolveTxScope());
        return null;
      },
    });
    const storage = scopeStorageMethods(impl);
    setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
    await runUnderContract(2, async () => {
      await storage.getRun('r1');
      // The NEXT call starts after the response: refused loudly, never "no rows".
      await expect(storage.getRun('r1')).rejects.toBeInstanceOf(TenantScopeMissingError);
    }, { tenantOf: () => 'org:a', ended: () => ended });
    expect(seen).toEqual([{ tenantId: 'org:a' }]);
  });

  it('a method on tables that are not bound, or one the map does not name, is left alone', async () => {
    const { storage, seen } = fakeStorage();
    setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
    await storage.getChatSession('org:a', 's1');
    await storage.getAppMeta('k');
    expect(seen.map((s) => s.bound)).toEqual([undefined, undefined]);
  });

  it('rehearsal COUNTS a call with no scope and runs it; enforcement REFUSES it before it runs', async () => {
    const { storage, seen } = fakeStorage();
    setRlsRuntimeTables({ bind: ['runs'], enforced: [] });
    await storage.getRun('r1');
    expect(seen).toHaveLength(1);
    expect(rlsCensusSnapshot().denials.runs).toEqual([{ key: 'scope-missing:getRun', count: 1 }]);
    expect(rlsCensusSnapshot().observed.runs ?? []).toEqual([]);

    setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
    const err = await storage.getRun('r1').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TenantScopeMissingError);
    expect(err instanceof TenantScopeMissingError ? [err.code, err.method, err.reason, [...err.tables]] : null).toEqual(['tenant_scope_missing', 'getRun', 'none', ['runs']]);
    expect(seen).toHaveLength(1);
    expect(rlsCensusSnapshot().denials.runs).toEqual([{ key: 'scope-missing:getRun', count: 2 }]);
  });

  it('a tenant argument that is not the request tenant is a mismatch; a host scope may name any tenant', async () => {
    const { storage, seen } = fakeStorage();
    setRlsRuntimeTables({ bind: ['runs'], enforced: [] });
    await runUnderContract(2, () => storage.listRuns({ tenantId: 'org:b' }), () => 'org:a');
    expect(rlsCensusSnapshot().denials.runs).toEqual([{ key: 'mismatch:listRuns', count: 1 }]);
    expect(seen).toHaveLength(1);

    setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
    const err = await runUnderContract(2, () => storage.listRuns({ tenantId: 'org:b' }), () => 'org:a').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TenantScopeMismatchError);
    expect(String(err)).not.toContain('org:');
    expect(seen).toHaveLength(1);
    // The same call from a worker, from a named host scope inside the request, and rescoped to the owner.
    await runUnderWorkerContract(() => storage.listRuns({ tenantId: 'org:b' }), { job: 'some-daemon' });
    await runUnderContract(2, () => withHostScope('superadmin:runs', () => storage.listRuns({ tenantId: 'org:b' })), () => 'org:a');
    await runUnderContract(2, () => withTenantScope('org:b', () => storage.listRuns({ tenantId: 'org:b' })), () => 'org:a');
    expect(seen.slice(1).map((s) => s.scope)).toEqual([
      { tenantId: 'org:b', hostJob: 'some-daemon' },
      { tenantId: 'org:b', hostJob: 'superadmin:runs' },
      { tenantId: 'org:b' },
    ]);
  });

  it('a worker job is never refused: every classified method resolves to a host scope under it', async () => {
    // The structural half of "every daemon and scheduled job": each one enters
    // `runUnderWorkerContract(fn, { job })` (pinned by adr1189-worker-job-names),
    // and under a job no classified method can be scope-missing or a mismatch.
    const impl: Record<string, unknown> = {};
    const ran: string[] = [];
    for (const m of Object.keys(STORAGE_METHOD_SCOPE)) impl[m] = async (): Promise<null> => { ran.push(m); return null; };
    const base: Storage = Object.assign(Object.create(null), impl);
    const wrapped = scopeStorageMethods(base);
    // Bind every table a classified method names, not only rollout group 1. The
    // wrapper calls straight through when none of a method's tables is bound, so a
    // group-1-only set made this probe unable to refuse a tenant-arg method on a
    // later group's table (ADR 1219 P4's `mediaBytes*` on `media_bytes`, which
    // reddened main on 2026-12-25). Binding what each method declares tests the
    // refusal it will have once its table is bound.
    const group1 = ['runs', 'dispatch_outbox', 'idempotent_response', 'workspace_files', 'chat_sessions'];
    const declaredTables = Object.values(STORAGE_METHOD_SCOPE).flatMap((e) => (e.tables === 'every-tenant-table' ? [] : [...e.tables]));
    const all = [...new Set([...group1, ...declaredTables])];
    setRlsRuntimeTables({ bind: all, enforced: all });
    const args = [{ tenantId: 'org:any' }, 'x', 'y'];
    for (const m of Object.keys(STORAGE_METHOD_SCOPE)) {
      const fn: unknown = Reflect.get(wrapped, m);
      if (typeof fn !== 'function') throw new Error(`${m} is not wrapped`);
      await runUnderWorkerContract(() => Promise.resolve(Reflect.apply(fn, wrapped, args)), { job: 'any-daemon' });
    }
    expect(ran.sort()).toEqual(Object.keys(STORAGE_METHOD_SCOPE).sort());
    expect(Object.values(rlsCensusSnapshot().denials).flat()).toEqual([]);
    // And with no scope at all, every non-host method IS refused (the probe can fail).
    ran.length = 0;
    let refused = 0;
    for (const [m, e] of Object.entries(STORAGE_METHOD_SCOPE)) {
      const fn: unknown = Reflect.get(wrapped, m);
      if (typeof fn !== 'function') throw new Error(`${m} is not wrapped`);
      const out = await Promise.resolve(Reflect.apply(fn, wrapped, [])).then(() => 'ran', () => 'refused');
      // A tenant argument with a host reason for "no tenant" (ADR 1185 D3, appendAudit) runs as that host job here.
      const hostWhenNone = e.scope.kind === 'tenant-arg' && e.scope.hostWhenNone !== undefined;
      if (e.scope.kind === 'host' || hostWhenNone) expect(out, m).toBe('ran'); else { expect(out, m).toBe('refused'); refused += 1; }
    }
    expect(refused).toBeGreaterThan(30);
  });

  it('while a table is bound, only a refusal by the database turns the tenant setting off', () => {
    const env = { OPENWOP_DB_TENANT_CONTEXT: 'off' };
    expect(dbTenantContextEnabled(env)).toBe(false);
    setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
    expect(dbTenantContextEnabled(env)).toBe(true);
    setRlsRuntimeTables({ bind: [], enforced: [] });
    expect(dbTenantContextEnabled(env)).toBe(false);
  });
});

describe('Data Health — rls-enforce', () => {
  const check = (env: NodeJS.ProcessEnv, census: PersistedCensus | null, reconcile: Parameters<typeof rlsEnforceCheck>[1]['reconcile'] = null) =>
    rlsEnforceCheck('postgres', { env, census, now: NOW, reconcile });

  it('SQLite and a database without row-level security are not-applicable', () => {
    expect(rlsEnforceCheck('sqlite', { census: null, now: NOW }).code).toBe('not-applicable');
    expect(check({ OPENWOP_PG_RLS: 'rehearse' }, { v: 1, tables: {} }, { mode: 'rehearse', applicable: false, tables: [], ddl: 0, ignoredTables: [] }).code).toBe('not-applicable');
  });

  it('a census that could not be read is unknown, not ready', () => {
    const c = check({ OPENWOP_PG_RLS: 'rehearse' }, null);
    expect([c.code, c.status]).toEqual(['unreadable', 'unknown']);
  });

  it('off and shadow say how to start; rehearse reports every table with its blockers', () => {
    expect(check({}, { v: 1, tables: {} }).code).toBe('off');
    expect(check({ OPENWOP_PG_RLS: 'shadow' }, { v: 1, tables: {} }).action).toContain('OPENWOP_PG_RLS=rehearse');
    const c = check({ OPENWOP_PG_RLS: 'rehearse', OPENWOP_PG_RLS_TABLES: 'runs,chat_sessions' }, cleanCensus('runs', { rehearseSince: hoursAgo(1) }));
    expect(c.code).toBe('rehearsing');
    expect(String(c.params?.tables)).toContain('chat_sessions=blocked:');
    expect(String(c.params?.tables)).toContain('census-missing');
    expect(String(c.params?.tables)).toContain('runs=blocked:');
    expect(String(c.params?.tables)).toContain('census-short');
    expect(c.params?.total).toBe(2);
  });

  it('enforce with a blocked table is attention; with every table enforced it is ok', () => {
    const blocked = check({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_TABLES: 'runs' }, { v: 1, tables: {} });
    expect([blocked.code, blocked.status]).toEqual(['blocked', 'attention']);
    const enforcing = check({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_TABLES: 'runs' }, { v: 1, tables: {} },
      { mode: 'enforce', applicable: true, ddl: 0, ignoredTables: [], tables: [{ table: 'runs', state: 'enforce', at: NOW.toISOString(), enforcedInDb: true }] });
    expect([enforcing.code, enforcing.status, enforcing.params?.tables]).toEqual(['enforcing', 'ok', 'runs=enforced']);
  });
});

describe('cachedFor (grade fix 7: one ambient-marker probe per minute for Data Health)', () => {
  it('reuses a success for the TTL, retries a failure, and shares one call in flight', async () => {
    let t = 0;
    let calls = 0;
    let fail = false;
    const probe = cachedFor(60_000, async () => { calls += 1; if (fail) throw new Error('down'); return `v${calls}`; }, () => t);
    expect(await probe()).toBe('v1');
    t = 59_999;
    expect(await probe()).toBe('v1');
    expect(calls).toBe(1);
    t = 60_000;
    expect(await probe()).toBe('v2');
    // A failure is not cached: the next read tries again.
    t = 200_000; fail = true;
    await expect(probe()).rejects.toThrow('down');
    fail = false;
    expect(await probe()).toBe('v4');
    t = 300_000;
    const [a, b] = await Promise.all([probe(), probe()]);
    expect([a, b, calls]).toEqual(['v5', 'v5', 5]);
  });
});

/** A pool whose catalog read fails with `code` (and every other query succeeds empty). */
type Rows = { rows: Array<Record<string, unknown>> };
function failingCatalogPool(code: string | undefined, message = 'boom'): ReconcilePool & { query(sql: string, params?: unknown[]): Promise<Rows> } {
  const fail = (): never => { throw Object.assign(new Error(message), code === undefined ? {} : { code }); };
  const client = { query: async (sql: string): Promise<Rows> => (/pg_policy|pg_class/.test(sql) ? fail() : { rows: [] }), release: (): void => undefined };
  return { connect: async () => client, query: client.query };
}

describe('a catalog that cannot be read never turns refusal off (review HIGH-3)', () => {
  beforeEach(() => { resetRlsShadowStateForTests(); });
  afterEach(() => { resetRlsShadowStateForTests(); });

  it('a failed reconcile read only ADDS to what is bound and refused', async () => {
    setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
    const r = await reconcileRlsShadow(failingCatalogPool('08006'), {});
    expect(r.catalogUnreadable).toBe(true);
    expect(rlsRuntimeTables()).toEqual({ bind: ['runs'], enforced: ['runs'] });
  });

  it('the boot read throws on anything but a missing catalog', async () => {
    await expect(enforcedTablesInCatalog(failingCatalogPool('08006'))).rejects.toThrow('boom');
    await expect(enforcedTablesInCatalog(failingCatalogPool(undefined, 'Connection terminated unexpectedly'))).rejects.toThrow('Connection terminated');
    await expect(readEnforcedCatalog(failingCatalogPool('42P01'))).resolves.toEqual({ applicable: false, tables: [] });
    await expect(readEnforcedCatalog(failingCatalogPool('42883'))).resolves.toEqual({ applicable: false, tables: [] });
    // pg-mem names the missing relation and sends no SQLSTATE.
    await expect(readEnforcedCatalog(failingCatalogPool(undefined, 'relation "pg_policy" does not exist'))).resolves.toEqual({ applicable: false, tables: [] });
  });
});

describe('Data Health — rls-enforce reads the DATABASE (review MEDIUM-7, LOW-12, conditions b and c)', () => {
  const posture = (enforced: string[], over: { ambientMarker?: string; otherLogins?: Record<string, string[]> } = {}): DbIsolationPosture => ({
    backend: 'postgres', observable: true, role: 'app', superuser: false, bypassRls: false, inherit: true, serverVersion: '15',
    missingTables: [], unmappedTables: 0, ambientMarker: over.ambientMarker ?? '',
    tables: ['chat_sessions', 'dispatch_outbox', 'idempotent_response', 'runs', 'workspace_files'].map((t) => ({
      table: t, owner: 'app', ownedByLogin: true, rowSecurity: true, forceRowSecurity: true,
      enforcePolicy: enforced.includes(t), otherLogins: over.otherLogins?.[t] ?? [],
    })),
  });
  const run = (env: NodeJS.ProcessEnv, p: DbIsolationPosture) => rlsEnforceCheck('postgres', { env, census: { v: 1, tables: {} }, now: NOW, reconcile: null, posture: p });

  it('an instance whose mode disagrees with what the database enforces reports mixed', () => {
    const c = run({}, posture(['runs']));
    expect([c.code, c.status, c.params?.dbEnforced]).toEqual(['mixed', 'attention', 'runs']);
    expect(run({ OPENWOP_PG_RLS: 'rehearse' }, posture(['runs'])).code).toBe('mixed');
    // Enforce, but the database enforces a table this instance does not name.
    expect(run({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'chat_sessions' }, posture(['runs'])).code).toBe('mixed');
  });

  it('a table left out of OPENWOP_PG_RLS_ENFORCE_TABLES is rehearsing on purpose, never blocked', () => {
    const c = run({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs' }, posture(['runs']));
    expect([c.code, c.status, c.params?.blocked]).toEqual(['enforcing', 'ok', 0]);
    expect(String(c.params?.tables)).toContain('chat_sessions=rehearsing:');
    expect(String(c.params?.tables)).toContain('runs=enforced');
  });

  it('RLS-2: another permissive policy on an enforced table is attention, never enforcing; on a rehearsed one a blocker', () => {
    const p = posture(['runs']);
    const runs = p.backend === 'postgres' && p.observable ? p.tables.find((t) => t.table === 'runs') : undefined;
    if (!runs) throw new Error('fixture');
    runs.otherPolicies = 1;
    const c = run({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs' }, p);
    expect([c.code, c.status, c.params?.otherPolicies]).toEqual(['other-policies', 'attention', 'runs (1)']);
    const q = posture([]);
    const chat = q.backend === 'postgres' && q.observable ? q.tables.find((t) => t.table === 'chat_sessions') : undefined;
    if (!chat) throw new Error('fixture');
    chat.otherPolicies = 2;
    expect(String(run({ OPENWOP_PG_RLS: 'rehearse' }, q).params?.tables)).toMatch(/chat_sessions=blocked:[^;]*other-policies/);
    expect(installBlockers('runs', cleanCensus('runs'), { ...FACTS, otherPolicies: 1 })).toEqual(['other-policies']);
  });

  it('RLS-3: a probe that could not be read is unknown, never none', () => {
    const noMarker = posture(['runs']);
    if (noMarker.backend !== 'postgres' || !noMarker.observable) throw new Error('fixture');
    delete noMarker.ambientMarker;
    const a = run({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs' }, noMarker);
    expect([a.code, a.status, a.params?.unreadProbes]).toEqual(['probe-unreadable', 'unknown', 'ambient-marker']);
    const noOthers = posture(['runs']);
    if (noOthers.backend !== 'postgres' || !noOthers.observable) throw new Error('fixture');
    for (const t of noOthers.tables) delete t.otherLogins;
    const o = run({ OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs' }, noOthers);
    expect([o.code, o.status, o.params?.unreadProbes]).toEqual(['probe-unreadable', 'unknown', 'other-logins']);
    // The posture itself unread: the login, the marker and other logins are all unknown.
    const unread: DbIsolationPosture = { backend: 'postgres', observable: false, error: 'catalog unreadable' };
    const u = rlsEnforceCheck('postgres', { env: { OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_ENFORCE_TABLES: 'runs' }, census: { v: 1, tables: {} }, now: NOW, posture: unread,
      reconcile: { mode: 'enforce', applicable: true, ddl: 0, ignoredTables: [], tables: [{ table: 'runs', state: 'enforce', at: NOW.toISOString(), enforcedInDb: true }] } });
    expect([u.code, u.status]).toEqual(['probe-unreadable', 'unknown']);
    // Not enforced yet: an unread probe is a blocker on the table, so it is never "ready".
    const rehearsingUnread = posture([]);
    if (rehearsingUnread.backend !== 'postgres' || !rehearsingUnread.observable) throw new Error('fixture');
    delete rehearsingUnread.ambientMarker;
    expect(String(run({ OPENWOP_PG_RLS: 'rehearse' }, rehearsingUnread).params?.tables)).toContain('probe-unreadable');
  });

  it('fix 10: a census that cannot be read still names what the database enforces', () => {
    const c = rlsEnforceCheck('postgres', { env: { OPENWOP_PG_RLS: 'enforce' }, census: null, now: NOW, reconcile: null, posture: posture(['chat_sessions', 'runs']) });
    expect([c.code, c.status, c.params?.dbEnforced, c.params?.enforced]).toEqual(['unreadable', 'unknown', 'chat_sessions,runs', 2]);
    expect(c.detail).toContain('The database enforces 2 table(s): chat_sessions,runs.');
  });

  it('an ambient marker or another login with access is attention once enforced', () => {
    expect(run({ OPENWOP_PG_RLS: 'enforce' }, posture(['runs'], { ambientMarker: 'on' })).code).toBe('marker-ambient');
    const o = run({ OPENWOP_PG_RLS: 'enforce' }, posture(['runs'], { otherLogins: { runs: ['reporting'] } }));
    expect([o.code, o.status, o.params?.otherLogins]).toEqual(['other-login-has-access', 'attention', 'runs: reporting']);
    // Not enforced yet: they are blockers in the table list, not their own code.
    const r = run({ OPENWOP_PG_RLS: 'rehearse' }, posture([], { ambientMarker: 'on' }));
    expect(r.code).toBe('rehearsing');
    expect(String(r.params?.tables)).toContain('marker-ambient');
  });
});
