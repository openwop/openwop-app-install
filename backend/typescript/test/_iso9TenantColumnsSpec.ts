/**
 * ADR 1185 ISO-9 (Data A+ Wave 3 P6) — the shared behaviour of the tenant
 * columns on `chat_messages`, `relay_outbound`, `effect_escape_ledger` and
 * `run_budget`: the writers stamp them, the `parent-tenant-columns` conversion
 * fills older rows (resumable, idempotent), the fold re-stamps them from their
 * parents, and teardown removes relay egress through its device.
 *
 * Run by `adr1185-iso9-tenant-columns.test.ts` (SQLite file adapter, and the
 * Postgres adapter on pg-mem) and `adr1185-iso9-tenant-columns-postgres-live.test.ts`
 * (the Postgres adapter on a real server). Each lane supplies the Storage and a
 * RAW query (`?` placeholders), because the Storage read API does not return
 * the column.
 */
import { beforeEach, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { PARENT_TENANT_TABLES } from '../src/storage/auditTenant.js';
import { checkAutonomousRunBudget, checkDeepInvestigationBudget } from '../src/host/runBudgetService.js';
import { __resetBackfillsForTests, isBackfillDone, runBackfillSlice } from '../src/host/backfill/backfillRunner.js';
import { parentTenantBackfill } from '../src/host/backfill/tenantKeyBackfills.js';

export interface Iso9Lane {
  storage: () => Storage;
  /** A raw read or write; `?` placeholders. */
  query: (sql: string, params?: readonly unknown[]) => Promise<Array<Record<string, unknown>>>;
  /**
   * ADR 1222 D3/D4 — what an escape-ledger append for a run that does not exist
   * does on this lane. `refused`: the adapter refuses it (`run_not_found`) and
   * writes nothing (SQLite under the default `cold`, checked in the write
   * transaction). `either`: refused once the boot reconciler's `NOT VALID` key
   * has committed, written with a NULL tenant before (real Postgres, where the
   * reconciler is not awaited by boot). The NULL-stamp half is pinned
   * deterministically with the check off in the SQLite file.
   */
  orphanRunChild: 'refused' | 'either';
  /**
   * Insert a pre-existing orphan escape row (written before the key existed),
   * or return false when this lane's schema refuses it now (a Postgres `NOT
   * VALID` key enforces new rows). Raw SQL, not the adapter.
   */
  insertLegacyOrphanEscape: (row: { runId: string; createdAt: string }) => Promise<boolean>;
}

const T0 = '2026-11-30T12:00:00.000Z';
const NOW = Date.parse(T0);
const CFG = { limit: 100, windowMs: 3_600_000 };
const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

const mkRun = (runId: string, tenantId: string): RunRecord => ({
  runId, workflowId: `wf.${runId}`, tenantId, status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: T0, updatedAt: T0,
});

export function defineIso9Spec(lane: Iso9Lane): void {
  const s = (): Storage => lane.storage();

  beforeEach(async () => {
    __resetBackfillsForTests();
    // A shared database must start clean: these tables, their parents, and the
    // conversion's state row.
    for (const t of ['chat_messages', 'chat_sessions', 'relay_outbound', 'relay_devices', 'effect_escape_ledger', 'runs', 'run_budget']) {
      await lane.query(`DELETE FROM ${t}`);
    }
    await lane.query(`DELETE FROM __app_meta WHERE key = ?`, ['app_backfill:parent-tenant-columns']);
  });

  const tenants = async (table: string, col: string, val: string): Promise<Array<string | null>> =>
    (await lane.query(`SELECT tenant_id FROM ${table} WHERE ${col} = ? ORDER BY tenant_id`, [val])).map((r) => (r.tenant_id ?? null) as string | null);
  const budgetTenant = async (prefix: string): Promise<Array<{ bucket: string; tenant_id: string | null }>> =>
    (await lane.query(`SELECT bucket, tenant_id FROM run_budget WHERE bucket LIKE ? ORDER BY bucket`, [`${prefix}%`]))
      .map((r) => ({ bucket: String(r.bucket), tenant_id: (r.tenant_id ?? null) as string | null }));

  /** One tenant's rows in every ISO-9 table, written through the real writers. */
  async function seedTenant(tenant: string, tag: string): Promise<void> {
    await s().insertRun(mkRun(`run-${tag}`, tenant));
    await s().appendEffectEscape({ runId: `run-${tag}`, nodeId: 'n', invocationId: 'inv-1', effectKind: 'http', createdAt: T0 });
    await s().createChatSession({ sessionId: `sess-${tag}`, tenantId: tenant, title: 't', createdAt: T0, updatedAt: T0, messageCount: 0 });
    await s().appendChatMessage({ messageId: `msg-${tag}-1`, sessionId: `sess-${tag}`, role: 'user', content: '{}', meta: null, authorSubject: null, createdAt: T0 });
    await s().appendChatMessage({ messageId: `msg-${tag}-2`, sessionId: `sess-${tag}`, role: 'assistant', content: '{}', meta: null, authorSubject: null, createdAt: T0 });
    await s().upsertRelayDevice({ relayId: `relay-${tag}`, tenantId: tenant, channel: 'signal', status: 'active', registeredAt: T0 });
    await s().enqueueRelayOutbound({ egressId: `eg-${tag}`, relayId: `relay-${tag}`, channel: 'signal', conversationId: 'c', text: 'hi', enqueuedAt: T0 });
    await checkAutonomousRunBudget(s(), tenant, NOW, CFG);
    await checkDeepInvestigationBudget(s(), tenant, `conv-${tag}`, NOW, CFG);
  }

  it('1. every writer stamps the parent\'s tenant; a missing parent gives NULL, never a guess', async () => {
    await seedTenant('tenant-a', 'a');
    await seedTenant('user:u:b', 'b'); // a tenant id with colons
    expect(await tenants('effect_escape_ledger', 'run_id', 'run-a')).toEqual(['tenant-a']);
    expect(await tenants('chat_messages', 'session_id', 'sess-a')).toEqual(['tenant-a', 'tenant-a']);
    expect(await tenants('relay_outbound', 'relay_id', 'relay-a')).toEqual(['tenant-a']);
    expect(await tenants('chat_messages', 'session_id', 'sess-b')).toEqual(['user:u:b', 'user:u:b']);
    expect((await budgetTenant('tenant-a:')).map((r) => r.tenant_id)).toEqual(['tenant-a']);
    expect((await budgetTenant('deep:user:u:b:')).map((r) => r.tenant_id)).toEqual(['user:u:b']);
    // A second consume keeps the stamp; a stamped row is never overwritten.
    await checkAutonomousRunBudget(s(), 'tenant-a', NOW, CFG);
    expect((await budgetTenant('tenant-a:')).map((r) => r.tenant_id)).toEqual(['tenant-a']);
    // No parent row: NULL, never a guess. For the escape ledger, ADR 1222 D3/D4
    // refuses the write outright on a keyed lane (a stronger outcome than a
    // NULL stamp: no orphan at all); the lane says which outcome it guarantees.
    let orphan: 'written' | 'refused' = 'written';
    try {
      await s().appendEffectEscape({ runId: 'run-gone', nodeId: 'n', invocationId: 'i', effectKind: 'http', createdAt: T0 });
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'run_not_found') throw err;
      orphan = 'refused';
    }
    if (lane.orphanRunChild === 'refused') expect(orphan).toBe('refused');
    expect(await tenants('effect_escape_ledger', 'run_id', 'run-gone')).toEqual(orphan === 'refused' ? [] : [null]);
    await s().enqueueRelayOutbound({ egressId: 'eg-gone', relayId: 'relay-gone', channel: 'signal', conversationId: 'c', text: 'x', enqueuedAt: T0 });
    expect(await tenants('relay_outbound', 'relay_id', 'relay-gone')).toEqual([null]);
  });

  it('2. the conversion fills pre-column rows from their parents, leaves orphans and deep buckets NULL, and is idempotent', async () => {
    await seedTenant('tenant-a', 'a');
    await seedTenant('anon:s1', 'b');
    // Rows written before the column existed.
    for (const t of PARENT_TENANT_TABLES) await lane.query(`UPDATE ${t} SET tenant_id = NULL`);
    // A pre-column orphan: written before ADR 1222's check existed, so it goes
    // in raw (the adapter now refuses it). A lane whose key refuses even a raw
    // row cannot hold one, and skips only the orphan's own assertion below.
    const hasLegacyOrphan = await lane.insertLegacyOrphanEscape({ runId: 'run-gone', createdAt: T0 });

    // 2 escapes, 4 messages, 2 egress, 2 autonomous buckets (deep ones are not derivable).
    expect(await s().countRowsMissingTenant()).toMatchObject({ chat_messages: 4, relay_outbound: 2, effect_escape_ledger: 2, run_budget: 2 });
    expect(await parentTenantBackfill.remaining!(s())).toBe(10);

    // batchSize 20 ⇒ a window of ONE parent per batch: the cursor walks parents and tables.
    const out = await runBackfillSlice(s(), parentTenantBackfill, { batchSize: 20, ...noSleep });
    expect(out.outcome).toBe('done');
    expect(out.processed).toBe(10);
    expect(await isBackfillDone(s(), parentTenantBackfill.id)).toBe(true);

    expect(await tenants('effect_escape_ledger', 'run_id', 'run-a')).toEqual(['tenant-a']);
    if (hasLegacyOrphan) expect(await tenants('effect_escape_ledger', 'run_id', 'run-gone')).toEqual([null]);
    expect(await tenants('chat_messages', 'session_id', 'sess-b')).toEqual(['anon:s1', 'anon:s1']);
    expect(await tenants('relay_outbound', 'relay_id', 'relay-b')).toEqual(['anon:s1']);
    expect((await budgetTenant('anon:s1:')).map((r) => r.tenant_id)).toEqual(['anon:s1']);
    expect((await budgetTenant('deep:')).map((r) => r.tenant_id)).toEqual([null, null]);
    expect(await s().countRowsMissingTenant()).toMatchObject({ chat_messages: 0, relay_outbound: 0, effect_escape_ledger: 0, run_budget: 0 });
    // TK-W3-2 — what the conversion could not fill is counted, not hidden: the two
    // deep buckets, and the pre-column orphan escape where the lane can hold one.
    expect(await s().countRowsMissingTenant()).toMatchObject({
      'run_budget.unfillable': 2, 'effect_escape_ledger.unfillable': hasLegacyOrphan ? 1 : 0, 'chat_messages.unfillable': 0, 'relay_outbound.unfillable': 0,
    });

    // A second full walk converts nothing and changes nothing.
    let cursor: string | null = null;
    let again = 0;
    do {
      const r = await parentTenantBackfill.runBatch(s(), cursor, { batchSize: 20 });
      again += r.processed;
      cursor = r.cursor;
    } while (cursor !== null);
    expect(again).toBe(0);
  });

  it('3. the conversion resumes from a saved cursor, across the table boundary, with the same result', async () => {
    await seedTenant('tenant-a', 'a');
    await seedTenant('tenant-b', 'b');
    await seedTenant('tenant-c', 'c');
    for (const t of PARENT_TENANT_TABLES) await lane.query(`UPDATE ${t} SET tenant_id = NULL`);

    // Two batches, then "the instance dies": only the cursor survives.
    const seen: string[] = [];
    let cursor: string | null = null;
    let processed = 0;
    for (let i = 0; i < 2; i++) {
      const r = await parentTenantBackfill.runBatch(s(), cursor, { batchSize: 20 });
      processed += r.processed;
      cursor = r.cursor;
      if (cursor !== null) seen.push(cursor);
    }
    expect(cursor).not.toBeNull();
    expect(await tenants('chat_messages', 'session_id', 'sess-c')).toEqual([null, null]); // not reached yet

    // Resume from the saved cursor on a "new instance".
    while (cursor !== null) {
      const r = await parentTenantBackfill.runBatch(s(), cursor, { batchSize: 20 });
      processed += r.processed;
      cursor = r.cursor;
      if (cursor !== null) seen.push(cursor);
    }
    expect(processed).toBe(15); // 6 messages + 3 egress + 3 escapes + 3 autonomous buckets
    // The cursor named every table on the way.
    for (const t of PARENT_TENANT_TABLES) expect(seen.some((c) => c.startsWith(`${t}|`)), t).toBe(true);
    for (const tag of ['a', 'b', 'c']) {
      expect(await tenants('chat_messages', 'session_id', `sess-${tag}`)).toEqual([`tenant-${tag}`, `tenant-${tag}`]);
      expect(await tenants('relay_outbound', 'relay_id', `relay-${tag}`)).toEqual([`tenant-${tag}`]);
      expect(await tenants('effect_escape_ledger', 'run_id', `run-${tag}`)).toEqual([`tenant-${tag}`]);
    }
  });

  it('4. the fold re-stamps every ISO-9 table from its moved parent, including a row the conversion has not reached', async () => {
    await seedTenant('anon:s9', 'f');
    await seedTenant('tenant-z', 'z');
    // A pre-column row (NULL) in each parent-keyed table.
    await lane.query(`UPDATE chat_messages SET tenant_id = NULL WHERE message_id = ?`, ['msg-f-1']);
    await lane.query(`UPDATE relay_outbound SET tenant_id = NULL WHERE egress_id = ?`, ['eg-f']);
    await lane.query(`UPDATE effect_escape_ledger SET tenant_id = NULL WHERE run_id = ?`, ['run-f']);

    await s().reassignTenant('anon:s9', 'user:u9');

    expect(await tenants('chat_messages', 'session_id', 'sess-f')).toEqual(['user:u9', 'user:u9']);
    expect(await tenants('relay_outbound', 'relay_id', 'relay-f')).toEqual(['user:u9']);
    expect(await tenants('effect_escape_ledger', 'run_id', 'run-f')).toEqual(['user:u9']);
    expect((await budgetTenant('user:u9:')).map((r) => r.tenant_id)).toEqual(['user:u9']);
    expect((await budgetTenant('deep:user:u9:')).map((r) => r.tenant_id)).toEqual(['user:u9']);
    expect(await budgetTenant('anon:s9:')).toEqual([]);
    // Another tenant's rows are untouched.
    expect(await tenants('chat_messages', 'session_id', 'sess-z')).toEqual(['tenant-z', 'tenant-z']);
    expect(await tenants('effect_escape_ledger', 'run_id', 'run-z')).toEqual(['tenant-z']);
  });

  it('4b. TK-W3-1: the fold re-stamps only the sessions and relay devices it moved, not every destination one', async () => {
    await seedTenant('anon:s8', 'm');
    await seedTenant('user:u8', 'd');
    // The destination's own pre-column rows: the conversion's to fill, not the fold's.
    await lane.query(`UPDATE chat_messages SET tenant_id = NULL WHERE session_id = ?`, ['sess-d']);
    await lane.query(`UPDATE relay_outbound SET tenant_id = NULL WHERE relay_id = ?`, ['relay-d']);
    await lane.query(`UPDATE chat_messages SET tenant_id = NULL WHERE message_id = ?`, ['msg-m-2']);

    const out = await s().reassignTenant('anon:s8', 'user:u8');

    expect(await tenants('chat_messages', 'session_id', 'sess-m')).toEqual(['user:u8', 'user:u8']);
    expect(await tenants('relay_outbound', 'relay_id', 'relay-m')).toEqual(['user:u8']);
    expect(await tenants('chat_messages', 'session_id', 'sess-d')).toEqual([null, null]);
    expect(await tenants('relay_outbound', 'relay_id', 'relay-d')).toEqual([null]);
    // Counted: the moved session's two messages and its one egress row, nothing more.
    expect(out.tables).toMatchObject({ chat_messages: 2, relay_outbound: 1 });
  });

  it('5. teardown removes the tenant\'s relay egress with its device, and only that tenant\'s', async () => {
    await seedTenant('tenant-a', 'a');
    await seedTenant('tenant-b', 'b');
    // A pre-column egress row: teardown must not depend on the column.
    await lane.query(`UPDATE relay_outbound SET tenant_id = NULL WHERE egress_id = ?`, ['eg-a']);

    await s().deleteAllTenantData('tenant-a');

    expect(await tenants('relay_outbound', 'relay_id', 'relay-a')).toEqual([]);
    expect(await tenants('chat_messages', 'session_id', 'sess-a')).toEqual([]);
    expect(await tenants('effect_escape_ledger', 'run_id', 'run-a')).toEqual([]);
    expect(await budgetTenant('tenant-a:')).toEqual([]);
    expect(await tenants('relay_outbound', 'relay_id', 'relay-b')).toEqual(['tenant-b']);
    expect(await tenants('chat_messages', 'session_id', 'sess-b')).toEqual(['tenant-b', 'tenant-b']);
  });
}
