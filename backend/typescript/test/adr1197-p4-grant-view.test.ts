/**
 * ADR 1197 P4 — the grant view tells the portal whether files can be attached:
 * `chatFiles` is true only where the chat is on AND an upload scanner is set up
 * (ADR 0958 Q2: no scanner, no outsider uploads), so the portal never offers a
 * control every upload would refuse.
 *
 * Sabotage-witnessed (2026-12-02): ignoring the scanner check reds
 * "no scanner".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import type { CollaboratorGrant } from '../src/host/externalCollaborators.js';
import { registerUploadScanner } from '../src/host/uploadScan.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const users = getToggleDefault('users');
  if (users) await saveConfig({ ...users, status: 'on' }, 'test');
  const portal = getToggleDefault(PROJECTS_CLIENT_PORTAL_TOGGLE);
  if (portal) await saveConfig({ ...portal, status: 'on' }, 'test');
}, 120_000);
// Most tests run with the dev waiver; the scanner tests set their own state.
beforeEach(() => { process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = 'true'; });
afterEach(async () => {
  delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
  delete process.env.OPENWOP_COLLAB_ATTACHMENTS_PER_GRANT_DAY;
  registerUploadScanner(null);
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T; raw: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1] ?? cookie; }
    const raw = res.status === 204 ? '' : await res.text();
    let parsed: unknown;
    try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
    return { status: res.status, body: parsed as T, raw };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), del: <T>(p: string) => call<T>('DELETE', p) };
}
type Client = ReturnType<typeof client>;
const C = (orgId: string): string => `/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators`;
let n = 0;
async function firm() {
  const tenantId = `ws:t-1197p2-${n++}`;
  const admin = client();
  expect((await admin.post('/host/openwop-app/test/login', { email: `owner-1197-${n}@studio.test`, tenantId })).status).toBe(201);
  const org = await admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Riverside renovation' });
  const p = await admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: org.body.orgId, name: 'Kitchen and bath' });
  return { tenantId, orgId: org.body.orgId, projectId: p.body.id, admin };
}
async function collaborator(f: { orgId: string; projectId: string; admin: Client }, displayName: string) {
  const person = client();
  const v = await person.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `att-${n++}@outside.test` });
  const email = (await getUser(v.body.user.userId))?.email ?? '';
  const inv = await f.admin.post<{ collaborator: { collaboratorId: string }; invite: { token: string } }>(C(f.orgId), { kind: 'client-stakeholder', email, displayName });
  expect((await person.post('/host/openwop-app/collab/invites/accept', { token: inv.body.invite.token })).status).toBe(200);
  const g = await f.admin.post<{ grant: CollaboratorGrant }>(`${C(f.orgId)}/${inv.body.collaborator.collaboratorId}/grants`, { resource: { kind: 'project', id: f.projectId }, actions: ['view'], expiresInDays: 30 });
  expect(g.status, g.raw).toBe(201);
  return { person, email, grantId: g.body.grant.grantId };
}

const GRANT = (g: string): string => `/host/openwop-app/collab/grants/${g}`;

describe('ADR 1197 P4 — chatFiles on the grant view', () => {
  it('is true where the chat is on and the dev scanner waiver (or a scanner) is set', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const v = await c.person.get<{ chat?: boolean; chatFiles?: boolean }>(GRANT(c.grantId));
    expect(v.status, v.raw).toBe(200);
    expect(v.body.chat).toBe(true);
    expect(v.body.chatFiles).toBe(true);
  });

  it('is false with no scanner, even though the chat is on', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
    const v = await c.person.get<{ chat?: boolean; chatFiles?: boolean }>(GRANT(c.grantId));
    expect(v.body.chat).toBe(true);
    expect(v.body.chatFiles).toBe(false);
  });

  it('a registered scanner turns it back on', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
    registerUploadScanner({ scan: async () => 'clean' });
    expect((await c.person.get<{ chatFiles?: boolean }>(GRANT(c.grantId))).body.chatFiles).toBe(true);
  });
});
