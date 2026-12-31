/**
 * RBAC Phase 3 — protocol-surface authorization enforcement (RFC 0049, ADR 0006).
 *
 * ROUTE-level harness: boots the real app and drives the honesty gate over HTTP.
 * This is the safety net that makes `capabilities.authorization` an HONEST claim
 * — it proves, non-vacuously, that the advertisement is on IFF the host actually
 * fail-closes on RFC 0049 scopes (both the `/authorization/decide` seam AND the
 * protocol runs surface), and OFF (with the seam 404ing) otherwise.
 *
 * `isAuthorizationEnforced()` reads `OPENWOP_AUTHORIZATION_ENFORCEMENT` at
 * request time, so one booted app exercises both postures by toggling the env
 * around the request — exactly how a deployer flips the capability.
 *
 * Mirrors the openwop conformance leg `authorization-fail-closed.test.ts`
 * (which soft-skips on 404): here the seam is wired, so the deny runs for real.
 *
 * @see src/host/protocolAuthorization.ts
 * @see docs/adr/0006-rbac.md (Phase 3)
 * @see RFCS/0049 §C (fail-closed MUST), spec/v1/host-sample-test-seams.md
 *
 * Tracker TST-BEC-4 (w66). Red when: `decideProtocolAuthorization` allows
 * every action (both seam cases, UNION, and the protocol-surface denials);
 * `requireProtocolScopeIn` ignores a deny; the seam answers while enforcement
 * is off; discovery advertises `authorization` while off or drops
 * `failClosed`; the workspace switch skips its membership check; the wildcard
 * operator escape is removed; a tenant-bound operator key loses its own tenant,
 * gains another one, or outgrows the member row it has at home, or its refusal
 * stops naming that row.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMember, createOrg, deleteMember, deleteOrg, registerMembershipRootedWorkspaces } from '../src/host/accessControlService.js';
import { featureDefaultOrgs } from '../src/features/index.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { createApp } from '../src/index.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import { ENFORCED_PROTOCOL_SCOPES, holdsProtocolScope, requireProtocolScopeIn } from '../src/host/protocolAuthorization.js';
import { envKeyPrincipalId } from '../src/middleware/envKeyPrincipal.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import type { Principal } from '../src/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  const def = getToggleDefault('users');
  if (def) await saveConfig({ ...def, status: 'on' }, 'test');
});
afterAll(async () => {
  delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
  await new Promise<void>((res) => server.close(() => res()));
});
// Never leak the flag into another test in this file's describe ordering.
afterEach(() => {
  delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
});

interface Res<T> {
  status: number;
  body: T;
}
type Login = { user: { userId: string; email: string } };
type Decide = { allowed: boolean; scopes?: unknown; basis?: unknown };
type ErrBody = { error?: string; message?: string; code?: string; details?: { requiredScope?: string } };
type Workspace = { workspaceId: string };
type Org = { orgId: string };
type RunList = { runs: unknown[] };
type AuthzRecord = { failClosed?: boolean; supported?: unknown; roles: Array<{ role: string; scopes: string[] }> };
interface Client {
  get: <T>(p: string) => Promise<Res<T>>;
  post: <T>(p: string, b?: unknown) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as Headers & { getSetCookie?: () => string[] };
    const single = res.headers.get('set-cookie');
    const setCookies: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : single ? [single] : [];
    for (const sc of setCookies) {
      const m = /(__session=[^;]+)/.exec(sc);
      if (m) cookie = m[1];
    }
    const out: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: out as T };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b) };
}

let n = 0;
const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
// ADR 0026: real sign-in is Firebase OIDC; tests mint an authenticated user via
// the env-gated auth test seam.
async function signup(c: ReturnType<typeof client>): Promise<{ userId: string; email: string }> {
  const r = await c.post<Login>('/host/openwop-app/test/login', { email: uniqEmail('u') });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}

/** ADR 0858 P3 slice 3 — the v2 root, read over the wire (the family is projected at major 2). */
async function v2Root(): Promise<{ authorization?: AuthzRecord }> {
  const r = await fetch(`${BASE}/.well-known/openwop`, { headers: { 'OpenWOP-Version': '2' } });
  expect(r.status).toBe(200);
  return (await r.json()) as { authorization?: AuthzRecord };
}

const ENFORCE = (): void => { process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = 'true'; };

describe('RBAC Phase 3 — enforcement OFF (default, back-compat)', () => {
  it('discovery does not advertise authorization (unhonored ⇒ not advertised)', async () => {
    // ADR 0858 P3 slice 3 — at major 2 presence is the claim, so OFF is ABSENT.
    const d = await v2Root();
    expect(d.authorization).toBeUndefined();
  });

  it('the decision seam 404s — the conformance probe soft-skips', async () => {
    const r = await client().post<ErrBody>('/host/openwop-app/authorization/decide', {
      principal: 'conformance-unseeded-principal',
      action: 'runs:cancel',
      resource: 'run-conformance-probe',
    });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('GET /runs is unaffected for a signed-in non-member (requireProtocolScope is a no-op)', async () => {
    const c = client();
    await signup(c); // signed in, but a member of nothing
    const r = await c.get<RunList>('/runs');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.runs)).toBe(true);
  });
});

describe('RBAC Phase 3 — enforcement ON (capability honored)', () => {
  it('discovery advertises authorization with failClosed:true + the role catalog', async () => {
    ENFORCE();
    // ADR 0858 P3 slice 3 — the v2 record (no `supported`: presence is the claim).
    const d = await v2Root();
    const authz = d.authorization;
    expect(authz).toBeDefined();
    expect(authz).not.toHaveProperty('supported');
    expect(authz!.failClosed).toBe(true); // RFC 0049 §C — MUST be exactly true when present
    const owner = authz!.roles.find((r) => r.role === 'owner');
    expect(owner?.scopes).toContain('host:org:manage');
    const viewer = authz!.roles.find((r) => r.role === 'viewer');
    expect(viewer?.scopes).toContain('runs:read');
    expect(viewer?.scopes).not.toContain('runs:create'); // viewer can't create — proves the catalog is real
  });

  it('decision seam: an absent/unseeded principal MUST deny (fail-closed, RFC 0049 §C)', async () => {
    ENFORCE();
    const r = await client().post<Decide>('/host/openwop-app/authorization/decide', {
      principal: 'conformance-unseeded-principal',
      action: 'runs:cancel',
      resource: 'run-conformance-probe',
    });
    expect(r.status).toBe(200);
    expect(r.body.allowed).toBe(false); // the host MUST NOT default-allow
    // The seam returns ONLY { allowed } — it must NOT echo scopes/basis (the
    // enumeration surface closed in the code-review follow-up).
    expect(r.body.scopes).toBeUndefined();
    expect(r.body.basis).toBeUndefined();
  });

  it('decision seam: a seeded owner IS allowed (non-vacuous — allow AND deny both real)', async () => {
    ENFORCE();
    const owner = client();
    const me = await signup(owner);
    // Creating an org seeds an explicit owner member bound to me.userId (Phase 1).
    const org = await owner.post<Org>('/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status).toBe(201);
    // Decide from the owner's own client so tenantOf(req) matches the member's tenant.
    const allow = await owner.post<Decide>('/host/openwop-app/authorization/decide', { principal: me.userId, action: 'runs:create', resource: 'r' });
    expect(allow.body.allowed).toBe(true);
    // Same tenant, a principal that isn't a member ⇒ deny (fail-closed).
    const deny = await owner.post<Decide>('/host/openwop-app/authorization/decide', { principal: 'not-a-member', action: 'runs:create', resource: 'r' });
    expect(deny.body.allowed).toBe(false);
  });

  // ADR 0015: a signed-in user OWNS their personal workspace (implicit owner — a
  // single-principal scope), so protocol-surface fail-closed is enforced for
  // SHARED workspaces: by ROLE within, and by the MEMBERSHIP boundary at switch.
  // (The decision-seam fail-closed above remains the RFC 0049 §C oracle, unchanged.)
  it('protocol surface (shared workspace): owner allowed (200), zero-scope member denied (403)', async () => {
    const owner = client();
    await signup(owner);
    const ws = (await owner.post<Workspace>('/host/openwop-app/workspaces', { name: 'TeamCo' })).body;
    expect(ws.workspaceId).toMatch(/^ws:/);
    // Owner switches into the shared workspace to administer + act in it.
    const sw = await owner.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws.workspaceId)}/switch`);
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    // Seed a ZERO-scope member bound to a stranger's subject.
    const stranger = client();
    const sUser = await signup(stranger);
    const add = await owner.post(
      `/host/openwop-app/test/orgs/${encodeURIComponent(ws.workspaceId)}/members`,
      { displayName: 'S', subject: sUser.userId, roles: [] },
    );
    expect(add.status, JSON.stringify(add.body)).toBe(201);

    ENFORCE();
    // Owner (role owner) acting IN the shared workspace — allowed.
    const ok = await owner.get('/runs');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // The zero-scope member switches in, then is fail-closed denied.
    expect((await stranger.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws.workspaceId)}/switch`)).status).toBe(200);
    const forbidden = await stranger.get<ErrBody>('/runs');
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('forbidden');
    expect(forbidden.body.details?.requiredScope).toBe('runs:read');
  });

  it('switch is membership-gated: a non-member cannot enter a shared workspace (403)', async () => {
    const owner = client();
    await signup(owner);
    const ws = (await owner.post<Workspace>('/host/openwop-app/workspaces', { name: 'PrivateCo' })).body;
    const outsider = client();
    await signup(outsider);
    const denied = await outsider.post<ErrBody>(`/host/openwop-app/workspaces/${encodeURIComponent(ws.workspaceId)}/switch`);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('forbidden');
  });

  it('scopes are the UNION across a subject\'s org memberships, not first-match', async () => {
    ENFORCE();
    // One owner, one tenant, two orgs. A subject is VIEWER in org-A (no
    // runs:create) and EDITOR in org-B (has runs:create). The protocol surface
    // is org-agnostic, so the subject must resolve to the UNION — runs:create
    // granted via the editor membership regardless of store iteration order.
    const owner = client();
    await signup(owner);
    const orgA = (await owner.post<Org>('/host/openwop-app/orgs', { name: 'OrgA' })).body;
    const orgB = (await owner.post<Org>('/host/openwop-app/orgs', { name: 'OrgB' })).body;
    const subject = 'multi-org-subject';
    const mA = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgA.orgId)}/members`, { displayName: 'Multi', subject, roles: ['viewer'] });
    expect(mA.status, JSON.stringify(mA.body)).toBe(201);
    const mB = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgB.orgId)}/members`, { displayName: 'Multi', subject, roles: ['editor'] });
    expect(mB.status, JSON.stringify(mB.body)).toBe(201);

    const create = await owner.post<Decide>('/host/openwop-app/authorization/decide', { principal: subject, action: 'runs:create', resource: 'r' });
    expect(create.body.allowed, 'union must grant runs:create from the editor-in-B membership').toBe(true);
    const read = await owner.post<Decide>('/host/openwop-app/authorization/decide', { principal: subject, action: 'runs:read', resource: 'r' });
    expect(read.body.allowed).toBe(true);
    // A scope NEITHER membership grants is still denied (the union isn't a blanket allow).
    const manage = await owner.post<Decide>('/host/openwop-app/authorization/decide', { principal: subject, action: 'host:org:manage', resource: 'r' });
    expect(manage.body.allowed).toBe(false);
  });

  it('every gated run route denies a zero-scope member of a shared workspace: bulk-cancel, events/poll, debug-bundle, interrupt-resolve', async () => {
    const owner = client();
    await signup(owner);
    const ws = (await owner.post<Workspace>('/host/openwop-app/workspaces', { name: 'GateCo' })).body;
    expect((await owner.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws.workspaceId)}/switch`)).status).toBe(200);
    const member = client();
    const mUser = await signup(member);
    expect((await owner.post(
      `/host/openwop-app/test/orgs/${encodeURIComponent(ws.workspaceId)}/members`,
      { displayName: 'M', subject: mUser.userId, roles: [] },
    )).status).toBe(201);
    expect((await member.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws.workspaceId)}/switch`)).status).toBe(200);

    ENFORCE();
    // Scope check runs BEFORE the run lookup, so a zero-scope member is 403'd even
    // for a non-existent run (no existence leak) — proves the gate, not the 404.
    const bulk = await member.post<ErrBody>('/runs:bulk-cancel', { runIds: ['no-such-run'] });
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(403);
    expect(bulk.body.error).toBe('forbidden');
    expect(bulk.body.details?.requiredScope).toBe('runs:cancel');
    // ADR 0812 — a v2 path takes a tenant-BOUND id (a bare one is a 400 before the
    // gate); bound under the member's own active tenant so it reaches the scope check.
    const noSuchRun = encodeURIComponent(toWireRunId('no-such-run-scope-probe', ws.workspaceId));
    const poll = await member.get<ErrBody>(`/runs/${noSuchRun}/events/poll`);
    expect(poll.status).toBe(403);
    expect(poll.body.error).toBe('forbidden');
    expect(poll.body.details?.requiredScope).toBe('runs:read');
    const debug = await member.get<ErrBody>(`/runs/${noSuchRun}/debug-bundle`);
    expect(debug.status).toBe(403);
    expect(debug.body.error).toBe('forbidden');
    expect(debug.body.details?.requiredScope).toBe('runs:read');
    // The interrupt node-resolve route gates on `approvals:respond` (ADR 0745
    // follow-up, `routes/interrupts.ts`) — denied before the interrupt lookup.
    const resolve = await member.post<ErrBody>(`/runs/${noSuchRun}/interrupts/no-such-node`, { resumeValue: { action: 'accept' } });
    expect(resolve.status, JSON.stringify(resolve.body)).toBe(403);
    expect(resolve.body.error).toBe('forbidden');
    expect(resolve.body.details?.requiredScope).toBe('approvals:respond');
  });

  // The wildcard-bearer escape hatch: the trusted operator key (OPENWOP_API_KEYS /
  // conformance harness) is full-access on the protocol surface even with
  // enforcement ON — so a host can enable enforcement AND still serve bearer
  // integrations. Without it, every API-key caller (no accessControl membership)
  // would 403, and enforcement could never be turned on for the demo.
  it('wildcard bearer (operator API key) is full-access on the protocol surface under enforcement', async () => {
    process.env.OPENWOP_API_KEY = 'test-operator-escape-hatch-key:*'; // ADR 0561 — the escape hatch is the wildcard, now written explicitly
    ENFORCE();
    try {
      const r = await fetch(`${BASE}/runs`, { headers: { authorization: 'Bearer test-operator-escape-hatch-key' } });
      expect(r.status).toBe(200);
      const body = (await r.json()) as RunList;
      expect(Array.isArray(body.runs)).toBe(true);
    } finally {
      delete process.env.OPENWOP_API_KEY;
    }
  });
});

describe('RFC 0049 — an operator key is the owner of the tenant its configuration names, and only there', () => {
  const HOME = 'env-key-home';
  const KEY = 'envkeyhome-operator-key';
  const BARE = 'envkeybare-operator-key';
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.OPENWOP_API_KEYS;
    process.env.OPENWOP_API_KEYS = `${KEY}:${HOME},${BARE}`;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.OPENWOP_API_KEYS; else process.env.OPENWOP_API_KEYS = saved;
  });
  const send = (token: string, method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const RUN = { workflowId: 'openwop-app.uppercase', inputs: { text: 'x' } };
  /** A request as the auth boundary leaves it, acting in `tenantId`. */
  const as = (principal: Partial<Principal> | undefined, tenantId = HOME): Request =>
    ({ tenantId, ...(principal ? { principal: { principalId: envKeyPrincipalId(KEY), token: '', tenants: [], ...principal } } : {}) }) as unknown as Request;
  const ENV: Partial<Principal> = { tenants: [HOME], auth: { kind: 'env-key' } };
  /** The gate and its non-throwing twin must give one answer. */
  const answers = async (req: Request, tenantId: string, scope: (typeof ENFORCED_PROTOCOL_SCOPES)[number]): Promise<{ gate: unknown; holds: boolean }> => ({
    gate: await requireProtocolScopeIn(req, tenantId, scope).then(() => 'allowed', (e: { httpStatus?: number; code?: string }) => `${e.httpStatus} ${e.code}`),
    holds: await holdsProtocolScope(req, scope),
  });

  it('a key with no member row starts, reads and cancels runs in its own tenant', async () => {
    ENFORCE();
    const created = await send(KEY, 'POST', '/runs', RUN);
    const run = (await created.json()) as { runId?: string };
    expect(created.status, JSON.stringify(run)).toBe(201);
    expect((await send(KEY, 'GET', `/runs/${encodeURIComponent(run.runId!)}`)).status).toBe(200);
    const cancelled = await send(KEY, 'POST', '/runs:bulk-cancel', { runIds: [run.runId] });
    const cancelBody = await cancelled.text();
    expect(cancelled.status, cancelBody).toBe(200);
    expect(cancelBody).toContain(run.runId);
    expect(cancelBody, 'found, and cancelled or already finished').not.toContain('not_found');
    // A key written without a tenant is bound to `default` (ADR 0561).
    expect((await send(BARE, 'GET', '/runs')).status).toBe(200);
    // …and neither reads the other's run.
    expect((await send(BARE, 'GET', `/runs/${encodeURIComponent(run.runId!)}`)).status).not.toBe(200);
  });

  it('it holds every enforced scope there, at the gate and at its non-throwing twin', async () => {
    ENFORCE();
    for (const scope of ENFORCED_PROTOCOL_SCOPES) {
      expect(await answers(as(ENV), HOME, scope), scope).toEqual({ gate: 'allowed', holds: true });
    }
  });

  describe('a member row for the key in its own tenant decides', () => {
    const SEATED = 'env-key-seated';
    const SMALL = 'envkeysmall-operator-key';
    // A shared workspace: only a row in the workspace itself counts workspace-wide.
    const ROOTED = 'env-key-rooted';
    const ROOTED_KEY = 'envkeyrooted-operator-key';
    beforeAll(() => { process.env.OPENWOP_API_KEYS += `,${SMALL}:${SEATED},${ROOTED_KEY}:${ROOTED}`; });
    beforeAll(() => registerMembershipRootedWorkspaces([...featureDefaultOrgs().map((o) => o.tenantId), ROOTED]));
    afterAll(() => registerMembershipRootedWorkspaces(featureDefaultOrgs().map((o) => o.tenantId)));
    const seated = (principalId: string): Request => as({ principalId, tenants: [SEATED], auth: { kind: 'env-key' } }, SEATED);
    const seat = (subject: string, roles: string[], orgId = SEATED) => createMember({ tenantId: SEATED, orgId, subject, displayName: 'Key', roles });
    const allowed = { gate: 'allowed', holds: true };
    const refused = { gate: '403 forbidden', holds: false };

    it('a smaller role limits the key', async () => {
      await seat(envKeyPrincipalId(SMALL), ['viewer']);
      ENFORCE();
      expect((await send(SMALL, 'GET', '/runs')).status, 'CONTROL: a viewer reads').toBe(200);
      const create = await send(SMALL, 'POST', '/runs', RUN);
      expect(create.status).toBe(403);
      expect(((await create.json()) as ErrBody).details?.requiredScope).toBe('runs:create');
      expect(await answers(seated(envKeyPrincipalId(SMALL)), SEATED, 'webhooks:manage')).toEqual(refused);
    });

    it('a row that gives no role refuses, in the workspace or in one of its orgs', async () => {
      await seat('bearer:00000000000norole', []);
      await seat('bearer:0000000000suborg', [], 'env-key-seated-client');
      ENFORCE();
      for (const scope of ENFORCED_PROTOCOL_SCOPES) {
        expect(await answers(seated('bearer:00000000000norole'), SEATED, scope), scope).toEqual(refused);
        expect(await answers(seated('bearer:0000000000suborg'), SEATED, scope), scope).toEqual(refused);
      }
    });

    it('a row in one org of a shared workspace limits the key, the refusal says why, and a workspace role lifts it', async () => {
      const id = envKeyPrincipalId(ROOTED_KEY);
      ENFORCE();
      expect((await send(ROOTED_KEY, 'POST', '/runs', RUN)).status, 'CONTROL: no row yet').toBe(201);
      const org = await send(ROOTED_KEY, 'POST', '/host/openwop-app/orgs', { name: 'Client' });
      expect(org.status, await org.clone().text()).toBe(201);
      const refusal = await send(ROOTED_KEY, 'POST', '/runs', RUN);
      expect(refusal.status).toBe(403);
      expect(((await refusal.json()) as ErrBody).message).toContain('This key has a member row in one organization, which limits it.');
      await createMember({ tenantId: ROOTED, orgId: ROOTED, subject: id, displayName: 'Key', roles: ['editor'] });
      expect((await send(ROOTED_KEY, 'POST', '/runs', RUN)).status, 'the way back').toBe(201);
    });

    it('deleting the org that held the only row leaves no trace of it either', async () => {
      const subject = 'bearer:000000orgdeleted';
      const org = await createOrg({ tenantId: ROOTED, createdBy: subject, name: 'Short-lived', ownerSubject: subject });
      const req = as({ principalId: subject, tenants: [ROOTED], auth: { kind: 'env-key' } }, ROOTED);
      ENFORCE();
      expect(await answers(req, ROOTED, 'runs:create'), 'while the org exists').toEqual(refused);
      expect((await deleteOrg(org.orgId)).org).toBe(true);
      expect(await answers(req, ROOTED, 'runs:create')).toEqual(allowed);
    });

    it('a key with no row is the owner, and so is one whose row was removed', async () => {
      const row = await seat('bearer:0000000000removed', ['viewer']);
      ENFORCE();
      expect(await answers(seated('bearer:000000000unseated'), SEATED, 'runs:create')).toEqual(allowed);
      expect(await answers(seated('bearer:0000000000removed'), SEATED, 'runs:create'), 'while it has the row').toEqual(refused);
      expect(await deleteMember(row.memberId)).toBe(true);
      expect(await answers(seated('bearer:0000000000removed'), SEATED, 'runs:create'), 'nothing is left of a removed row').toEqual(allowed);
    });

    it('when the member rows cannot be read, the key is refused', async () => {
      ENFORCE();
      const down = async (): Promise<never> => { throw new Error('store down'); };
      const list = vi.spyOn(DurableCollection.prototype, 'list').mockImplementation(down);
      const indexed = vi.spyOn(DurableCollection.prototype, 'listForTenantIndexed').mockImplementation(down);
      try {
        expect(await answers(seated('bearer:000000000unseated'), SEATED, 'runs:create')).toEqual(refused);
      } finally { list.mockRestore(); indexed.mockRestore(); }
      expect(await answers(seated('bearer:000000000unseated'), SEATED, 'runs:create'), 'CONTROL').toEqual(allowed);
    });
  });

  it('it holds nothing in any other tenant', async () => {
    ENFORCE();
    for (const scope of ENFORCED_PROTOCOL_SCOPES) {
      expect(await answers(as(ENV, 'env-key-other'), 'env-key-other', scope), scope).toEqual({ gate: '403 forbidden', holds: false });
    }
    // Asked about another tenant while acting in its own.
    await expect(requireProtocolScopeIn(as(ENV), 'env-key-other', 'webhooks:manage')).rejects.toMatchObject({ httpStatus: 403, code: 'forbidden' });
  });

  it('a key bound to no tenant, a credential of unknown origin and no credential are refused', async () => {
    ENFORCE();
    const refused = { gate: '403 forbidden', holds: false };
    expect(await answers(as({ tenants: [], auth: { kind: 'env-key' } }), HOME, 'runs:read'), 'no tenant').toEqual(refused);
    // The same id and tenant, without the stamp the auth boundary sets.
    expect(await answers(as({ tenants: [HOME] }), HOME, 'runs:read'), 'unknown origin').toEqual(refused);
    expect(await answers(as({ tenants: [HOME], auth: { kind: 'subject' } }), HOME, 'runs:read'), 'a person').toEqual(refused);
    expect(await answers(as(undefined), HOME, 'runs:read'), 'no credential').toEqual(refused);
  });

  it('a workspace API key never takes the operator rule: it keeps to its issuer and to what it declares', async () => {
    ENFORCE();
    const stranger: Partial<Principal> = { principalId: 'apikey:env-key-none', tenants: [HOME], auth: { kind: 'api-key', issuer: 'user:env-key-stranger', scopes: [] } };
    expect(await answers(as(stranger), HOME, 'runs:create')).toEqual({ gate: '403 forbidden', holds: false });
    const { token } = await issueApiKey({ tenantId: HOME, name: 'reads', createdBy: envKeyPrincipalId(KEY), scopes: ['runs:read'] });
    expect((await send(token, 'GET', '/runs')).status, 'CONTROL: what it declares').toBe(200);
    const create = await send(token, 'POST', '/runs', RUN);
    expect(create.status).toBe(403);
    expect(((await create.json()) as ErrBody).details?.requiredScope).toBe('runs:create');
  });
});
