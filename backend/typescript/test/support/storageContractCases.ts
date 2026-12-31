/**
 * ADR 1200 § SEC-7 — the method-complete storage contract suite (plus DOC-12's
 * suite half): ONE case list, organised by the SEC-5 ports in
 * `src/storage/ports.ts`, registered against every backend.
 *
 * Registered by:
 *   - `test/storage-adapter-parity.test.ts`: SQLite (`:memory:`) and Postgres via
 *     pg-mem, in the default lane. pg-mem cannot run some statements; each such
 *     case is named in that file's `CONTRACT_PG_MEM_INCOMPAT` and reports
 *     SKIPPED for pg-mem, never passed.
 *   - `test/storage-contract-postgres-live.test.ts`: a REAL Postgres, in the
 *     SEC-6 lane (`OPENWOP_CI_PG_LIVE=1`, `scripts/pg-live-lane.sh`). Nothing is
 *     skipped there: the lane fails a file that skips.
 *
 * Coverage is ratcheted in the parity file (`STORAGE_CONTRACT_NOT_YET_COVERED`):
 * every `Storage` method is either called on the storage under test (`s.<m>(`)
 * in this file or the parity file, or listed there with a reason.
 *
 * Rules for a case:
 *   - Meaningful assertions: a round trip read back, tenant isolation where the
 *     method is tenant-keyed, not-found → null/false/0. Never only "no throw".
 *   - Every id is unique per case (`uid()`), so the cases run on a shared
 *     database, in any order, and on a re-run. A method with a store-wide effect
 *     (a prune, a global list) is asserted on this case's own rows only.
 *   - The same assertions on every backend. Where the interface documents a
 *     per-backend difference, branch on `kind` and cite the doc.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Storage } from '../../src/storage/storage.js';
import type { StoragePortName } from '../../src/storage/ports.js';
import { hostExtIndexName } from '../../src/storage/hostExtIndexDdl.js';
import { PARENT_TENANT_TABLES } from '../../src/storage/auditTenant.js';
import type { RunRecord, UserAgentRecord } from '../../src/types.js';
import type { RelayChannel } from '../../src/messaging/types.js';

export type ContractBackendKind = 'sqlite' | 'postgres';

export interface ContractBackend {
  /** Shown in the test title, e.g. `sqlite`, `postgres (pg-mem)`. */
  label: string;
  kind: ContractBackendKind;
  storage: () => Storage;
  /** True when this backend cannot run the named case (pg-mem only). */
  skipCase?: (title: string) => boolean;
}

/** Every case title registered, for the parity file's skip-set integrity guard. */
export const STORAGE_CONTRACT_CASE_TITLES = new Set<string>();

const T0 = '2026-05-18T10:00:00.000Z';
const uid = (): string => randomUUID().slice(0, 12);

function mkRun(runId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId, workflowId: `wf.${runId}`, tenantId: `t-${runId}`, status: 'pending',
    inputs: { n: 1 }, metadata: {}, configurable: {}, createdAt: T0, updatedAt: T0,
    ...overrides,
  };
}

type CaseFn = (s: Storage, kind: ContractBackendKind) => Promise<void>;
type PortCases = Array<[title: string, fn: CaseFn]>;

// ─────────────────────────────────────────────────────────────── secrets ──
const secrets: PortCases = [
  ['host secret: upsert → get → CAS → delete; absent reads null', async (s) => {
    const ref = `c-sec-${uid()}`;
    expect(await s.getEncryptedSecret(ref)).toBeNull();
    await s.upsertEncryptedSecret(ref, '{"v":1}', T0);
    expect(await s.getEncryptedSecret(ref)).toBe('{"v":1}');
    expect(await s.listSecretRefs()).toContain(ref);
    // Overwrite is an upsert, not a second row.
    await s.upsertEncryptedSecret(ref, '{"v":2}', T0);
    expect(await s.getEncryptedSecret(ref)).toBe('{"v":2}');
    expect((await s.listSecretRefs()).filter((r) => r === ref)).toHaveLength(1);
    // ADR 1183 CAS: a stale expectation refuses and writes nothing.
    expect(await s.compareAndSwapEncryptedSecret(ref, '{"v":1}', '{"v":3}', T0)).toBe(false);
    expect(await s.getEncryptedSecret(ref)).toBe('{"v":2}');
    expect(await s.compareAndSwapEncryptedSecret(ref, '{"v":2}', '{"v":3}', T0)).toBe(true);
    expect(await s.getEncryptedSecret(ref)).toBe('{"v":3}');
    await s.deleteSecret(ref);
    expect(await s.getEncryptedSecret(ref)).toBeNull();
    // CAS never inserts: a deleted row stays deleted.
    expect(await s.compareAndSwapEncryptedSecret(ref, '{"v":3}', '{"v":4}', T0)).toBe(false);
    expect(await s.getEncryptedSecret(ref)).toBeNull();
    expect(await s.listSecretRefs()).not.toContain(ref);
  }],
  ['tenant secrets: isolation, list, delete one, delete all', async (s) => {
    const a = `c-ta-${uid()}`; const b = `c-tb-${uid()}`;
    await s.upsertTenantSecret(a, 'r1', '{"a":1}', T0);
    await s.upsertTenantSecret(a, 'r2', '{"a":2}', T0);
    await s.upsertTenantSecret(b, 'r1', '{"b":1}', T0);
    expect(await s.getTenantSecret(a, 'r1')).toBe('{"a":1}');
    expect(await s.getTenantSecret(b, 'r1')).toBe('{"b":1}');
    expect(await s.getTenantSecret(b, 'r2')).toBeNull();
    expect([...await s.listTenantSecretRefs(a)].sort()).toEqual(['r1', 'r2']);
    expect([...await s.listTenantSecretRefs(b)]).toEqual(['r1']);
    // Tenant secrets never leak into the host-level list.
    expect(await s.listSecretRefs()).not.toContain('r2');
    await s.deleteTenantSecret(a, 'r1');
    expect(await s.getTenantSecret(a, 'r1')).toBeNull();
    expect(await s.getTenantSecret(b, 'r1')).toBe('{"b":1}');
    expect(await s.deleteAllTenantSecrets(a)).toBe(1);
    expect(await s.listTenantSecretRefs(a)).toEqual([]);
    expect(await s.getTenantSecret(b, 'r1')).toBe('{"b":1}');
    expect(await s.deleteAllTenantSecrets(`c-none-${uid()}`)).toBe(0);
  }],
  ['tenant secrets: ADR 1202 expiry hides, rewrite clears, purge removes only expired', async (s) => {
    const t = `c-tx-${uid()}`;
    const past = '2000-01-01T00:00:00.000Z';
    const future = '2999-01-01T00:00:00.000Z';
    await s.upsertTenantSecret(t, 'gone', '{"x":1}', T0, past);
    await s.upsertTenantSecret(t, 'live', '{"x":2}', T0, future);
    await s.upsertTenantSecret(t, 'forever', '{"x":3}', T0);
    // An expired row is unreadable before the sweep purges it.
    expect(await s.getTenantSecret(t, 'gone')).toBeNull();
    expect(await s.getTenantSecretWithExpiry(t, 'gone')).toBeNull();
    expect(await s.getTenantSecretWithExpiry(t, 'live')).toEqual({ encryptedRecord: '{"x":2}', expiresAt: future });
    expect(await s.getTenantSecretWithExpiry(t, 'forever')).toEqual({ encryptedRecord: '{"x":3}', expiresAt: null });
    expect(await s.getTenantSecretWithExpiry(t, 'absent')).toBeNull();
    expect([...await s.listTenantSecretRefs(t)].sort()).toEqual(['forever', 'live']);
    // A rewrite without an expiry clears the one the row had.
    await s.upsertTenantSecret(t, 'live', '{"x":4}', T0);
    expect((await s.getTenantSecretWithExpiry(t, 'live'))?.expiresAt).toBeNull();
    // The purge is store-wide; drain it, then this tenant holds the two live rows.
    let purged = 0;
    for (let n = await s.purgeExpiredTenantSecrets(T0, 100); n > 0; n = await s.purgeExpiredTenantSecrets(T0, 100)) purged += n;
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(await s.deleteAllTenantSecrets(t)).toBe(2);
  }],
];

// ──────────────────────────────────────────────────────────────── meters ──
const meters: PortCases = [
  ['managed usage: increments add up per (tenant, provider, day); absent is zero', async (s) => {
    const a = `c-mu-${uid()}`; const b = `c-mu-${uid()}`;
    expect(await s.getManagedUsage(a, 'p1', '2026-05-18')).toEqual({ inputTokens: 0, outputTokens: 0 });
    await s.incrementManagedUsage(a, 'p1', '2026-05-18', 10, 5);
    await s.incrementManagedUsage(a, 'p1', '2026-05-18', 1, 2);
    await s.incrementManagedUsage(a, 'p2', '2026-05-18', 100, 100);
    await s.incrementManagedUsage(a, 'p1', '2026-05-19', 7, 7);
    await s.incrementManagedUsage(b, 'p1', '2026-05-18', 1000, 1000);
    expect(await s.getManagedUsage(a, 'p1', '2026-05-18')).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(await s.getManagedUsage(a, 'p2', '2026-05-18')).toEqual({ inputTokens: 100, outputTokens: 100 });
    expect(await s.getManagedUsage(b, 'p1', '2026-05-18')).toEqual({ inputTokens: 1000, outputTokens: 1000 });
  }],
  ['managed usage: sum over alsoLike buckets, bucket listing, erasure with alsoLike', async (s) => {
    const t = `c-ms${uid()}`;
    const sub = `managed:${t}:subj1`;
    const other = `c-other${uid()}`;
    await s.incrementManagedUsage(t, 'p1', '2026-05-18', 10, 1);
    await s.incrementManagedUsage(sub, 'p1', '2026-05-18', 5, 2);
    await s.incrementManagedUsage(other, 'p1', '2026-05-18', 99, 99);
    const like = { pattern: `managed:${t}:%`, escape: '\\' };
    expect(await s.sumManagedUsageForTenant(t, 'p1', '2026-05-18', like)).toEqual({ inputTokens: 15, outputTokens: 3 });
    expect(await s.sumManagedUsageForTenant(t, 'p1', '2026-05-20', like)).toEqual({ inputTokens: 0, outputTokens: 0 });
    await s.incrementMediaUsage(sub, '2026-05-18', 40, 400);
    expect(await s.listUsageForBucket(sub)).toEqual({
      managed: [{ providerId: 'p1', dateUtc: '2026-05-18', inputTokens: 5, outputTokens: 2 }],
      media: [{ dateUtc: '2026-05-18', ttsChars: 40, sttBytes: 400 }],
    });
    expect(await s.listUsageForBucket(`c-nobucket-${uid()}`)).toEqual({ managed: [], media: [] });
    expect(await s.deleteManagedUsageForTenant(t, like)).toBe(2);
    expect(await s.getManagedUsage(sub, 'p1', '2026-05-18')).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(await s.getManagedUsage(other, 'p1', '2026-05-18')).toEqual({ inputTokens: 99, outputTokens: 99 });
    expect(await s.deleteMediaUsageForTenant(t, like)).toBe(1);
    expect(await s.getMediaUsage(sub, '2026-05-18')).toEqual({ ttsChars: 0, sttBytes: 0 });
  }],
  ['managed usage: an escaped LIKE wildcard in alsoLike matches only literally', async (s) => {
    const t = `c-esc${uid()}`;
    await s.incrementManagedUsage(`${t}_x`, 'p1', '2026-05-18', 1, 1);
    await s.incrementManagedUsage(`${t}ax`, 'p1', '2026-05-18', 1, 1);
    // `\_` is a literal underscore: only the `_x` row is a match.
    expect(await s.deleteManagedUsageForTenant(`c-none-${uid()}`, { pattern: `${t}\\_x`, escape: '\\' })).toBe(1);
    expect(await s.getManagedUsage(`${t}ax`, 'p1', '2026-05-18')).toEqual({ inputTokens: 1, outputTokens: 1 });
  }],
  ['media usage: increments add up per (tenant, day); erasure is per tenant', async (s) => {
    const a = `c-md-${uid()}`; const b = `c-md-${uid()}`;
    expect(await s.getMediaUsage(a, '2026-05-18')).toEqual({ ttsChars: 0, sttBytes: 0 });
    await s.incrementMediaUsage(a, '2026-05-18', 10, 100);
    await s.incrementMediaUsage(a, '2026-05-18', 5, 50);
    await s.incrementMediaUsage(a, '2026-05-19', 1, 1);
    await s.incrementMediaUsage(b, '2026-05-18', 9, 9);
    expect(await s.getMediaUsage(a, '2026-05-18')).toEqual({ ttsChars: 15, sttBytes: 150 });
    expect(await s.deleteMediaUsageForTenant(a)).toBe(2);
    expect(await s.getMediaUsage(a, '2026-05-19')).toEqual({ ttsChars: 0, sttBytes: 0 });
    expect(await s.getMediaUsage(b, '2026-05-18')).toEqual({ ttsChars: 9, sttBytes: 9 });
    expect(await s.deleteManagedUsageForTenant(a)).toBe(0);
  }],
  ['BYOK chat usage: increments add up per (tenant, provider, day)', async (s) => {
    const a = `c-bc-${uid()}`; const b = `c-bc-${uid()}`;
    expect(await s.getByokChatUsage(a, 'p', '2026-05-18')).toEqual({ inputTokens: 0, outputTokens: 0 });
    await s.incrementByokChatUsage(a, 'p', '2026-05-18', 3, 4);
    await s.incrementByokChatUsage(a, 'p', '2026-05-18', 3, 4);
    await s.incrementByokChatUsage(b, 'p', '2026-05-18', 1, 1);
    expect(await s.getByokChatUsage(a, 'p', '2026-05-18')).toEqual({ inputTokens: 6, outputTokens: 8 });
    expect(await s.getByokChatUsage(a, 'q', '2026-05-18')).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(await s.getByokChatUsage(b, 'p', '2026-05-18')).toEqual({ inputTokens: 1, outputTokens: 1 });
    // The BYOK meter is its own table: the managed meter does not see it.
    expect(await s.getManagedUsage(a, 'p', '2026-05-18')).toEqual({ inputTokens: 0, outputTokens: 0 });
  }],
  ['run budget: consume counts up per bucket; prune drops only older windows', async (s) => {
    const k = `c-rb-${uid()}`;
    // Windows far in the past, so the case's own prune cannot reach another case's rows.
    const oldWin = 1_000 + Math.floor(Math.random() * 1_000);
    expect(await s.consumeRunBudget(`${k}:old`, oldWin)).toBe(1);
    expect(await s.consumeRunBudget(`${k}:old`, oldWin)).toBe(2);
    expect(await s.consumeRunBudget(`${k}:new`, 5_000_000_000_000)).toBe(1);
    expect(await s.pruneRunBudget(oldWin + 1)).toBeGreaterThanOrEqual(1);
    // The old bucket starts over; the new one kept its count.
    expect(await s.consumeRunBudget(`${k}:old`, oldWin)).toBe(1);
    expect(await s.consumeRunBudget(`${k}:new`, 5_000_000_000_000)).toBe(2);
  }],
];

// ────────────────────────────────────────────────────────────────── runs ──
const runs: PortCases = [
  ['getRunsByIds returns the found runs only; empty in, empty out', async (s) => {
    const a = mkRun(`c-ids-${uid()}`); const b = mkRun(`c-ids-${uid()}`);
    await s.insertRun(a); await s.insertRun(b);
    expect(s.getRunsByIds).toBeTypeOf('function');
    const got = await s.getRunsByIds!([a.runId, `nope-${uid()}`, b.runId]);
    expect(got.map((r) => r.runId).sort()).toEqual([a.runId, b.runId].sort());
    expect(await s.getRunsByIds!([])).toEqual([]);
  }],
  ['mergeRunMetadata merges top-level keys, null deletes, ifAbsentKey refuses an overwrite', async (s) => {
    const r = mkRun(`c-mm-${uid()}`, { metadata: { keep: 1, drop: 2 } });
    await s.insertRun(r);
    expect(await s.mergeRunMetadata(r.runId, { add: 'x', drop: null })).toBe(true);
    expect((await s.getRun(r.runId))?.metadata).toEqual({ keep: 1, add: 'x' });
    expect(await s.mergeRunMetadata(r.runId, { stamp: 'first' }, { ifAbsentKey: 'stamp' })).toBe(true);
    expect(await s.mergeRunMetadata(r.runId, { stamp: 'second' }, { ifAbsentKey: 'stamp' })).toBe(false);
    expect((await s.getRun(r.runId))?.metadata).toEqual({ keep: 1, add: 'x', stamp: 'first' });
    expect(await s.mergeRunMetadata(`nope-${uid()}`, { a: 1 })).toBe(false);
  }],
  ['isRunMetadataFlagSet: only a top-level JSON true, by its exact key, on that run', async (s) => {
    const on = mkRun(`c-mf-${uid()}`, { metadata: { 'x.y-app.flag': true, off: false, text: 'true', one: 1, nested: { inner: true } } });
    const bare = mkRun(`c-mf-${uid()}`);
    await s.insertRun(on); await s.insertRun(bare);
    expect(await s.isRunMetadataFlagSet(on.runId, 'x.y-app.flag')).toBe(true);
    for (const key of ['off', 'text', 'one', 'nested', 'inner', 'x', 'absent']) expect(await s.isRunMetadataFlagSet(on.runId, key), key).toBe(false);
    expect(await s.isRunMetadataFlagSet(bare.runId, 'x.y-app.flag')).toBe(false);
    expect(await s.isRunMetadataFlagSet(`nope-${uid()}`, 'x.y-app.flag')).toBe(false);
  }],
  ['listRuns: workflow + status filters, newest first, keyset `before` page', async (s) => {
    const t = `c-lr-${uid()}`;
    const at = (i: number) => new Date(Date.UTC(2026, 4, 18, 12, 0, i)).toISOString();
    for (let i = 1; i <= 4; i++) {
      await s.insertRun(mkRun(`${t}-${i}`, { tenantId: t, workflowId: i % 2 ? `${t}.odd` : `${t}.even`, createdAt: at(i), status: i === 4 ? 'completed' : 'pending' }));
    }
    expect((await s.listRuns({ tenantId: t })).map((r) => r.runId)).toEqual([`${t}-4`, `${t}-3`, `${t}-2`, `${t}-1`]);
    expect((await s.listRuns({ tenantId: t, workflowId: `${t}.odd` })).map((r) => r.runId)).toEqual([`${t}-3`, `${t}-1`]);
    expect((await s.listRuns({ tenantId: t, status: 'completed' })).map((r) => r.runId)).toEqual([`${t}-4`]);
    const page1 = await s.listRuns({ tenantId: t, limit: 2 });
    const last = page1[1]!;
    const page2 = await s.listRuns({ tenantId: t, limit: 2, before: { createdAt: last.createdAt, runId: last.runId } });
    expect(page2.map((r) => r.runId)).toEqual([`${t}-2`, `${t}-1`]);
    expect(await s.listRuns({ tenantId: `${t}-none` })).toEqual([]);
  }],
  ['listRunsCompletedBetween: every tenant, [from, to), newest first, keyset `before` page (ADR 1226 P5a)', async (s) => {
    if (!s.listRunsCompletedBetween) return;
    // A window no other case writes in: a random minute of 2011.
    const base = Date.UTC(2011, 0, 1) + Math.floor(Math.random() * 500_000) * 60_000;
    const at = (sec: number) => new Date(base + sec * 1000).toISOString();
    const t = `c-rcb-${uid()}`;
    // Two tenants, completed at +1..+4 s; one row before, one at the upper bound, one not terminal.
    await s.insertRun(mkRun(`${t}-1`, { tenantId: `${t}-a`, status: 'completed', completedAt: at(1) }));
    await s.insertRun(mkRun(`${t}-2`, { tenantId: `${t}-b`, status: 'failed', completedAt: at(2) }));
    await s.insertRun(mkRun(`${t}-3`, { tenantId: `${t}-a`, status: 'cancelled', completedAt: at(3) }));
    await s.insertRun(mkRun(`${t}-4`, { tenantId: `${t}-b`, status: 'completed', completedAt: at(3) }));
    await s.insertRun(mkRun(`${t}-early`, { tenantId: `${t}-a`, status: 'completed', completedAt: at(-1) }));
    await s.insertRun(mkRun(`${t}-edge`, { tenantId: `${t}-a`, status: 'completed', completedAt: at(10) }));
    await s.insertRun(mkRun(`${t}-open`, { tenantId: `${t}-a`, status: 'running' }));
    const q = { fromIso: at(0), toIso: at(10) };
    const all = await s.listRunsCompletedBetween({ ...q, limit: 10 });
    // Ties on completed_at break by run id, descending.
    expect(all.map((r) => r.runId)).toEqual([`${t}-4`, `${t}-3`, `${t}-2`, `${t}-1`]);
    expect(all.map((r) => r.tenantId)).toEqual([`${t}-b`, `${t}-a`, `${t}-b`, `${t}-a`]);
    const p1 = await s.listRunsCompletedBetween({ ...q, limit: 1 });
    const p2 = await s.listRunsCompletedBetween({ ...q, limit: 2, before: { completedAt: p1[0]!.completedAt!, runId: p1[0]!.runId } });
    expect(p2.map((r) => r.runId)).toEqual([`${t}-3`, `${t}-2`]);
    const p3 = await s.listRunsCompletedBetween({ ...q, limit: 2, before: { completedAt: p2[1]!.completedAt!, runId: p2[1]!.runId } });
    expect(p3.map((r) => r.runId)).toEqual([`${t}-1`]);
  }],
  ['hasRunForWorkflow probes by workflow and status', async (s) => {
    const wf = `wf.c-has-${uid()}`;
    expect(await s.hasRunForWorkflow(wf)).toBe(false);
    await s.insertRun(mkRun(`c-has-${uid()}`, { workflowId: wf, status: 'running' }));
    expect(await s.hasRunForWorkflow(wf)).toBe(true);
    expect(await s.hasRunForWorkflow(wf, { status: 'running' })).toBe(true);
    expect(await s.hasRunForWorkflow(wf, { status: 'completed' })).toBe(false);
  }],
  // ADR 1254 §4.1 (B7) — the "here now" read.
  ['countActiveRunsByNode counts non-terminal runs per revision, node and read projection, per tenant', async (s) => {
    const wf = `wf.c-pop-${uid()}`;
    const t = `c-pop-${uid()}`;
    const keys = ['campaignOrchestration', 'kanban'];
    const run = (n: string, o: Partial<RunRecord>): RunRecord => mkRun(`${t}-${n}`, { workflowId: wf, tenantId: t, ...o });
    await s.insertRun(run('a1', { status: 'waiting-external', currentNodeId: 'wait', metadata: { definitionRevision: 'rev-a' } }));
    await s.insertRun(run('a2', { status: 'waiting-external', currentNodeId: 'wait', metadata: { definitionRevision: 'rev-a', ignored: { x: 1 } } }));
    await s.insertRun(run('a3', { status: 'running', currentNodeId: 'send', metadata: { definitionRevision: 'rev-a' } }));
    await s.insertRun(run('b1', { status: 'waiting-external', currentNodeId: 'wait', metadata: { definitionRevision: 'rev-b', campaignOrchestration: { orgId: 'org-1' } } }));
    await s.insertRun(run('done', { status: 'completed', currentNodeId: 'wait', metadata: { definitionRevision: 'rev-a' } }));
    await s.insertRun(run('gone', { status: 'failed', currentNodeId: 'wait', metadata: { definitionRevision: 'rev-a' } }));
    await s.insertRun(run('draft', { status: 'running', currentNodeId: 'wait', metadata: {} }));
    // Another tenant's run of the SAME workflow id never counts.
    await s.insertRun(mkRun(`${t}-other`, { workflowId: wf, tenantId: `${t}-x`, status: 'waiting-external', currentNodeId: 'wait', metadata: { definitionRevision: 'rev-a' } }));
    const r = await s.countActiveRunsByNode({ tenantId: t, workflowId: wf, readKeys: keys });
    expect(r.truncated).toBe(false);
    const norm = [...r.groups].map((g) => `${g.revision ?? '-'}|${g.nodeId ?? '-'}|${g.status}|${JSON.stringify(g.readMeta)}|${g.count}`).sort();
    expect(norm).toEqual([
      '-|wait|running|{}|1',
      'rev-a|send|running|{}|1',
      'rev-a|wait|waiting-external|{}|2',
      'rev-b|wait|waiting-external|{"campaignOrchestration":{"orgId":"org-1"}}|1',
    ]);
    // The cap: two groups asked for, four exist.
    const capped = await s.countActiveRunsByNode({ tenantId: t, workflowId: wf, readKeys: keys, cap: 2 });
    expect(capped.groups).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    expect((await s.countActiveRunsByNode({ tenantId: `${t}-none`, workflowId: wf, readKeys: keys })).groups).toEqual([]);
  }],
  ['listTenantActivity: run-anchored, scheduler runs are not human activity', async (s) => {
    const p = `c-act${uid()}-`;
    const t = `${p}a`;
    await s.insertRun(mkRun(`${t}-1`, { tenantId: t, createdAt: '2026-05-18T10:00:00.000Z' }));
    await s.insertRun(mkRun(`${t}-2`, { tenantId: t, createdAt: '2026-05-18T11:00:00.000Z', metadata: { schedule: { id: 's' } } }));
    const rows = await s.listTenantActivity(p, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenantId).toBe(t);
    expect(new Date(rows[0]!.firstRunAt!).toISOString()).toBe('2026-05-18T10:00:00.000Z');
    expect(new Date(rows[0]!.lastHumanRunAt!).toISOString()).toBe('2026-05-18T10:00:00.000Z');
    expect(rows[0]!.lastChatAt).toBeNull();
    expect(await s.listTenantActivity(`c-noact${uid()}-`, 10)).toEqual([]);
  }],
  ['removal stamps: past-removal feed, live dependents, clearRunRemoval', async (s) => {
    const done = mkRun(`c-rm-${uid()}`, { status: 'completed', removalAt: '2001-01-01T00:00:00.000Z' });
    const later = mkRun(`c-rm-${uid()}`, { status: 'completed', removalAt: '2999-01-01T00:00:00.000Z' });
    await s.insertRun(done); await s.insertRun(later);
    await s.updateRun(done.runId, { removalAt: '2001-01-01T00:00:00.000Z' });
    await s.updateRun(later.runId, { removalAt: '2999-01-01T00:00:00.000Z' });
    const feed = (await s.listRunsPastRemoval('2002-01-01T00:00:00.000Z', 1000)).map((r) => r.runId);
    expect(feed).toContain(done.runId);
    expect(feed).not.toContain(later.runId);
    // A live fork of `done` keeps it; a terminal one does not.
    await s.insertRun(mkRun(`c-rm-${uid()}`, { parentRunId: done.runId, status: 'running' }));
    await s.insertRun(mkRun(`c-rm-${uid()}`, { parentRunId: later.runId, status: 'completed' }));
    expect([...await s.listRunIdsWithLiveDependents([done.runId, later.runId])]).toEqual([done.runId]);
    expect((await s.listRunIdsWithLiveDependents([])).size).toBe(0);
    await s.clearRunRemoval(done.runId);
    expect((await s.getRun(done.runId))?.removalAt).toBeUndefined();
    expect((await s.listRunsPastRemoval('2002-01-01T00:00:00.000Z', 1000)).map((r) => r.runId)).not.toContain(done.runId);
  }],
  ['deleteRun: false for an unknown run', async (s) => {
    expect(await s.deleteRun(`nope-${uid()}`)).toBe(false);
  }],
  ['countAdmissionHolding counts admitted pending/running runs only', async (s) => {
    const before = await s.countAdmissionHolding(100_000);
    const key = `c-adm-${uid()}`;
    const r1 = mkRun(`c-adm-${uid()}`, { status: 'pending' });
    const r2 = mkRun(`c-adm-${uid()}`, { status: 'pending' });
    await s.insertRun(r1, { admission: { key, cap: 5 } });
    await s.insertRun(r2, { admission: { key, cap: 5 } });
    await s.insertRun(mkRun(`c-adm-${uid()}`, { status: 'pending' }));
    expect(await s.countAdmissionHolding(100_000)).toBe(before + 2);
    await s.updateRun(r2.runId, { status: 'completed' });
    expect(await s.countAdmissionHolding(100_000)).toBe(before + 1);
    expect(await s.countAdmissionHolding(1)).toBeLessThanOrEqual(1);
  }],
  ['listRunsByParent and listRunSummaries: children only; bounded owner scan', async (s) => {
    const t = `c-rs-${uid()}`;
    const parent = mkRun(`${t}-p`, { tenantId: t });
    await s.insertRun(parent);
    await s.insertRun(mkRun(`${t}-c1`, { tenantId: t, parentRunId: parent.runId, createdAt: '2026-05-18T10:00:01.000Z', metadata: { actingUserId: 'user:a' } }));
    await s.insertRun(mkRun(`${t}-c2`, { tenantId: t, parentRunId: parent.runId, createdAt: '2026-05-18T10:00:02.000Z', metadata: { actingUserId: 'user:b' } }));
    expect((await s.listRunsByParent(parent.runId)).map((r) => r.runId).sort()).toEqual([`${t}-c1`, `${t}-c2`]);
    expect(await s.listRunsByParent(`nope-${uid()}`)).toEqual([]);
    const mineA = await s.listRunSummaries({ tenantId: t, owner: { principal: 'p-a', subject: 'user:a' }, scanCap: 10, limit: 10 });
    expect(mineA.runs.map((r) => r.runId)).toEqual([`${t}-c1`]);
    expect(mineA.scanExhausted).toBe(false);
    const capped = await s.listRunSummaries({ tenantId: t, scanCap: 1, limit: 10 });
    expect(capped.runs.map((r) => r.runId)).toEqual([`${t}-c2`]);
    expect(capped.scanExhausted).toBe(true);
  }],
];

// ──────────────────────────────────────────────────────────────────── kv ──
const kv: PortCases = [
  ['kvGet/kvSet/kvDelete round trip; absent is null/false', async (s) => {
    const k = `c-kv:${uid()}`;
    expect(await s.kvGet(k)).toBeNull();
    expect(await s.kvDelete(k)).toBe(false);
    await s.kvSet(k, '{"a":1}');
    let version = -1;
    expect(await s.kvGet(k, (v) => { version = v; })).toBe('{"a":1}');
    await s.kvSet(k, '{"a":2}');
    let version2 = -1;
    expect(await s.kvGet(k, (v) => { version2 = v; })).toBe('{"a":2}');
    expect(version2).toBe(version + 1);
    expect(await s.kvDelete(k)).toBe(true);
    expect(await s.kvGet(k)).toBeNull();
  }],
  ['kvList / kvListPage / kvCount: prefix-bounded, byte-ordered, cursor resumes exactly', async (s) => {
    const p = `c-kvl:${uid()}:`;
    for (const x of ['b', 'a', 'c', 'B']) await s.kvSet(`${p}${x}`, `{"x":"${x}"}`);
    await s.kvSet(`${p.slice(0, -1)}X`, '{}'); // shares the prefix minus the colon: outside it
    const versions = new Map<string, number>();
    const all = await s.kvList(p, (key, v) => versions.set(key, v));
    expect(all.map((r) => r.key).sort()).toEqual([`${p}B`, `${p}a`, `${p}b`, `${p}c`]);
    expect(versions.size).toBe(4);
    expect(s.kvCount).toBeTypeOf('function');
    expect(await s.kvCount!(p)).toBe(4);
    const page1 = await s.kvListPage!(p, { limit: 2 });
    // Byte order: upper case sorts before lower case.
    expect(page1.map((r) => r.key)).toEqual([`${p}B`, `${p}a`]);
    const page2 = await s.kvListPage!(p, { after: page1[1]!.key, limit: 2 });
    expect(page2.map((r) => r.key)).toEqual([`${p}b`, `${p}c`]);
    expect(await s.kvListPage!(p, { after: `${p}c`, limit: 2 })).toEqual([]);
    expect(page2[1]!.value).toBe('{"x":"c"}');
    // Case-sensitive on every adapter: a key under the upper-cased prefix is not
    // listed (SQLite's LIKE matched it until ADR 1220 P5's follow-up). kvList
    // promises no order (only kvListPage does), and Postgres's plain ORDER BY k
    // follows the database collation, so compare the set, sorted here.
    await s.kvSet(`${p.toUpperCase()}a`, '{}');
    expect((await s.kvList(p)).map((r) => r.key).sort()).toEqual([`${p}B`, `${p}a`, `${p}b`, `${p}c`]);
    expect(await s.kvCount!(p)).toBe(4);
  }],
  ['kvListContaining / kvScanContaining: literal needle, limit, scan cap, tenant + exclude', async (s) => {
    const p = `c-kvn:${uid()}:`;
    await s.kvSet(`${p}1`, '{"t":"alpha%"}', { tenantId: 'tA' });
    await s.kvSet(`${p}2`, '{"t":"beta"}', { tenantId: 'tA' });
    await s.kvSet(`${p}3`, '{"t":"alphaX"}', { tenantId: 'tB' });
    await s.kvSet(`${p}4`, '{"t":"alpha%"}');
    await s.kvSet(`${p}sub:5`, '{"t":"alpha%"}', { tenantId: 'tA' });
    // `%` in the needle is literal, not a wildcard.
    expect((await s.kvListContaining!(p, 'alpha%')).map((r) => r.key)).toEqual([`${p}1`, `${p}4`, `${p}sub:5`]);
    expect((await s.kvListContaining!(p, 'alpha', 2)).map((r) => r.key)).toEqual([`${p}1`, `${p}3`]);
    expect(await s.kvListContaining!(p, 'nothing-matches')).toEqual([]);
    const capped = await s.kvScanContaining!(p, 'alpha', { limit: 10, scanCap: 2 });
    expect(capped.rows.map((r) => r.key)).toEqual([`${p}1`]);
    expect(capped.scanned).toBe(3);
    const tenant = await s.kvScanContaining!(p, 'alpha', { limit: 10, scanCap: 100, tenantId: 'tA', excludePrefixes: [`${p}sub:`] });
    // tA's own row plus the unstamped row (a superset); tB's row and the excluded range are out.
    expect(tenant.rows.map((r) => r.key)).toEqual([`${p}1`, `${p}4`]);
  }],
  ['kvCompareAndSwap / kvCompareAndDelete: text and version guards', async (s) => {
    const k = `c-kvc:${uid()}`;
    // On a successful swap `actual` is the value now stored (both adapters).
    expect(await s.kvCompareAndSwap(k, null, 'v1')).toEqual({ swapped: true, actual: 'v1' });
    expect(await s.kvCompareAndSwap(k, null, 'v1b')).toEqual({ swapped: false, actual: 'v1' });
    expect(await s.kvCompareAndSwap(k, 'wrong', 'v2')).toEqual({ swapped: false, actual: 'v1' });
    let ver = -1;
    await s.kvGet(k, (v) => { ver = v; });
    // A version that does not match refuses even when the text matches.
    expect((await s.kvCompareAndSwap(k, 'v1', 'v2', undefined, ver + 5)).swapped).toBe(false);
    expect((await s.kvCompareAndSwap(k, 'v1', 'v2', undefined, ver)).swapped).toBe(true);
    let ver2 = -1;
    expect(await s.kvGet(k, (v) => { ver2 = v; })).toBe('v2');
    expect(ver2).toBe(ver + 1);
    expect(await s.kvCompareAndDelete(k, 'v1')).toBe(false);
    expect(await s.kvCompareAndDelete(k, 'v2', ver2 + 1)).toBe(false);
    expect(await s.kvGet(k)).toBe('v2');
    expect(await s.kvCompareAndDelete(k, 'v2', ver2)).toBe(true);
    expect(await s.kvGet(k)).toBeNull();
    expect(await s.kvCompareAndDelete(k, 'v2')).toBe(false);
  }],
  // ADR 1223 P1 — the fenced write. One transaction: the fence row is read and
  // compared, and only then the write runs. Sabotage (P1 row): an adapter that
  // skips the comparison makes the stale and missing cases write.
  ['kvFenced: a matching fence writes (set, delete, cas, cad), with the unfenced semantics', async (s) => {
    expect(s.kvFenced).toBeTypeOf('function');
    const f = `c-kvf:${uid()}:generation`;
    const k = `c-kvf:${uid()}:row`;
    await s.kvSet(f, '7');
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'set', key: k, value: '{"a":1}', meta: { ns: 'c-kvf', tenantId: 'tF' } }))
      .toEqual({ fenced: false, result: true });
    let ver = -1;
    expect(await s.kvGet(k, (v) => { ver = v; })).toBe('{"a":1}');
    // CAS: a wrong text and a wrong version refuse; the right ones swap and bump the version.
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'cas', key: k, expected: '{"a":0}', next: '{"a":2}' }))
      .toEqual({ fenced: false, result: { swapped: false, actual: '{"a":1}' } });
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'cas', key: k, expected: '{"a":1}', next: '{"a":2}', expectedVersion: ver + 5 }))
      .toEqual({ fenced: false, result: { swapped: false, actual: '{"a":1}' } });
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'cas', key: k, expected: '{"a":1}', next: '{"a":2}', expectedVersion: ver }))
      .toEqual({ fenced: false, result: { swapped: true, actual: '{"a":2}' } });
    let ver2 = -1;
    expect(await s.kvGet(k, (v) => { ver2 = v; })).toBe('{"a":2}');
    expect(ver2).toBe(ver + 1);
    // CAD and delete.
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'cad', key: k, expected: '{"a":1}' })).toEqual({ fenced: false, result: false });
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'cad', key: k, expected: '{"a":2}', expectedVersion: ver2 })).toEqual({ fenced: false, result: true });
    expect(await s.kvGet(k)).toBeNull();
    await s.kvSet(k, 'again');
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'delete', key: k })).toEqual({ fenced: false, result: true });
    expect(await s.kvFenced!({ key: f, expected: '7' }, { kind: 'delete', key: k })).toEqual({ fenced: false, result: false });
    expect(await s.kvGet(k)).toBeNull();
    // The fence row itself is only read.
    expect(await s.kvGet(f)).toBe('7');
  }],
  ['kvFenced: a matching fence inserts if absent, once', async (s) => {
    const f = `c-kvi:${uid()}:generation`;
    const ins = `c-kvi:${uid()}:row`;
    await s.kvSet(f, '3');
    expect(await s.kvFenced!({ key: f, expected: '3' }, { kind: 'cas', key: ins, expected: null, next: 'x' }))
      .toEqual({ fenced: false, result: { swapped: true, actual: 'x' } });
    expect(await s.kvFenced!({ key: f, expected: '3' }, { kind: 'cas', key: ins, expected: null, next: 'y' }))
      .toEqual({ fenced: false, result: { swapped: false, actual: 'x' } });
    expect(await s.kvGet(ins)).toBe('x');
  }],
  ['kvFenced: a stale fence writes nothing, for every kind', async (s) => {
    const f = `c-kvs:${uid()}:generation`;
    const k = `c-kvs:${uid()}:row`;
    await s.kvSet(f, '8'); // a newer holder advanced the generation past 7
    await s.kvSet(k, 'kept');
    let ver = -1;
    await s.kvGet(k, (v) => { ver = v; });
    const stale = { key: f, expected: '7' };
    expect(await s.kvFenced!(stale, { kind: 'set', key: k, value: 'stale' })).toEqual({ fenced: true });
    expect(await s.kvFenced!(stale, { kind: 'cas', key: k, expected: 'kept', next: 'stale' })).toEqual({ fenced: true });
    expect(await s.kvFenced!(stale, { kind: 'cas', key: `${k}:new`, expected: null, next: 'stale' })).toEqual({ fenced: true });
    expect(await s.kvFenced!(stale, { kind: 'cad', key: k, expected: 'kept' })).toEqual({ fenced: true });
    expect(await s.kvFenced!(stale, { kind: 'delete', key: k })).toEqual({ fenced: true });
    let after = -1;
    expect(await s.kvGet(k, (v) => { after = v; })).toBe('kept');
    expect(after).toBe(ver); // not even a version bump
    expect(await s.kvGet(`${k}:new`)).toBeNull();
    expect(await s.kvGet(f)).toBe('8');
  }],
  ['kvFenced: a missing fence row is fenced (fail closed)', async (s) => {
    const k = `c-kvm:${uid()}:row`;
    const absent = { key: `c-kvm:${uid()}:generation`, expected: '1' };
    expect(await s.kvFenced!(absent, { kind: 'set', key: k, value: 'x' })).toEqual({ fenced: true });
    expect(await s.kvFenced!(absent, { kind: 'cas', key: k, expected: null, next: 'x' })).toEqual({ fenced: true });
    expect(await s.kvGet(k)).toBeNull();
    expect(await s.kvGet(absent.key)).toBeNull();
  }],
  ['kvTenantCounts groups one collection by its tenant_id stamp (ADR 1220 P10)', async (s) => {
    const ns = `c-ktc-${uid()}`;
    await s.kvSet(`hostext:${ns}:a`, '{}', { ns, tenantId: 't1' });
    await s.kvSet(`hostext:${ns}:b`, '{}', { ns, tenantId: 't1' });
    await s.kvSet(`hostext:${ns}:c`, '{}', { ns, tenantId: 't2' });
    await s.kvSet(`hostext:${ns}:d`, '{}', { ns });
    await s.kvSet(`hostext:${ns}-other:e`, '{}', { ns: `${ns}-other`, tenantId: 't1' });
    const got = [...await s.kvTenantCounts!(ns)].sort((a, b) => String(a.tenantId).localeCompare(String(b.tenantId)));
    expect(got).toEqual([{ tenantId: null, n: 1 }, { tenantId: 't1', n: 2 }, { tenantId: 't2', n: 1 }]);
    expect(await s.kvTenantCounts!(`${ns}-none`)).toEqual([]);
  }],
  ['kvCountOlderThan counts by last write time under the prefix', async (s) => {
    const p = `c-kvo:${uid()}:`;
    await s.kvSet(`${p}a`, '1'); await s.kvSet(`${p}b`, '2');
    expect(await s.kvCountOlderThan!(p, '2999-01-01T00:00:00.000Z')).toBe(2);
    expect(await s.kvCountOlderThan!(p, '2000-01-01T00:00:00.000Z')).toBe(0);
  }],
  ['declared host_ext_kv indexes: build, list valid, build again is a no-op, drop; a foreign name is refused', async (s) => {
    // ADR 1220 D3 (P7a). Only `hek_i_` + 8 hex names are listed or dropped.
    const spec = { ns: `c-idx${uid().replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase()}`, name: 'by_status', fields: ['status', 'owner.id'], order: 'createdAt', hostGlobal: false };
    const name = hostExtIndexName(spec);
    try {
      await s.buildHostExtIndex!(spec);
      expect((await s.listHostExtIndexes!()).filter((i) => i.name === name)).toEqual([{ name, valid: true }]);
      await s.buildHostExtIndex!(spec);
      expect((await s.listHostExtIndexes!()).filter((i) => i.name === name)).toHaveLength(1);
      await expect(s.dropHostExtIndex!('host_ext_kv_ns_expires')).rejects.toThrow(/refusing to drop/);
    } finally {
      await s.dropHostExtIndex!(name);
    }
    expect((await s.listHostExtIndexes!()).some((i) => i.name === name)).toBe(false);
  }],
  ['kvListByIndex: one tenant\'s matching rows in key order, keyset paged, versions reported; a row with no JSONB copy is not missed', async (s) => {
    // ADR 1220 D3. SQLite reads the declared index over `v`; Postgres (P8b) reads it
    // over the JSONB copy and adds the rows that have none. `c` below is such a row:
    // jsonb refuses a \u0000 escape, so it has no copy on Postgres, and it still
    // matches through the second leg.
    const ns = `c-lbi${uid().replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase()}`;
    const spec = { ns, name: 'by_status', fields: ['status'], hostGlobal: false };
    const k = (id: string) => `hostext:${ns}:${id}`;
    for (const [id, tenantId, status] of [['a', 't1', 'open'], ['b', 't1', 'won'], ['c2', 't2', 'open'], ['d', 't1', 'open'], ['e', 't1', 'open']] as const) {
      await s.kvSet(k(id), JSON.stringify({ status, tenantId }), { ns, tenantId });
    }
    await s.kvSet(k('c'), '{"status":"open","tenantId":"t1","note":"\\u0000"}', { ns, tenantId: 't1' });
    // Two more rows with no copy that must NOT come back: another tenant's matching row,
    // and this tenant's row that does not match. Without them, the second leg's tenant
    // condition and its value filter could each be deleted with this case still green.
    await s.kvSet(k('cb'), '{"status":"open","tenantId":"t2","note":"\\u0000"}', { ns, tenantId: 't2' });
    await s.kvSet(k('cw'), '{"status":"won","tenantId":"t1","note":"\\u0000"}', { ns, tenantId: 't1' });
    // P9 — a row over the copy cap (256 KiB): no copy on Postgres, castable, so its
    // projection is built from `v::jsonb` in the statement, not by returning it.
    await s.kvSet(k('f'), JSON.stringify({ status: 'open', tenantId: 't1', note: 'big', state: 'x'.repeat(300 * 1024) }), { ns, tenantId: 't1' });
    await s.buildHostExtIndex!(spec);
    try {
      const seen = new Map<string, number>();
      const first = await s.kvListByIndex!(spec, { tenantId: 't1', equals: ['open'], limit: 2 }, (key, v) => seen.set(key, v));
      expect(first.map((r) => r.key)).toEqual([k('a'), k('c')]);
      expect([...seen.keys()]).toEqual([k('a'), k('c')]);
      const rest = await s.kvListByIndex!(spec, { tenantId: 't1', equals: ['open'], afterKey: k('c'), limit: 3 });
      expect(rest.map((r) => r.key)).toEqual([k('d'), k('e'), k('f')]);
      expect(await s.kvListByIndex!(spec, { tenantId: 't3', equals: ['open'], limit: 2 })).toEqual([]);
      // ADR 1220 P9 — the projection, built in the statement (and, for the row with no
      // copy, from `v`): one key per declared path, null where the path is absent.
      const pspec = { ...spec, projection: ['status', 'note', 'missing.deep'] };
      const projected = await s.kvListByIndex!(pspec, { tenantId: 't1', equals: ['open'], limit: 6, project: true });
      expect(projected.map((r) => r.key)).toEqual([k('a'), k('c'), k('d'), k('e'), k('f')]);
      expect(projected.map((r) => JSON.parse(r.value) as unknown)).toEqual([
        { status: 'open', note: null, 'missing.deep': null },
        { status: 'open', note: '\u0000', 'missing.deep': null },
        { status: 'open', note: null, 'missing.deep': null },
        { status: 'open', note: null, 'missing.deep': null },
        { status: 'open', note: 'big', 'missing.deep': null },
      ]);
      // The big row comes back as its projection, never whole.
      expect(Math.max(...projected.map((r) => r.value.length))).toBeLessThan(1024);
      await expect(s.kvListByIndex!(spec, { tenantId: 't1', equals: ['open'], limit: 2, project: true })).rejects.toThrow(/declares no projection/);
    } finally {
      await s.dropHostExtIndex!(hostExtIndexName(spec));
    }
  }],
  ['kvExpiredPage / kvCountExpired: one selection, holds excluded, untenanted kept, keyset by (expires_at, key)', async (s) => {
    // ADR 1221 P2 / D4. The page and the count share one SQL fragment, so a held
    // tenant's expired row is in neither, and a row with no tenant is in both.
    const ns = `c-kxp${uid()}`;
    const k = (id: string) => `hostext:${ns}:${id}`;
    const old1 = '2001-01-01T00:00:00.000Z';
    await s.kvSet(k('a'), '1', { ns, tenantId: 'tA', expiresAt: old1 });
    await s.kvSet(k('g'), '1', { ns, tenantId: 'tA', expiresAt: old1 });          // ties with a: ordered by key
    await s.kvSet(k('b'), '1', { ns, tenantId: 'tH', expiresAt: '2001-01-02T00:00:00.000Z' }); // held
    await s.kvSet(k('c'), '1', { ns, expiresAt: '2001-01-03T00:00:00.000Z' });     // no tenant: kept in the selection
    await s.kvSet(k('d'), '1', { ns, tenantId: 'tA', expiresAt: '2999-01-01T00:00:00.000Z' }); // not expired
    await s.kvSet(k('e'), '1', { ns, tenantId: 'tA' });                              // no expiry
    await s.kvSet(`hostext:${ns}x:z`, '1', { ns: `${ns}x`, tenantId: 'tA', expiresAt: old1 }); // another collection
    const q = { ns, beforeIso: '2020-01-01T00:00:00.000Z', excludeTenants: ['tH'] };
    expect(await s.kvCountExpired!(q)).toBe(3);
    expect(await s.kvCountExpired!({ ...q, excludeTenants: [] })).toBe(4);
    // `untenanted: 'only'` narrows both to the rows D4 has the caller resolve.
    expect(await s.kvCountExpired!({ ...q, untenanted: 'only' })).toBe(1);
    expect((await s.kvExpiredPage!({ ...q, untenanted: 'only', limit: 5 })).map((r) => r.key)).toEqual([k('c')]);
    const p1 = await s.kvExpiredPage!({ ...q, limit: 2 });
    expect(p1.map((r) => r.key)).toEqual([k('a'), k('g')]);
    expect(p1[0]).toMatchObject({ tenantId: 'tA', expiresAt: old1 });
    expect(typeof p1[0]?.updatedAt).toBe('string');
    // ADR 1221 P3 — the version the page read, which the sweep's delete compares.
    let v: number | undefined;
    await s.kvGet(k('a'), (x) => { v = x; });
    expect(p1[0]?.version).toBe(v);
    const last = p1[1]!;
    const p2 = await s.kvExpiredPage!({ ...q, limit: 2, after: { expiresAt: last.expiresAt, key: last.key } });
    expect(p2.map((r) => [r.key, r.tenantId])).toEqual([[k('c'), null]]);
    expect(await s.kvExpiredPage!({ ...q, limit: 2, after: { expiresAt: p2[0]!.expiresAt, key: p2[0]!.key } })).toEqual([]);
  }],
  ['kvListExpiryUnstamped / kvStampExpiryBatch / kvCountExpiryUnstamped: NULL expiry only, keyset by key, stamped only while unchanged', async (s) => {
    // ADR 1220 P4a. The conversion lists rows with no expiry in the named
    // namespaces, then stamps each only while it is still NULL and unchanged.
    const ns = `c-kxs${uid()}`;
    const other = `${ns}x`;
    const k = (id: string) => `hostext:${ns}:${id}`;
    await s.kvSet(k('a'), JSON.stringify({ id: 'a' }), { ns });
    await s.kvSet(k('b'), JSON.stringify({ id: 'b', big: 'x'.repeat(200) }), { ns });
    await s.kvSet(k('c'), JSON.stringify({ id: 'c' }), { ns });
    await s.kvSet(k('d'), '1', { ns, expiresAt: '2999-01-01T00:00:00.000Z' }); // already stamped
    await s.kvSet(`hostext:${other}:z`, '1', { ns: other });                    // not named
    expect(await s.kvCountExpiryUnstamped!([ns])).toBe(3);
    expect(await s.kvCountExpiryUnstamped!([ns, other])).toBe(4);
    const p1 = await s.kvListExpiryUnstamped!({ namespaces: [ns], withValue: [ns], maxBytes: 100, limit: 2 });
    expect(p1.map((r) => r.key)).toEqual([k('a'), k('b')]);
    expect(p1[0]).toMatchObject({ ns, value: JSON.stringify({ id: 'a' }) });
    expect(typeof p1[0]!.version).toBe('number');
    expect(typeof p1[0]!.updatedAt).toBe('string');
    // Over the byte cap: flagged, value not read.
    expect(p1[1]).toMatchObject({ oversize: true });
    expect(p1[1]!.value).toBeUndefined();
    const p2 = await s.kvListExpiryUnstamped!({ namespaces: [ns], limit: 5, after: p1[1]!.key });
    expect(p2.map((r) => r.key)).toEqual([k('c')]);
    expect(p2[0]!.value).toBeUndefined(); // not in withValue
    // A row rewritten after the read is not stamped on the stale reading.
    const [a, b] = p1 as [typeof p1[0], typeof p1[0]];
    await s.kvSet(k('b'), JSON.stringify({ id: 'b', again: true }), { ns });
    const when = '2030-01-01T00:00:00.000Z';
    expect(await s.kvStampExpiryBatch!([
      { key: a!.key, expiresAt: when, expect: { version: a!.version, updatedAt: a!.updatedAt } },
      { key: b!.key, expiresAt: when, expect: { version: b!.version, updatedAt: b!.updatedAt } },
    ])).toBe(1);
    expect(await s.kvCountExpiryUnstamped!([ns])).toBe(2);
    expect(await s.kvGet(k('a'))).toBe(JSON.stringify({ id: 'a' })); // the value is untouched
    // A second stamp of the same row is a no-op: it is no longer NULL.
    expect(await s.kvStampExpiryBatch!([{ key: a!.key, expiresAt: '2040-01-01T00:00:00.000Z', expect: { version: a!.version, updatedAt: a!.updatedAt } }])).toBe(0);
    expect(await s.kvStampExpiryBatch!([])).toBe(0);
  }],
  ['kvClearExpiryBatch: clears expires_at in one namespace, in batches; v, version and updated_at untouched', async (s) => {
    // ADR 1220 P4b. The restamp job clears a namespace's stamps when its window
    // changed; the stamp conversion then stamps them again.
    const ns = `c-kxc${uid()}`;
    const other = `${ns}x`;
    const k = (id: string) => `hostext:${ns}:${id}`;
    const when = '2030-01-01T00:00:00.000Z';
    // Written unstamped and stamped by the conversion's own method, so the
    // version and updated_at read here are the ones a clear must keep.
    for (const id of ['a', 'b', 'c']) await s.kvSet(k(id), JSON.stringify({ id }), { ns });
    await s.kvSet(k('d'), '1', { ns });                                   // left unstamped
    await s.kvSet(`hostext:${other}:z`, '1', { ns: other, expiresAt: when }); // another namespace
    const before = await s.kvListExpiryUnstamped!({ namespaces: [ns], limit: 10 });
    expect(before.map((r) => r.key)).toEqual([k('a'), k('b'), k('c'), k('d')]);
    expect(await s.kvStampExpiryBatch!(before.slice(0, 3).map((r) => ({ key: r.key, expiresAt: when, expect: { version: r.version, updatedAt: r.updatedAt } })))).toBe(3);
    expect(await s.kvCountExpiryUnstamped!([ns])).toBe(1);
    expect(await s.kvClearExpiryBatch!({ ns, limit: 2 })).toBe(2);
    expect(await s.kvCountExpiryUnstamped!([ns])).toBe(3);
    expect(await s.kvClearExpiryBatch!({ ns, limit: 2 })).toBe(1);
    expect(await s.kvClearExpiryBatch!({ ns, limit: 2 })).toBe(0);
    expect(await s.kvCountExpiryUnstamped!([ns])).toBe(4);
    expect(await s.kvCountExpiryUnstamped!([other])).toBe(0);          // untouched
    expect(await s.kvGet(k('a'))).toBe(JSON.stringify({ id: 'a' }));
    // Not a write: version and updated_at are what the stamp guard reads.
    const after = await s.kvListExpiryUnstamped!({ namespaces: [ns], limit: 10 });
    const a0 = before[0]!;
    const a1 = after.find((r) => r.key === k('a'))!;
    expect([a1.version, Date.parse(a1.updatedAt)]).toEqual([a0.version, Date.parse(a0.updatedAt)]);
  }],
  ['kvNamespaceStats groups by the longest registered prefix', async (s, kind) => {
    const p = `hostext:c-kvs${uid()}:`;
    await s.kvSet(`${p}a`, '1234'); await s.kvSet(`${p}sub:b`, '12');
    const stats = await s.kvNamespaceStats!([p, `${p}sub:`]);
    const g = (prefix: string) => stats.groups.find((x) => x.keyPrefix === prefix);
    expect(g(p)).toMatchObject({ kind: 'registered', rows: 1, bytes: 4, maxBytes: 4 });
    expect(g(`${p}sub:`)).toMatchObject({ kind: 'registered', rows: 1, bytes: 2, maxBytes: 2 });
    // Documented per backend: only Postgres reports the table's on-disk size.
    if (kind === 'sqlite') expect(stats.tableBytes).toBeNull();
    else expect(stats.tableBytes).toBeGreaterThan(0);
  }],
  ['stamp backfill: unstamped page, stamp batch, count drops to zero', async (s) => {
    const p = `hostext:c-kvu${uid()}:`;
    await s.kvSet(`${p}a`, '{"tenantId":"tU"}');
    await s.kvSet(`${p}b`, '{"x":1}', { ns: 'already' });
    expect(await s.kvCountUnstamped!([p])).toBe(1);
    // The page starts strictly after the prefix's own lower bound, so it reads this case's rows first.
    const page = (await s.kvListUnstamped!({ after: p, limit: 1 }));
    expect(page).toHaveLength(1);
    expect(page[0]).toMatchObject({ key: `${p}a`, value: '{"tenantId":"tU"}', ns: null });
    const row = page[0]!;
    expect(await s.kvStampBatch!([{ key: row.key, ns: 'c-ns', tenantId: 'tU', expect: { version: row.version, updatedAt: row.updatedAt } }])).toBe(1);
    expect(await s.kvCountUnstamped!([p])).toBe(0);
    // The stamp is not a write: value and version are unchanged.
    let ver = -1;
    expect(await s.kvGet(row.key, (v) => { ver = v; })).toBe('{"tenantId":"tU"}');
    expect(ver).toBe(row.version);
    // KV-3: the ns-only row is listed as tenant-missing.
    const tm = await s.kvListUnstamped!({ after: p, limit: 5, tenantNamespaces: ['already'], tenantOnly: true });
    expect(tm.map((r) => r.key).filter((k) => k.startsWith(p))).toEqual([`${p}b`]);
  }],
  ['JSON copy verification sweep (Postgres only): pages rows that have a copy, keeps a true copy, writes nothing', async (s, kind) => {
    // ADR 1180 D5. A stale copy cannot be made through this interface (every
    // writer keeps the copy equal to v); the real-Postgres file makes one by hand.
    if (kind === 'sqlite') {
      expect(s.kvClearStaleJsonCopyBatch).toBeUndefined();
      return;
    }
    const p = `c-kvv:${uid()}:`;
    await s.kvSet(`${p}a`, '{"a":1}'); await s.kvSet(`${p}b`, '[2]'); await s.kvSet(`${p}c`, 'not json');
    const before = await s.kvGet(`${p}a`);
    const first = await s.kvClearStaleJsonCopyBatch!({ after: p, limit: 1 });
    expect(first).toEqual({ lastKey: `${p}a`, scanned: 1, cleared: 0 });
    const rest = await s.kvClearStaleJsonCopyBatch!({ after: `${p}a`, limit: 1 });
    expect(rest).toMatchObject({ lastKey: `${p}b`, scanned: 1, cleared: 0 });
    expect(await s.kvGet(`${p}a`)).toBe(before);
  }],
  ['JSON copy backfill (Postgres only): list, count over cap, fill, count', async (s, kind) => {
    if (kind === 'sqlite') {
      // Documented: SQLite has no v_json column, so the backfill is not registered there.
      expect([s.kvListWithoutJsonCopy, s.kvFillJsonCopyBatch, s.kvCountWithoutJsonCopy, s.kvCountJsonCopyTooLarge]).toEqual([undefined, undefined, undefined, undefined]);
      return;
    }
    const p = `c-kvj:${uid()}:`;
    // A writer copies an eligible value itself, so a row the backfill still has to
    // do (a pre-P7 row) is made by writing it while the copy's cap is below its size.
    const prev = process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
    process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = '50';
    try {
      await s.kvSet(`${p}a`, `{"big":"${'x'.repeat(300)}"}`);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
      else process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = prev;
    }
    await s.kvSet(`${p}b`, '{"small":1}'); // copied by the writer
    await s.kvSet(`${p}c`, '{not json'); // starts like JSON, cannot be copied
    const mine = (rows: ReadonlyArray<{ key: string }>) => rows.map((r) => r.key).filter((k) => k.startsWith(p));
    expect(mine(await s.kvListWithoutJsonCopy!({ after: p, limit: 10 }))).toEqual([`${p}a`, `${p}c`]);
    // KVJ-1: with a cap the page leaves the big row out, and the count says so.
    expect(mine(await s.kvListWithoutJsonCopy!({ after: p, limit: 10, maxBytes: 100 }))).toEqual([`${p}c`]);
    expect(await s.kvCountJsonCopyTooLarge!({ after: p, upTo: `${p}c`, maxBytes: 100 })).toBe(1);
    const before = await s.kvCountWithoutJsonCopy!();
    expect(before).toBeGreaterThanOrEqual(2);
    // Only the big row fills: `b` already has a copy and `c` is refused (stays NULL).
    expect(await s.kvFillJsonCopyBatch!([`${p}a`, `${p}b`, `${p}c`])).toBe(1);
    expect(await s.kvCountWithoutJsonCopy!()).toBe(before - 1);
    expect(mine(await s.kvListWithoutJsonCopy!({ after: p, limit: 10 }))).toEqual([`${p}c`]);
    expect(await s.kvFillJsonCopyBatch!([`${p}a`])).toBe(0);
    // The copy is not a write: the value reads back unchanged.
    expect(await s.kvGet(`${p}a`)).toBe(`{"big":"${'x'.repeat(300)}"}`);
  }],
  ['listHostExtTenantActivity anchors tenants on a JSON tenantId', async (s) => {
    const p = `c-hxa${uid()}-`;
    await s.kvSet(`hostext:c-hxa:${uid()}`, JSON.stringify({ tenantId: `${p}a` }));
    await s.kvSet(`hostext:c-hxa:${uid()}`, JSON.stringify({ owner: `${p}b` }));
    const rows = await s.listHostExtTenantActivity(p, 10);
    expect(rows.map((r) => r.tenantId)).toEqual([`${p}a`]);
    expect(typeof rows[0]!.lastHostExtAt).toBe('string');
    expect(rows[0]!.lastChatAt).toBeNull();
  }],
];

// ───────────────────────────────────────────────────────────── messaging ──
const ch: RelayChannel = 'whatsapp';
const messaging: PortCases = [
  ['relay device lifecycle: activate → heartbeat → rotate → revoke, each conditional', async (s) => {
    const t = `c-rd-${uid()}`; const id = `relay-${uid()}`;
    expect(await s.getRelayDevice(id)).toBeNull();
    await s.upsertRelayDevice({ relayId: id, tenantId: t, channel: ch, status: 'registered', activationCode: 'CODE', registeredAt: T0 });
    expect(await s.activateRelayDevice(id, 'WRONG', 'h1', '2999-01-01T00:00:00.000Z')).toBe(false);
    expect(await s.activateRelayDevice(id, 'CODE', 'h1', '2999-01-01T00:00:00.000Z')).toBe(true);
    expect(await s.activateRelayDevice(id, 'CODE', 'h1', '2999-01-01T00:00:00.000Z')).toBe(false);
    expect((await s.getRelayDeviceByTokenHash('h1'))?.relayId).toBe(id);
    expect(await s.touchRelayDeviceHeartbeat(id, 'h-wrong', '2026-05-18T11:00:00.000Z')).toBe(false);
    expect(await s.touchRelayDeviceHeartbeat(id, 'h1', '2026-05-18T11:00:00.000Z', 'ok')).toBe(true);
    const dev = await s.getRelayDevice(id);
    expect(dev).toMatchObject({ status: 'active', deviceTokenHash: 'h1', lastReportedStatus: 'ok' });
    expect(new Date(dev!.lastHeartbeatAt!).toISOString()).toBe('2026-05-18T11:00:00.000Z');
    expect(await s.rotateRelayDeviceToken(id, 'h-wrong', 'h2', '2999-01-01T00:00:00.000Z')).toBe(false);
    expect(await s.rotateRelayDeviceToken(id, 'h1', 'h2', '2999-01-01T00:00:00.000Z')).toBe(true);
    expect(await s.getRelayDeviceByTokenHash('h1')).toBeNull();
    expect((await s.listRelayDevices(t)).map((d) => d.relayId)).toEqual([id]);
    expect(await s.listRelayDevices(`${t}-other`)).toEqual([]);
    expect(await s.revokeRelayDevice(id)).toBe(true);
    const revoked = await s.getRelayDevice(id);
    expect(revoked?.status).toBe('revoked');
    expect(revoked?.deviceTokenHash).toBeUndefined();
    // A heartbeat after a revoke cannot resurrect it.
    expect(await s.touchRelayDeviceHeartbeat(id, 'h2', '2026-05-18T12:00:00.000Z')).toBe(false);
    expect(await s.getRelayDeviceByTokenHash('h2')).toBeNull();
  }],
  ['relay outbound queue: oldest first, ack, delete, prune honours legal hold', async (s) => {
    const t = `c-ro-${uid()}`; const held = `c-ro-${uid()}`;
    const id = `relay-${uid()}`; const heldId = `relay-${uid()}`;
    await s.upsertRelayDevice({ relayId: id, tenantId: t, channel: ch, status: 'active', registeredAt: T0 });
    await s.upsertRelayDevice({ relayId: heldId, tenantId: held, channel: ch, status: 'active', registeredAt: T0 });
    const eg = (relayId: string, n: number, at: string) => ({ egressId: `${relayId}-e${n}`, relayId, channel: ch, conversationId: 'c1', text: `m${n}`, enqueuedAt: at, components: [{ id: 'b', label: 'B' }] });
    await s.enqueueRelayOutbound(eg(id, 2, '2001-01-01T00:00:02.000Z'));
    await s.enqueueRelayOutbound(eg(id, 1, '2001-01-01T00:00:01.000Z'));
    await s.enqueueRelayOutbound(eg(id, 3, '2999-01-01T00:00:00.000Z'));
    await s.enqueueRelayOutbound(eg(heldId, 1, '2001-01-01T00:00:01.000Z'));
    const q = await s.listRelayOutbound(id, 10);
    expect(q.map((e) => e.egressId)).toEqual([`${id}-e1`, `${id}-e2`, `${id}-e3`]);
    expect(q[0]!.components).toEqual([{ id: 'b', label: 'B' }]);
    expect(await s.listRelayOutbound(id, 1)).toHaveLength(1);
    expect(await s.ackRelayOutbound(id, [`${id}-e1`, `${heldId}-e1`])).toBe(1);
    const pruned = await s.pruneRelayOutbound('2002-01-01T00:00:00.000Z', [held]);
    const mine = pruned.filter((p) => p.relayId === id || p.relayId === heldId);
    expect(mine).toEqual([{ egressId: `${id}-e2`, relayId: id, channel: ch, tenantId: t }]);
    expect((await s.listRelayOutbound(heldId, 10)).map((e) => e.egressId)).toEqual([`${heldId}-e1`]);
    await s.deleteRelayOutbound(id);
    expect(await s.listRelayOutbound(id, 10)).toEqual([]);
  }],
  ['connectors, sessions, policies: upsert round trip and tenant-filtered lists', async (s) => {
    const t = `c-mc-${uid()}`; const cid = `conn-${uid()}`; const sk = `sess-${uid()}`;
    expect(await s.getMessagingConnector(cid)).toBeNull();
    await s.upsertMessagingConnector({ connectorId: cid, tenantId: t, channel: ch, displayName: 'One', enabled: true, createdAt: T0, updatedAt: T0 });
    await s.upsertMessagingConnector({ connectorId: cid, tenantId: t, channel: ch, displayName: 'Two', enabled: false, createdAt: T0, updatedAt: T0 });
    expect(await s.getMessagingConnector(cid)).toMatchObject({ displayName: 'Two', enabled: false, tenantId: t });
    expect((await s.listMessagingConnectors(t)).map((c) => c.connectorId)).toEqual([cid]);
    expect(await s.listMessagingConnectors(`${t}-x`)).toEqual([]);
    expect((await s.listMessagingConnectors(undefined)).map((c) => c.connectorId)).toContain(cid);

    expect(await s.getMessagingSession(sk)).toBeNull();
    await s.upsertMessagingSession({ sessionKey: sk, tenantId: t, channel: ch, conversationId: 'cv', peerId: 'p', lastInboundAt: T0, messageCount: 1 });
    await s.upsertMessagingSession({ sessionKey: sk, tenantId: t, channel: ch, conversationId: 'cv', peerId: 'p', lastInboundAt: T0, messageCount: 2, lastRunId: 'r1' });
    expect(await s.getMessagingSession(sk)).toMatchObject({ messageCount: 2, lastRunId: 'r1' });
    expect((await s.listMessagingSessions(t)).map((x) => x.sessionKey)).toEqual([sk]);
    expect(await s.listMessagingSessions(`${t}-x`)).toEqual([]);
    expect(await s.deleteMessagingSession(sk)).toBe(true);
    expect(await s.deleteMessagingSession(sk)).toBe(false);
    expect(await s.getMessagingSession(sk)).toBeNull();

    expect(await s.getMessagingPolicy(cid)).toBeNull();
    await s.upsertMessagingPolicy({ connectorId: cid, tenantId: t, dmPolicy: 'pairing', groupPolicy: 'disabled', requireMention: true, updatedAt: T0 });
    await s.upsertMessagingPolicy({ connectorId: cid, tenantId: t, dmPolicy: 'open', groupPolicy: 'allowlist', requireMention: false, updatedAt: T0 });
    expect(await s.getMessagingPolicy(cid)).toMatchObject({ dmPolicy: 'open', groupPolicy: 'allowlist', requireMention: false });
  }],
  ['routing rules and identities: round trip, tenant lists, delete', async (s) => {
    const t = `c-mr-${uid()}`; const rid = `rule-${uid()}`; const iid = `ident-${uid()}`;
    await s.upsertMessagingRoutingRule({ ruleId: rid, tenantId: t, channel: ch, pattern: '^hi', workflowId: 'wf.x', priority: 5, createdAt: T0 });
    // `workflowId` is optional in the record type but NOT NULL in both schemas.
    await s.upsertMessagingRoutingRule({ ruleId: `${rid}-2`, tenantId: `${t}-x`, pattern: '.*', workflowId: 'wf.y', priority: 1, createdAt: T0 });
    const rules = await s.listMessagingRoutingRules(t);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ ruleId: rid, pattern: '^hi', workflowId: 'wf.x', priority: 5, channel: ch });
    expect(await s.deleteMessagingRoutingRule(rid)).toBe(true);
    expect(await s.deleteMessagingRoutingRule(rid)).toBe(false);
    expect(await s.listMessagingRoutingRules(t)).toEqual([]);

    expect(await s.getMessagingIdentity(iid)).toBeNull();
    const peers = [{ channel: ch, peerId: 'p1' }, { channel: 'signal' as const, peerId: 'p2' }];
    await s.upsertMessagingIdentity({ identityId: iid, tenantId: t, displayName: 'Ada', peers, createdAt: T0, updatedAt: T0 });
    expect(await s.getMessagingIdentity(iid)).toMatchObject({ identityId: iid, displayName: 'Ada', peers });
    expect((await s.listMessagingIdentities(t)).map((i) => i.identityId)).toEqual([iid]);
    expect(await s.listMessagingIdentities(`${t}-x`)).toEqual([]);
    expect(await s.deleteMessagingIdentity(iid)).toBe(true);
    expect(await s.deleteMessagingIdentity(iid)).toBe(false);
  }],
  ['routing rules: a rule with neither a workflow nor an agent is refused, on insert and on update (MSG-2)', async (s) => {
    const t = `c-mt-${uid()}`; const id = uid();
    const base = { ruleId: id, tenantId: t, pattern: 'hi', priority: 0, createdAt: T0 };
    await expect(s.upsertMessagingRoutingRule(base)).rejects.toThrow(/messaging_routing_rules_target/);
    expect(await s.listMessagingRoutingRules(t)).toEqual([]);
    expect(await s.upsertMessagingRoutingRule({ ...base, agentId: 'agent.x' })).toBe(true);
    await expect(s.upsertMessagingRoutingRule({ ...base, pattern: 'bye' })).rejects.toThrow(/messaging_routing_rules_target/);
    expect((await s.listMessagingRoutingRules(t)).map((r) => [r.pattern, r.agentId])).toEqual([['hi', 'agent.x']]);
  }],
  ['messaging upserts: an id of another tenant is not saved over, and the owner still can', async (s) => {
    const t = `c-mo-${uid()}`; const u = `c-mo-${uid()}`; const id = uid();
    const connector = { connectorId: id, channel: ch, displayName: 'One', enabled: true, createdAt: T0, updatedAt: T0 };
    expect(await s.upsertMessagingConnector({ ...connector, tenantId: t })).toBe(true);
    expect(await s.upsertMessagingConnector({ ...connector, tenantId: u, displayName: 'Two', enabled: false })).toBe(false);
    expect(await s.getMessagingConnector(id)).toMatchObject({ tenantId: t, displayName: 'One', enabled: true });
    expect(await s.upsertMessagingConnector({ ...connector, tenantId: t, displayName: 'Three' })).toBe(true);
    expect((await s.getMessagingConnector(id))?.displayName).toBe('Three');

    const session = { sessionKey: id, channel: ch, conversationId: 'cv', peerId: 'p', lastInboundAt: T0, messageCount: 1 };
    expect(await s.upsertMessagingSession({ ...session, tenantId: t })).toBe(true);
    expect(await s.upsertMessagingSession({ ...session, tenantId: u, peerId: 'q', messageCount: 9 })).toBe(false);
    expect(await s.getMessagingSession(id)).toMatchObject({ tenantId: t, peerId: 'p', messageCount: 1 });
    expect(await s.upsertMessagingSession({ ...session, tenantId: t, messageCount: 2 })).toBe(true);

    const policy = { connectorId: id, dmPolicy: 'pairing' as const, groupPolicy: 'disabled' as const, requireMention: true, updatedAt: T0 };
    expect(await s.upsertMessagingPolicy({ ...policy, tenantId: t })).toBe(true);
    expect(await s.upsertMessagingPolicy({ ...policy, tenantId: u, dmPolicy: 'open' })).toBe(false);
    expect(await s.getMessagingPolicy(id)).toMatchObject({ tenantId: t, dmPolicy: 'pairing' });
    expect(await s.upsertMessagingPolicy({ ...policy, tenantId: t, dmPolicy: 'allowlist' })).toBe(true);

    const rule = { ruleId: id, pattern: 'one', workflowId: 'wf.x', priority: 5, createdAt: T0 };
    expect(await s.upsertMessagingRoutingRule({ ...rule, tenantId: t })).toBe(true);
    expect(await s.upsertMessagingRoutingRule({ ...rule, tenantId: u, pattern: 'two' })).toBe(false);
    expect((await s.listMessagingRoutingRules(t)).map((r) => r.pattern)).toEqual(['one']);
    expect(await s.listMessagingRoutingRules(u)).toEqual([]);
    expect(await s.upsertMessagingRoutingRule({ ...rule, tenantId: t, pattern: 'three' })).toBe(true);

    const identity = { identityId: id, displayName: 'Ada', peers: [{ channel: ch, peerId: 'p1' }], createdAt: T0, updatedAt: T0 };
    expect(await s.upsertMessagingIdentity({ ...identity, tenantId: t })).toBe(true);
    expect(await s.upsertMessagingIdentity({ ...identity, tenantId: u, displayName: 'Bob' })).toBe(false);
    expect(await s.getMessagingIdentity(id)).toMatchObject({ tenantId: t, displayName: 'Ada' });
    expect(await s.upsertMessagingIdentity({ ...identity, tenantId: t, displayName: 'Cy' })).toBe(true);
  }],
  ['delivery log: filters, and the three delete paths stay inside their tenant', async (s) => {
    const t = `c-dl-${uid()}`; const u = `c-dl-${uid()}`;
    const row = (n: string, tenantId: string, over: Record<string, unknown> = {}) => ({
      logId: `${tenantId}-${n}`, tenantId, channel: ch, direction: 'outbound' as const, conversationId: 'conv', status: 'sent', at: '2026-05-18T10:00:00.000Z', ...over,
    });
    await s.appendDeliveryLog(row('1', t, { relayId: 'r1' }));
    await s.appendDeliveryLog(row('2', t, { direction: 'inbound', status: 'received', conversationId: 'conv2' }));
    await s.appendDeliveryLog(row('3', t, { at: '2001-01-01T00:00:00.000Z', conversationId: 'old' }));
    await s.appendDeliveryLog(row('1', u, { relayId: 'r1' }));
    await s.appendDeliveryLog(row('2', u, { at: '2001-01-01T00:00:00.000Z' }));
    expect((await s.listDeliveryLog({ tenantId: t })).map((r) => r.logId).sort()).toEqual([`${t}-1`, `${t}-2`, `${t}-3`]);
    expect((await s.listDeliveryLog({ tenantId: t, direction: 'inbound' })).map((r) => r.logId)).toEqual([`${t}-2`]);
    expect((await s.listDeliveryLog({ tenantId: t, status: 'sent', limit: 10 })).map((r) => r.logId).sort()).toEqual([`${t}-1`, `${t}-3`]);
    expect(await s.listDeliveryLog({ tenantId: t, channel: 'discord' })).toEqual([]);
    // `u` is under legal hold: the prune leaves its old row.
    expect(await s.pruneDeliveryLog('2002-01-01T00:00:00.000Z', [u])).toBeGreaterThanOrEqual(1);
    expect((await s.listDeliveryLog({ tenantId: t })).map((r) => r.logId).sort()).toEqual([`${t}-1`, `${t}-2`]);
    expect((await s.listDeliveryLog({ tenantId: u })).map((r) => r.logId).sort()).toEqual([`${u}-1`, `${u}-2`]);
    expect(await s.deleteDeliveryLogForConversation(t, 'conv2')).toBe(1);
    expect(await s.deleteDeliveryLogForRelay(t, 'r1')).toBe(1);
    expect(await s.listDeliveryLog({ tenantId: t })).toEqual([]);
    expect((await s.listDeliveryLog({ tenantId: u })).map((r) => r.logId).sort()).toEqual([`${u}-1`, `${u}-2`]);
  }],
  ['turns: newest `limit`, oldest → newest, tenant-guarded', async (s) => {
    const t = `c-tu-${uid()}`; const sk = `sess-${uid()}`;
    for (let i = 1; i <= 3; i++) {
      await s.appendMessagingTurn({ turnId: `${sk}-${i}`, sessionKey: sk, tenantId: t, role: i % 2 ? 'user' : 'assistant', content: `m${i}`, at: `2026-05-18T10:00:0${i}.000Z` });
    }
    expect((await s.listMessagingTurns(sk, 2, t)).map((x) => x.content)).toEqual(['m2', 'm3']);
    expect(await s.listMessagingTurns(sk, 10, `${t}-other`)).toEqual([]);
  }],
  ['pairings and allowlist: lookup by code / peer, connector lists, delete', async (s) => {
    const t = `c-pa-${uid()}`; const cid = `conn-${uid()}`; const pid = `pair-${uid()}`;
    await s.appendMessagingPairing({ pairingId: pid, connectorId: cid, tenantId: t, channel: ch, peerId: 'p', code: 'C0DE', expiresAt: '2999-01-01T00:00:00.000Z', createdAt: T0 });
    expect((await s.getMessagingPairingByCode(cid, 'C0DE'))?.pairingId).toBe(pid);
    expect(await s.getMessagingPairingByCode(`${cid}-x`, 'C0DE')).toBeNull();
    expect((await s.listMessagingPairings(cid)).map((p) => p.pairingId)).toEqual([pid]);
    expect((await s.listMessagingPairings(undefined)).map((p) => p.pairingId)).toContain(pid);
    expect(await s.deleteMessagingPairing(pid)).toBe(true);
    expect(await s.deleteMessagingPairing(pid)).toBe(false);
    expect(await s.getMessagingPairingByCode(cid, 'C0DE')).toBeNull();

    expect(await s.getMessagingAllowlist(cid, ch, 'p')).toBeNull();
    await s.addMessagingAllowlist({ entryId: `al-${uid()}`, connectorId: cid, tenantId: t, channel: ch, peerId: 'p', addedAt: T0 });
    expect(await s.getMessagingAllowlist(cid, ch, 'p')).toMatchObject({ connectorId: cid, peerId: 'p', tenantId: t });
    expect(await s.getMessagingAllowlist(cid, 'signal', 'p')).toBeNull();
    expect((await s.listMessagingAllowlist(cid)).map((e) => e.peerId)).toEqual(['p']);
    expect((await s.listMessagingAllowlist(undefined)).map((e) => e.connectorId)).toContain(cid);
    expect(await s.deleteMessagingAllowlist(cid, ch, 'p')).toBe(true);
    expect(await s.deleteMessagingAllowlist(cid, ch, 'p')).toBe(false);
    expect(await s.listMessagingAllowlist(cid)).toEqual([]);
  }],
];

// ──────────────────────────────────────────────────────────────── agents ──
function mkAgent(agentId: string, tenantId: string, over: Partial<UserAgentRecord> = {}): UserAgentRecord {
  return {
    agentId, tenantId, persona: 'helper', modelClass: 'fast', systemPrompt: 'be brief', toolAllowlist: ['t1'],
    memoryShape: { scratchpad: true, conversation: false, longTerm: false }, createdAt: T0, ...over,
  };
}
const agents: PortCases = [
  ['user agents: insert, tenant-scoped get/list, CAS update, delete', async (s) => {
    const t = `c-ua-${uid()}`; const id = `agent-${uid()}`;
    const rec = mkAgent(id, t);
    await s.insertUserAgent(rec);
    expect(await s.getUserAgent(t, id)).toMatchObject({ agentId: id, systemPrompt: 'be brief', toolAllowlist: ['t1'] });
    expect(await s.getUserAgent(`${t}-x`, id)).toBeNull();
    expect((await s.getUserAgentAnyTenant(id))?.tenantId).toBe(t);
    expect((await s.listUserAgents(t)).map((a) => a.agentId)).toEqual([id]);
    expect(await s.listUserAgents(`${t}-x`)).toEqual([]);
    expect((await s.listAllUserAgents()).map((a) => a.agentId)).toContain(id);
    // The expected tenant is in the predicate: a wrong tenant matches nothing.
    expect(await s.updateUserAgent(`${t}-x`, { ...rec, systemPrompt: 'hijack' })).toBe(false);
    const edited = { ...rec, systemPrompt: 'v2' };
    expect(await s.updateUserAgent(t, edited, rec)).toBe(true);
    // A stale `expected` loses the compare-and-swap.
    expect(await s.updateUserAgent(t, { ...rec, systemPrompt: 'v3' }, rec)).toBe(false);
    expect((await s.getUserAgent(t, id))?.systemPrompt).toBe('v2');
    expect(await s.deleteUserAgent(`${t}-x`, id)).toBe(false);
    expect(await s.deleteUserAgent(t, id)).toBe(true);
    expect(await s.getUserAgent(t, id)).toBeNull();
  }],
  ['agent run activity: attributed runs by roster, orphans removed', async (s) => {
    const t = `c-ara-${uid()}`;
    const r1 = mkRun(`c-ara-${uid()}`, { tenantId: t, status: 'running' });
    const r2 = mkRun(`c-ara-${uid()}`, { tenantId: t, status: 'completed' });
    await s.insertRun(r1); await s.insertRun(r2);
    await s.recordAgentRunAttribution({ runId: r1.runId, tenantId: t, rosterId: 'ros1', source: 'kanban', createdAt: T0 });
    await s.recordAgentRunAttribution({ runId: r1.runId, tenantId: t, rosterId: 'ros1', source: 'kanban', createdAt: T0 });
    await s.recordAgentRunAttribution({ runId: r2.runId, tenantId: t, rosterId: 'ros2', source: 'schedule', createdAt: T0 });
    expect((await s.listAgentRunActivity({ tenantId: t })).map((r) => r.runId).sort()).toEqual([r1.runId, r2.runId].sort());
    expect((await s.listAgentRunActivity({ tenantId: t, rosterId: 'ros1' })).map((r) => r.runId)).toEqual([r1.runId]);
    expect((await s.listAgentRunActivity({ tenantId: t, status: 'completed' })).map((r) => r.runId)).toEqual([r2.runId]);
    expect(await s.listAgentRunActivity({ tenantId: `${t}-x` })).toEqual([]);
    // ADR 1222 D3/D4: an attribution for a run that does not exist is refused
    // (run_not_found) on both backends instead of writing an orphan. The sweep
    // of orphans that predate the check is witnessed with the check off in
    // `adr1222-run-children.test.ts`.
    await expect(s.recordAgentRunAttribution({ runId: `gone-${uid()}`, tenantId: t, rosterId: 'ros3', source: 'heartbeat', createdAt: T0 }))
      .rejects.toMatchObject({ code: 'run_not_found' });
    await s.deleteOrphanAgentRunActivity();
    expect(await s.deleteOrphanAgentRunActivity()).toBe(0);
  }],
];

// ────────────────────────────────────────────────────────── host, pubsub ──
const host: PortCases = [
  ['app meta: absent is null, set overwrites', async (s) => {
    const k = `c-meta-${uid()}`;
    expect(await s.getAppMeta(k)).toBeNull();
    await s.setAppMeta(k, 'v1');
    await s.setAppMeta(k, 'v2');
    expect(await s.getAppMeta(k)).toBe('v2');
  }],
  ['withMigrationLock runs the callback and returns its value, serially', async (s) => {
    const order: string[] = [];
    const a = s.withMigrationLock!(async () => { order.push('a1'); await new Promise((r) => setTimeout(r, 30)); order.push('a2'); return 'A'; });
    const b = s.withMigrationLock!(async () => { order.push('b1'); return 'B'; });
    expect(await Promise.all([a, b])).toEqual(['A', 'B']);
    // Mutual exclusion: the second holder starts only after the first returns.
    expect(order).toEqual(['a1', 'a2', 'b1']);
  }],
  ['dbIsolationPosture names its backend', async (s, kind) => {
    const posture = await s.dbIsolationPosture!();
    expect(posture.backend).toBe(kind);
  }],
];
const pubsub: PortCases = [
  ['publish reaches a subscriber of the channel only; unsubscribe stops it', async (s) => {
    const chan = `c_ps_${uid().replace(/-/g, '')}`;
    const got: string[] = []; const other: string[] = [];
    const unsub = await s.subscribe(chan, (p) => got.push(p));
    const unsubOther = await s.subscribe(`${chan}_x`, (p) => other.push(p));
    await s.publish(chan, 'hello');
    await expect.poll(() => got, { timeout: 5_000 }).toEqual(['hello']);
    await unsub();
    await s.publish(chan, 'after');
    await s.publish(`${chan}_x`, 'mark');
    await expect.poll(() => other, { timeout: 5_000 }).toEqual(['mark']);
    expect(got).toEqual(['hello']);
    await unsubOther();
  }],
];
const audit: PortCases = [
  ['countAuditRows grows with appendAudit', async (s) => {
    const before = await s.countAuditRows();
    await s.appendAudit({ timestamp: T0, principalId: 'p', action: 'contract.count', resource: `c:${uid()}`, outcome: 'success' });
    expect(await s.countAuditRows()).toBe(before + 1);
  }],
  ['listAudit reads back by resource, action prefix and tenant', async (s) => {
    const res = `c:${uid()}`; const t = `c-au-${uid()}`;
    await s.appendAudit({ timestamp: '2026-05-18T10:00:01.000Z', principalId: 'p', action: 'contract.one', resource: res, outcome: 'success', payload: { a: 1 }, tenantId: t });
    await s.appendAudit({ timestamp: '2026-05-18T10:00:02.000Z', principalId: 'p', action: 'other.two', resource: res, outcome: 'failure', tenantId: t });
    const rows = await s.listAudit({ resource: res });
    expect(rows.map((r) => r.action).sort()).toEqual(['contract.one', 'other.two']);
    expect((await s.listAudit({ resource: res, actionPrefix: 'contract.' })).map((r) => [r.action, r.outcome, r.payload])).toEqual([['contract.one', 'success', { a: 1 }]]);
    expect((await s.listAudit({ resource: res, tenantId: `${t}-x` }))).toEqual([]);
    expect((await s.listAudit({ resource: res, tenantId: t })).length).toBe(2);
  }],
];

// ────────────────────────────────────────────────────────────── dispatch ──
const dispatch: PortCases = [
  ['run execution fence: claimed, held, renew only by owner, not-runnable, missing', async (s) => {
    const r = mkRun(`c-fx-${uid()}`, { status: 'running' });
    await s.insertRun(r);
    expect(await s.claimRunExecution(r.runId, 'w1', 1_000, 61_000)).toBe('claimed');
    expect(await s.claimRunExecution(r.runId, 'w2', 2_000, 62_000)).toBe('held');
    expect(await s.renewRunDispatchLeaseIfOwner(r.runId, 'w2', 99_000)).toBe(false);
    expect(await s.renewRunDispatchLeaseIfOwner(r.runId, 'w1', 99_000)).toBe(true);
    expect(await s.getRun(r.runId)).toMatchObject({ dispatchOwner: 'w1', dispatchLeaseExpiresAt: 99_000 });
    // An expired lease is taken over (crash recovery).
    expect(await s.claimRunExecution(r.runId, 'w2', 100_000, 160_000)).toBe('claimed');
    expect(await s.renewRunDispatchLeaseIfOwner(r.runId, 'w1', 200_000)).toBe(false);
    // The unconditional stamp, and clearing it.
    await s.setRunDispatchLease(r.runId, null, null);
    expect((await s.getRun(r.runId))?.dispatchOwner ?? null).toBeNull();
    await s.setRunDispatchLease(r.runId, 'w3', 5);
    expect(await s.getRun(r.runId)).toMatchObject({ dispatchOwner: 'w3', dispatchLeaseExpiresAt: 5 });
    await s.updateRun(r.runId, { status: 'completed' });
    expect(await s.claimRunExecution(r.runId, 'w4', 1, 2)).toBe('not-runnable');
    expect(await s.claimRunExecution(`nope-${uid()}`, 'w4', 1, 2)).toBe('missing');
    expect(await s.renewRunDispatchLeaseIfOwner(`nope-${uid()}`, 'w4', 2)).toBe(false);
  }],
  ['run execution fence: a resume claims only the run it read, once', async (s) => {
    const r = mkRun(`c-fs-${uid()}`, { status: 'waiting-approval' });
    await s.insertRun(r);
    const none = { status: 'waiting-approval' as const };
    const one = { ...none, schedulerSnapshot: '{"n":1}' };
    expect(await s.claimRunExecution(r.runId, 'w1', 1_000, 61_000, one), 'it has no snapshot').toBe('held');
    await s.updateRun(r.runId, { schedulerSnapshot: one.schedulerSnapshot });
    expect(await s.claimRunExecution(r.runId, 'w1', 1_000, 61_000, none), 'it has one now').toBe('held');
    expect(await s.claimRunExecution(r.runId, 'w1', 1_000, 61_000, { ...one, status: 'waiting-input' })).toBe('held');
    expect((await s.getRun(r.runId))?.status, 'a refused claim changes nothing').toBe('waiting-approval');
    expect(await s.claimRunExecution(r.runId, 'w1', 1_000, 61_000, one)).toBe('claimed');
    expect(await s.getRun(r.runId)).toMatchObject({ status: 'running', dispatchOwner: 'w1', dispatchLeaseExpiresAt: 61_000 });
    expect(await s.claimRunExecution(r.runId, 'w2', 2_000, 62_000, one), 'a second resume from the same read').toBe('held');
    // Without a read to compare, the status stays as it is.
    await s.updateRun(r.runId, { status: 'waiting-approval' });
    expect(await s.claimRunExecution(r.runId, 'w3', 3_000, 63_000)).toBe('claimed');
    expect((await s.getRun(r.runId))?.status).toBe('waiting-approval');
  }],
  ['claimOrphanedRuns claims stale unleased pending/running runs and leases them', async (s) => {
    const stale = mkRun(`c-orph-${uid()}`, { status: 'running', createdAt: '1999-01-01T00:00:00.000Z' });
    const done = mkRun(`c-orph-${uid()}`, { status: 'completed', createdAt: '1999-01-01T00:00:00.000Z' });
    const fresh = mkRun(`c-orph-${uid()}`, { status: 'running', createdAt: '2999-01-01T00:00:00.000Z' });
    for (const r of [stale, done, fresh]) await s.insertRun(r);
    const now = Date.now();
    const got = (await s.claimOrphanedRuns('wo', now, '2000-01-01T00:00:00.000Z', 60_000, 10_000)).map((r) => r.runId);
    expect(got).toContain(stale.runId);
    expect(got).not.toContain(done.runId);
    expect(got).not.toContain(fresh.runId);
    expect(await s.getRun(stale.runId)).toMatchObject({ dispatchOwner: 'wo', dispatchLeaseExpiresAt: now + 60_000 });
    // Leased now: a second sweep inside the lease does not take it again.
    expect((await s.claimOrphanedRuns('wo2', now + 1, '2000-01-01T00:00:00.000Z', 60_000, 10_000)).map((r) => r.runId)).not.toContain(stale.runId);
  }],
  ['dispatch outbox: dead rows list, stats count them, redrive is a one-shot CAS', async (s) => {
    const r = mkRun(`c-dox-${uid()}`);
    await s.insertRun(r, { dispatchOutbox: { nextAttemptAt: 1 } });
    const before = await s.dispatchOutboxStats();
    expect(before.pending).toBeGreaterThanOrEqual(1);
    expect((await s.listDispatchOutbox({ status: 'pending', limit: 10_000 })).map((x) => x.runId)).toContain(r.runId);
    expect(await s.redriveDispatchOutbox(r.runId, 5, 'not dead')).toBe(false);
    await s.rescheduleDispatchOutbox(r.runId, 9, true, 'gave up');
    const after = await s.dispatchOutboxStats();
    expect(after.dead).toBe(before.dead + 1);
    expect(after.pending).toBe(before.pending - 1);
    expect((await s.listDispatchOutbox({ status: 'dead', limit: 10_000 })).map((x) => x.runId)).toContain(r.runId);
    expect(await s.redriveDispatchOutbox(r.runId, 7, 'operator redrive')).toBe(true);
    expect(await s.redriveDispatchOutbox(r.runId, 7, 'second redrive')).toBe(false);
    expect(await s.getDispatchOutbox(r.runId)).toMatchObject({ status: 'pending', attempts: 0, nextAttemptAt: 7, lastError: 'operator redrive' });
    expect(await s.redriveDispatchOutbox(`nope-${uid()}`, 1, 'x')).toBe(false);
  }],
  ['outbox claim → complete: due rows only, leased rows hidden, complete is idempotent', async (s) => {
    const r = mkRun(`c-doc-${uid()}`);
    const at = 2_000_000 + Math.floor(Math.random() * 1e6);
    await s.insertRun(r, { dispatchOutbox: { nextAttemptAt: at } });
    const mine = async (w: string, now: number) => (await s.claimDispatchOutbox(w, now, 60_000, 10_000)).map((x) => x.runId).filter((id) => id === r.runId);
    expect(await mine('w1', at - 1)).toEqual([]);
    expect(await mine('w1', at)).toEqual([r.runId]);
    expect((await s.getDispatchOutbox(r.runId))?.claimedBy).toBe('w1');
    expect(await mine('w2', at + 1)).toEqual([]);
    await s.completeDispatchOutbox(r.runId);
    expect(await s.getDispatchOutbox(r.runId)).toBeNull();
    await s.completeDispatchOutbox(r.runId);
  }],
];

// ──────────────────────────────────────────────────────────────── events ──
const events: PortCases = [
  ['appendEventsBatch continues the sequence; runLogClosedBy reports the closer', async (s) => {
    const r = mkRun(`c-evb-${uid()}`);
    await s.insertRun(r);
    expect(await s.runLogClosedBy!(r.runId)).toBeNull();
    const first = await s.appendEvent({ runId: r.runId, type: 'run.started', payload: {}, timestamp: T0, eventId: `${r.runId}-1` });
    const batch = await s.appendEventsBatch([
      { runId: r.runId, type: 'node.started', payload: { n: 1 }, timestamp: T0, eventId: `${r.runId}-2`, nodeId: 'a' },
      { runId: r.runId, type: 'run.completed', payload: {}, timestamp: T0, eventId: `${r.runId}-3` },
    ]);
    expect(batch.map((e) => e.sequence)).toEqual([first.sequence + 1, first.sequence + 2]);
    expect((await s.listEvents(r.runId)).map((e) => e.type)).toEqual(['run.started', 'node.started', 'run.completed']);
    expect(await s.getMaxSequence(r.runId)).toBe(first.sequence + 2);
    expect(await s.runLogClosedBy!(r.runId)).toBe('run.completed');
    expect(await s.runLogClosedBy!(`nope-${uid()}`)).toBeNull();
  }],
  ['annotations: per-run side store, insertion order, other runs unaffected', async (s) => {
    const r = mkRun(`c-ann-${uid()}`);
    await s.insertRun(r);
    await s.insertAnnotation({ annotationId: `${r.runId}-a1`, runId: r.runId, tenantId: r.tenantId, payload: { note: 'one' }, createdAt: '2026-05-18T10:00:01.000Z' });
    await s.insertAnnotation({ annotationId: `${r.runId}-a2`, runId: r.runId, tenantId: r.tenantId, payload: { note: 'two' }, createdAt: '2026-05-18T10:00:02.000Z' });
    const got = await s.listAnnotations(r.runId);
    expect(got.map((a) => [a.annotationId, a.payload])).toEqual([[`${r.runId}-a1`, { note: 'one' }], [`${r.runId}-a2`, { note: 'two' }]]);
    expect(await s.listAnnotations(`nope-${uid()}`)).toEqual([]);
    // The side store is not the event log.
    expect(await s.listEvents(r.runId)).toEqual([]);
  }],
  ['findFirstEventByPayload: first of the type, newest-first, node filter, key grammar', async (s) => {
    const r = mkRun(`c-ff-${uid()}`);
    await s.insertRun(r);
    const ev = (n: number, type: string, payload: Record<string, unknown>, nodeId?: string) => ({ runId: r.runId, type, payload, timestamp: T0, eventId: `${r.runId}-${n}`, ...(nodeId ? { nodeId } : {}) });
    await s.appendEvent(ev(1, 'node.completed', { artifactId: 'x' }));
    await s.appendEvent(ev(2, 'artifact.created', { artifactId: 'x', n: 2 }, 'a'));
    await s.appendEvent(ev(3, 'artifact.created', { artifactId: 'x', n: 3 }, 'b'));
    expect((await s.findFirstEventByPayload(r.runId, 'artifact.created', 'artifactId', 'x'))?.eventId).toBe(`${r.runId}-2`);
    expect((await s.findFirstEventByPayload(r.runId, 'artifact.created', 'artifactId', 'x', { newestFirst: true }))?.eventId).toBe(`${r.runId}-3`);
    expect((await s.findFirstEventByPayload(r.runId, 'artifact.created', 'artifactId', 'x', { nodeId: 'b' }))?.eventId).toBe(`${r.runId}-3`);
    expect(await s.findFirstEventByPayload(r.runId, 'artifact.created', 'artifactId', 'none')).toBeNull();
    await expect(s.findFirstEventByPayload(r.runId, 'artifact.created', "k') OR 1=1 --", 'x')).rejects.toThrow(/invalid payload key/);
  }],
];

// ──────────────────────────────────────────────────────────── interrupts ──
const interrupts: PortCases = [
  ['by node, by resume key, open lists across runs and per tenant', async (s) => {
    const t = `c-int-${uid()}`;
    const r = mkRun(`c-int-${uid()}`, { tenantId: t });
    await s.insertRun(r);
    const at = new Date(Date.UTC(1990, 0, 1) + Math.floor(Math.random() * 1e9)).toISOString();
    const mk = (n: string, data: Record<string, unknown>) => ({ interruptId: `${r.runId}-${n}`, runId: r.runId, nodeId: 'gate', kind: 'approval' as const, token: `${r.runId}-tok-${n}`, data, createdAt: at });
    await s.insertInterrupt(mk('k1', { __resumeKey: 'k1' }));
    await s.resolveInterrupt(`${r.runId}-k1`, { ok: 1 }, T0);
    await s.insertInterrupt(mk('k2', { __resumeKey: 'k2' }));
    expect((await s.getInterruptByNode(r.runId, 'gate'))?.interruptId).toBe(`${r.runId}-k2`);
    // Asked at the same moment: the greater id counts as the newer one.
    await s.insertInterrupt(mk('k0', { __resumeKey: 'k0' }));
    expect((await s.getInterruptByNode(r.runId, 'gate'))?.interruptId).toBe(`${r.runId}-k2`);
    await s.resolveInterrupt(`${r.runId}-k0`, { ok: 0 }, T0);
    expect(await s.getInterruptByNode(r.runId, 'no-node')).toBeNull();
    expect((await s.getResolvedInterruptByKey(r.runId, 'gate', 'k1'))?.interruptId).toBe(`${r.runId}-k1`);
    // k2 is open, not resolved: the served-by-key read does not return it.
    expect(await s.getResolvedInterruptByKey(r.runId, 'gate', 'k2')).toBeNull();
    const all = await s.listOpenInterruptsAll(10_000, { after: { createdAt: new Date(Date.parse(at) - 1).toISOString(), interruptId: '' } });
    expect(all.map((i) => i.interruptId)).toContain(`${r.runId}-k2`);
    expect(all.map((i) => i.interruptId)).not.toContain(`${r.runId}-k1`);
    expect((await s.listOpenInterruptsForTenant!(t, 10)).map((i) => i.interruptId)).toEqual([`${r.runId}-k2`]);
    expect(await s.listOpenInterruptsForTenant!(`${t}-x`, 10)).toEqual([]);
  }],
  ['insert → get by id and token → resolve; open list per run; absent is null', async (s) => {
    const r = mkRun(`c-intb-${uid()}`);
    await s.insertRun(r);
    const mk = (n: string) => ({ interruptId: `${r.runId}-${n}`, runId: r.runId, nodeId: n, kind: 'approval' as const, token: `${r.runId}-tok-${n}`, data: { q: n }, createdAt: T0 });
    await s.insertInterrupt(mk('a')); await s.insertInterrupt(mk('b'));
    expect(await s.getInterrupt(`${r.runId}-a`)).toMatchObject({ runId: r.runId, nodeId: 'a', data: { q: 'a' } });
    expect((await s.getInterruptByToken(`${r.runId}-tok-b`))?.interruptId).toBe(`${r.runId}-b`);
    expect(await s.getInterrupt(`nope-${uid()}`)).toBeNull();
    expect(await s.getInterruptByToken(`nope-${uid()}`)).toBeNull();
    await s.resolveInterrupt(`${r.runId}-a`, { decision: 'approve' }, '2026-05-18T11:00:00.000Z');
    expect(await s.getInterrupt(`${r.runId}-a`)).toMatchObject({ resolvedAt: '2026-05-18T11:00:00.000Z', resolvedValue: { decision: 'approve' } });
    expect(await s.getInterruptByNode(r.runId, 'a'), 'by node: open ones only').toBeNull();
    expect((await s.getInterruptByNode(r.runId, 'a', { includeResolved: true }))?.interruptId).toBe(`${r.runId}-a`);
    expect((await s.listOpenInterrupts(r.runId)).map((i) => i.interruptId)).toEqual([`${r.runId}-b`]);
    expect(await s.listOpenInterrupts(`nope-${uid()}`)).toEqual([]);
  }],
];

// ─────────────────────────────────────────────────────────── idempotency ──
const idempotency: PortCases = [
  ['HTTP ledger: claim → in-flight → complete → replay; mismatch; release; tenant-keyed', async (s) => {
    const key = `c-idr-${uid()}`; const t = `c-idr-${uid()}`;
    const base = { endpoint: 'POST:/contract', key, requestDigest: 'd1', createdAt: new Date().toISOString(), leaseMs: 60_000 };
    const c1 = await s.claimIdempotentResponse({ ...base, tenantId: t });
    expect(c1.outcome).toBe('claimed');
    if (c1.outcome !== 'claimed') return;
    expect((await s.claimIdempotentResponse({ ...base, tenantId: t })).outcome).toBe('in-flight');
    // Another tenant's same key is its own claim.
    expect((await s.claimIdempotentResponse({ ...base, tenantId: `${t}-other` })).outcome).toBe('claimed');
    expect(await s.completeIdempotentResponse({ tenantId: t, endpoint: base.endpoint, key, responseStatus: 201, responseBody: '{"ok":1}', updatedAt: base.createdAt, claimToken: 'not-mine' })).toBe(false);
    expect(await s.completeIdempotentResponse({ tenantId: t, endpoint: base.endpoint, key, responseStatus: 201, responseBody: '{"ok":1}', updatedAt: base.createdAt, claimToken: c1.claimToken })).toBe(true);
    expect(await s.claimIdempotentResponse({ ...base, tenantId: t })).toEqual({ outcome: 'replay', responseStatus: 201, responseBody: '{"ok":1}' });
    expect((await s.claimIdempotentResponse({ ...base, tenantId: t, requestDigest: 'd2' })).outcome).not.toBe('claimed');
    // Release refuses a completed row.
    await s.releaseIdempotentResponse({ tenantId: t, endpoint: base.endpoint, key, claimToken: c1.claimToken });
    expect((await s.claimIdempotentResponse({ ...base, tenantId: t })).outcome).toBe('replay');
    // Release of a pending claim frees the key.
    const k2 = `${key}-2`;
    const c2 = await s.claimIdempotentResponse({ ...base, key: k2, tenantId: t });
    if (c2.outcome !== 'claimed') throw new Error('expected a claim');
    await s.releaseIdempotentResponse({ tenantId: t, endpoint: base.endpoint, key: k2, claimToken: c2.claimToken });
    expect((await s.claimIdempotentResponse({ ...base, key: k2, tenantId: t })).outcome).toBe('claimed');
  }],
  ['HTTP ledger prune and fire-once prune remove only rows older than the cutoff', async (s) => {
    const t = `c-idp-${uid()}`;
    const old = { tenantId: t, endpoint: 'POST:/contract', key: `old-${uid()}`, requestDigest: 'd', createdAt: '1999-01-01T00:00:00.000Z', leaseMs: 1 };
    await s.claimIdempotentResponse(old);
    await s.claimIdempotentResponse({ ...old, key: `new-${uid()}`, createdAt: '2999-01-01T00:00:00.000Z', leaseMs: 60_000 });
    expect(await s.pruneIdempotentResponses('2000-01-01T00:00:00.000Z')).toBeGreaterThanOrEqual(1);
    expect((await s.claimIdempotentResponse({ ...old, createdAt: new Date().toISOString(), leaseMs: 60_000 })).outcome).toBe('claimed');
    const p = `c-once-${uid()}:`;
    await s.claimOnce(`${p}old`, '1999-01-01T00:00:00.000Z');
    await s.claimOnce(`${p}new`, '2999-01-01T00:00:00.000Z');
    await s.claimOnce(`${p.slice(0, -1)}X:old`, '1999-01-01T00:00:00.000Z');
    expect(await s.pruneOnceByPrefix(p, '2000-01-01T00:00:00.000Z')).toBe(1);
    expect((await s.claimOnce(`${p}old`, T0)).claimed).toBe(true);
    expect((await s.claimOnce(`${p}new`, T0)).claimed).toBe(false);
    expect((await s.claimOnce(`${p.slice(0, -1)}X:old`, T0)).claimed).toBe(false);
  }],
  ['fire-once: claim inserts once, putOnce upgrades the placeholder', async (s) => {
    const key = `c-once-${uid()}`;
    const first = await s.claimOnce(key, T0);
    expect([first.claimed, first.existing]).toEqual([true, null]);
    const second = await s.claimOnce(key, T0);
    expect([second.claimed, second.existing?.key]).toEqual([false, key]);
    await s.putOnce({ key, responseBody: '{"runId":"r"}', responseStatus: 201, createdAt: T0 });
    const third = await s.claimOnce(key, T0);
    expect([third.existing?.responseBody, third.existing?.responseStatus]).toEqual(['{"runId":"r"}', 201]);
  }],
];

// ─────────────────────────────────────────────────────────── invocations ──
const invocations: PortCases = [
  ['invocation log: put → get by attempt, latest, cache key, run effects', async (s) => {
    const runId = `c-inv-${uid()}`;
    const k1 = { runId, nodeId: 'n', attempt: 1, invocationId: 'inv' };
    const k2 = { ...k1, attempt: 2 };
    expect(await s.getInvocation(k1)).toBeNull();
    expect(await s.getLatestInvocation({ runId, nodeId: 'n', invocationId: 'inv' })).toBeNull();
    await s.putInvocation(k1, { out: 1 }, { presentedKey: 'pk1' });
    await s.putInvocation(k2, { out: 2 }, { llmCacheKey: 'r2:abc' });
    expect(await s.getInvocation(k1)).toEqual({ out: 1 });
    expect(await s.getLatestInvocation({ runId, nodeId: 'n', invocationId: 'inv' })).toEqual({ out: 2 });
    expect(await s.getInvocationLlmCacheKey(k2)).toBe('r2:abc');
    expect(await s.getInvocationLlmCacheKey(k1)).toBeNull();
    const effects = await s.listRunEffects(runId);
    expect(effects.map((e) => [e.attempt, e.invocationId, e.presentedKey ?? null, e.llmCacheKey ?? null, e.completed])).toEqual([
      [1, 'inv', 'pk1', null, true], [2, 'inv', null, 'r2:abc', true],
    ]);
    expect(await s.listRunEffects(`nope-${uid()}`)).toEqual([]);
  }],
  // ADR 1002 native lane — a Google native-locator row is lane metadata, not an
  // effect: listRunEffects leaves it out on every backend, and keeps everything else,
  // including null, array and scalar results the kind test must not trip on. (A
  // pending claim lives in invocation_claim, not here.) Sabotage-witnessed per backend: dropping the locator clause red.
  ['run effects: one keyed row per native call, the locator excluded', async (s) => {
    const runId = `c-inv-loc-${uid()}`;
    const at = (invocationId: string) => ({ runId, nodeId: 'n', attempt: 1, invocationId });
    await s.putInvocation(at('canonical'), { content: 'answer', tenantId: 't' }, { llmCacheKey: 'openwop-llm-key-2:abc' });
    await s.putInvocation(at('locator'), { kind: 'openwop-app.google-native-locator', version: 1, tenantId: 't' });
    await s.putInvocation(at('array'), [1, 2]);
    await s.putInvocation(at('scalar'), 7);
    await s.putInvocation(at('null'), null);
    const effects = await s.listRunEffects(runId);
    const byId = new Map(effects.map((e) => [e.invocationId, e]));
    expect([...byId.keys()].sort()).toEqual(['array', 'canonical', 'null', 'scalar']);
    expect(byId.get('canonical')).toMatchObject({ llmCacheKey: 'openwop-llm-key-2:abc', completed: true });
    expect([byId.get('array')?.completed, byId.get('scalar')?.completed]).toEqual([true, true]);
  }],
  ['invocation claim: one winner, takeover only when stale and unresolved, release', async (s) => {
    const key = { runId: `c-ic-${uid()}`, nodeId: 'n', invocationId: 'inv' };
    expect(await s.claimInvocation(key, { nowMs: 1_000, staleAfterMs: 10_000 })).toBe(true);
    expect(await s.claimInvocation(key, { nowMs: 2_000, staleAfterMs: 10_000 })).toBe(false);
    // Stale with no result: exactly one contender takes over.
    expect(await s.claimInvocation(key, { nowMs: 20_000, staleAfterMs: 10_000 })).toBe(true);
    expect(await s.claimInvocation(key, { nowMs: 20_001, staleAfterMs: 10_000 })).toBe(false);
    await s.releaseInvocationClaim(key);
    expect(await s.claimInvocation(key, { nowMs: 20_002, staleAfterMs: 10_000 })).toBe(true);
  }],
  ['effect escapes are counted per invocation identity', async (s) => {
    const runId = `c-esc-${uid()}`;
    await s.insertRun(mkRun(runId)); // ADR 1222 D3/D4: a child row needs its run
    await s.appendEffectEscape({ runId, nodeId: 'a', invocationId: 'i1', effectKind: 'http', createdAt: T0 });
    await s.appendEffectEscape({ runId, nodeId: 'a', invocationId: 'i1', effectKind: 'http', createdAt: T0 });
    await s.appendEffectEscape({ runId, nodeId: 'b', invocationId: 'i2', effectKind: 'http', createdAt: T0 });
    const got = [...await s.listEffectEscapes(runId)].sort((x, y) => x.invocationId.localeCompare(y.invocationId));
    expect(got).toEqual([{ invocationId: 'i1', nodeId: 'a', count: 2 }, { invocationId: 'i2', nodeId: 'b', count: 1 }]);
    expect(await s.listEffectEscapes(`nope-${uid()}`)).toEqual([]);
  }],
];

// ───────────────────────────────────────────────────────────── workspace ──
// ADR 1219 D3 — media bytes for installs with no object store.
const mediaBytes: PortCases = [
  ['media bytes: put, whole read, ranged read, replace and delete, each under its own tenant', async (s) => {
    const t = `mb-${Math.random().toString(36).slice(2, 8)}`;
    const bytes = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
    await s.mediaBytesPut!({ tenantId: t, token: 'tok1', content: bytes, createdAt: '2026-12-25T00:00:00.000Z' });
    expect(Buffer.compare((await s.mediaBytesGet!(t, 'tok1'))!, bytes)).toBe(0);
    // A range is exactly the bytes asked for, and short at the end.
    expect(Buffer.compare((await s.mediaBytesGetRange!(t, 'tok1', 0, 10))!, bytes.subarray(0, 10))).toBe(0);
    expect(Buffer.compare((await s.mediaBytesGetRange!(t, 'tok1', 255, 10))!, bytes.subarray(255, 265))).toBe(0);
    expect((await s.mediaBytesGetRange!(t, 'tok1', 295, 10))!.length).toBe(5);
    // Another tenant cannot read, range or delete it.
    expect(await s.mediaBytesGet!(`${t}-x`, 'tok1')).toBeNull();
    expect(await s.mediaBytesGetRange!(`${t}-x`, 'tok1', 0, 10)).toBeNull();
    expect(await s.mediaBytesDelete!(`${t}-x`, 'tok1')).toBe(false);
    // A second put replaces the bytes.
    await s.mediaBytesPut!({ tenantId: t, token: 'tok1', content: Buffer.from('new'), createdAt: '2026-12-25T00:00:01.000Z' });
    expect((await s.mediaBytesGet!(t, 'tok1'))!.toString()).toBe('new');
    expect(await s.mediaBytesDelete!(t, 'tok1')).toBe(true);
    expect(await s.mediaBytesGet!(t, 'tok1')).toBeNull();
    expect(await s.mediaBytesDelete!(t, 'tok1')).toBe(false);
  }],
];

const workspace: PortCases = [
  ['workspace files: CAS put, owner-scoped get/list/delete', async (s) => {
    const t = `c-ws-${uid()}`;
    const etagFor = (v: number, c: string) => `v${v}-${c.length}`;
    const put = (content: string, ifMatch?: string, path = 'notes/a.md') => s.putWorkspaceFile({
      tenantId: t, workspaceId: 'w1', path, content, contentType: 'text/markdown', etagFor, updatedAt: T0, ...(ifMatch ? { ifMatch } : {}),
    });
    const first = await put('hello');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.row).toMatchObject({ path: 'notes/a.md', content: 'hello', version: 1, etag: 'v1-5', sizeBytes: 5 });
    expect(await put('stale', 'v9-9')).toEqual({ ok: false, currentVersion: 1 });
    const second = await put('hello again', first.row.etag);
    expect(second.ok && second.row.version).toBe(2);
    await put('other', undefined, 'top.txt');
    expect((await s.getWorkspaceFile(t, 'w1', 'notes/a.md'))?.content).toBe('hello again');
    expect(await s.getWorkspaceFile(t, 'w2', 'notes/a.md')).toBeNull();
    expect(await s.getWorkspaceFile(`${t}-x`, 'w1', 'notes/a.md')).toBeNull();
    expect((await s.listWorkspaceFiles(t, 'w1')).map((f) => f.path).sort()).toEqual(['notes/a.md', 'top.txt']);
    expect((await s.listWorkspaceFiles(t, 'w1', 'notes/')).map((f) => f.path)).toEqual(['notes/a.md']);
    expect(await s.listWorkspaceFiles(`${t}-x`, 'w1')).toEqual([]);
    expect(await s.deleteWorkspaceFile(`${t}-x`, 'w1', 'top.txt')).toBe(false);
    expect(await s.deleteWorkspaceFile(t, 'w1', 'top.txt')).toBe(true);
    expect(await s.deleteWorkspaceFile(t, 'w1', 'top.txt')).toBe(false);
  }],
];

// ────────────────────────────────────────────────────────────────── chat ──
const chat: PortCases = [
  ['chat messages: append, page, count, get, edit, search, tenant-scoped delete', async (s) => {
    const t = `c-chat-${uid()}`; const sid = `cs-${uid()}`;
    await s.createChatSession({ sessionId: sid, tenantId: t, title: 'T', createdAt: T0, updatedAt: T0, messageCount: 0 });
    const msg = (n: number, content: string, author: string | null = null) => ({
      messageId: `${sid}-m${n}`, sessionId: sid, role: 'user' as const, content, meta: null, authorSubject: author, createdAt: `2026-05-18T10:00:0${n}.000Z`,
    });
    await s.appendChatMessage(msg(1, 'Hello Alpha world', 'user:a'));
    await s.appendChatMessage(msg(2, 'beta only', 'user:b'));
    await s.appendChatMessage(msg(3, 'ALPHA and beta', 'user:a'));
    expect(await s.countChatSessionMessages(sid)).toBe(3);
    const newest = await s.listChatSessionMessages(sid, { limit: 2 });
    expect(newest.map((m) => m.messageId).sort()).toEqual([`${sid}-m2`, `${sid}-m3`]);
    expect((await s.getChatMessage(sid, `${sid}-m2`))?.content).toBe('beta only');
    expect(await s.getChatMessage(sid, 'nope')).toBeUndefined();
    expect(await s.getChatMessageAuthor(sid, `${sid}-m1`)).toEqual({ authorSubject: 'user:a' });
    expect(await s.getChatMessageAuthor(sid, 'nope')).toBeUndefined();
    expect(await s.updateChatMessageContent(sid, `${sid}-m2`, 'beta edited', '{"edited":true}')).toBe(true);
    expect(await s.getChatMessage(sid, `${sid}-m2`)).toMatchObject({ content: 'beta edited', meta: '{"edited":true}' });
    expect(await s.updateChatMessageContent(sid, 'nope', 'x', null)).toBe(false);
    // Every needle must match; case-insensitive (ASCII).
    expect((await s.searchChatMessages([sid], ['alpha', 'beta'], { limit: 10 })).map((m) => m.messageId)).toEqual([`${sid}-m3`]);
    expect((await s.searchChatMessages([sid], ['alpha'], { limit: 10 })).map((m) => m.messageId)).toEqual([`${sid}-m3`, `${sid}-m1`]);
    expect(await s.searchChatMessages([`${sid}-other`], ['alpha'], { limit: 10 })).toEqual([]);
    await s.updateChatSession(t, sid, { title: 'Renamed', messageCount: 3 });
    expect(await s.getChatSession(t, sid)).toMatchObject({ title: 'Renamed', messageCount: 3 });
    expect(await s.deleteChatSession(`${t}-x`, sid)).toBe(false);
    expect(await s.deleteChatSession(t, sid)).toBe(true);
    expect(await s.getChatSession(t, sid)).toBeNull();
  }],
  ['chat DSAR: list by author, redact to tombstones, other authors and tenants kept', async (s) => {
    const t = `c-dsar-${uid()}`; const sid = `cs-${uid()}`; const sidOther = `cs-${uid()}`;
    await s.createChatSession({ sessionId: sid, tenantId: t, title: 'T', createdAt: T0, updatedAt: T0, messageCount: 0 });
    await s.createChatSession({ sessionId: sidOther, tenantId: `${t}-x`, title: 'T', createdAt: T0, updatedAt: T0, messageCount: 0 });
    const msg = (sessionId: string, n: number, author: string) => ({
      messageId: `${sessionId}-m${n}`, sessionId, role: 'user' as const, content: `text ${n}`, meta: null, authorSubject: author, createdAt: `2026-05-18T10:00:0${n}.000Z`,
    });
    await s.appendChatMessage(msg(sid, 1, 'user:gone'));
    await s.appendChatMessage(msg(sid, 2, 'user:stays'));
    await s.appendChatMessage(msg(sid, 3, 'user:gone'));
    await s.appendChatMessage(msg(sidOther, 1, 'user:gone'));
    expect((await s.listChatMessagesByAuthor(t, ['user:gone'])).map((m) => m.messageId)).toEqual([`${sid}-m1`, `${sid}-m3`]);
    expect(await s.listChatMessagesByAuthor(t, [])).toEqual([]);
    expect(await s.redactChatMessagesByAuthor(t, ['user:gone'], 'erased', '2026-06-01T00:00:00.000Z')).toBe(2);
    const m1 = await s.getChatMessage(sid, `${sid}-m1`);
    expect(m1?.authorSubject).toBe('erased');
    expect(JSON.parse(m1!.content)).toEqual({ deleted: true });
    expect((await s.getChatMessage(sid, `${sid}-m2`))?.content).toBe('text 2');
    expect((await s.getChatMessage(sidOther, `${sidOther}-m1`))?.authorSubject).toBe('user:gone');
    expect(await s.listChatMessagesByAuthor(t, ['user:gone'])).toEqual([]);
    expect(await s.redactChatMessagesByAuthor(t, ['user:gone'], 'erased', '2026-06-01T00:00:00.000Z')).toBe(0);
  }],
  ['sessions: tenant list, title-source claim and title CAS', async (s) => {
    const t = `c-cst-${uid()}`; const sid = `cs-${uid()}`;
    await s.createChatSession({ sessionId: sid, tenantId: t, title: 'placeholder', createdAt: T0, updatedAt: T0, messageCount: 0 });
    expect((await s.listChatSessions(t)).map((x) => x.sessionId)).toEqual([sid]);
    expect(await s.listChatSessions(`${t}-x`)).toEqual([]);
    expect(await s.claimChatSessionTitleSource(`${t}-x`, sid, 'default', 'claimed')).toBe(false);
    expect(await s.claimChatSessionTitleSource(t, sid, 'default', 'claimed')).toBe(true);
    expect(await s.claimChatSessionTitleSource(t, sid, 'default', 'claimed')).toBe(false);
    expect(await s.casChatSessionTitle(t, sid, { title: 'Auto', titleSource: 'auto', updatedAt: T0 }, 'claimed')).toBe(true);
    expect(await s.casChatSessionTitle(t, sid, { title: 'Late', titleSource: 'auto', updatedAt: T0 }, 'claimed')).toBe(false);
    expect(await s.getChatSession(t, sid)).toMatchObject({ title: 'Auto', titleSource: 'auto' });
  }],
];

// ───────────────────────────────────────────────────────── notifications ──
const notifications: PortCases = [
  ['status moves stamp read/archived; markAll respects the recipient; deletes stay in tenant', async (s) => {
    const t = `c-nt-${uid()}`;
    const n = (id: string, over: Record<string, unknown> = {}) => ({ notificationId: `${t}-${id}`, tenantId: t, type: 'system', priority: 'normal' as const, status: 'unread' as const, title: 't', message: 'm', createdAt: T0, ...over });
    await s.insertNotification(n('a', { recipientUserId: 'u1' }));
    await s.insertNotification(n('b', { recipientUserId: 'u2' }));
    await s.insertNotification(n('c'));
    await s.insertNotification({ ...n('x'), tenantId: `${t}-x`, notificationId: `${t}-x` });
    const read = await s.updateNotificationStatus(`${t}-c`, 'read', '2026-05-18T11:00:00.000Z');
    expect(read?.status).toBe('read');
    expect(read?.readAt).toBe('2026-05-18T11:00:00.000Z');
    const arch = await s.updateNotificationStatus(`${t}-c`, 'archived', '2026-05-18T12:00:00.000Z');
    expect(arch?.archivedAt).toBe('2026-05-18T12:00:00.000Z');
    expect(await s.updateNotificationStatus(`nope-${uid()}`, 'read', T0)).toBeNull();
    // u1 clears its own and broadcasts only, never u2's.
    expect(await s.markAllNotificationsRead(t, T0, 'u1')).toBe(1);
    expect((await s.getNotification(`${t}-b`))?.status).toBe('unread');
    expect(await s.markAllNotificationsRead(t, T0)).toBe(1);
    expect((await s.getNotification(`${t}-x`))?.status).toBe('unread');
    expect(await s.deleteNotification(`${t}-a`)).toBe(true);
    expect(await s.deleteNotification(`${t}-a`)).toBe(false);
    expect(await s.deleteAllTenantNotifications(t)).toBe(2);
    expect(await s.getNotification(`${t}-x`)).not.toBeNull();
  }],
  ['subject erasure: rows naming the subject (recipient, actorId, recipientId) only', async (s) => {
    const t = `c-ns-${uid()}`;
    const n = (id: string, over: Record<string, unknown> = {}) => ({ notificationId: `${t}-${id}`, tenantId: t, type: 'comment', priority: 'normal' as const, status: 'unread' as const, title: 't', message: 'm', createdAt: T0, ...over });
    await s.insertNotification(n('to', { recipientUserId: 'subj' }));
    await s.insertNotification(n('actor', { metadata: { actorId: 'subj' } }));
    await s.insertNotification(n('about', { metadata: { recipientId: 'subj' } }));
    await s.insertNotification(n('other', { recipientUserId: 'someone' }));
    await s.insertNotification({ ...n('xt', { recipientUserId: 'subj' }), tenantId: `${t}-x` });
    expect((await s.listNotificationsForSubject(t, 'subj')).map((x) => x.notificationId).sort()).toEqual([`${t}-about`, `${t}-actor`, `${t}-to`]);
    expect(await s.deleteNotificationsForSubject(t, '')).toBe(0);
    expect(await s.deleteNotificationsForSubject(t, 'subj')).toBe(3);
    expect(await s.listNotificationsForSubject(t, 'subj')).toEqual([]);
    expect(await s.getNotification(`${t}-other`)).not.toBeNull();
    expect(await s.getNotification(`${t}-xt`)).not.toBeNull();
  }],
  ['request rows: unstamped listing and the host-wide stamp by kind', async (s) => {
    const t = `c-nk-${uid()}`; const kind = `c-kind-${uid()}`;
    const n = (id: string, over: Record<string, unknown> = {}) => ({ notificationId: `${t}-${id}`, tenantId: t, type: 'openwop-app.workflow.approval-needed', priority: 'high' as const, status: 'unread' as const, title: 't', message: 'm', createdAt: T0, runId: 'run-1', ...over });
    await s.insertNotification(n('a', { interruptId: 'i1', metadata: { kind } }));
    await s.insertNotification(n('b', { interruptId: 'i2', metadata: { kind: 'other' } }));
    const page = await s.listUnstampedRequestRows!({ after: { tenantId: t, runId: '', notificationId: '' }, limit: 2 });
    expect(page.map((r) => r.notificationId)).toEqual([`${t}-a`, `${t}-b`]);
    expect(await s.resolveRequestNotificationsOfKind!(kind, { state: 'withdrawn', at: T0 })).toBe(1);
    expect((await s.getNotification(`${t}-a`))?.metadata).toEqual({ kind, resolution: { state: 'withdrawn', at: T0 } });
    expect((await s.getNotification(`${t}-b`))?.metadata).toEqual({ kind: 'other' });
    expect((await s.listUnstampedRequestRows!({ after: { tenantId: t, runId: '', notificationId: '' }, limit: 1 })).map((r) => r.notificationId)).toEqual([`${t}-b`]);
  }],
  ['retention candidates by age: keyset pages, held tenants skipped, guarded delete (ADR 0566)', async (s) => {
    const t = `c-nr-${uid()}`;
    // Year-1999 rows: no other case writes before 2000, so the age query sees only these.
    const at = (d: number): string => new Date(Date.UTC(1999, 0, 1) + d * 86_400_000).toISOString();
    const n = (id: string, day: number, over: Record<string, unknown> = {}) => ({ notificationId: `${t}-${id}`, tenantId: t, type: 'system', priority: 'normal' as const, status: 'read' as const, title: 't', message: 'm', createdAt: at(day), ...over });
    await s.insertNotification(n('a', 1, { interruptId: 'i-a' }));
    await s.insertNotification(n('b', 2, { metadata: { approvalId: 'appr:b' } }));
    await s.insertNotification(n('c', 3, { status: 'unread' }));
    await s.insertNotification(n('fresh', 300));
    await s.insertNotification({ ...n('held', 1), tenantId: `${t}-held` });
    const mine = <R extends { tenantId: string }>(rows: R[]): R[] => rows.filter((r) => r.tenantId.startsWith(t));
    const cutoff = at(100);
    const page1 = mine(await s.listNotificationRetentionCandidates({ mode: 'age', cutoffIso: cutoff, excludeTenantIds: [`${t}-held`], limit: 2 }));
    expect(page1.map((r) => r.notificationId)).toEqual([`${t}-a`, `${t}-b`]);
    expect(page1[0]).toMatchObject({ tenantId: t, status: 'read', createdAt: at(1), interruptId: 'i-a', recipientUserId: null });
    expect(page1[1]!.approvalId).toBe('appr:b');
    const page2 = mine(await s.listNotificationRetentionCandidates({ mode: 'age', cutoffIso: cutoff, excludeTenantIds: [`${t}-held`], limit: 2, after: { createdAt: page1[1]!.createdAt, notificationId: page1[1]!.notificationId } }));
    expect(page2.map((r) => r.notificationId)).toEqual([`${t}-c`]);
    // Unheld, the held tenant's row is a candidate too.
    expect(mine(await s.listNotificationRetentionCandidates({ mode: 'age', cutoffIso: cutoff, excludeTenantIds: [], limit: 50 })).length).toBe(4);
    // The guard: a row no longer older than `createdBefore`, or not in `statuses`, is kept.
    expect(await s.deleteNotificationsForRetention({ notificationIds: [] })).toBe(0);
    expect(await s.deleteNotificationsForRetention({ notificationIds: [`${t}-fresh`], createdBefore: cutoff })).toBe(0);
    expect(await s.deleteNotificationsForRetention({ notificationIds: [`${t}-c`], statuses: ['read', 'archived'] })).toBe(0);
    expect(await s.deleteNotificationsForRetention({ notificationIds: [`${t}-a`, `${t}-c`, `${t}-held`], createdBefore: cutoff })).toBe(3);
    expect(await s.getNotification(`${t}-a`)).toBeNull();
    expect(await s.getNotification(`${t}-fresh`)).not.toBeNull();
    expect(await s.getNotification(`${t}-b`)).not.toBeNull();
    // Leave no year-1999 row behind for a re-run on a shared database.
    expect(await s.deleteAllTenantNotifications(t)).toBe(2);
  }],
  ['retention candidates by cap: archived then read past the overflow, never unread (ADR 0566)', async (s) => {
    const t = `c-nc-${uid()}`;
    const at = (d: number): string => new Date(Date.UTC(2001, 0, 1) + d * 86_400_000).toISOString();
    const n = (id: string, day: number, status: 'unread' | 'read' | 'archived', over: Record<string, unknown> = {}) => ({ notificationId: `${t}-${id}`, tenantId: t, recipientUserId: 'u1', type: 'system', priority: 'normal' as const, status, title: 't', message: 'm', createdAt: at(day), ...over });
    await s.insertNotification(n('u-1', 1, 'unread'));
    await s.insertNotification(n('u-2', 2, 'unread'));
    await s.insertNotification(n('r-old', 3, 'read'));
    await s.insertNotification(n('r-new', 9, 'read'));
    await s.insertNotification(n('a-new', 8, 'archived'));
    await s.insertNotification(n('a-old', 4, 'archived'));
    await s.insertNotification(n('other', 1, 'read', { recipientUserId: 'u2' }));
    const mine = <R extends { tenantId: string }>(rows: R[]): R[] => rows.filter((r) => r.tenantId === t);
    // u1 holds 6 rows; cap 3 → overflow 3. Eviction order: a-old, a-new, r-old, r-new.
    const exact = mine(await s.listNotificationRetentionCandidates({ mode: 'cap', maxPerRecipient: 3, lookahead: 0, excludeTenantIds: [], limit: 10_000 }));
    expect(exact.map((r) => r.notificationId)).toEqual([`${t}-a-old`, `${t}-a-new`, `${t}-r-old`]);
    expect(exact.map((r) => [r.rank, r.overflow, r.recipientUserId])).toEqual([[1, 3, 'u1'], [2, 3, 'u1'], [3, 3, 'u1']]);
    const ahead = mine(await s.listNotificationRetentionCandidates({ mode: 'cap', maxPerRecipient: 3, lookahead: 5, excludeTenantIds: [], limit: 10_000 }));
    expect(ahead.map((r) => r.notificationId)).toEqual([`${t}-a-old`, `${t}-a-new`, `${t}-r-old`, `${t}-r-new`]);
    // Cap 1: overflow 5, but only the four read/archived rows are ever returned.
    expect(mine(await s.listNotificationRetentionCandidates({ mode: 'cap', maxPerRecipient: 1, lookahead: 0, excludeTenantIds: [], limit: 10_000 })).every((r) => r.status !== 'unread')).toBe(true);
    // A held tenant is skipped; a group at or under the cap yields nothing.
    expect(mine(await s.listNotificationRetentionCandidates({ mode: 'cap', maxPerRecipient: 1, lookahead: 0, excludeTenantIds: [t], limit: 10_000 }))).toEqual([]);
    expect(mine(await s.listNotificationRetentionCandidates({ mode: 'cap', maxPerRecipient: 6, lookahead: 9, excludeTenantIds: [], limit: 10_000 }))).toEqual([]);
    expect(await s.deleteNotificationsForRetention({ notificationIds: [`${t}-u-1`, `${t}-a-old`], statuses: ['read', 'archived'] })).toBe(1);
    expect(await s.getNotification(`${t}-u-1`)).not.toBeNull();
    expect(await s.deleteAllTenantNotifications(t)).toBe(6);
  }],
  ['push subscriptions: by endpoint, delete one, delete all for a tenant', async (s) => {
    const t = `c-ps-${uid()}`;
    const ep = `https://push.example/${uid()}`;
    await s.insertPushSubscription({ subscriptionId: `${t}-1`, tenantId: t, endpoint: ep, p256dhKey: 'k', authKey: 'a', createdAt: T0 });
    await s.insertPushSubscription({ subscriptionId: `${t}-2`, tenantId: t, endpoint: `${ep}/2`, p256dhKey: 'k', authKey: 'a', createdAt: T0 });
    await s.insertPushSubscription({ subscriptionId: `${t}-3`, tenantId: `${t}-x`, endpoint: `${ep}/3`, p256dhKey: 'k', authKey: 'a', createdAt: T0 });
    expect((await s.getPushSubscriptionByEndpoint(ep))?.subscriptionId).toBe(`${t}-1`);
    expect(await s.getPushSubscriptionByEndpoint(`${ep}/none`)).toBeNull();
    expect(await s.deletePushSubscription(`${t}-1`)).toBe(true);
    expect(await s.deletePushSubscription(`${t}-1`)).toBe(false);
    expect(await s.deleteAllTenantPushSubscriptions(t)).toBe(1);
    expect((await s.listPushSubscriptions(`${t}-x`)).map((p) => p.subscriptionId)).toEqual([`${t}-3`]);
  }],
  ['list by tenant, recipient and status; request rows stamped per interrupt', async (s) => {
    const t = `c-nl-${uid()}`;
    const n = (id: string, over: Record<string, unknown> = {}) => ({ notificationId: `${t}-${id}`, tenantId: t, type: 'openwop-app.workflow.approval-needed', priority: 'high' as const, status: 'unread' as const, title: 't', message: 'm', createdAt: T0, runId: 'run-1', ...over });
    await s.insertNotification(n('a', { interruptId: 'i1', recipientUserId: 'u1' }));
    await s.insertNotification(n('b', { interruptId: 'i2' }));
    await s.insertNotification(n('c', { status: 'archived' }));
    expect((await s.listNotifications({ tenantId: t })).map((x) => x.notificationId).sort()).toEqual([`${t}-a`, `${t}-b`]);
    expect((await s.listNotifications({ tenantId: t, includeArchived: true })).length).toBe(3);
    expect((await s.listNotifications({ tenantId: t, recipientUserId: 'u2' })).map((x) => x.notificationId)).toEqual([`${t}-b`]);
    expect(await s.listNotifications({ tenantId: `${t}-x` })).toEqual([]);
    expect(await s.resolveRequestNotifications({ tenantId: t, runId: 'run-1', interruptId: 'i1', resolution: { state: 'approved', at: T0 } })).toBe(1);
    expect(await s.getNotification(`${t}-a`)).toMatchObject({ status: 'read', metadata: { resolution: { state: 'approved', at: T0 } } });
    expect((await s.getNotification(`${t}-b`))?.status).toBe('unread');
    expect(await s.resolveRequestNotifications({ tenantId: t, runId: 'run-1', resolution: { state: 'run-ended', at: T0 } })).toBe(1);
    expect(await s.resolveRequestNotifications({ tenantId: t, runId: 'run-1', resolution: { state: 'run-ended', at: T0 } })).toBe(0);
  }],
];

// ────────────────────────────────────────────────────────────── webhooks ──
const webhooks: PortCases = [
  ['listWebhooks filters by tenant and event; manual retry re-arms a dead delivery', async (s) => {
    const t = `c-wh-${uid()}`;
    const wh = (id: string, tenantId: string, events: string[]) => ({ subscriptionId: `${t}-${id}`, tenantId, url: 'https://x.test/h', events, secret: 's', createdAt: T0 });
    await s.insertWebhook(wh('1', t, ['run.completed']));
    await s.insertWebhook(wh('2', t, ['run.failed']));
    await s.insertWebhook(wh('3', `${t}-x`, ['run.completed']));
    expect((await s.listWebhooks({ tenantId: t })).map((w) => w.subscriptionId).sort()).toEqual([`${t}-1`, `${t}-2`]);
    expect((await s.listWebhooks({ tenantId: t, eventType: 'run.completed' })).map((w) => w.subscriptionId)).toEqual([`${t}-1`]);
    const now = 1_700_000_000_000;
    const d = { deliveryId: `${t}-d`, subscriptionId: `${t}-1`, url: 'https://x.test/h', secret: 's', eventType: 'run.completed', payload: '{}', status: 'dead' as const, attempts: 5, maxAttempts: 5, nextAttemptAt: now, createdAt: now, updatedAt: now };
    await s.enqueueWebhookDelivery(d);
    expect(await s.retryWebhookDelivery(d.deliveryId, now + 10)).toBe(true);
    const got = (await s.listWebhookDeliveries({ limit: 10_000 })).find((x) => x.deliveryId === d.deliveryId);
    expect(got).toMatchObject({ status: 'pending', attempts: 0, nextAttemptAt: now + 10 });
    await s.markWebhookDeliveryDelivered(d.deliveryId, now + 20);
    expect(await s.retryWebhookDelivery(d.deliveryId, now + 30)).toBe(false);
    expect(await s.retryWebhookDelivery(`nope-${uid()}`, now)).toBe(false);
  }],
  ['insert → get → rotate twice → retire lapsed → delete; absent is null/false', async (s) => {
    const id = `c-whr-${uid()}`;
    expect(await s.getWebhook(id)).toBeNull();
    await s.insertWebhook({ subscriptionId: id, tenantId: `t-${id}`, url: 'https://x.test/h', events: ['run.completed', 'run.failed'], secret: 's1', createdAt: T0, createdBy: 'user:registrant' });
    expect(await s.getWebhook(id)).toMatchObject({ url: 'https://x.test/h', events: ['run.completed', 'run.failed'], secret: 's1', createdBy: 'user:registrant' });
    // A row that names nobody reads as unknown, never as an empty name.
    await s.insertWebhook({ subscriptionId: `${id}-old`, tenantId: `t-${id}`, url: 'https://x.test/h', events: ['*'], secret: 's', createdAt: T0 });
    expect(await s.getWebhook(`${id}-old`)).not.toHaveProperty('createdBy');
    expect((await s.listTenantsWithUnknownWebhookCreators()).filter((t) => t === `t-${id}`)).toEqual([`t-${id}`]);
    // The registrant is replaced only in the named tenant, and only from the value the caller saw.
    expect(await s.setWebhookCreator('t-other', `${id}-old`, null, 'user:admin')).toBe(false);
    expect(await s.setWebhookCreator(`t-${id}`, `${id}-old`, null, 'user:admin')).toBe(true);
    expect(await s.setWebhookCreator(`t-${id}`, `${id}-old`, null, 'user:late')).toBe(false);
    expect(await s.setWebhookCreator(`t-${id}`, id, 'user:other', '[erased]')).toBe(false);
    expect(await s.setWebhookCreator(`t-${id}`, id, 'user:registrant', '[erased]')).toBe(true);
    expect([(await s.getWebhook(`${id}-old`))?.createdBy, (await s.getWebhook(id))?.createdBy]).toEqual(['user:admin', '[erased]']);
    expect(await s.listTenantsWithUnknownWebhookCreators()).not.toContain(`t-${id}`);
    expect(await s.rotateWebhookSecret(id, { secret: 's2', rotatedAt: 10, previousSecretExpiresAt: 50 })).toBe(true);
    expect(await s.rotateWebhookSecret(id, { secret: 's3', rotatedAt: 20, previousSecretExpiresAt: 60 })).toBe(true);
    const got = await s.getWebhook(id);
    expect([got?.secret, got?.previousSecret, got?.previousSecretExpiresAt]).toEqual(['s3', 's2', 60]);
    expect(await s.rotateWebhookSecret(`nope-${uid()}`, { secret: 'x', rotatedAt: 1, previousSecretExpiresAt: 2 })).toBe(false);
    expect(await s.retireExpiredWebhookSecrets(100)).toBeGreaterThanOrEqual(1);
    expect((await s.getWebhook(id))?.previousSecret).toBeUndefined();
    await s.deleteWebhook(id);
    expect(await s.getWebhook(id)).toBeNull();
  }],
  ['delivery queue: claim leases, reschedule, dead blanks the secret, backfill, prune keeps pending', async (s) => {
    const sub = `c-whq-${uid()}`;
    const t = 1_600_000_000_000 + Math.floor(Math.random() * 1e9);
    const row = (id: string, status: 'pending' | 'delivered' | 'dead', at = t) => ({
      deliveryId: `${sub}-${id}`, subscriptionId: sub, url: 'https://x.test/h', secret: 'copy', eventType: 'run.completed',
      payload: '{}', status, attempts: 0, maxAttempts: 5, nextAttemptAt: at, createdAt: at, updatedAt: at,
    });
    await s.enqueueWebhookDelivery(row('p', 'pending'));
    await s.enqueueWebhookDelivery(row('old-done', 'delivered'));
    const mine = async (now: number) => (await s.claimDueWebhookDeliveries('w1', now, 60_000, 10_000)).map((d) => d.deliveryId).filter((d) => d.startsWith(sub));
    expect(await mine(t - 1)).toEqual([]);
    expect(await mine(t)).toEqual([`${sub}-p`]);
    // Leased: invisible to the next claimer.
    expect(await mine(t + 1)).toEqual([]);
    await s.rescheduleWebhookDelivery(`${sub}-p`, t + 2, t + 100, false, 'retry');
    const d1 = (await s.listWebhookDeliveries({ subscriptionIds: [sub] })).find((d) => d.deliveryId === `${sub}-p`);
    expect(d1).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAt: t + 100, secret: 'copy' });
    await s.rescheduleWebhookDelivery(`${sub}-p`, t + 3, t + 200, true, 'gave up');
    const d2 = (await s.listWebhookDeliveries({ subscriptionIds: [sub], status: 'dead' }));
    expect(d2.map((d) => [d.deliveryId, d.secret])).toEqual([[`${sub}-p`, '']]);
    let blanked = 0;
    for (let n = await s.blankTerminalDeliverySecrets(100); n > 0; n = await s.blankTerminalDeliverySecrets(100)) blanked += n;
    expect(blanked).toBeGreaterThanOrEqual(1);
    expect((await s.listWebhookDeliveries({ subscriptionIds: [sub], status: 'delivered' }))[0]?.secret).toBe('');
    await s.enqueueWebhookDelivery(row('live', 'pending', 1));
    expect(await s.pruneWebhookDeliveries(t + 1_000)).toBeGreaterThanOrEqual(2);
    expect((await s.listWebhookDeliveries({ subscriptionIds: [sub] })).map((d) => d.deliveryId)).toEqual([`${sub}-live`]);
  }],
];

// ─────────────────────────────────────────────────────── analytics outbox ──
const analyticsOutbox: PortCases = [
  ['append dedupes, pending → exported → pruned, tenant presence, tenant delete', async (s) => {
    const t = `c-ao-${uid()}`; const t2 = `c-ao-${uid()}`;
    const row = (tenantId: string, n: number) => ({
      tenantId, subjectRef: `subj-${n}`, eventType: 'contract.event', occurredAt: T0, source: 'behavioral' as const,
      properties: { n, ok: true, none: null }, dedupeKey: `behavioral:${tenantId}-${n}`,
    });
    expect(await s.appendAnalyticsOutbox([row(t, 1), row(t, 2)])).toEqual({ inserted: 2 });
    // The dedupe key makes a retry safe.
    expect(await s.appendAnalyticsOutbox([row(t, 1)])).toEqual({ inserted: 0 });
    expect(await s.hasPendingAnalyticsOutbox()).toBe(true);
    expect((await s.analyticsOutboxBacklog()).pending).toBeGreaterThanOrEqual(2);
    // One insert gives both rows the same created_at, so their relative order is the id tie-break.
    const mine = (await s.listPendingAnalyticsOutbox({ limit: 1_000 })).filter((r) => r.tenantId === t)
      .sort((a, b) => a.subjectRef.localeCompare(b.subjectRef));
    expect(mine.map((r) => [r.subjectRef, r.dedupeKey, r.source, JSON.parse(r.propertiesJson)])).toEqual([
      ['subj-1', `behavioral:${t}-1`, 'behavioral', { n: 1, ok: true, none: null }],
      ['subj-2', `behavioral:${t}-2`, 'behavioral', { n: 2, ok: true, none: null }],
    ]);
    const ids = mine.map((r) => r.id);
    expect(await s.analyticsOutboxTenantsPresent(ids)).toEqual([t]);
    expect(await s.analyticsOutboxHasTenant!(t)).toBe(true);
    expect(await s.analyticsOutboxHasTenant!(`${t}-x`)).toBe(false);
    expect(await s.markAnalyticsOutboxExported(ids, '2001-01-01T00:00:00.000Z')).toEqual({ updated: 2 });
    expect(await s.markAnalyticsOutboxExported(ids, '2001-01-01T00:00:00.000Z')).toEqual({ updated: 0 });
    expect((await s.listPendingAnalyticsOutbox({ limit: 1_000 })).filter((r) => r.tenantId === t)).toEqual([]);
    // Exported rows still anchor the tenant until pruned.
    expect(await s.analyticsOutboxTenantsPresent(ids)).toEqual([t]);
    let pruned = 0;
    for (let n = (await s.pruneExportedAnalyticsOutbox('2002-01-01T00:00:00.000Z', 1_000)).deleted; n > 0; n = (await s.pruneExportedAnalyticsOutbox('2002-01-01T00:00:00.000Z', 1_000)).deleted) pruned += n;
    expect(pruned).toBeGreaterThanOrEqual(2);
    expect(await s.analyticsOutboxTenantsPresent(ids)).toEqual([]);
    expect(await s.analyticsOutboxHasTenant!(t)).toBe(false);
    await s.appendAnalyticsOutbox([row(t2, 1)]);
    expect(await s.deleteAnalyticsOutboxForTenant!(t2)).toEqual({ deleted: 1 });
    expect(await s.analyticsOutboxHasTenant!(t2)).toBe(false);
  }],
  // ADR 1186 D7 / ANA-7a — the subject eraser and its export read: exact
  // subject_ref match, this tenant only, exported rows included.
  ['subject list and delete: exact ref, own tenant only, exported rows too', async (s) => {
    const t = `c-ao-${uid()}`; const t2 = `c-ao-${uid()}`;
    const row = (tenantId: string, subjectRef: string, n: number) => ({
      tenantId, subjectRef, eventType: 'contract.event', occurredAt: T0, source: 'behavioral' as const,
      properties: { n }, dedupeKey: `behavioral:${tenantId}-${n}`,
    });
    await s.appendAnalyticsOutbox([row(t, 'user:u1', 1), row(t, 'user:u1', 2), row(t, 'user:u10', 3), row(t, 'run:r1', 4), row(t2, 'user:u1', 5)]);
    const exported = (await s.listAnalyticsOutboxForSubject!(t, ['user:u1'], 100)).map((r) => r.id);
    expect(exported).toHaveLength(2);
    await s.markAnalyticsOutboxExported([exported[0]!], '2001-01-01T00:00:00.000Z');
    expect(await s.listAnalyticsOutboxForSubject!(t, [], 100)).toEqual([]);
    expect((await s.listAnalyticsOutboxForSubject!(t, ['user:u1', 'contact:c9'], 1)).length).toBe(1);
    expect(await s.deleteAnalyticsOutboxForSubject!(t, [])).toEqual({ deleted: 0 });
    // `user:u1` never matches `user:u10` (no prefix match), nor the other tenant's row.
    expect(await s.deleteAnalyticsOutboxForSubject!(t, ['user:u1'])).toEqual({ deleted: 2 });
    expect((await s.listAnalyticsOutboxForSubject!(t, ['user:u10', 'run:r1'], 100)).map((r) => r.subjectRef).sort()).toEqual(['run:r1', 'user:u10']);
    expect((await s.listAnalyticsOutboxForSubject!(t2, ['user:u1'], 100)).map((r) => r.subjectRef)).toEqual(['user:u1']);
    await s.deleteAnalyticsOutboxForTenant!(t); await s.deleteAnalyticsOutboxForTenant!(t2);
  }],
];

// ─────────────────────────────────────────────────────────── maintenance ──
const maintenance: PortCases = [
  ['countPrunableEngineRows counts terminal runs and deliveries past the cutoff, honouring holds', async (s) => {
    const t = `c-cp-${uid()}`;
    const cutoffIso = '2000-01-01T00:00:00.000Z'; const cutoffMs = 5;
    const before = await s.countPrunableEngineRows(cutoffIso, cutoffMs);
    await s.insertRun(mkRun(`c-cp-${uid()}`, { tenantId: t, status: 'completed', createdAt: '1999-01-01T00:00:00.000Z', updatedAt: '1999-01-02T00:00:00.000Z' }));
    await s.insertRun(mkRun(`c-cp-${uid()}`, { tenantId: t, status: 'running', createdAt: '1999-01-01T00:00:00.000Z', updatedAt: '1999-01-02T00:00:00.000Z' }));
    await s.enqueueWebhookDelivery({ deliveryId: `${t}-d`, subscriptionId: `${t}-s`, url: 'https://x.test/h', secret: '', eventType: 'run.completed', payload: '{}', status: 'delivered', attempts: 1, maxAttempts: 5, nextAttemptAt: 1, createdAt: 1, updatedAt: 1 });
    const after = await s.countPrunableEngineRows(cutoffIso, cutoffMs);
    expect(after.terminalRuns).toBe(before.terminalRuns + 1);
    expect(after.webhookDeliveries).toBe(before.webhookDeliveries + 1);
    // A tenant under legal hold is not prunable.
    expect((await s.countPrunableEngineRows(cutoffIso, cutoffMs, { heldTenantIds: [t] })).terminalRuns).toBe(before.terminalRuns);
  }],
  ['ADR 1165 backfills drain to a null cursor and leave no derivable tenant missing', async (s) => {
    const t = `c-bf-${uid()}`;
    const r = mkRun(`c-bf-${uid()}`, { tenantId: t });
    await s.insertRun(r);
    await s.appendAudit({ timestamp: T0, action: 'contract.backfill', resource: `c:${uid()}`, payload: { tenantId: t } });
    for (let c = await s.backfillAuditTenant(null, 500); c.cursor !== null; c = await s.backfillAuditTenant(c.cursor, 500)) { /* drain */ }
    for (let c = await s.backfillRunChildrenTenant(null, 500); c.cursor !== null; c = await s.backfillRunChildrenTenant(c.cursor, 500)) { /* drain */ }
    // ADR 1185 ISO-9: the four parent-keyed tables drain the same way.
    for (const table of PARENT_TENANT_TABLES) {
      for (let c = await s.backfillParentTenant(table, null, 500); c.cursor !== null; c = await s.backfillParentTenant(table, c.cursor, 500)) { /* drain */ }
    }
    const missing = await s.countRowsMissingTenant();
    expect(Object.keys(missing)).toContain('audit_log');
    // TK-W3-2 — `<table>.unfillable` counts rows no conversion can reach (other
    // cases leave orphans behind on a shared database); the drained claim is
    // about the fillable keys, and every table reports its unfillable count.
    expect(Object.entries(missing).filter(([k]) => !k.endsWith('.unfillable')).every(([, n]) => n === 0)).toBe(true);
    for (const table of PARENT_TENANT_TABLES) expect(typeof missing[`${table}.unfillable`], table).toBe('number');
    // Idempotent: a second pass over the drained tables updates nothing.
    expect((await s.backfillAuditTenant(null, 100_000)).updated).toBe(0);
    for (const table of PARENT_TENANT_TABLES) expect((await s.backfillParentTenant(table, null, 100_000)).updated, table).toBe(0);
  }],
  ['surfaceRowStats aggregates hostsurf rows per family without naming tenants', async (s) => {
    const fam = `cfam${uid().replace(/-/g, '')}`;
    await s.kvSet(`hostsurf:${fam}:tA:1`, '{}');
    await s.kvSet(`hostsurf:${fam}:tA:2`, '{}');
    await s.kvSet(`hostsurf:${fam}:tB:1`, '{}');
    const row = (await s.surfaceRowStats!(2)).find((x) => x.family === fam);
    expect(row).toEqual({ family: fam, tenants: 2, maxTenantRows: 2, totalRows: 3, tenantsAtOrOver: 1 });
  }],
  ['deleteAllTenantData removes the tenant across tables, other tenants untouched', async (s) => {
    const t = `c-del-${uid()}`; const keep = `c-del-${uid()}`;
    const r = mkRun(`${t}-r`, { tenantId: t });
    // C-5 — the kept tenant holds the same kinds of row, so a delete that misses
    // its tenant filter on any one table is caught, not only on runs.
    const seed = async (tenant: string): Promise<string> => {
      const run = mkRun(`${tenant}-r`, { tenantId: tenant });
      await s.insertRun(run);
      await s.appendEvent({ runId: run.runId, type: 'run.started', payload: {}, timestamp: T0, eventId: `${tenant}-e` });
      await s.insertInterrupt({ interruptId: `${tenant}-i`, runId: run.runId, nodeId: 'n', kind: 'approval', token: `${tenant}-tok`, data: {}, createdAt: T0 });
      await s.upsertTenantSecret(tenant, 'ref', '{}', T0);
      await s.insertNotification({ notificationId: `${tenant}-n`, tenantId: tenant, type: 'system', priority: 'normal', status: 'unread', title: 't', message: 'm', createdAt: T0 });
      return run.runId;
    };
    await seed(t); const keepRun = await seed(keep);
    // Issue 7539 — the count-only preview: this tenant's rows, per table, and nothing after.
    expect((await s.countTenantData(t)).rows).toMatchObject({ runs: 1, events: 1, interrupts: 1, notifications: 1 });
    const c = await s.deleteAllTenantData(t);
    expect([c.runs, c.events, c.interrupts, c.secrets, c.notifications]).toEqual([1, 1, 1, 1, 1]);
    expect((await s.countTenantData(t)).rows).toEqual({});
    expect((await s.countTenantData(keep)).rows.runs).toBe(1);
    expect(c.tablesCovered).toBeGreaterThan(5);
    expect(await s.getRun(r.runId)).toBeNull();
    expect(await s.listEvents(r.runId)).toEqual([]);
    expect(await s.getTenantSecret(t, 'ref')).toBeNull();
    expect(await s.getRun(keepRun)).not.toBeNull();
    expect((await s.listEvents(keepRun)).map((e) => e.eventId)).toEqual([`${keep}-e`]);
    expect(await s.getInterrupt(`${keep}-i`)).not.toBeNull();
    expect(await s.getTenantSecret(keep, 'ref')).toBe('{}');
    expect(await s.getNotification(`${keep}-n`)).not.toBeNull();
  }],
  ['reassignTenant moves rows and host-ext content, skips access scaffolding, is idempotent', async (s) => {
    const from = `anon-c-${uid()}`; const to = `user-c-${uid()}`;
    await s.insertRun(mkRun(`${from}-r`, { tenantId: from }));
    await s.createChatSession({ sessionId: `${from}-cs`, tenantId: from, title: 'x', createdAt: T0, updatedAt: T0, messageCount: 0 });
    const board = `hostext:kanban:board:c-${uid()}`;
    await s.kvSet(board, JSON.stringify({ tenantId: from, orgId: from }));
    await s.kvSet(`hostext:access-orgs:${from}`, JSON.stringify({ tenantId: from, orgId: from }));
    const c = await s.reassignTenant(from, to);
    expect([c.runs, c.hostExt, c.tables.chat_sessions]).toEqual([1, 1, 1]);
    expect((await s.listRuns({ tenantId: to })).map((r) => r.runId)).toEqual([`${from}-r`]);
    expect(JSON.parse((await s.kvGet(board))!)).toEqual({ tenantId: to, orgId: to });
    expect(JSON.parse((await s.kvGet(`hostext:access-orgs:${from}`))!)).toEqual({ tenantId: from, orgId: from });
    const again = await s.reassignTenant(from, to);
    expect([again.runs, again.hostExt]).toEqual([0, 0]);
  }],
  ['walkRunChildRuns walks distinct run ids in order from a cursor, each with whether its run exists (ADR 1222 D2)', async (s) => {
    const a = mkRun(`c-walk-${uid()}-a`); const b = mkRun(`${a.runId.slice(0, -2)}-b`);
    await s.insertRun(a); await s.insertRun(b);
    for (const r of [a, b]) {
      await s.insertAnnotation({ annotationId: `${r.runId}-1`, runId: r.runId, tenantId: r.tenantId, payload: {}, createdAt: T0 });
      await s.insertAnnotation({ annotationId: `${r.runId}-2`, runId: r.runId, tenantId: r.tenantId, payload: {}, createdAt: T0 });
    }
    const from = (after: string, n: number) => s.walkRunChildRuns('annotations', after, n);
    // Two rows per run, one entry per run: DISTINCT, in order, from the cursor.
    const walked = (await from(a.runId.slice(0, -2), 1000)).filter((w) => w.runId === a.runId || w.runId === b.runId);
    expect(walked).toEqual([{ runId: a.runId, live: true }, { runId: b.runId, live: true }]);
    expect(await from(a.runId, 1)).toEqual([{ runId: b.runId, live: true }]);
    expect((await from('', 1)).length).toBe(1);
  }],
  ['cleanRunChildOrphans never counts or deletes a live run\'s rows, with or without holds (ADR 1222 P7c)', async (s) => {
    // The orphan half (rows whose run is gone) needs a raw write the adapters
    // refuse; it is in test/adr1181-orphan-scan.test.ts (P7c). This case runs
    // the statement's real SQL on each backend, both hold forms.
    const r = mkRun(`c-clean-${uid()}`);
    await s.insertRun(r);
    await s.insertAnnotation({ annotationId: `${r.runId}-1`, runId: r.runId, tenantId: r.tenantId, payload: {}, createdAt: T0 });
    for (const heldTenants of [[], ['some-held-tenant']]) {
      expect(await s.cleanRunChildOrphans!('annotations', [r.runId, `${r.runId}-never`], { heldTenants, dryRun: true })).toEqual({ rows: 0, held: 0 });
      expect(await s.cleanRunChildOrphans!('annotations', [r.runId], { heldTenants, dryRun: false })).toEqual({ rows: 0, held: 0 });
    }
    expect((await s.walkRunChildRuns('annotations', r.runId.slice(0, -1), 10)).some((w) => w.runId === r.runId)).toBe(true);
    await expect(s.cleanRunChildOrphans!('runs' as never, [r.runId], { heldTenants: [], dryRun: true })).rejects.toThrow(/not a run-child table/);
  }],
  ['pruneTerminalRuns retires old terminal runs with their children; holds and live runs stay', async (s) => {
    const t = `c-pr-${uid()}`; const held = `c-pr-${uid()}`;
    const old = { status: 'completed' as const, createdAt: '1998-01-01T00:00:00.000Z', updatedAt: '1998-01-02T00:00:00.000Z' };
    const r = mkRun(`${t}-old`, { tenantId: t, ...old });
    await s.insertRun(r);
    await s.insertRun(mkRun(`${held}-old`, { tenantId: held, ...old }));
    await s.insertRun(mkRun(`${t}-live`, { tenantId: t, status: 'running', createdAt: old.createdAt, updatedAt: old.updatedAt }));
    await s.kvSet(`hostext:runartifact:${r.runId}:n`, '{}');
    let runs = 0;
    for (let res = await s.pruneTerminalRuns('1999-01-01T00:00:00.000Z', 100, { heldTenantIds: [held] }); res.runs > 0; res = await s.pruneTerminalRuns('1999-01-01T00:00:00.000Z', 100, { heldTenantIds: [held] })) runs += res.runs;
    expect(runs).toBeGreaterThanOrEqual(1);
    expect(await s.getRun(r.runId)).toBeNull();
    expect(await s.kvGet(`hostext:runartifact:${r.runId}:n`)).toBeNull();
    expect(await s.getRun(`${held}-old`)).not.toBeNull();
    expect(await s.getRun(`${t}-live`)).not.toBeNull();
  }],
];

export const STORAGE_CONTRACT_CASES: Partial<Record<StoragePortName, PortCases>> = {
  secrets, meters, runs, dispatch, events, interrupts, idempotency, invocations, workspace, mediaBytes,
  chat, notifications, webhooks, kv, messaging, agents, host, pubsub, audit, analyticsOutbox,
  maintenance,
};

/** Register every contract case against one backend, grouped by port. */
export function registerStorageContractCases(backend: ContractBackend): void {
  for (const [port, cases] of Object.entries(STORAGE_CONTRACT_CASES)) {
    describe(`storage contract (${backend.label}): ${port} port`, () => {
      for (const [title, fn] of cases ?? []) {
        STORAGE_CONTRACT_CASE_TITLES.add(title);
        it(title, async (ctx) => {
          if (backend.skipCase?.(title)) return ctx.skip();
          await fn(backend.storage(), backend.kind);
        });
      }
    });
  }
}
