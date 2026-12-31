/**
 * ADR 1185, correction 2026-12-03 — the STATIC half of the enforce entry bar:
 * every storage method that issues SQL on a tenant table is classified
 * (`STORAGE_METHOD_SCOPE`: ambient, its own tenant argument, or a named host
 * reason) or is on the shrink-only `RLS_UNCLASSIFIED_METHODS` list. A method
 * that is neither fails here, so a new statement on a tenant table cannot ship
 * without a scope decision.
 *
 * It reads the Postgres adapter's source (`helpers/storageMethodTables.ts`) and
 * compares the tables each method's SQL names with the ones the map declares.
 *
 * What it does NOT prove: that a declared scope is right at run time. That is
 * the enforced replay (`adr1185-enforce-replay-postgres-live.test.ts`) and each
 * install's rehearsal census.
 *
 * Sabotage witnesses (2026-12-03): recorded in the ADR 1185 correction.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RLS_SHAPE_MAP } from '../src/storage/postgres/rlsShapeMap.js';
import { rlsShadowGroup1 } from '../src/storage/postgres/rlsShadowPolicies.js';
import { RLS_CALLER_EXEMPT, RLS_REPLAY_UNCOVERED_METHODS, RLS_UNCLASSIFIED_METHODS, STORAGE_METHOD_SCOPE, storageHostReasons } from '../src/storage/storageScopeMap.js';
import { STORAGE_PORT_METHODS } from '../src/storage/ports.js';
import { scanAdapterMethods, scanAdapterSource, sqlTableRegex, stripLineComments } from './helpers/storageMethodTables.js';
import { RLS_DIRECT_VERIFIED, RLS_ROUTE_REPLAYED } from './helpers/rlsReplayCoverage.js';

const SRC = join(__dirname, '..', 'src');
/** Every `withHostScope` / `withTenantScope` call site in src, sorted. */
const HOST_SCOPE_SITES: string[] = [
  // ADR 1238 / 1189: the async chat turn outlives its request; it rebinds the run's own tenant (C6 smoke 2026-12-14).
  'host/conversationExchange.ts: withTenantScope(…)',
  // ADR 1189: a resume outlives the request that decided its gate; it runs under the run's own tenant (prod 2026-12-27).
  'routes/interrupts.ts: withTenantScope(…)',
  // ADR 1185 D2a (review MEDIUM-6): the demo showcase reads the showcase tenant's runs, rescoped to it.
  // ADR 1185 D2a: the signed trigger ingest (RFC 0230) has no credential; it rescopes to the subscription's tenant to start the run (certify cut 2026-12-19).
  'routes/triggerBridge.ts: withTenantScope(…)',
  'routes/workforces.ts: withTenantScope(…)',
];
const REPO = join(__dirname, '..', '..', '..');
/**
 * Scripts that read group-1 tables outside the adapter. Each runs as its own
 * process, never on the request path, and must say it is a host job by setting
 * the marker for its session (`-c app.tenant_bypass=on`); the ratchet checks it does.
 */
const SCRIPTS_WITH_GROUP1_SQL = [join('scripts', 'era2-vendor-type-census.mjs')];
/** Scripts whose SQL names a group-1 table in a SCRATCH database they create themselves (not the app's). */
const SCRIPTS_SCRATCH_ONLY = [join('scripts', 'test-healthy-deploys.mjs')];
const ALL_TABLES = Object.keys(RLS_SHAPE_MAP);
/** Tables a policy can ever be put on: every rollout group, not `never`. */
const TENANT_TABLES = new Set(Object.entries(RLS_SHAPE_MAP).filter(([, e]) => e.group !== 'never').map(([t]) => t));
const GROUP1 = new Set(rlsShadowGroup1());
const scan = scanAdapterMethods(ALL_TABLES);
const tenantTablesOf = (m: string): string[] => (scan[m]?.tables ?? []).filter((t) => TENANT_TABLES.has(t));
const classified = Object.keys(STORAGE_METHOD_SCOPE).sort();
const storageMembers = new Set<string>(Object.values(STORAGE_PORT_METHODS).flat());

describe('ADR 1185 — the scan sees the adapter', () => {
  it('finds the storage methods, and SQL on the tables everyone knows about', () => {
    // A scan that found nothing would make every check below pass.
    expect(Object.keys(scan).length).toBeGreaterThan(200);
    expect(scan.getRun?.tables).toEqual(['runs']);
    expect(scan.insertRun?.tables).toEqual(expect.arrayContaining(['runs', 'dispatch_outbox', 'idempotent_response']));
    // Through a module-level SQL constant, and through a helper function.
    expect(scan.completeIdempotentResponse?.tables).toEqual(['idempotent_response']);
    expect(scan.claimIdempotentResponse?.tables).toEqual(['idempotent_response']);
    expect(scan.deleteAllTenantData?.dynamic).toBe(true);
    for (const m of Object.keys(scan)) expect(storageMembers.has(m), `${m} is in the adapter's impl but not a Storage member`).toBe(true);
  });
});

describe('ADR 1185 — every method on a tenant table has a scope decision', () => {
  it('is classified or listed as unclassified, never neither and never both', () => {
    const neither: string[] = [];
    const both: string[] = [];
    for (const m of Object.keys(scan)) {
      const touches = tenantTablesOf(m).length > 0 || scan[m]?.dynamic === true;
      const c = Object.prototype.hasOwnProperty.call(STORAGE_METHOD_SCOPE, m);
      const u = Object.prototype.hasOwnProperty.call(RLS_UNCLASSIFIED_METHODS, m);
      if (touches && !c && !u) neither.push(`${m} (${tenantTablesOf(m).join(', ')}; postgres/index.ts:${scan[m]?.line})`);
      if (c && u) both.push(m);
    }
    expect(neither, 'a storage method issues SQL on a tenant table with no scope decision: add it to STORAGE_METHOD_SCOPE (storage/storageScopeMap.ts)').toEqual([]);
    expect(both, 'classified AND still on the unclassified list: remove it from RLS_UNCLASSIFIED_METHODS').toEqual([]);
  });

  it('a classified method declares exactly the tenant tables its SQL names', () => {
    const wrong: string[] = [];
    for (const m of classified) {
      const entry = STORAGE_METHOD_SCOPE[m as keyof typeof STORAGE_METHOD_SCOPE];
      const s = scan[m];
      if (!entry || !s) { wrong.push(`${m}: classified, but the adapter has no such method`); continue; }
      if (s.dynamic) {
        if (entry.tables !== 'every-tenant-table') wrong.push(`${m}: builds table names at run time, so it must declare 'every-tenant-table'`);
        continue;
      }
      if (entry.tables === 'every-tenant-table') { wrong.push(`${m}: declares 'every-tenant-table' but its SQL names fixed tables`); continue; }
      const want = tenantTablesOf(m).join(', ');
      const got = [...entry.tables].sort().join(', ');
      if (want !== got) wrong.push(`${m}: SQL names [${want}], the map declares [${got}]`);
    }
    expect(wrong).toEqual([]);
  });

  it('the unclassified list is exact, and holds no method on a group-1 table', () => {
    const wrong: string[] = [];
    for (const [m, tables] of Object.entries(RLS_UNCLASSIFIED_METHODS)) {
      if (!scan[m]) { wrong.push(`${m}: listed, but the adapter has no such method (dead entry)`); continue; }
      const want = tenantTablesOf(m).join(', ');
      if (want !== [...tables].sort().join(', ')) wrong.push(`${m}: SQL names [${want}], the list says [${[...tables].join(', ')}]`);
      if (tables.some((t) => GROUP1.has(t)) || scan[m]?.dynamic) wrong.push(`${m}: touches a group-1 table, so it must be classified`);
    }
    expect(wrong).toEqual([]);
  });

  it('the unclassified list only shrinks', () => {
    // 152 on 2026-12-03. Lower this when a method is classified; never raise it.
    // RAISED to 153 on 2026-12-10 (ADR 1223 P1), the one exception: a NEW method,
    // `kvFenced`, on host_ext_kv, a table outside rollout group 1 whose kv
    // methods are all listed here. It could not be classified at birth: a
    // classified method must touch a group-1 table (adr1185-rls-enforce, "a
    // worker job is never refused"). No existing method lost its classification.
    // CORRECTED 2026-12-19 (ADR 0566): "a classified method must touch a group-1
    // table" holds only for a TENANT-ARG or AMBIENT scope. The rls-enforce probe
    // "no scope at all => refused" cannot refuse a call when none of the
    // method's tables is bound. A HOST-scoped method on a non-group-1 table can
    // be classified at birth: it runs under that probe as it should, and
    // `scopeStorageMethods` calls it directly while its table is unbound. ADR
    // 0566's two retention methods on `notifications` are classified that way
    // (`host('notification-retention')`), so the ceiling stays at 153.
    // RAISED to 155 on 2026-12-26 (ADR 1186 ANA-7a), on the ADR 1223 P1 terms: two
    // NEW tenant-argument methods, `listAnalyticsOutboxForSubject` and
    // `deleteAnalyticsOutboxForSubject`, on `analytics_event_outbox`, a table outside
    // rollout group 1 whose other nine methods are all listed here. A tenant-arg
    // method cannot be classified while none of its tables is bound; declaring them
    // host-scoped would be false (the DSAR eraser calls them for one tenant). No
    // existing method lost its classification.
    // LOWERED to 121 on 2026-12-29 (ADR 1185 group 2, step one): the 34 methods
    // on the seven group-2 tables are classified.
    expect(Object.keys(RLS_UNCLASSIFIED_METHODS).length).toBeLessThanOrEqual(121);
  });

  it('every group-1 table has classified methods, and no unclassified one', () => {
    for (const t of GROUP1) {
      const on = classified.filter((m) => { const e = STORAGE_METHOD_SCOPE[m as keyof typeof STORAGE_METHOD_SCOPE]; return e?.tables === 'every-tenant-table' || e?.tables.includes(t); });
      expect(on.length, t).toBeGreaterThan(3);
      expect(Object.entries(RLS_UNCLASSIFIED_METHODS).filter(([, ts]) => ts.includes(t)).map(([m]) => m), t).toEqual([]);
    }
  });
});

describe('ADR 1185 — the cross-tenant statements are a reviewed, named set', () => {
  it('pins every host reason a storage method declares', () => {
    // A new reason is a new way to read across tenants: it is added here on purpose.
    expect(storageHostReasons()).toEqual([
      'agent-activity-orphan-sweep', 'analytics-reconcile', 'audit-gauge', 'audit-host-row', 'dispatch-outbox-admin', 'dispatch-outbox-drain', 'dispatch-outbox-stats',
      'hostext-index-reconciler', 'idempotency-prune', 'interrupt-token-lookup', 'kv-expiry-stamp', 'kv-json-verify', 'notification-retention',
      'open-interrupt-sweep', 'orphan-cleanup', 'retention-class-sweep', 'retention-prune', 'run-admission-count', 'run-child-integrity-gauge',
      'run-dispatch-recovery', 'run-removal-sweep', 'tenant-activity-report', 'tenant-fold', 'tenant-index-agreement', 'tenant-key-conversion',
      'tenant-teardown', 'webhook-delivery-drain', 'webhook-registrant', 'webhook-secret-retire', 'workflow-in-use-check',
    ]);
  });

  it('pins which methods run under each reason', () => {
    const byReason: Record<string, string[]> = {};
    for (const m of classified) {
      const e = STORAGE_METHOD_SCOPE[m as keyof typeof STORAGE_METHOD_SCOPE];
      if (e?.scope.kind === 'host') (byReason[e.scope.reason] ??= []).push(m);
    }
    expect(byReason).toEqual({
      'agent-activity-orphan-sweep': ['deleteOrphanAgentRunActivity'],
      'audit-gauge': ['countAuditRows'],
      'analytics-reconcile': ['listRunsCompletedBetween'],
      'dispatch-outbox-admin': ['listDispatchOutbox', 'redriveDispatchOutbox'],
      'dispatch-outbox-drain': ['claimDispatchOutbox'],
      'dispatch-outbox-stats': ['dispatchOutboxStats'],
      'hostext-index-reconciler': ['buildHostExtIndex', 'dropHostExtIndex', 'ensureHostExtNoCopyIndex', 'listHostExtIndexes'],
      'idempotency-prune': ['pruneIdempotentResponses'],
      'interrupt-token-lookup': ['getInterruptByToken'],
      'kv-expiry-stamp': ['kvClearExpiryBatch', 'kvCountExpiryUnstamped', 'kvListExpiryUnstamped', 'kvStampExpiryBatch'],
      'kv-json-verify': ['kvClearStaleJsonCopyBatch'],
      'notification-retention': ['deleteNotificationsForRetention', 'listNotificationRetentionCandidates'],
      'open-interrupt-sweep': ['listOpenInterruptsAll'],
      'retention-class-sweep': ['kvCountExpired', 'kvExpiredPage'],
      'orphan-cleanup': ['cleanRunChildOrphans'],
      'retention-prune': ['countPrunableEngineRows', 'pruneTerminalRuns', 'pruneWebhookDeliveries'],
      'run-admission-count': ['countAdmissionHolding'],
      'run-child-integrity-gauge': ['walkRunChildRuns'],
      'run-dispatch-recovery': ['claimOrphanedRuns'],
      'run-removal-sweep': ['listRunIdsWithLiveDependents', 'listRunsPastRemoval'],
      'tenant-activity-report': ['listHostExtTenantActivity', 'listTenantActivity'],
      'tenant-fold': ['reassignTenant'],
      'tenant-index-agreement': ['kvTenantCounts'],
      'tenant-key-conversion': ['backfillAuditTenant', 'backfillParentTenant', 'backfillRunChildrenTenant', 'countRowsMissingTenant'],
      'tenant-teardown': ['countTenantData', 'deleteAllTenantData'],
      'webhook-delivery-drain': ['claimDueWebhookDeliveries'],
      'webhook-registrant': ['listTenantsWithUnknownWebhookCreators', 'setWebhookCreator'],
      'webhook-secret-retire': ['blankTerminalDeliverySecrets', 'retireExpiredWebhookSecrets'],
      'workflow-in-use-check': ['hasRunForWorkflow'],
    });
    // A tenant argument that may name no tenant runs as a host job then (ADR 1185 D3).
    const whenNone: Record<string, string[]> = {};
    for (const m of classified) {
      const e = STORAGE_METHOD_SCOPE[m as keyof typeof STORAGE_METHOD_SCOPE];
      if (e?.scope.kind === 'tenant-arg' && e.scope.hostWhenNone) (whenNone[e.scope.hostWhenNone] ??= []).push(m);
    }
    expect(whenNone).toEqual({ 'audit-host-row': ['appendAudit'] });
  });

  it('pins every request-time host scope and rescope in src (ADR 1185 D2a)', () => {
    // `withHostScope(reason, …)` lets part of a request read across tenants;
    // `withTenantScope(tenant, …)` runs part of one as another tenant. Each call
    // site is listed here with its reason, so a new one is a reviewed change.
    const sites: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!name.endsWith('.ts')) continue;
        const rel = p.slice(SRC.length + 1);
        if (rel === join('storage', 'eventEraAdapter.ts')) continue; // the definitions
        const text = stripLineComments(readFileSync(p, 'utf8'));
        for (const m of text.matchAll(/\bwith(Host|Tenant)Scope\(\s*('[^']*')?/g)) sites.push(`${rel}: with${m[1]}Scope(${m[2] ?? '…'})`);
      }
    };
    walk(SRC);
    expect(sites.sort()).toEqual(HOST_SCOPE_SITES);
  });

  it('no SQL on a group-1 table lives outside the adapter, except the migrations', () => {
    // A statement issued outside a storage method carries no method scope, so
    // under enforcement it would read an empty table. Migrations run on their
    // own client, which carries the host marker while a table is enforced.
    const re = sqlTableRegex([...GROUP1]);
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!name.endsWith('.ts')) continue;
        const rel = p.slice(SRC.length + 1);
        if (rel === join('storage', 'postgres', 'index.ts') || rel.startsWith(join('storage', 'sqlite'))) continue;
        re.lastIndex = 0;
        if (re.test(stripLineComments(readFileSync(p, 'utf8')))) hits.push(rel);
      }
    };
    walk(SRC);
    expect(hits.sort()).toEqual([join('storage', 'postgres', 'schema.ts')]);
  });

  it('no script reads a group-1 table unless it is listed and says it is a host job (review LOW-10)', () => {
    // A script is a second process with no storage method around it: under
    // enforcement its statements read nothing unless they carry the marker.
    const re = sqlTableRegex([...GROUP1]);
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (name === 'node_modules') continue;
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!/\.(?:[cm]?[jt]s|mts|sh|sql)$/.test(name)) continue;
        const text = readFileSync(p, 'utf8');
        re.lastIndex = 0;
        if (!re.test(stripLineComments(text))) continue;
        const rel = p.slice(REPO.length + 1);
        hits.push(rel);
        if (SCRIPTS_WITH_GROUP1_SQL.includes(rel)) expect(text, `${rel} must set -c app.tenant_bypass=on for its session`).toMatch(/-c app\.tenant_bypass=on/);
      }
    };
    walk(join(REPO, 'scripts'));
    walk(join(REPO, 'backend', 'typescript', 'scripts'));
    expect(hits.sort()).toEqual([...SCRIPTS_WITH_GROUP1_SQL, ...SCRIPTS_SCRATCH_ONLY].sort());
  });
});

describe('ADR 1185 — the replay list', () => {
  it('is exactly the classified methods neither live file ran, plus the ambient ones the route replay did not reach (ADR 1235 B1)', () => {
    const ran = new Set([...RLS_ROUTE_REPLAYED, ...RLS_DIRECT_VERIFIED]);
    const replayed = new Set(RLS_ROUTE_REPLAYED);
    expect([...ran].filter((m) => !classified.includes(m)), 'a coverage list names a method the map does not classify').toEqual([]);
    const ambient = (m: string): boolean => STORAGE_METHOD_SCOPE[m as keyof typeof STORAGE_METHOD_SCOPE]?.scope.kind === 'ambient';
    const exempt = (m: string): boolean => Object.prototype.hasOwnProperty.call(RLS_CALLER_EXEMPT, m);
    expect([...RLS_REPLAY_UNCOVERED_METHODS].sort()).toEqual(classified.filter((m) => !exempt(m) && (!ran.has(m) || (ambient(m) && !replayed.has(m)))));
  });

  it('a caller-exempt method is ambient, has a reason, and still has no caller in src outside the storage adapters (ADR 1235 B1)', () => {
    const SRC_DIR = join(REPO, 'backend', 'typescript', 'src');
    const files: string[] = [];
    const walkSrc = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walkSrc(p);
        else if (name.endsWith('.ts')) files.push(p);
      }
    };
    walkSrc(SRC_DIR);
    // Only the adapters, the interface and the scope map's own declaration may
    // name it; any other module (storage or not) is a caller.
    const storageLayer = (p: string): boolean => /^[/\\]storage[/\\]((postgres|sqlite|memory)[/\\]|storage\.ts$|ports\.ts$|storageScopeMap\.ts$)/.test(p.slice(SRC_DIR.length));
    for (const [m, why] of Object.entries(RLS_CALLER_EXEMPT)) {
      expect({ m, ambient: STORAGE_METHOD_SCOPE[m as keyof typeof STORAGE_METHOD_SCOPE]?.scope.kind }).toEqual({ m, ambient: 'ambient' });
      expect(why.length).toBeGreaterThan(20);
      // Any use counts, not only a member call: a destructured or bound reference is a caller too.
      const callers = files.filter((p) => !storageLayer(p) && new RegExp(`\\b${m}\\b`).test(stripLineComments(readFileSync(p, 'utf8'))));
      expect({ m, callers: callers.map((p) => p.slice(REPO.length + 1)) }).toEqual({ m, callers: [] });
    }
    expect(new Set(RLS_REPLAY_UNCOVERED_METHODS).size).toBe(RLS_REPLAY_UNCOVERED_METHODS.length);
  });
});

describe('ADR 1185 — the scan has no blind spot for the forms the review named (LOW-11)', () => {
  // Each case is a sabotage witness in miniature: a synthetic adapter whose one
  // method uses the form, and the scan must see the table (or call it dynamic).
  const adapter = (body: string, helper = ''): string => `${helper}\nexport function open() {\n  const impl: Storage = {\n    async m() {\n      ${body}\n    },\n  };\n}\n`;
  const scanOne = (body: string, helper = '', modules: string[] = []): { tables: string[]; dynamic: boolean } => {
    const r = scanAdapterSource(['runs', 'chat_sessions'], adapter(body, helper), modules).m;
    if (!r) throw new Error('the synthetic method was not found');
    return { tables: r.tables, dynamic: r.dynamic };
  };
  it('sees a schema-qualified name', () => {
    expect(scanOne('await pool.query(`SELECT * FROM public.runs WHERE run_id = $1`);').tables).toEqual(['runs']);
  });
  it('sees a quoted name, and a quoted schema-qualified one', () => {
    expect(scanOne('await pool.query(`DELETE FROM "chat_sessions" WHERE x = 1`);').tables).toEqual(['chat_sessions']);
    expect(scanOne('await pool.query(`UPDATE "public"."runs" SET x = 1`);').tables).toEqual(['runs']);
  });
  it('sees COPY', () => {
    expect(scanOne('await pool.query(`COPY runs TO STDOUT`);').tables).toEqual(['runs']);
  });
  it('calls any ${…} in a table position dynamic, except a reviewed typed-table expression', () => {
    expect(scanOne('await pool.query(`DELETE FROM ${child} WHERE run_id = $1`);').dynamic).toBe(true);
    expect(scanOne('await pool.query(`SELECT 1 FROM public.${name}`);').dynamic).toBe(true);
    expect(scanOne('await pool.query(`SELECT 1 FROM ${qi(def.name)}`);').dynamic).toBe(false);
  });
  it('follows SQL into a helper module the adapter imports', () => {
    const module = 'export function planThing(): string {\n  return `SELECT * FROM runs`;\n}\n';
    expect(scanOne('await pool.query(planThing());', '', [module]).tables).toEqual(['runs']);
    expect(scanOne('await pool.query(planThing());', '', []).tables).toEqual([]);
  });
});
