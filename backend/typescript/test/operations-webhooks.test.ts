/**
 * ADR 0395 Phase A — the operator webhook-delivery health panel, ROUTE-level:
 * superadmin gate on the cross-tenant summary + the retry write (403
 * `forbidden` for a plain tenant admin), the org-scoped summary served to the
 * org owner (who holds `webhooks:manage`), ONE batched response (counts +
 * recent rows fanned in server-side), the SAFE PROJECTION (no `secret`, no
 * `payload`, no query strings on URLs), and manual retry re-arming a dead
 * delivery for the existing worker, with its audit row. Phases B+C: the DLQ +
 * system-health reads are superadmin-only, and the durable DLQ snapshot/replay
 * never surfaces a payload and replays a message exactly once.
 *
 * NOT covered here (corrected w74; the header used to claim both): the
 * trigger-subscription pause/resume write, and an editor's 403 on the
 * org-scoped summary. Nor does any case seed a foreign-tenant webhook, so the
 * org-scoped summary's tenant filter is not asserted by this file.
 *
 * Sabotage, each red (w74 round 1): `sanitizeUrl` returning the raw URL; a
 * delivery projection carrying `secret`; a zero `dead` count; dropping
 * `requireSuperadmin` from the cross-tenant summary, the retry, or the health
 * read; skipping the retry 404; a retry that keeps the spent attempts; a replay
 * that does not delete the DLQ row; a replay that does not bump
 * `deliveryCount` or unwrap `original`; a snapshot that carries payloads.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { createMember, createOrg } from '../src/host/accessControlService.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import type { Storage } from '../src/storage/storage.js';

const SUPER_TENANT = 'org:test-ops-super';

let BASE: string;
let server: http.Server;
let storage: Storage;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_SUPERADMIN_TENANTS = SUPER_TENANT;
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'operations']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
}, 120_000);
afterAll(async () => {
  delete process.env.OPENWOP_SUPERADMIN_TENANTS;
  await new Promise<void>((res) => server.close(() => res()));
});

interface Res<T> { status: number; body: T }
/** The flat S22 refusal envelope (`middleware/errorEnvelope.ts`). */
interface Refusal { error: string; message: string }
interface DlqSummary { subjects: unknown[]; pointInTime: boolean; backend: string }
interface HealthSummary {
  perInstance: boolean;
  checks?: { storage?: { ok: boolean } };
  sse?: { totalStreams: unknown };
  rateLimits?: { ipReqsPerMin: unknown };
}
interface WebhookSummary {
  webhooks: Array<{ subscriptionId: string; url: string; counts: { dead: number }; recent: Array<Record<string, unknown>> }>;
}
interface Client {
  get: <T>(p: string) => Promise<Res<T>>;
  post: <T>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T>(p: string) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    return { status: res.status, body: (await res.json().catch(() => undefined)) as T };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), del: (p) => call('DELETE', p) };
}

/** A refusal from `requireSuperadmin`: exactly 403 `forbidden`. */
function expectForbidden(r: Res<Refusal>, what: string): void {
  expect(r.status, what).toBe(403);
  expect(r.body.error, what).toBe('forbidden');
}

let n = 0;
async function login(tenantId: string): Promise<{ c: Client; orgId: string }> {
  const c = client();
  const r = await c.post<unknown>('/host/openwop-app/test/login', { email: `ops-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const org = await c.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  return { c, orgId: org.body.orgId };
}

const OPS = '/host/openwop-app/operations';

async function seedDelivery(subscriptionId: string, tenantId: string, status: 'pending' | 'dead'): Promise<string> {
  // A webhook subscription + a queued delivery in the DURABLE queue — the rows
  // the panel reads. The secret must never surface in any response.
  await storage.insertWebhook({
    subscriptionId, tenantId,
    url: `https://receiver.example.test/hook?token=SECRET-QS-${n}`,
    events: ['run.completed'], secret: 'shh-webhook-secret',
    createdAt: new Date().toISOString(),
  });
  const deliveryId = `dlv-${Date.now()}-${n++}`;
  await storage.enqueueWebhookDelivery({
    deliveryId, subscriptionId,
    url: `https://receiver.example.test/hook?token=SECRET-QS-${n}`,
    secret: 'shh-delivery-secret', eventType: 'run.completed',
    payload: JSON.stringify({ top: 'secret-payload' }),
    status, attempts: status === 'dead' ? 5 : 0, maxAttempts: 5,
    nextAttemptAt: Date.now() + 60_000,
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  return deliveryId;
}

describe('operations DLQ + system-health (Phases B+C) — gating + honesty', () => {
  it('DLQ summary + replay + health summary are superadmin-only; summary carries honesty flags', async () => {
    const plain = await login(`org:test-ops-dlq-plain-${Date.now()}`);
    expectForbidden(await plain.c.get<Refusal>(`${OPS}/dlq/summary`), 'dlq summary');
    expectForbidden(await plain.c.post<Refusal>(`${OPS}/dlq/replay`, { tenantId: 't', subject: 's.dlq', messageId: 'm' }), 'dlq replay');
    expectForbidden(await plain.c.get<Refusal>(`${OPS}/health/summary`), 'health summary');

    const superAdmin = await login(SUPER_TENANT);
    const dlq = await superAdmin.c.get<DlqSummary>(`${OPS}/dlq/summary`);
    expect(dlq.status).toBe(200);
    expect(Array.isArray(dlq.body.subjects)).toBe(true);
    expect(dlq.body.pointInTime).toBe(true);
    expect(['memory', 'durable']).toContain(dlq.body.backend);

    const health = await superAdmin.c.get<HealthSummary>(`${OPS}/health/summary`);
    expect(health.status, JSON.stringify(health.body)).toBe(200);
    expect(health.body.perInstance).toBe(true); // the multi-instance honesty caveat
    expect(health.body.checks?.storage?.ok).toBe(true);
    expect(typeof health.body.sse?.totalStreams).toBe('number');
    expect(typeof health.body.rateLimits?.ipReqsPerMin).toBe('number');
    // no secrets in the health payload
    expect(JSON.stringify(health.body)).not.toMatch(/secret|token|password/i);

    // replay of a nonexistent message is a typed 404, bad subject a 400 — two
    // distinct branches, so assert the code as well as the status
    const missing = await superAdmin.c.post<Refusal>(`${OPS}/dlq/replay`, { tenantId: 'org:x', subject: 'jobs.dlq', messageId: 'nope' });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('not_found');
    const badSubject = await superAdmin.c.post<Refusal>(`${OPS}/dlq/replay`, { tenantId: 'org:x', subject: 'jobs', messageId: 'nope' });
    expect(badSubject.status).toBe(400);
    expect(badSubject.body.error).toBe('validation_error');
  });
});

describe('durable DLQ snapshot + replay (the fleet-shared backend, OQ-3)', () => {
  it('dead-lettered message appears in the snapshot; replay moves it back to the base subject once', async () => {
    const { createDurableQueueBus, snapshotDurableDlqSubjects, replayDurableDlqMessage } = await import('../src/host/durable/durableQueue.js');
    const { _setDurableStorageForTesting } = await import('../src/host/durable/durableKv.js');
    _setDurableStorageForTesting(storage);
    const tenant = `org:test-ops-dlqdur-${Date.now()}`;
    const bus = createDurableQueueBus({ tenantId: tenant });
    await bus.publish({ subject: 'orders', payload: { orderId: 'o-1', card: 'PII-SENSITIVE' } });
    const consumed = await bus.consume({ subject: 'orders' }) as { found: boolean; deliveryToken: string };
    expect(consumed.found).toBe(true);
    await bus.deadLetter({ deliveryToken: consumed.deliveryToken, reason: 'downstream 500' });

    const snapshot = await snapshotDurableDlqSubjects(tenant);
    expect(snapshot.length).toBe(1);
    expect(snapshot[0]).toMatchObject({ tenantId: tenant, subject: 'orders.dlq', depth: 1, reasons: ['downstream 500'] });
    // payloads never surface in the snapshot
    expect(JSON.stringify(snapshot)).not.toContain('PII-SENSITIVE');

    const messageId = snapshot[0]!.messageIds[0]!;
    expect(await replayDurableDlqMessage(tenant, 'orders.dlq', messageId)).toEqual({ replayed: true });
    // idempotent: the second replay 404s
    expect((await replayDurableDlqMessage(tenant, 'orders.dlq', messageId)).replayed).toBe(false);
    // the ORIGINAL payload is back on the base subject with deliveryCount bumped
    const redelivered = await bus.consume({ subject: 'orders' }) as { found: boolean; payload: unknown; deliveryCount: number };
    expect(redelivered.found).toBe(true);
    expect(redelivered.payload).toEqual({ orderId: 'o-1', card: 'PII-SENSITIVE' });
    expect(redelivered.deliveryCount).toBe(2);
  });
});

describe('operations webhook summary — gating + projection', () => {
  it('cross-tenant summary: superadmin only (tenant admin 403s); tenant summary needs webhooks:manage', async () => {
    const plain = await login(`org:test-ops-plain-${Date.now()}`);
    expectForbidden(await plain.c.get<Refusal>(`${OPS}/webhooks/summary`), 'cross-tenant summary');

    // own-org summary: the org owner holds webhooks:manage (admin tier) → 200
    const own = await plain.c.get<WebhookSummary>(`${OPS}/orgs/${encodeURIComponent(plain.orgId)}/webhooks/summary`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(Array.isArray(own.body.webhooks)).toBe(true);

    const superAdmin = await login(SUPER_TENANT);
    const all = await superAdmin.c.get<WebhookSummary>(`${OPS}/webhooks/summary`);
    expect(all.status).toBe(200);
    expect(Array.isArray(all.body.webhooks)).toBe(true);
  });

  it('returns ONE batched response with counts + recent rows, secrets/payloads/query-strings stripped', async () => {
    const tenant = `org:test-ops-proj-${Date.now()}`;
    const { c, orgId } = await login(tenant);
    const subId = `wh-sub-${Date.now()}`;
    await seedDelivery(subId, tenant, 'dead');
    const res = await c.get<WebhookSummary>(`${OPS}/orgs/${encodeURIComponent(orgId)}/webhooks/summary`);
    expect(res.status).toBe(200);
    const row = res.body.webhooks.find((w) => w.subscriptionId === subId);
    expect(row).toBeTruthy();
    expect(row!.counts.dead).toBe(1);
    expect(row!.url).toBe('https://receiver.example.test/hook'); // query string stripped
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('shh-webhook-secret');
    expect(raw).not.toContain('shh-delivery-secret');
    expect(raw).not.toContain('secret-payload');
    expect(raw).not.toContain('SECRET-QS');
  });

  it('manual retry re-arms a dead delivery (superadmin; 403 otherwise; audited path 202)', async () => {
    const tenant = `org:test-ops-retry-${Date.now()}`;
    const plain = await login(tenant);
    const deliveryId = await seedDelivery(`wh-sub-retry-${Date.now()}`, tenant, 'dead');

    expectForbidden(await plain.c.post<Refusal>(`${OPS}/webhooks/deliveries/${deliveryId}/retry`), 'retry');
    // the refused retry wrote no audit row
    expect(await storage.listAudit({ actionPrefix: 'operations.webhook.retry', resource: deliveryId })).toEqual([]);

    const superAdmin = await login(SUPER_TENANT);
    const retried = await superAdmin.c.post<{ retried: boolean }>(`${OPS}/webhooks/deliveries/${deliveryId}/retry`);
    expect(retried.status, JSON.stringify(retried.body)).toBe(202);
    expect(retried.body).toEqual({ retried: true });

    // the audited path: exactly one success row for THIS delivery
    const audit = await storage.listAudit({ actionPrefix: 'operations.webhook.retry', resource: deliveryId });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'operations.webhook.retry', resource: deliveryId, outcome: 'success' });

    // the row is pending + due again with a fresh budget
    const rows = await storage.listWebhookDeliveries({ subscriptionIds: undefined, limit: 1000 });
    const row = rows.find((d) => d.deliveryId === deliveryId);
    expect(row?.status).toBe('pending');
    expect(row?.attempts).toBe(0);
    // unknown delivery → 404
    const nope = await superAdmin.c.post<Refusal>(`${OPS}/webhooks/deliveries/nope/retry`);
    expect(nope.status).toBe(404);
    expect(nope.body.error).toBe('not_found');
  });
});

/** A shared workspace (enforcement off, the default): its owner, and members by role. */
interface Person { c: Client; userId: string; home: string }
async function sharedWorkspace(): Promise<{ owner: Client; ws: string; join: (role: string, orgId?: string) => Promise<Person>; seat: (p: Person, role: string) => Promise<void>; enter: (c: Client) => Promise<void> }> {
  const signup = async (): Promise<Person> => {
    const c = client();
    const r = await c.post<{ user: { userId: string; tenantId: string } }>('/host/openwop-app/test/login', { email: `ops-ws-${Date.now()}-${n++}@acme.test` });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { c, userId: r.body.user.userId, home: r.body.user.tenantId };
  };
  const { c: owner } = await signup();
  const ws = (await owner.post<{ workspaceId: string }>('/host/openwop-app/workspaces', { name: `HookWS-${n++}` })).body.workspaceId;
  const enter = async (c: Client): Promise<void> => { expect((await c.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200); };
  await enter(owner);
  const seat = async (p: Person, role: string, org = ws): Promise<void> => {
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(org)}/members`, { displayName: role, subject: p.userId, roles: [role] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
  };
  const join = async (role: string, orgId?: string): Promise<Person> => {
    const m = await signup();
    await seat(m, role);
    if (orgId) await seat(m, 'owner', orgId);
    await enter(m.c);
    return m;
  };
  return { owner, ws, join, seat, enter };
}

const HOOK = { url: 'https://example.com/openwop-test/ops', events: ['run.completed'] };
interface ScopeRefusal { details?: { requiredScope?: string } }

describe('webhooks in a shared workspace belong to its admins', () => {
  const FLAGS = ['OPENWOP_A2A_SERVER_ENABLED', 'OPENWOP_A2A_DURABLE_TASKS', 'OPENWOP_AUTHORIZATION_ENFORCEMENT'] as const;
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of FLAGS) saved[k] = process.env[k];
    process.env.OPENWOP_A2A_SERVER_ENABLED = 'true';
    process.env.OPENWOP_A2A_DURABLE_TASKS = 'true';
    delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
  });
  afterAll(() => { for (const k of FLAGS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('an editor is refused every way in, and nothing is written; an admin is not', async () => {
    const { owner, ws, join } = await sharedWorkspace();
    const { c: editor } = await join('editor');
    const { c: admin } = await join('admin');
    const made = await admin.post<{ webhookId: string }>('/webhooks', HOOK);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const stored = (await storage.listWebhooks({ tenantId: ws }))[0]!.subscriptionId;
    const id = encodeURIComponent(made.body.webhookId); // the tenant-bound spelling a client holds
    const rpc = (method: string) => ({ jsonrpc: '2.0', id: 1, method, params: { taskId: 't-none' } });
    const A2A = '/host/openwop-app/a2a';
    const waysIn: Array<[string, (c: Client) => Promise<Res<unknown>>]> = [
      ['register', (c) => c.post('/webhooks', HOOK)],
      ['list', (c) => c.get('/webhooks')],
      ['list by name', (c) => c.get(`/webhooks?tenantId=${encodeURIComponent(ws)}`)],
      ['test', (c) => c.post(`/webhooks/${id}/test`)],
      ['rotate', (c) => c.post(`/webhooks/${id}/rotate-secret`, { secret: 'whsec_x' })],
      ['delete', (c) => c.del(`/webhooks/${id}`)],
      ['trigger list', (c) => c.get('/trigger-subscriptions')],
      ['trigger register', (c) => c.post('/trigger-subscriptions', { source: 'webhook', workflowId: 'none' })],
      ['a2a push seam', (c) => c.post(`${A2A}/tasks/push-config`, { taskId: 't-none', url: HOOK.url })],
      ['a2a push set', (c) => c.post(A2A, rpc('tasks/pushNotificationConfig/set'))],
      ['a2a push get', (c) => c.post(A2A, rpc('GetTaskPushNotificationConfig'))],
      ['a2a push list', (c) => c.post(A2A, rpc('ListTaskPushNotificationConfigs'))],
    ];
    for (const [what, go] of waysIn) {
      const r = await go(editor) as Res<ScopeRefusal>;
      expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.details?.requiredScope, what).toBe('webhooks:manage');
    }
    const rows = await storage.listWebhooks({ tenantId: ws });
    expect(rows.map((s) => s.subscriptionId)).toEqual([stored]);
    expect(await storage.listWebhookDeliveries({ subscriptionIds: [stored], limit: 10 })).toEqual([]);
    // The same calls by an admin pass the gate (what they answer next is each route's own).
    // `test` is left out: it would send a request to a real address.
    for (const [what, go] of waysIn.filter(([w]) => w !== 'delete' && w !== 'test')) expect((await go(admin)).status, what).not.toBe(403);
    expect((await owner.del(`/webhooks/${id}`)).status).toBe(204);
  });

  it('a person in their own workspace needs no role', async () => {
    const c = client();
    expect((await c.post('/host/openwop-app/test/login', { email: `ops-own-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    expect((await c.post('/webhooks', HOOK)).status).toBe(201);
    expect((await c.get<{ subscriptions: unknown[] }>('/webhooks')).body.subscriptions).toHaveLength(1);
  });

  it('the workspace a request names decides, not the one that is open', async () => {
    const a = await sharedWorkspace(); const b = await sharedWorkspace();
    const p = await b.join('admin');
    await a.seat(p, 'editor');
    const inB = `/webhooks?tenantId=${encodeURIComponent(b.ws)}`; const inA = `/webhooks?tenantId=${encodeURIComponent(a.ws)}`;
    // A open, where they are an editor: refused here, served in B and in their own workspace.
    await a.enter(p.c);
    expect((await p.c.get('/webhooks')).status).toBe(403);
    expect((await p.c.get(inB)).status).toBe(200);
    expect((await p.c.post('/webhooks', { ...HOOK, tenantId: b.ws })).status).toBe(201);
    expect(await storage.listWebhooks({ tenantId: b.ws })).toHaveLength(1);
    const own = await p.c.post('/webhooks', { ...HOOK, tenantId: p.home });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(await storage.listWebhooks({ tenantId: p.home })).toHaveLength(1);
    // B open, where they are an admin: that does not carry over to A.
    await b.enter(p.c);
    const refused = await p.c.post<ScopeRefusal>('/webhooks', { ...HOOK, tenantId: a.ws });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.details?.requiredScope).toBe('webhooks:manage');
    expect((await p.c.get(inA)).status).toBe(403);
    expect(await storage.listWebhooks({ tenantId: a.ws })).toEqual([]);
  });

  it('the SAML tenant is a shared workspace: nobody manages its webhooks until an admin is seated', async () => {
    const saml = `acme-saml-${Date.now()}-${n++}`;
    const env: Record<string, string> = {
      OPENWOP_SAML_IDP_SSO_URL: 'https://idp.example.com/sso', OPENWOP_SAML_IDP_CERT: 'MIIBdummybase64certbodywithoutpemheaders0000000000',
      OPENWOP_SAML_SP_ENTITY_ID: 'https://app.example.com/saml', OPENWOP_SAML_ACS_URL: 'https://app.example.com/acs', OPENWOP_SAML_TENANT: saml,
    };
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      // The org exists and nobody is seated in it: what a first SAML login finds.
      await createOrg({ tenantId: saml, orgId: saml, name: 'Acme', createdBy: 'test' });
      const signIn = async (): Promise<Person> => {
        const c = client();
        const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `saml-${Date.now()}-${n++}@acme.test`, tenantId: saml });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return { c, userId: r.body.user.userId, home: saml };
      };
      const member = await signIn(); const lead = await signIn();
      const HINT = 'Who administers the SAML tenant';
      const none = await member.c.post<ScopeRefusal & Refusal>('/webhooks', HOOK);
      expect(none.status, JSON.stringify(none.body)).toBe(403);
      expect(none.body.details?.requiredScope).toBe('webhooks:manage');
      expect(none.body.message).toContain(HINT);

      // Seated in any org of the tenant, as the README describes.
      const org = await createOrg({ tenantId: saml, name: 'Team', createdBy: 'test' });
      await createMember({ tenantId: saml, orgId: org.orgId, subject: lead.userId, displayName: 'Lead', roles: ['admin'] });
      expect((await lead.c.post('/webhooks', HOOK)).status).toBe(201);
      const still = await member.c.get<ScopeRefusal & Refusal>('/webhooks');
      expect(still.status).toBe(403);
      expect(still.body.message).not.toContain(HINT);

      // Opening another workspace and naming the SAML tenant is not a way round.
      const other = await sharedWorkspace();
      await other.seat(member, 'admin');
      await other.enter(member.c);
      expect((await member.c.post('/webhooks', { ...HOOK, tenantId: saml })).status).toBe(403);
      expect(await storage.listWebhooks({ tenantId: saml })).toHaveLength(1);
    } finally {
      for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('a webhook outlives the person who registered it, and says a former member did', async () => {
    const { owner, ws, join } = await sharedWorkspace();
    const { c: admin, userId } = await join('admin');
    expect((await admin.post('/webhooks', HOOK)).status).toBe(201);
    expect((await eraseSubject(ws, userId)).failedFeatures).toEqual([]);
    const res = await owner.get<{ webhooks: Array<Record<string, unknown>> }>(`${OPS}/orgs/${encodeURIComponent(ws)}/webhooks/summary`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.webhooks).toHaveLength(1);
    expect(res.body.webhooks[0]).toMatchObject({ formerRegistrant: true });
    expect(res.body.webhooks[0]).not.toHaveProperty('unknownRegistrant');
    expect(JSON.stringify(res.body)).not.toContain(userId);
    expect(await storage.listWebhooks({ tenantId: ws, eventType: 'run.completed' })).toHaveLength(1);
  });

  /** A webhook as it was stored before the registrant was recorded. */
  const oldHook = async (tenantId: string): Promise<string> => {
    const subscriptionId = `wh-before-${Date.now()}-${n++}`;
    await storage.insertWebhook({ subscriptionId, tenantId, url: 'https://old.example.com/in?key=OLD-KEY', events: ['run.completed'], secret: 'shh-old', createdAt: new Date().toISOString() });
    return subscriptionId;
  };

  it('tells the admins of a shared workspace once that nobody is recorded for a webhook', async () => {
    const { sendUnknownRegistrantNotices, noticeWhenOperationsTurnsOn, UNKNOWN_REGISTRANT_NOTICE_TYPE } = await import('../src/features/operations/unknownRegistrantNotice.js');
    const { ws, owner, join } = await sharedWorkspace();
    const admin = await join('admin'); const editor = await join('editor');
    await oldHook(ws); await oldHook(ws); await oldHook(editor.home);
    const quiet = await sharedWorkspace();
    expect((await quiet.owner.post('/webhooks', HOOK)).status).toBe(201);
    const told = async (tenantId: string) => (await storage.listNotifications({ tenantId, includeArchived: true })).filter((x) => x.type === UNKNOWN_REGISTRANT_NOTICE_TYPE);
    const ownerId = (await owner.get<{ userId: string }>('/host/openwop-app/users/me')).body.userId;

    // The page it points at is off: nothing is sent, and the workspace is asked again later.
    const d = getToggleDefault('operations')!;
    await saveConfig({ ...d, status: 'off' }, 'test');
    try { await sendUnknownRegistrantNotices(storage); } finally { await saveConfig({ ...d, status: 'on' }, 'test'); }
    expect(await told(ws)).toEqual([]);

    // Two instances booting together, then a restart: one notice for each admin.
    await Promise.all([sendUnknownRegistrantNotices(storage), sendUnknownRegistrantNotices(storage)]);
    expect(await sendUnknownRegistrantNotices(storage)).toBe(0);
    const notices = await told(ws);
    expect(notices.map((x) => x.recipientUserId).sort()).toEqual([ownerId, admin.userId].sort());
    expect(notices[0]).toMatchObject({ title: '2 webhooks were registered by unknown members', actionUrl: '/operations/webhooks', metadata: { count: 2 } });
    expect(JSON.stringify(notices)).not.toMatch(/old\.example\.com|OLD-KEY|shh-old/);
    expect(await told(editor.home), 'a personal workspace has one possible registrant').toEqual([]);
    expect(await told(quiet.ws), 'every webhook there names someone').toEqual([]);

    // A process that stopped after sending and before its marker: the same ids, so nobody is told twice.
    const markers = new DurableCollection<{ tenantId: string }>('operations:webhook-registrant-notice', (r) => r.tenantId);
    expect(await markers.get(ws)).toBeTruthy();
    await markers.delete(ws);
    await sendUnknownRegistrantNotices(storage);
    expect(await told(ws)).toHaveLength(2);
    // With the marker back, a notice an admin deleted does not return.
    await storage.deleteNotification(notices[0]!.notificationId);
    expect(await sendUnknownRegistrantNotices(storage)).toBe(0);
    expect(await told(ws)).toHaveLength(1);

    // Turning it on tells them, with no restart.
    const later = await sharedWorkspace(); await oldHook(later.ws);
    noticeWhenOperationsTurnsOn(storage);
    await saveConfig({ ...d, status: 'off' }, 'test');
    expect(await told(later.ws), 'turned off').toEqual([]);
    await saveConfig({ ...d, status: 'on' }, 'test');
    expect(await told(later.ws), 'turned on').toHaveLength(1);
  });

  it('an admin keeps such a webhook, which records them, or deletes it', async () => {
    const { ws, join } = await sharedWorkspace();
    const admin = await join('admin'); const second = await join('admin'); const editor = await join('editor');
    const kept = await oldHook(ws); const dropped = await oldHook(ws);
    const keep = (c: Client, id: string) => c.post<Refusal & { kept?: boolean }>(`${OPS}/webhooks/${encodeURIComponent(id)}/keep`);
    const by = async (id: string) => (await storage.getWebhook(id))?.createdBy;
    type Row = { subscriptionId: string; unknownRegistrant?: boolean; canReview?: boolean };
    const rows = async (c: Client, path = `${OPS}/orgs/${encodeURIComponent(ws)}/webhooks/summary`) => (await c.get<{ webhooks: Row[] }>(path)).body.webhooks;

    expect((await keep(editor.c, kept)).status).toBe(403);
    const outsider = await (await sharedWorkspace()).join('admin');
    expect((await keep(outsider.c, kept)).status).toBe(404);
    expect(await by(kept)).toBeUndefined();
    expect((await rows(admin.c)).find((w) => w.subscriptionId === kept)).toMatchObject({ unknownRegistrant: true, canReview: true });
    // The operator's view covers every workspace; the actions run in the open one only.
    const operator = await login(SUPER_TENANT);
    const operatorsOwn = await oldHook(SUPER_TENANT);
    const all = await rows(operator.c, `${OPS}/webhooks/summary`);
    expect(all.find((w) => w.subscriptionId === operatorsOwn)).toMatchObject({ canReview: true });
    expect(all.find((w) => w.subscriptionId === kept)).toMatchObject({ unknownRegistrant: true });
    expect(all.find((w) => w.subscriptionId === kept)).not.toHaveProperty('canReview');

    const ok = await keep(admin.c, kept);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await by(kept)).toBe(admin.userId);
    expect(await storage.listAudit({ actionPrefix: 'operations.webhook.keep', resource: kept })).toHaveLength(1);
    // The first admin stays recorded.
    expect((await keep(second.c, kept)).status).toBe(200);
    expect(await by(kept)).toBe(admin.userId);
    expect((await rows(admin.c)).find((w) => w.subscriptionId === kept)).not.toHaveProperty('unknownRegistrant');

    // The page deletes through the protocol route, with the id bound to the workspace.
    const bound = `${ws}/${dropped}`.replace(/[^A-Za-z0-9._-]/g, (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    expect((await editor.c.del(`/webhooks/${bound}`)).status).toBe(403);
    expect((await admin.c.del(`/webhooks/${bound}`)).status).toBe(204);
    expect((await rows(admin.c)).map((w) => w.subscriptionId)).toEqual([kept]);
  });

  it('a task read leaves the push address out for a member who may not manage webhooks', async () => {
    const { ws, join } = await sharedWorkspace();
    const { c: viewer } = await join('viewer');
    const { c: admin } = await join('admin');
    const { upsertA2aTask } = await import('../src/host/a2aTaskStore.js');
    const taskId = `t-${Date.now()}-${n++}`;
    await upsertA2aTask({ taskId, runId: taskId, tenantId: ws, state: 'working', pushConfig: { url: 'https://a.example.com/hook' } });
    const path = `/host/openwop-app/a2a/tasks/${taskId}`;
    const seen = await viewer.get<Record<string, unknown>>(path);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.taskId).toBe(taskId);
    expect(seen.body).not.toHaveProperty('pushConfig');
    expect((await admin.get<Record<string, unknown>>(path)).body.pushConfig).toEqual({ url: 'https://a.example.com/hook' });
  });

  it('the summary covers the workspace, so the owner of one sub-org does not read it', async () => {
    const { owner, ws, join } = await sharedWorkspace();
    const sub = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Sub' });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    const { c: subOwner } = await join('viewer', sub.body.orgId);
    await seedDelivery(`wh-sub-org-${Date.now()}`, ws, 'dead');
    const path = `${OPS}/orgs/${encodeURIComponent(sub.body.orgId)}/webhooks/summary`;
    const r = await subOwner.get<ScopeRefusal>(path);
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body.details?.requiredScope).toBe('webhooks:manage');
    const own = await owner.get<WebhookSummary>(path);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.webhooks).toHaveLength(1);
  });

  it('records who registered a webhook; one that names nobody keeps its deliveries and is marked for review', async () => {
    const { ws, join } = await sharedWorkspace();
    const { c: admin, userId } = await join('admin');
    expect((await admin.post('/webhooks', HOOK)).status).toBe(201);
    const [recorded] = await storage.listWebhooks({ tenantId: ws });
    expect(recorded?.createdBy).toBe(userId);
    const old = `wh-old-${Date.now()}`;
    await seedDelivery(old, ws, 'pending');
    const res = await admin.get<{ webhooks: Array<{ subscriptionId: string; unknownRegistrant?: boolean; counts: { pending: number } }> }>(`${OPS}/orgs/${encodeURIComponent(ws)}/webhooks/summary`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = (id: string) => res.body.webhooks.find((w) => w.subscriptionId === id);
    expect(row(old)).toMatchObject({ unknownRegistrant: true, counts: { pending: 1 } });
    expect(row(recorded!.subscriptionId)).toBeDefined();
    expect(row(recorded!.subscriptionId)).not.toHaveProperty('unknownRegistrant');
  });
});
