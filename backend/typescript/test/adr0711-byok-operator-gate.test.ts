/**
 * ADR 0711 — BYOK writes in a SHARED workspace are admin-class, and a
 * `?force=true` secret delete is audited on its own (tracker TST-BAA-2).
 *
 * WHY THIS IS A ROUTE TEST AND NOT A SERVICE TEST. The defect was never in
 * `secretResolver`; it was that the ROUTE asked only "are you signed in?".
 * Authorization, and the personal-workspace short-circuit that makes the gate
 * safe for solo users, are both observable only at the HTTP boundary. A
 * service-level test would have passed against the vulnerable code.
 *
 * The harness is the ADR 0554 §P3 recipe proven in `kicktodo-authz-http.test.ts`,
 * and its three measured corrections apply here unchanged:
 *   1. log in with `sharedWorkspace: true`, or the seam collapses `personalTenant`
 *      onto the tenant, `isOwnPersonalWorkspace` goes true, and the gate
 *      short-circuits BEFORE membership is consulted — a green that proves nothing;
 *   2. membership must be in the workspace-ROOT org (`orgId === tenantId`);
 *   3. the member row must exist BEFORE login — membership is evaluated at mint.
 *
 * Sabotage record (each removal reds a DISJOINT set — never "the change"):
 *   - drop the gate on POST /secrets            → leg 2 only
 *   - drop the gate on DELETE /secrets/:ref     → leg 3 only
 *   - drop the gate on PUT /active-config       → leg 4 only
 *   - drop the gate on DELETE /active-config    → leg 5 only
 *   - drop the gate on PUT /ai-default          → leg 5b only (ADR 0779 D1)
 *   - drop the gate on DELETE /ai-default       → leg 5c only (ADR 0779 D1)
 *   - drop the `if (force)` audit append        → leg 7 only
 *   - move the audit inside a `!force` branch   → leg 7 only
 *   - gate the READ route too                   → leg 1 only
 *   - refuse every caller in `requireByokManage` → leg 6 only
 *   - drop `referencesKnown` from the audit       → leg 7 only
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/index.js';
import { createMember, createOrg, createWorkspace, deleteOrg } from '../src/host/accessControlService.js';
import { userIdFor } from '../src/features/users/usersService.js';
import { listChain } from '../src/host/auditChainService.js';
import { configureKmsClient, createLocalAesKmsClient, _resetKmsForTesting } from '../src/byok/kmsEncryption.js';
import { randomBytes } from 'node:crypto';
import { assertUserNameableRef } from '../src/byok/userNamedSecret.js';
import { listSecretRefs, setSecret } from '../src/byok/secretResolver.js';
import { listOrgKeyNames, orgKeyPrefix, resolveOrgCredential, setOrgKey } from '../src/byok/orgKeys.js';

const B = '/host/openwop-app/byok';
let server: Server;
let BASE = '';
let WS = '';
const ADMIN = 'oidc:byok-admin';
const EDITOR = 'oidc:byok-editor';

async function login(subject: string, tenantId: string): Promise<string> {
  const res = await fetch(`${BASE}/host/openwop-app/test/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subject, tenantId, displayName: subject, sharedWorkspace: true }),
  });
  expect(res.status, 'test seam must mint a session').toBeLessThan(300);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

function call(path: string, cookie: string, method = 'GET', body?: unknown): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    method,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  // A hermetic tenant KMS (the `byok-kms` recipe). Without one a signed-in
  // tenant's secret write answers 500, and legs 6–8 (which used to accept any
  // non-401/403 status) ran against secrets that were never stored — found wave 60.
  configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
  const ws = await createWorkspace({ name: 'ADR 0711 workspace', ownerSubject: 'oidc:byok-owner' });
  WS = ws.orgId ?? ws.tenantId;
  // Membership BEFORE login (correction 3), in the workspace-root org (correction 2).
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Admin', subject: userIdFor(WS, ADMIN), roles: ['admin'] });
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Editor', subject: userIdFor(WS, EDITOR), roles: ['editor'] });
});

afterAll(async () => { _resetKmsForTesting(); await new Promise<void>((r) => server.close(() => r())); });

describe('ADR 0711 — BYOK writes are admin-class in a shared workspace', () => {
  it('leg 1: the fixture is honest — an editor IS a member, so a refusal is the GATE, not absence', async () => {
    const editor = await login(EDITOR, WS);
    const read = await call(`${B}/secrets`, editor);
    // The read route is NOT gated, so a member reaching it proves the session is
    // real and scoped to WS. Without this, every 403 below could be a non-member
    // artifact — the "green for the wrong reason" failure the recipe warns about.
    expect(read.status, 'an editor member must reach the ungated READ route').toBe(200);
  });

  const WRITES: ReadonlyArray<[string, string, string, unknown?]> = [
    ['leg 2', 'POST',   `${B}/secrets`,       { credentialRef: 'adr0711-probe', value: 'x' }],
    ['leg 3', 'DELETE', `${B}/secrets/adr0711-probe`],
    ['leg 4', 'PUT',    `${B}/active-config`, { provider: 'anthropic', model: 'claude-opus-5', credentialRef: 'adr0711-probe' }],
    ['leg 5', 'DELETE', `${B}/active-config`],
    // ADR 0779 D1 — the two writes ADR 0711 missed (any member could rebind the
    // workspace's headless-AI default).
    ['leg 5b', 'PUT',   `${B}/ai-default`,    { provider: 'google', model: 'gemini-2.0-flash', credentialRef: 'adr0711-probe' }],
    ['leg 5c', 'DELETE', `${B}/ai-default`],
  ];

  for (const [leg, method, path, body] of WRITES) {
    it(`${leg}: ${method} ${path.replace(B, '')} refuses an editor 403 and names the scope`, async () => {
      const editor = await login(EDITOR, WS);
      const res = await call(path, editor, method, body);
      expect(res.status, `${method} ${path} admitted an editor — the ADR 0711 gate is not in force`).toBe(403);
      // Assert the BODY names the scope: a 403 from some unrelated guard would
      // otherwise pass this leg and prove nothing about THIS gate.
      const text = await res.text();
      expect(text, `the 403 body must name host:byok:manage (got ${text})`).toContain('host:byok:manage');
    });
  }

  // The admin's ACTUAL outcome per write, in WRITES order (each leg runs the
  // route's own handler, so a 400/500 here is not "admitted").
  const ADMIN_STATUS: Readonly<Record<string, number>> = {
    'leg 2': 201, 'leg 3': 204, 'leg 4': 200, 'leg 5': 204, 'leg 5b': 200, 'leg 5c': 204,
  };

  it('leg 6: an ADMIN is admitted through every write route (the gate is not a blanket denial)', async () => {
    const admin = await login(ADMIN, WS);
    // Store the secret first and delete it LAST: the two config PUTs require a
    // stored ref, and the ref's delete needs its bindings gone.
    const order = ['leg 2', 'leg 4', 'leg 5', 'leg 5b', 'leg 5c', 'leg 3'];
    const byLeg = new Map(WRITES.map((w) => [w[0], w] as const));
    for (const [leg, method, path, body] of order.map((l) => byLeg.get(l)!)) {
      const res = await call(path, admin, method, body);
      expect(res.status, `${method} ${path} did not complete for an ADMIN (${await res.text()})`).toBe(ADMIN_STATUS[leg]);
    }
  });

  it('leg 7: a ?force=true delete writes its own audit record, carrying what it overrode', async () => {
    const admin = await login(ADMIN, WS);
    expect((await call(`${B}/secrets`, admin, 'POST', { credentialRef: 'adr0711-force', value: 'x' })).status).toBe(201);
    // Count entries OF THIS KIND, not chain length. The chain lazily writes a
    // genesis entry on its first append, so `length` moves by 2 on the first
    // override and by 1 thereafter — an assertion on total length is a function
    // of test ORDER, which is exactly the kind of gate that passes for the wrong
    // reason later. Measured: 0 -> 2 on the first force delete in a fresh tenant.
    const forceCount = async (): Promise<number> =>
      (await listChain(WS)).filter((e) => e.kind === 'byok.secret.force_deleted').length;
    const before = await forceCount();

    const res = await call(`${B}/secrets/adr0711-force?force=true`, admin, 'DELETE');
    expect(res.status, 'force delete by an admin must succeed').toBe(204);

    expect(await forceCount(), 'the force override must append exactly one audit entry').toBe(before + 1);
    const entries = await listChain(WS);
    const entry = entries.filter((e) => e.kind === 'byok.secret.force_deleted').at(-1)!;
    const payload = entry.payload as Record<string, unknown>;
    expect(payload.credentialRef).toBe('adr0711-force');
    // `referencesKnown` is what the guard WOULD have said. Recording only "a force
    // happened" would leave the reader unable to tell an override of a real
    // conflict from one that skipped nothing.
    expect(payload.referencesKnown, 'the record must carry what was overridden').toBe(true);
    expect(payload.consumers, 'a known lookup records its (empty) consumer list').toEqual([]);
    expect(typeof payload.actorId === 'string' && payload.actorId.length > 0, 'the override is attributed').toBe(true);
  });

  it('leg 8: a delete WITHOUT force appends nothing — the override is the event, not the delete', async () => {
    const admin = await login(ADMIN, WS);
    expect((await call(`${B}/secrets`, admin, 'POST', { credentialRef: 'adr0711-plain', value: 'x' })).status).toBe(201);
    const forceCount = async (): Promise<number> =>
      (await listChain(WS)).filter((e) => e.kind === 'byok.secret.force_deleted').length;
    const before = await forceCount();
    // The delete must SUCCEED, or the count below holds because the request never
    // reached the audit branch at all.
    expect((await call(`${B}/secrets/adr0711-plain`, admin, 'DELETE')).status).toBe(204);
    expect(await forceCount(), 'a non-force delete must NOT write a force-override record').toBe(before);
  });
});

/**
 * (Moved here from adr1375-org-byok-keys.test.ts: the test-file cap. Same harness recipe, its own app and
 * server, scoped to this describe.)
 *
 * ADR 1375 — an org's own keys: one org's AI key never pays for, and is never readable by, another org in the same
 * tenant.
 *
 * A route test (not a service test) because the defect it guards is authorization and isolation, observable only at
 * the HTTP boundary. Harness: the ADR 0711 recipe (`adr0711-byok-operator-gate.test.ts`): `sharedWorkspace: true`
 * logins, members created before login, a hermetic tenant KMS so writes really store.
 *
 * Legs: (1) an org admin saves, lists and removes the org's keys, and a value is never returned; (2) an org editor
 * can list but not write; (3) another org's admin gets 404 on all three routes, so it can neither read names nor
 * write nor delete; (4) the tenant Keys page refuses the `org-key:` namespace and a run cannot name it;
 * (5) `resolveOrgCredential` uses the org's own key, never another org's, and falls back to the tenant key;
 * (6) deleting an org removes its keys.
 */
describe('ADR 1375 — org keys', () => {
  let server: Server; let BASE = ''; let WS = ''; let A = ''; let B = ''; let C = '';
  const ADMIN_A = 'oidc:orgkeys-admin-a';
  const EDITOR_A = 'oidc:orgkeys-editor-a';
  const ADMIN_B = 'oidc:orgkeys-admin-b';
  const keys = (org: string) => `/host/openwop-app/orgs/${encodeURIComponent(org)}/byok/secrets`;

  async function login(subject: string): Promise<string> {
    const res = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject, tenantId: WS, displayName: subject, sharedWorkspace: true }),
    });
    expect(res.status, 'test seam must mint a session').toBeLessThan(300);
    return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  }
  const call = (path: string, cookie: string, method = 'GET', body?: unknown): Promise<Response> => fetch(`${BASE}${path}`, {
    method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  beforeAll(async () => {
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
    const ws = await createWorkspace({ name: 'ADR 1375 workspace', ownerSubject: 'oidc:orgkeys-owner' });
    WS = ws.orgId ?? ws.tenantId;
    A = (await createOrg({ tenantId: WS, createdBy: 'oidc:orgkeys-owner', name: 'Firm A' })).orgId;
    B = (await createOrg({ tenantId: WS, createdBy: 'oidc:orgkeys-owner', name: 'Firm B' })).orgId;
    C = (await createOrg({ tenantId: WS, createdBy: 'oidc:orgkeys-owner', name: 'Firm C' })).orgId;
    // Every firm's staff are members of the workspace (a viewer there, which grants nothing in another firm), as a
    // signed-in session needs; each holds a role only in their own firm.
    for (const s of [ADMIN_A, EDITOR_A, ADMIN_B]) await createMember({ orgId: WS, tenantId: WS, displayName: s, subject: userIdFor(WS, s), roles: ['viewer'] });
    await createMember({ orgId: A, tenantId: WS, displayName: 'Admin A', subject: userIdFor(WS, ADMIN_A), roles: ['admin'] });
    await createMember({ orgId: A, tenantId: WS, displayName: 'Editor A', subject: userIdFor(WS, EDITOR_A), roles: ['editor'] });
    await createMember({ orgId: B, tenantId: WS, displayName: 'Admin B', subject: userIdFor(WS, ADMIN_B), roles: ['admin'] });
  });
  afterAll(async () => { _resetKmsForTesting(); await new Promise<void>((r) => server.close(() => r())); });

  describe('ADR 1375 — an org\'s own keys', () => {
    it('(1) an org admin saves, lists and removes the org\'s keys; no value is ever returned', async () => {
      const admin = await login(ADMIN_A);
      const saved = await call(keys(A), admin, 'POST', { credentialRef: 'google', value: 'key-of-firm-a-1234' });
      expect(saved.status, await saved.clone().text()).toBe(201);
      expect(JSON.stringify(await saved.json())).not.toContain('key-of-firm-a-1234');
      await call(keys(A), admin, 'POST', { credentialRef: 'openai', value: 'key-of-firm-a-openai' });
      const list = await call(keys(A), admin);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ credentialRefs: ['google', 'openai'] });
      expect((await call(`${keys(A)}/openai`, admin, 'DELETE')).status).toBe(204);
      expect((await call(`${keys(A)}/openai`, admin, 'DELETE')).status).toBe(404);
      expect(await listOrgKeyNames(WS, A)).toEqual(['google']);
    });

    it('(2) an org editor can list the names but not write or delete', async () => {
      const editor = await login(EDITOR_A);
      expect((await call(keys(A), editor)).status).toBe(200);
      expect((await call(keys(A), editor, 'POST', { credentialRef: 'anthropic', value: 'x' })).status).toBe(403);
      expect((await call(`${keys(A)}/google`, editor, 'DELETE')).status).toBe(403);
      expect(await listOrgKeyNames(WS, A)).toEqual(['google']);
    });

    it('(3) another org\'s admin can neither list, write nor delete them (404, so the org is not even confirmed)', async () => {
      const other = await login(ADMIN_B);
      expect((await call(keys(B), other)).status).toBe(200); // the fixture is honest: B's admin is signed in and in B
      expect((await call(keys(A), other)).status).toBe(404);
      expect((await call(keys(A), other, 'POST', { credentialRef: 'google', value: 'b-overwrites-a' })).status).toBe(404);
      expect((await call(`${keys(A)}/google`, other, 'DELETE')).status).toBe(404);
      expect((await call(keys('org-does-not-exist'), other)).status).toBe(404);
      expect(await listOrgKeyNames(WS, A)).toEqual(['google']);
    });

    it('(4) the tenant Keys page refuses the namespace, and a run cannot name an org key', async () => {
      const owner = await login('oidc:orgkeys-owner');
      const ref = `${orgKeyPrefix(A)}google`;
      const r = await call('/host/openwop-app/byok/secrets', owner, 'POST', { credentialRef: ref, value: 'sneak' });
      expect(r.status).toBe(400);
      expect(() => assertUserNameableRef(ref)).toThrow(/managed by/);
    });

    it('(5) a call uses the org\'s own key, never another org\'s, and falls back to the tenant key', async () => {
      expect(await resolveOrgCredential({ tenantId: WS, orgId: A }, ['google'])).toMatchObject({ provider: 'google', apiKey: 'key-of-firm-a-1234', from: 'org' });
      // B has no key of its own and the tenant has none: nothing, never A's key.
      expect(await resolveOrgCredential({ tenantId: WS, orgId: B }, ['google'])).toBeNull();
      await setSecret('google', 'tenant-shared-key', { tenantId: WS });
      expect(await resolveOrgCredential({ tenantId: WS, orgId: B }, ['google'])).toMatchObject({ apiKey: 'tenant-shared-key', from: 'account' });
      // A still uses its own key with a tenant key present.
      expect(await resolveOrgCredential({ tenantId: WS, orgId: A }, ['google'])).toMatchObject({ apiKey: 'key-of-firm-a-1234', from: 'org' });
    });

    it('(6) deleting an org removes its keys', async () => {
      await setOrgKey({ tenantId: WS, orgId: C }, 'google', 'key-of-firm-c');
      expect(await listOrgKeyNames(WS, C)).toEqual(['google']);
      const res = await deleteOrg(C);
      expect(res.org).toBe(true);
      expect(await listOrgKeyNames(WS, C)).toEqual([]);
      expect((await listSecretRefs({ tenantId: WS })).some((r) => r.startsWith(orgKeyPrefix(C)))).toBe(false);
      expect(await listOrgKeyNames(WS, A)).toEqual(['google']); // another org's keys stay
    });
  });
});
