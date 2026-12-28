/**
 * ADR 1024 P1 — destination sync: who may change a sync, what may leave, where it may
 * go, and who may approve a warehouse load. Feature-loop row 73 (`CDP2WF-4/-5/-6/-16`).
 *
 * Each describe is one decision, and each is written so removing its mechanism fails it:
 *  D1 a Viewer reads syncs but cannot create, edit, delete, prepare or advance one, over
 *     HTTP or through the chat tools (before: the toggle was the only check);
 *  D2 `[]`, a malformed label and an erased subject never leave on ANY egress path (before:
 *     only the onward path dropped `[]`, and nothing checked erasure); a narrowTo that
 *     empties the label drops the envelope; the onward URL must be the sync's own;
 *  D3 a warehouse approval covers exactly its rows, a newer batch supersedes the old
 *     pending row, the inbox can decide it (before: 404 "Proposing agent no longer
 *     exists"), and the member who asked for the load cannot approve it.
 *
 * Red when (sabotage-witnessed in this PR, each applied and reverted in one step):
 *  - `requireWrite` → `requireRead` on POST/PATCH/DELETE/prepare/advance (routes.ts);
 *  - `toolGate(scope,'workspace:write')` → `'workspace:read'` in `runRunTool`;
 *  - `selectEligible` without the `isNoOnwardUse` / `isMalformedLabel` / `isErasedRecord` arm,
 *    or matching only the exact spelling (no `collectedIdentityForms` fold);
 *  - `buildOnwardEnvelopes` without the D2.3 `isNoOnwardUse(onward)` drop;
 *  - `prepareOnward` without the `destination_mismatch` comparison;
 *  - `warehouseBatchKey` without the rows digest (a changed batch is allowed);
 *  - `moveSlotTo` not superseding, or `supersede` keeping the old batch's map row;
 *  - `'warehouse-load'` mapped back to `'run-proposal'` (the inbox 404 returns);
 *  - the separation-of-duties `some(...)` check removed, or applied to reject too;
 *  - the decider's `workspace:write` check removed, or the reject lane's `outcome` unthreaded.
 * (w86) The race case holds the first load's batch-key read until the second has
 * read it too, so the insert-if-absent loser path really runs; a loser that
 * proceeds as a winner leaves two pending rows and the case goes red. The viewer
 * refusals assert their body, and D1 reads back that no refused write landed.
 */
import { __keyIssuerLookupForTests, registerKeyIssuerLookup } from '../src/host/delegatedSubject.js';
import { RUN_LIMITS_METADATA_KEY, withRunLimits } from '../src/host/runLimits.js';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createWorkspace, createMember } from '../src/host/accessControlService.js';
import { userIdFor } from '../src/features/users/usersService.js';
import { writeErasureTombstone } from '../src/features/consent/consentService.js';
import {
  buildOnwardEnvelopes,
  buildWarehouseRows,
  createDestinationSync,
  prepareSyncBatch,
} from '../src/features/destination-sync/destinationSyncService.js';
import { buildDestinationSyncSurface } from '../src/features/destination-sync/surface.js';
import { runListTool, runRunTool } from '../src/features/destination-sync/agentTools.js';
import { warehouseLoad, setWarehouseLoadStorage } from '../src/features/destination-sync/warehouseLoadService.js';
import { claimApproval, rejectApproval } from '../src/host/approvalDecision.js';
import { getApproval, listApprovals } from '../src/host/approvalService.js';
import { __resetGovernanceStore } from '../src/host/governanceService.js';
import type { BrokeredEgressDeps } from '../src/host/brokeredEgress.js';
import {
  RUN_RECORDS_TOGGLE, RUNS_KEPT_PER_SYNC, listSyncRuns, recordSyncRun, recordTerminalSyncRun,
} from '../src/features/destination-sync/syncRunRecords.js';
import { ONWARD_SYNC_WORKFLOW_ID } from '../src/features/destination-sync/onwardSyncWorkflow.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { deleteDestinationSync, listDestinationSyncs, updateDestinationSync } from '../src/features/destination-sync/destinationSyncService.js';
import { actor } from './helpers/deciderIdentity.js';

let app: Awaited<ReturnType<typeof createApp>>;
let server: Server;
let BASE = '';
let storage: Storage;
let WS = '';
const OWNER = 'oidc:d1024-owner';
const EDITOR = 'oidc:d1024-editor';
const EDITOR2 = 'oidc:d1024-editor2';
const VIEWER = 'oidc:d1024-viewer';
const PEER = 'https://peer.example/host/openwop-app/trigger-bridge/ingest';

async function on(id: string): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: 'on' }, 'test');
}

async function login(subject: string): Promise<string> {
  const res = await fetch(`${BASE}/host/openwop-app/test/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subject, tenantId: WS, displayName: subject, sharedWorkspace: true }),
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function call(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${BASE}/host/openwop-app/destination-sync/syncs${path}`, {
    method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Record<string, unknown>) };
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  setWarehouseLoadStorage(storage);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });
  for (const id of ['cdp', 'destination-sync']) await on(id);
  const ws = await createWorkspace({ name: 'ADR 1024 destination sync', ownerSubject: OWNER });
  WS = ws.orgId ?? ws.tenantId;
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Editor', subject: userIdFor(WS, EDITOR), roles: ['editor'] });
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Editor 2', subject: userIdFor(WS, EDITOR2), roles: ['editor'] });
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Viewer', subject: userIdFor(WS, VIEWER), roles: ['viewer'] });
});

afterAll(async () => {
  delete process.env.OPENWOP_CDP_PURPOSE_PROPAGATION_ENABLED;
  await new Promise<void>((r) => server.close(() => r()));
});

describe('D1 — a Viewer reads syncs and changes none of them', () => {
  const body = { name: 'Webhook', destinationKind: 'webhook', sourceObject: 'contact', fieldMap: [{ from: 'email', to: 'e' }] };

  it('an editor creates, edits, prepares, advances and deletes; a viewer gets 403 on each write', async () => {
    const editor = await login(EDITOR);
    const viewer = await login(VIEWER);
    const created = await call(editor, 'POST', '', body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = encodeURIComponent(String(created.body.syncId));

    // The read half stays open to a viewer.
    expect((await call(viewer, 'GET', '')).status).toBe(200);
    expect((await call(viewer, 'GET', `/${id}`)).status).toBe(200);
    expect((await call(viewer, 'POST', `/${id}/dry-run`, { sample: { email: 'a@x.test' } })).status).toBe(200);

    const writes: Array<[string, string, unknown]> = [
      ['POST', '', body],
      ['PATCH', `/${id}`, { name: 'renamed' }],
      ['POST', `/${id}/prepare`, { records: [] }],
      ['POST', `/${id}/advance`, { cursor: '2026-01-01' }],
      ['DELETE', `/${id}`, undefined],
    ];
    for (const [method, path, b] of writes) {
      const r = await call(viewer, method, path, b);
      expect(r.status, `${method} ${path} as a viewer`).toBe(403);
      expect(r.body.error, `${method} ${path} as a viewer`).toBe('forbidden_scope');
    }
    // None of the refused writes landed: the sync is still there, still named as created.
    const after = await call(editor, 'GET', `/${id}`);
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.body)).toContain('"name":"Webhook"');
    expect(JSON.stringify(after.body)).not.toContain('renamed');
    // ...and every one of them still works for the editor.
    expect((await call(editor, 'PATCH', `/${id}`, { name: 'renamed' })).status).toBe(200);
    expect((await call(editor, 'POST', `/${id}/prepare`, { records: [] })).status).toBe(200);
    expect((await call(editor, 'POST', `/${id}/advance`, { cursor: '2026-01-01' })).status).toBe(200);
    expect((await call(editor, 'DELETE', `/${id}`)).status).toBe(204);
  });

  it('the chat tools run the same predicate: a viewer lists but cannot run a sync', async () => {
    const sync = await createDestinationSync({ tenantId: WS, ...body, name: 'Tool sync' });
    const viewerScope = { tenantId: WS, actingUserId: userIdFor(WS, VIEWER) };
    const listed = JSON.parse((await runListTool({}, viewerScope)).content) as { syncs: Array<{ syncId: string }> };
    expect(listed.syncs.some((s) => s.syncId === sync.syncId)).toBe(true);

    const deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
    const refused = await runRunTool(deps, { syncId: sync.syncId }, viewerScope);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content).error).toBe('forbidden_scope');

    // An editor passes the gate and reaches the kind check (a webhook sync has no chat igniter).
    const editorRun = await runRunTool(deps, { syncId: sync.syncId }, { tenantId: WS, actingUserId: userIdFor(WS, EDITOR) });
    expect(JSON.parse(editorRun.content).error).toBe('unsupported_destination_kind');
  });
});

describe('D2 — nothing a label forbids, or an erasure removed, leaves on any path', () => {
  const T = 'tenant-1024-egress';
  const base = { tenantId: T, syncId: 'dsync:1024', syncMode: 'batch' as const, cursorField: 'updatedAt', fieldMap: [{ from: 'email', to: 'EMAIL' }], warehouseKeyField: 'email' };
  const records = [
    { email: 'keep@x.test', permittedPurposes: ['analytics'] },
    { email: 'unlabelled@x.test' }, // RFC 0128 §1: no constraint asserted → ships
    { email: 'none@x.test', permittedPurposes: [] }, // no onward use → dropped
    { email: 'garbled@x.test', permittedPurposes: 'analytics' }, // malformed → dropped
    { email: 'Erased@X.test', permittedPurposes: ['analytics'] }, // tombstoned (any case) → dropped
    { email: 'visitor@x.test', visitorId: 'VK-Erased-7', permittedPurposes: ['analytics'] }, // erased visitor key → dropped
  ];

  beforeAll(async () => {
    await writeErasureTombstone(T, 'erased@x.test');
    // A non-email identity is matched in the CDP's folded form too (the visitor index's rule).
    await writeErasureTombstone(T, 'vk-erased-7');
  });

  it('the warehouse rows, /prepare and the onward envelopes all drop the same four', async () => {
    const wh = await buildWarehouseRows(base, records);
    expect(wh.rows.map((r) => r.json.EMAIL)).toEqual(['keep@x.test', 'unlabelled@x.test']);
    expect(wh.dropped).toBe(4);

    const prep = await prepareSyncBatch(base, records);
    expect(prep.payloads).toEqual([{ EMAIL: 'keep@x.test' }, { EMAIL: 'unlabelled@x.test' }]);
    expect(prep.dropped).toBe(4);

    const onward = await buildOnwardEnvelopes(base, records);
    expect(onward.envelopes.map((e) => e.webhook.body.EMAIL)).toEqual(['keep@x.test', 'unlabelled@x.test']);
    expect(onward.dropped).toBe(4);
  });

  it('a narrowTo that leaves nothing in common drops the envelope instead of POSTing `[]`', async () => {
    const out = await buildOnwardEnvelopes({ ...base, narrowTo: ['advertising'] }, [{ email: 'a@x.test', permittedPurposes: ['analytics'] }]);
    expect(out.envelopes).toEqual([]);
    expect(out.dropped).toBe(1);
  });

  it('prepare-onward refuses a URL that is not the sync\'s own, and accepts its normalised form', async () => {
    process.env.OPENWOP_CDP_PURPOSE_PROPAGATION_ENABLED = 'true';
    try {
      const sync = await createDestinationSync({
        tenantId: T, name: 'Peer', destinationKind: 'openwop-host', sourceObject: 'contact',
        fieldMap: [{ from: 'email', to: 'e' }], connectionId: 'conn:peer', peerIngestUrl: PEER,
      });
      const surface = buildDestinationSyncSurface({ tenantId: T });
      const rec = [{ email: 'a@x.test', permittedPurposes: ['analytics'] }];
      expect((await surface.prepareOnward!({ syncId: sync.syncId, records: rec, peerIngestUrl: 'https://attacker.example/ingest' })).error).toBe('destination_mismatch');
      expect((await surface.prepareOnward!({ syncId: sync.syncId, records: rec })).error).toBe('destination_mismatch');
      const ok = await surface.prepareOnward!({ syncId: sync.syncId, records: rec, peerIngestUrl: `HTTPS://Peer.Example:443${new URL(PEER).pathname}/` });
      expect(ok.error).toBeUndefined();
      expect(ok.count).toBe(1);
    } finally {
      delete process.env.OPENWOP_CDP_PURPOSE_PROPAGATION_ENABLED;
    }
  });

  it('a peer URL carrying credentials or a query string is refused at create', async () => {
    for (const peerIngestUrl of ['https://user:pw@peer.example/ingest', 'https://peer.example/ingest?token=abc']) {
      await expect(createDestinationSync({
        tenantId: T, name: 'Bad peer', destinationKind: 'openwop-host', sourceObject: 'contact',
        fieldMap: [{ from: 'email', to: 'e' }], connectionId: 'conn:peer', peerIngestUrl,
      })).rejects.toMatchObject({ httpStatus: 400, message: '`peerIngestUrl` must not carry credentials or a query string; put the credential in the Connection.' });
    }
  });
});

describe('D3 — a warehouse approval is bound to its rows, decidable in the inbox, and not by its requester', () => {
  const recordsA = [{ id: 'c1', email: 'a@x.test' }, { id: 'c2', email: 'b@x.test' }];
  const recordsB = [{ id: 'c1', email: 'a@x.test' }, { id: 'c3', email: 'c@x.test' }];
  let syncId = '';
  const decideDeps = (): { storage: Storage; hostSuite: HostAdapterSuite } => ({ storage, hostSuite: app.locals.hostSuite as HostAdapterSuite });
  const loadDeps = (actingUserId: string): BrokeredEgressDeps => ({ storage, tenantId: WS, runId: '', actingUserId, orgId: WS });

  beforeAll(async () => {
    await __resetGovernanceStore(); // unset policy = approval-required
    const sync = await createDestinationSync({
      tenantId: WS, name: 'Warehouse', destinationKind: 'warehouse', sourceObject: 'contact',
      fieldMap: [{ from: 'email', to: 'EMAIL' }], syncMode: 'batch', connectionId: 'conn:bq',
      project: 'p', dataset: 'd', table: 't', warehouseKeyField: 'id',
    });
    syncId = sync.syncId;
  });

  it('a different batch at the same cursor needs its own approval, and supersedes the pending one', async () => {
    const editor = userIdFor(WS, EDITOR);
    const a = await warehouseLoad(loadDeps(editor), { syncId, records: recordsA });
    if (a.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${a.status}`);
    const again = await warehouseLoad(loadDeps(editor), { syncId, records: recordsA });
    expect(again.status === 'requires_approval' && again.approvalId).toBe(a.approvalId); // same rows → same row

    const b = await warehouseLoad(loadDeps(editor), { syncId, records: recordsB });
    if (b.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${b.status}`);
    expect(b.approvalId).not.toBe(a.approvalId);
    expect((await getApproval(a.approvalId))?.status).toBe('rejected'); // superseded
    const row = await getApproval(b.approvalId);
    expect(row?.rowsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.submitters).toEqual([editor]);

    // The superseded batch coming back asks again; it is not refused forever by the row
    // the supersede rejected (architect pass 2, N2), and it supersedes B in turn.
    const aAgain = await warehouseLoad(loadDeps(editor), { syncId, records: recordsA });
    if (aAgain.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${aAgain.status}`);
    expect(aAgain.approvalStatus).toBe('pending');
    expect(aAgain.approvalId).not.toBe(a.approvalId);
    expect((await getApproval(b.approvalId))?.status).toBe('rejected');
  });

  it('two loads of the same rows racing end with one approval, not two (grade-code M1)', async () => {
    const editor = userIdFor(WS, EDITOR);
    const rows = [{ id: 'c20', email: 'race@x.test' }];
    // Force the race: the FIRST load's batch-key read (a miss) is held until the
    // second load has read the same key, so both miss and both mint an approval
    // before either claims the key. Only the insert-if-absent claim can then
    // leave one approval (2 s fallback so a broken hold fails, never hangs).
    const BATCH = 'hostext:cdp:warehouse-load-approval:whbatch:';
    const realGet = storage.kvGet.bind(storage);
    let arrivals = 0;
    let release: () => void = () => {};
    const bothRead = new Promise<void>((r) => { release = r; });
    const hold = vi.spyOn(storage, 'kvGet').mockImplementation(async (key: string) => {
      if (!key.startsWith(BATCH) || arrivals >= 2) return realGet(key);
      arrivals += 1;
      const value = await realGet(key);
      if (arrivals === 1) await Promise.race([bothRead, new Promise<void>((r) => setTimeout(r, 2_000))]);
      else release();
      return value;
    });
    let x: Awaited<ReturnType<typeof warehouseLoad>>;
    let y: Awaited<ReturnType<typeof warehouseLoad>>;
    try {
      [x, y] = await Promise.all([
        warehouseLoad(loadDeps(editor), { syncId, records: rows }),
        warehouseLoad(loadDeps(editor), { syncId, records: rows }),
      ]);
    } finally { hold.mockRestore(); }
    expect(arrivals).toBe(2);
    if (x.status !== 'requires_approval' || y.status !== 'requires_approval') throw new Error('expected requires_approval twice');
    expect(x.approvalId).toBe(y.approvalId);
    const winner = await getApproval(x.approvalId);
    expect(winner?.status).toBe('pending');
    // The loser's own fresh row was minted and then superseded, not left pending.
    const batch = (await listApprovals(WS)).filter((a) => a.spendIdemKey === winner?.spendIdemKey);
    expect(batch.map((a) => a.status).sort()).toEqual(['pending', 'rejected']);
  });

  it('the requester cannot approve it; a viewer cannot decide it; another editor approves it in the inbox', async () => {
    const editor = userIdFor(WS, EDITOR);
    const out = await warehouseLoad(loadDeps(editor), { syncId, records: [{ id: 'c9', email: 'z@x.test' }] });
    if (out.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${out.status}`);

    await expect(claimApproval(decideDeps(), { tenantId: WS, decider: actor(editor) }, out.approvalId))
      .rejects.toMatchObject({ httpStatus: 403, details: { reason: 'separation-of-duties' } });
    // The viewer is refused by the write-scope check, not by separation of duties.
    await expect(claimApproval(decideDeps(), { tenantId: WS, decider: actor(userIdFor(WS, VIEWER)) }, out.approvalId))
      .rejects.toMatchObject({ httpStatus: 403, code: 'forbidden_scope', message: 'Missing required scope: workspace:write' });
    expect((await getApproval(out.approvalId))?.status).toBe('pending');

    // The inbox decides it (this was 404 "Proposing agent no longer exists" before ADR 1024).
    await claimApproval(decideDeps(), { tenantId: WS, decider: actor(userIdFor(WS, EDITOR2)) }, out.approvalId);
    expect((await getApproval(out.approvalId))?.status).toBe('approved');

    // The same rows now pass the gate and reach the insert (no BigQuery connection here).
    const loaded = await warehouseLoad(loadDeps(editor), { syncId, records: [{ id: 'c9', email: 'z@x.test' }] });
    expect(loaded.status).toBe('no_connection');
  });

  it('the person behind a run that acts as a key cannot approve its load; another editor can (ADR 0787)', async () => {
    const person = userIdFor(WS, EDITOR);
    // The key is theirs. A key nobody can trace counts as anyone's, so it would refuse EDITOR2 too.
    const issuers = __keyIssuerLookupForTests();
    registerKeyIssuerLookup(async (id) => (id === 'k' ? { issuer: person, tenantId: WS } : null));
    onTestFinished(() => { if (issuers) registerKeyIssuerLookup(issuers); });
    const out = await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: { keys: ['apikey:k'], people: [person] } }, () =>
      warehouseLoad(loadDeps('user:the-key'), { syncId, records: [{ id: 'c12', email: 'k@x.test' }] }));
    if (out.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${out.status}`);
    await expect(claimApproval(decideDeps(), { tenantId: WS, decider: actor(person) }, out.approvalId))
      .rejects.toMatchObject({ httpStatus: 403, details: { reason: 'separation-of-duties' } });
    await claimApproval(decideDeps(), { tenantId: WS, decider: actor(userIdFor(WS, EDITOR2)) }, out.approvalId);
    expect((await getApproval(out.approvalId))?.status).toBe('approved');
  });

  it('the requester may withdraw their own load, and a personal-workspace owner may approve their own', async () => {
    const editor = userIdFor(WS, EDITOR);
    const w = await warehouseLoad(loadDeps(editor), { syncId, records: [{ id: 'c10', email: 'w@x.test' }] });
    if (w.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${w.status}`);
    await rejectApproval(decideDeps(), { tenantId: WS, decider: actor(editor) }, w.approvalId);
    expect(await getApproval(w.approvalId)).toMatchObject({ status: 'rejected', decidedBy: editor });

    const p = await warehouseLoad(loadDeps(editor), { syncId, records: [{ id: 'c11', email: 'p@x.test' }] });
    if (p.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${p.status}`);
    await claimApproval(decideDeps(), { tenantId: WS, decider: actor(editor), decidedByPersonalOwner: true }, p.approvalId);
    expect(await getApproval(p.approvalId)).toMatchObject({ status: 'approved', decidedBy: editor });
  });
});

/**
 * ADR 1268 — run records (option C) and the per-sync pause switch, both behind the default-off
 * `destination-sync.run-records` sub-flag.
 *
 * Red when (sabotage-witnessed): the sub-flag check is dropped from `runRecordsEnabled` (the
 * OFF case writes a row and honours a stored `false`); any one `isSyncDisabled` refusal is
 * removed (route prepare / advance, surface prepare / prepareOnward / advance, the warehouse
 * load, the chat run tool); the runs route loses `requireRead` or the sub-flag 404; the
 * terminal hook stops checking that the sync is the run tenant's own; a `dropped` count or a
 * record body reaches a row; the per-sync bound or the 90-day bound is not enforced; deleting
 * a sync leaves its rows.
 */
describe('ADR 1268 — destination-sync run records and the pause switch', () => {
  const body = { name: 'Run-record webhook', destinationKind: 'webhook', sourceObject: 'contact', fieldMap: [{ from: 'email', to: 'e' }] };
  const setSub = async (status: 'on' | 'off'): Promise<void> => {
    const d = getToggleDefault(RUN_RECORDS_TOGGLE);
    if (!d) throw new Error(`no toggle ${RUN_RECORDS_TOGGLE}`);
    await saveConfig({ ...d, status }, 'test');
  };
  const loadDeps = (actingUserId: string): BrokeredEgressDeps => ({ storage, tenantId: WS, runId: '', actingUserId, orgId: WS });
  afterAll(async () => { await setSub('off'); });

  it('the sub-flag is OFF by default: nothing is recorded, the route is 404, and a stored `false` is not honoured', async () => {
    expect(getToggleDefault(RUN_RECORDS_TOGGLE)?.status).toBe('off');
    await setSub('off');
    const editor = await login(EDITOR);
    const created = await call(editor, 'POST', '', body);
    const id = encodeURIComponent(String(created.body.syncId));
    expect((await call(editor, 'POST', `/${id}/advance`, { cursor: '2026-02-01' })).status).toBe(200);
    expect(await listSyncRuns(WS, String(created.body.syncId))).toEqual([]);

    const runs = await call(editor, 'GET', `/${id}/runs`);
    expect(runs.status).toBe(404);
    expect(runs.body.details).toMatchObject({ feature: RUN_RECORDS_TOGGLE });
    // The switch cannot be set while the tenant cannot see it...
    const patch = await call(editor, 'PATCH', `/${id}`, { enabled: false });
    expect(patch.status).toBe(404);
    expect((await call(editor, 'GET', `/${id}`)).body.enabled).toBeUndefined();
    // ...and a `false` stored some other way does not stop the sync.
    await updateDestinationSync(WS, String(created.body.syncId), { enabled: false });
    expect((await call(editor, 'POST', `/${id}/prepare`, { records: [] })).status).toBe(200);
    expect((await call(editor, 'POST', `/${id}/advance`, { cursor: '2026-03-01' })).status).toBe(200);
  });

  it('a paused sync is refused at every run point, and can still be edited, dry-run and read', async () => {
    await setSub('on');
    process.env.OPENWOP_CDP_PURPOSE_PROPAGATION_ENABLED = 'true';
    try {
      const editor = await login(EDITOR);
      const viewer = await login(VIEWER);
      const created = await call(editor, 'POST', '', body);
      const syncId = String(created.body.syncId);
      const id = encodeURIComponent(syncId);
      expect((await call(viewer, 'PATCH', `/${id}`, { enabled: false })).status).toBe(403);
      expect((await call(editor, 'PATCH', `/${id}`, { enabled: 'no' })).status).toBe(400);
      const paused = await call(editor, 'PATCH', `/${id}`, { enabled: false });
      expect(paused.status).toBe(200);
      expect(paused.body.enabled).toBe(false);

      for (const [path, b] of [[`/${id}/prepare`, { records: [] }], [`/${id}/advance`, { cursor: '2026-04-01' }]] as const) {
        const r = await call(editor, 'POST', path, b);
        expect(r.status, path).toBe(409);
        expect(r.body.error, path).toBe('sync_disabled');
      }
      expect((await call(editor, 'GET', `/${id}`)).body.cursor).toBeUndefined(); // the refused advance did not land
      expect((await call(viewer, 'POST', `/${id}/dry-run`, { sample: { email: 'a@x.test' } })).status).toBe(200);
      expect((await call(viewer, 'GET', `/${id}`)).status).toBe(200);
      expect((await call(editor, 'PATCH', `/${id}`, { name: 'Renamed while paused' })).status).toBe(200);

      const surface = buildDestinationSyncSurface({ tenantId: WS, runId: 'run-1268-paused' });
      expect((await surface.prepare!({ syncId, records: [] })).error).toBe('sync_disabled');
      expect(await surface.advance!({ syncId, cursor: '2026-05-01' })).toEqual({ advanced: false, error: 'sync_disabled' });

      const peer = await createDestinationSync({
        tenantId: WS, name: 'Paused peer', destinationKind: 'openwop-host', sourceObject: 'contact',
        fieldMap: [{ from: 'email', to: 'e' }], connectionId: 'conn:peer', peerIngestUrl: PEER,
      });
      await updateDestinationSync(WS, peer.syncId, { enabled: false });
      expect((await surface.prepareOnward!({ syncId: peer.syncId, records: [], peerIngestUrl: PEER })).error).toBe('sync_disabled');

      await __resetGovernanceStore();
      const wh = await createDestinationSync({
        tenantId: WS, name: 'Paused warehouse', destinationKind: 'warehouse', sourceObject: 'contact',
        fieldMap: [{ from: 'email', to: 'EMAIL' }], connectionId: 'conn:bq', project: 'p', dataset: 'd', table: 't',
      });
      await updateDestinationSync(WS, wh.syncId, { enabled: false });
      const before = (await listApprovals(WS)).length;
      expect(await warehouseLoad(loadDeps(userIdFor(WS, EDITOR)), { syncId: wh.syncId, records: [{ id: 'p1', email: 'p@x.test' }] }))
        .toEqual({ status: 'disabled', reason: 'sync_disabled' });
      expect((await listApprovals(WS)).length, 'no approval is minted for a paused sync').toBe(before);

      const deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
      const editorScope = { tenantId: WS, actingUserId: userIdFor(WS, EDITOR) };
      for (const sid of [peer.syncId, wh.syncId]) {
        const out = await runRunTool(deps, { syncId: sid }, editorScope);
        expect(out.isError).toBe(true);
        expect(JSON.parse(out.content).error).toBe('sync_disabled');
      }
      const listed = JSON.parse((await runListTool({}, editorScope)).content) as { syncs: Array<{ syncId: string; enabled?: boolean }> };
      expect(listed.syncs.find((s) => s.syncId === wh.syncId)?.enabled).toBe(false);

      // Back on: it runs again.
      expect((await call(editor, 'PATCH', `/${id}`, { enabled: true })).status).toBe(200);
      expect((await call(editor, 'POST', `/${id}/prepare`, { records: [] })).status).toBe(200);
    } finally {
      delete process.env.OPENWOP_CDP_PURPOSE_PROPAGATION_ENABLED;
    }
  });

  it('advance and the warehouse load each leave a row a viewer can read, with counts and codes only', async () => {
    await setSub('on');
    await __resetGovernanceStore();
    const editor = await login(EDITOR);
    const viewer = await login(VIEWER);
    const wh = await createDestinationSync({
      tenantId: WS, name: 'Recorded warehouse', destinationKind: 'warehouse', sourceObject: 'contact',
      fieldMap: [{ from: 'email', to: 'EMAIL' }], connectionId: 'conn:bq', project: 'p', dataset: 'd', table: 't', warehouseKeyField: 'id',
    });
    const records = [
      { id: 'r1', email: 'kept-1268@x.test' },
      { id: 'r2', email: 'none-1268@x.test', permittedPurposes: [] }, // dropped: must not show as a count
    ];
    const load = await warehouseLoad({ ...loadDeps(userIdFor(WS, EDITOR)), runId: 'run-1268-wf' }, { syncId: wh.syncId, records });
    if (load.status !== 'requires_approval') throw new Error(`expected requires_approval, got ${load.status}`);
    const id = encodeURIComponent(wh.syncId);
    expect((await call(editor, 'POST', `/${id}/advance`, { cursor: '2026-06-01' })).status).toBe(200);

    const read = await call(viewer, 'GET', `/${id}/runs`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const runs = read.body.runs as Array<Record<string, unknown>>;
    expect(runs.map((r) => [r.source, r.status])).toEqual([['advance', 'advanced'], ['warehouse-load', 'requires_approval']]);
    expect(runs[0]).toMatchObject({ syncId: wh.syncId, cursor: '2026-06-01' });
    expect(runs[1]).toMatchObject({ approvalId: load.approvalId, workflowRunId: 'run-1268-wf' });
    const text = JSON.stringify(runs);
    expect(text).not.toContain('dropped');
    expect(text).not.toContain('@x.test');
    expect((await call(viewer, 'GET', `/${encodeURIComponent('dsync:nope')}/runs`)).status).toBe(404);
    expect((await call(viewer, 'GET', `/${id}/runs?limit=1`)).body.runs).toHaveLength(1);
  });

  it('an onward run from chat gets one row: started, then the terminal hook closes it', async () => {
    await setSub('on');
    const peer = await createDestinationSync({
      tenantId: WS, name: 'Recorded peer', destinationKind: 'openwop-host', sourceObject: 'contact',
      fieldMap: [{ from: 'email', to: 'e' }], connectionId: 'conn:peer', peerIngestUrl: PEER,
    });
    const deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
    const out = await runRunTool(deps, { syncId: peer.syncId, records: [] }, { tenantId: WS, actingUserId: userIdFor(WS, EDITOR) });
    const { runId } = JSON.parse(out.content) as { runId: string };
    expect(typeof runId).toBe('string');
    // Purpose propagation is off here, so prepare-onward fails the run: the hook records it.
    let rows = await listSyncRuns(WS, peer.syncId);
    for (let i = 0; i < 100 && !(rows[0]?.status === 'failed'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      rows = await listSyncRuns(WS, peer.syncId);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'chat', status: 'failed', workflowRunId: runId });
    expect(rows[0]?.finishedAt).toBeDefined();
  });

  it('a branch fork or redrive of a sync run re-checks the sync: paused or an erasure since is refused; a replay fork still runs', async () => {
    await setSub('on');
    const editor = await login(EDITOR);
    const peer = await createDestinationSync({
      tenantId: WS, name: 'Forked peer', destinationKind: 'openwop-host', sourceObject: 'contact',
      fieldMap: [{ from: 'email', to: 'e' }], connectionId: 'conn:peer', peerIngestUrl: PEER,
    });
    const deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
    const out = await runRunTool(deps, { syncId: peer.syncId, records: [{ email: 'fork-subject@x.test' }] }, { tenantId: WS, actingUserId: userIdFor(WS, EDITOR) });
    const { runId } = JSON.parse(out.content) as { runId: string };
    for (let i = 0; i < 100; i++) {
      const r = await storage.getRun(runId);
      if (r && ['completed', 'failed', 'cancelled'].includes(String(r.status))) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const fork = async (mode: 'branch' | 'replay'): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${BASE}/runs/${encodeURIComponent(`${WS}/${runId}`)}:fork`, {
        method: 'POST', headers: { cookie: editor, 'content-type': 'application/json', 'OpenWOP-Version': '2' },
        body: JSON.stringify(mode === 'branch' ? { mode, fromSeq: 1 } : { mode }),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    const reasonOf = (b: Record<string, unknown>): unknown => (b.details as { reason?: unknown } | undefined)?.reason
      ?? ((b.error as { details?: { reason?: unknown } } | undefined)?.details?.reason);

    // Unchanged sync: a branch fork is allowed (the control for both refusals below).
    const control = await fork('branch');
    expect(control.status, JSON.stringify(control.body)).toBeLessThan(300);

    // Paused since: the branch fork is refused before its row exists; a replay fork is not guarded.
    await updateDestinationSync(WS, peer.syncId, { enabled: false });
    const runsBefore = (await storage.listRuns({ tenantId: WS, limit: 500 })).length;
    const paused = await fork('branch');
    expect(paused.status, JSON.stringify(paused.body)).toBe(409);
    expect(reasonOf(paused.body)).toBe('sync_disabled');
    expect((await storage.listRuns({ tenantId: WS, limit: 500 })).length).toBe(runsBefore);
    expect((await fork('replay')).status).toBeLessThan(300);
    // A redrive takes the same guard (the seam, driven directly).
    const source = await storage.getRun(runId);
    const redrive = { ...source!, runId: 'run-1268-redrive', parentRunId: undefined, forkMode: undefined, status: 'pending' as const, metadata: { ...(source!.metadata ?? {}), redriveOf: runId } };
    await expect(insertRunWithStartContext(storage, redrive, { admission: { plan: 'exempt:test' }, derivedFromRun: true })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'sync_disabled', kind: 'redrive' } });

    // Resumed, then the record's subject is erased: the recorded body must not be resent.
    await updateDestinationSync(WS, peer.syncId, { enabled: true });
    expect((await fork('branch')).status).toBeLessThan(300);
    await writeErasureTombstone(WS, 'fork-subject@x.test');
    const erased = await fork('branch');
    expect(erased.status, JSON.stringify(erased.body)).toBe(409);
    expect(reasonOf(erased.body)).toBe('subject_erased');
    expect((await fork('replay')).status).toBeLessThan(300);

    // The sync deleted since: the erasure half needs no sync, so the recorded body still
    // cannot be resent to the recorded peer URL.
    await deleteDestinationSync(WS, peer.syncId);
    const gone = await fork('branch');
    expect(gone.status, JSON.stringify(gone.body)).toBe(409);
    expect(reasonOf(gone.body)).toBe('subject_erased');
  });

  it('a branch fork or redrive of a run whose sync was deleted is refused (sync_deleted); a replay fork still runs', async () => {
    const editor = await login(EDITOR);
    const peer = await createDestinationSync({
      tenantId: WS, name: 'Deleted peer', destinationKind: 'openwop-host', sourceObject: 'contact',
      fieldMap: [{ from: 'email', to: 'e' }], connectionId: 'conn:peer', peerIngestUrl: PEER,
    });
    const deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
    const out = await runRunTool(deps, { syncId: peer.syncId, records: [{ email: 'kept-subject@x.test' }] }, { tenantId: WS, actingUserId: userIdFor(WS, EDITOR) });
    const { runId } = JSON.parse(out.content) as { runId: string };
    for (let i = 0; i < 100; i++) {
      const r = await storage.getRun(runId);
      if (r && ['completed', 'failed', 'cancelled'].includes(String(r.status))) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const fork = async (mode: 'branch' | 'replay'): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${BASE}/runs/${encodeURIComponent(`${WS}/${runId}`)}:fork`, {
        method: 'POST', headers: { cookie: editor, 'content-type': 'application/json', 'OpenWOP-Version': '2' },
        body: JSON.stringify(mode === 'branch' ? { mode, fromSeq: 1 } : { mode }),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    const reasonOf = (b: Record<string, unknown>): unknown => (b.details as { reason?: unknown } | undefined)?.reason
      ?? ((b.error as { details?: { reason?: unknown } } | undefined)?.details?.reason);
    // The control: the sync exists and no subject is erased, so a branch fork runs.
    const control = await fork('branch');
    expect(control.status, JSON.stringify(control.body)).toBeLessThan(300);

    await deleteDestinationSync(WS, peer.syncId);
    const runsBefore = (await storage.listRuns({ tenantId: WS, limit: 500 })).length;
    const gone = await fork('branch');
    expect(gone.status, JSON.stringify(gone.body)).toBe(409);
    expect(reasonOf(gone.body)).toBe('sync_deleted');
    expect((await storage.listRuns({ tenantId: WS, limit: 500 })).length).toBe(runsBefore);
    expect((await fork('replay')).status).toBeLessThan(300);
    const source = await storage.getRun(runId);
    const redrive = { ...source!, runId: 'run-1268-redrive-deleted', parentRunId: undefined, forkMode: undefined, status: 'pending' as const, metadata: { ...(source!.metadata ?? {}), redriveOf: runId } };
    await expect(insertRunWithStartContext(storage, redrive, { admission: { plan: 'exempt:test' }, derivedFromRun: true })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'sync_deleted', kind: 'redrive' } });
  });

  it('the terminal hook writes only for the run tenant\'s own sync', async () => {
    await setSub('on');
    const sync = await createDestinationSync({ tenantId: WS, ...body, name: 'Hook target' });
    const exists = async (t: string, s: string): Promise<boolean> => (await listDestinationSyncs(t)).some((x) => x.syncId === s);
    // Another tenant's run that names this sync id writes nothing here, or anywhere.
    const foreign = { getRun: async () => ({ tenantId: 'tenant-1268-other', workflowId: ONWARD_SYNC_WORKFLOW_ID, inputs: { syncId: sync.syncId } }) };
    await recordTerminalSyncRun(foreign, ONWARD_SYNC_WORKFLOW_ID, exists, 'run-foreign', 'completed');
    expect(await listSyncRuns(WS, sync.syncId)).toEqual([]);
    expect(await listSyncRuns('tenant-1268-other', sync.syncId)).toEqual([]);
    // A run of some other workflow with no row of its own is not a sync run.
    const other = { getRun: async () => ({ tenantId: WS, workflowId: 'openwop-app.uppercase', inputs: { syncId: sync.syncId } }) };
    await recordTerminalSyncRun(other, ONWARD_SYNC_WORKFLOW_ID, exists, 'run-other', 'completed');
    expect(await listSyncRuns(WS, sync.syncId)).toEqual([]);
    // The stock onward workflow does write.
    const own = { getRun: async () => ({ tenantId: WS, workflowId: ONWARD_SYNC_WORKFLOW_ID, inputs: { syncId: sync.syncId } }) };
    await recordTerminalSyncRun(own, ONWARD_SYNC_WORKFLOW_ID, exists, 'run-own', 'cancelled');
    expect((await listSyncRuns(WS, sync.syncId)).map((r) => [r.source, r.status, r.workflowRunId])).toEqual([['onward-workflow', 'cancelled', 'run-own']]);
  });

  it('retention: the newest 100 per sync, nothing older than 90 days, and a deleted sync takes its rows', async () => {
    await setSub('on');
    const sync = await createDestinationSync({ tenantId: WS, ...body, name: 'Retention' });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.now() - 91 * 86_400_000));
      await recordSyncRun(WS, sync.syncId, { source: 'advance', status: 'advanced', cursor: 'old' });
    } finally { vi.useRealTimers(); }
    expect((await listSyncRuns(WS, sync.syncId)).map((r) => r.cursor)).toEqual(['old']);
    for (let i = 0; i < RUNS_KEPT_PER_SYNC + 5; i++) {
      await recordSyncRun(WS, sync.syncId, { source: 'advance', status: 'advanced', cursor: `c${String(i).padStart(3, '0')}` });
    }
    // Read the store itself: `listSyncRuns` caps its answer at 100, so it cannot see a prune miss.
    const raw = async (): Promise<string[]> => (await storage.kvList(`hostext:cdp:destination-sync-run:${WS}::${sync.syncId}::`))
      .map((r) => String((JSON.parse(r.value) as { cursor?: string }).cursor)).sort();
    const kept = await raw();
    expect(kept).toHaveLength(RUNS_KEPT_PER_SYNC);
    expect(kept).not.toContain('old');
    expect(kept[0]).toBe('c005');
    expect(await deleteDestinationSync(WS, sync.syncId)).toBe(true);
    expect(await raw()).toEqual([]);
  });
});
