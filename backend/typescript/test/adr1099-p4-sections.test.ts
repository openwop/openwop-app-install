/**
 * ADR 1099 D10 (P4) — sections a feature adds to a collaborator's view of a
 * granted project (the portal page), read through the one per-use check.
 *
 *  - the list and every read pass the grant check and the kind's switch; anything
 *    else is the uniform 404, so section ids never reach someone without a grant;
 *  - the reader's scope comes from the grant only: query fields are ignored;
 *  - another kind's section is never served on a project grant;
 *  - a least view is closed to `{ available, message, code? }`;
 *  - the output is capped at 64 KB (502 `section_too_large`);
 *  - a reader's typed 4xx passes its sentence; a raw fault is a generic 502;
 *  - reads are bounded per grant (429);
 *  - `enabledFor` off (or faulting) hides a section from the list and 404s a read;
 *  - the grant view says whether the portal chat is available;
 *  - D11: only a file the section names on this scope, of this org, and not another
 *    private project's, is served, with the media door's headers and no caching;
 *  - D12: a button runs its propose tool on checked input inside the same daily
 *    allowance, holds the result for the firm, and writes nothing itself.
 *
 * Sabotage-witnessed (2026-11-26, one combined run, each sabotage aimed at a
 * different test; exactly these seven went red and the other four stayed green):
 * the list route without the grant check ("a stranger and a revoked grant", "the
 * switch off"); the scope spread with `req.query` ("scope from the grant only");
 * the section looked up across kinds ("another kind's section"); the least view
 * returned unclosed ("closed"); the byte cap removed ("over 64 KB"); the read
 * route without `sectionBudget` ("bounded per grant").
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import type { CollaboratorGrant } from '../src/host/externalCollaborators.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';
import type { ClientToolScope } from '../src/host/clientProjectTools.js';
import { registerGrantViewSection, registerGrantViewSectionAction, SECTION_MAX_BYTES } from '../src/host/grantViewSections.js';
import { registerClientProjectTool } from '../src/host/clientProjectTools.js';
import { __resetCollabTurnCapsForTests } from '../src/host/collaboratorTurn.js';
import { listApprovals } from '../src/host/approvalService.js';
import { listCollaborationAudit } from '../src/host/externalCollaborators.js';
import { createAsset } from '../src/features/media/mediaService.js';
import { storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { setProjectVisibility } from '../src/features/projects/projectsService.js';
import { OpenwopError } from '../src/types.js';

let BASE: string;
let server: http.Server;
const seen: ClientToolScope[] = [];
let mode: 'ok' | 'least' | 'big' | 'refuse' | 'fault' = 'ok';
let extraOn: boolean | 'throw' = true;
/** The files the `files` section names, whatever the scope. */
let named: string[] = [];
const toolSaw: Array<{ scope: ClientToolScope; input: Record<string, unknown> }> = [];
let applied = 0;
let toolRefuses = false;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const users = getToggleDefault('users');
  if (users) await saveConfig({ ...users, status: 'on' }, 'test');
  await portalSwitch('on');
  registerGrantViewSection({
    kind: 'project', id: 'test-adopter.due', featureId: 'test-adopter', order: 20,
    async read(scope) {
      seen.push(scope);
      if (mode === 'least') return { available: false, message: 'Nothing is due from you.', code: 'test.least_view', rows: ['a builder row'] };
      if (mode === 'big') return { available: true, rows: 'x'.repeat(SECTION_MAX_BYTES) };
      if (mode === 'refuse') throw new OpenwopError('conflict', 'This project is archived.', 409, { code: 'test.archived', secret: 'internal' });
      if (mode === 'fault') throw new Error('ECONNREFUSED 10.0.0.7:5432');
      return { available: true, due: [{ decision: 'Tile' }] };
    },
  });
  registerGrantViewSection({ kind: 'project', id: 'test-adopter.dates', featureId: 'test-adopter', order: 10, async read() { return { available: true, milestones: [] }; } });
  registerGrantViewSection({
    kind: 'project', id: 'test-adopter.extra', featureId: 'test-adopter', order: 30,
    enabledFor: () => { if (extraOn === 'throw') throw new Error('toggle store down'); return extraOn; },
    async read() { return { available: true, extra: true }; },
  });
  registerGrantViewSection({ kind: 'project', id: 'test-adopter.files', featureId: 'test-adopter', order: 40, async read() { return { available: true }; }, async assets() { return named; } });
  registerClientProjectTool({
    id: 'openwop:client.project.test-pick', kind: 'project', featureId: 'test-adopter', effect: 'propose', action: 'view',
    description: 'Pick an option.', inputSchema: { type: 'object', properties: { option: { type: 'string' } } },
    async run(scope, input) {
      if (toolRefuses) throw new OpenwopError('conflict', 'This decision is closed.', 409, { code: 'test.closed', secret: 'internal' });
      toolSaw.push({ scope, input });
      return { proposals: [{ groupKey: 'pick', idempotencyKey: `pick:${String(input.option)}`, summary: `Option ${String(input.option)}`, payload: { option: input.option } }] };
    },
    async apply() { applied += 1; },
  });
  registerClientProjectTool({
    id: 'openwop:client.project.test-decide', kind: 'project', featureId: 'test-adopter', effect: 'propose', action: 'comment',
    description: 'Needs the comment action.', inputSchema: { type: 'object' }, async run() { return { proposals: [] }; }, async apply() { applied += 1; },
  });
  registerClientProjectTool({ id: 'openwop:client.project.test-read', kind: 'project', featureId: 'test-adopter', effect: 'read', action: 'view', description: 'Reads.', inputSchema: { type: 'object' }, async run() { return {}; } });
  const pick = { type: 'object', properties: { option: { type: 'string', enum: ['a', 'b'] } }, required: ['option'], additionalProperties: false };
  registerGrantViewSectionAction({ kind: 'project', sectionId: 'test-adopter.files', actionId: 'pick', toolId: 'openwop:client.project.test-pick', inputSchema: pick });
  registerGrantViewSectionAction({ kind: 'project', sectionId: 'test-adopter.files', actionId: 'decide', toolId: 'openwop:client.project.test-decide', inputSchema: { type: 'object' } });
  registerGrantViewSection({ kind: 'campaign', id: 'test-adopter.campaign-only', featureId: 'test-adopter', order: 1, async read() { return { available: true, leaked: true }; } });
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

async function portalSwitch(status: 'on' | 'off'): Promise<void> {
  const portal = getToggleDefault(PROJECTS_CLIENT_PORTAL_TOGGLE);
  if (portal) await saveConfig({ ...portal, status }, 'test');
}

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
  const head = async (path: string): Promise<Headers> => (await fetch(`${BASE}${path}`, { headers: { cookie } })).headers;
  return { head, get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), del: <T>(p: string) => call<T>('DELETE', p) };
}
type Client = ReturnType<typeof client>;
const C = (orgId: string): string => `/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators`;
const G = (g: string): string => `/host/openwop-app/collab/grants/${g}`;
const LIST = (g: string): string => `${G(g)}/sections`;
const READ = (g: string, id: string): string => `${G(g)}/sections/${encodeURIComponent(id)}`;

let n = 0;
async function firm() {
  const tenantId = `ws:t-1099p4-${n++}`;
  const admin = client();
  expect((await admin.post('/host/openwop-app/test/login', { email: `owner-p4-${n}@studio.test`, tenantId })).status).toBe(201);
  const org = await admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Riverside renovation' });
  const p = await admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: org.body.orgId, name: 'Kitchen and bath' });
  return { tenantId, orgId: org.body.orgId, projectId: p.body.id, admin };
}
async function collaborator(f: { orgId: string; projectId: string; admin: Client }) {
  const person = client();
  const v = await person.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `p4-${n++}@outside.test` });
  const email = (await getUser(v.body.user.userId))?.email ?? '';
  const inv = await f.admin.post<{ collaborator: { collaboratorId: string }; invite: { token: string } }>(C(f.orgId), { kind: 'client-stakeholder', email, displayName: 'The Garcias' });
  expect((await person.post('/host/openwop-app/collab/invites/accept', { token: inv.body.invite.token })).status).toBe(200);
  const collaboratorId = inv.body.collaborator.collaboratorId;
  const g = await f.admin.post<{ grant: CollaboratorGrant }>(`${C(f.orgId)}/${collaboratorId}/grants`, { resource: { kind: 'project', id: f.projectId }, actions: ['view'], expiresInDays: 30 });
  expect(g.status, g.raw).toBe(201);
  return { person, collaboratorId, grantId: g.body.grant.grantId };
}

describe('ADR 1099 D10 — portal sections', () => {
  it('lists the project sections in order, ids only, and never another kind\'s', async () => {
    const f = await firm();
    const c = await collaborator(f);
    const r = await c.person.get<{ sections: Array<{ id: string; order: number }> }>(LIST(c.grantId));
    expect(r.status, r.raw).toBe(200);
    expect(r.body.sections).toEqual([{ id: 'test-adopter.dates', order: 10 }, { id: 'test-adopter.due', order: 20 }, { id: 'test-adopter.extra', order: 30 },
      // D12 — only the button this grant's actions allow (`decide` needs `comment`).
      { id: 'test-adopter.files', order: 40, actions: ['pick'] }]);
  });

  it('a section switched off for the tenant (or whose check faults) is absent from the list and 404 on a read', async () => {
    const f = await firm();
    const c = await collaborator(f);
    try {
      for (const off of [false, 'throw'] as const) {
        extraOn = off;
        const r = await c.person.get<{ sections: Array<{ id: string }> }>(LIST(c.grantId));
        expect(r.body.sections.map((x) => x.id)).toEqual(['test-adopter.dates', 'test-adopter.due', 'test-adopter.files']);
        expect((await c.person.get(READ(c.grantId, 'test-adopter.extra'))).status).toBe(404);
      }
    } finally { extraOn = true; }
    expect((await c.person.get(READ(c.grantId, 'test-adopter.extra'))).status).toBe(200);
  });

  it('reads a section on the scope from the grant only; query fields are ignored', async () => {
    mode = 'ok';
    const f = await firm();
    const c = await collaborator(f);
    seen.length = 0;
    const r = await c.person.get<{ data: unknown }>(`${READ(c.grantId, 'test-adopter.due')}?tenantId=ws:other&resourceId=p-other&orgId=o-other&audience=client&grantId=g-other`);
    expect(r.status, r.raw).toBe(200);
    expect(r.body.data).toEqual({ available: true, due: [{ decision: 'Tile' }] });
    expect(seen).toEqual([{ tenantId: f.tenantId, orgId: f.orgId, resourceKind: 'project', resourceId: f.projectId, grantId: c.grantId, collaboratorId: c.collaboratorId }]);
  });

  it('a stranger and a revoked grant get the uniform 404 on the list and on a read', async () => {
    mode = 'ok';
    const f = await firm();
    const c = await collaborator(f);
    const stranger = client();
    await stranger.post('/host/openwop-app/test/login', { email: `stranger-${n++}@outside.test` });
    for (const p of [LIST(c.grantId), READ(c.grantId, 'test-adopter.due')]) expect((await stranger.get(p)).status).toBe(404);
    expect((await f.admin.del(`${C(f.orgId)}/${c.collaboratorId}/grants/${c.grantId}`)).status).toBeLessThan(300);
    seen.length = 0;
    for (const p of [LIST(c.grantId), READ(c.grantId, 'test-adopter.due')]) expect((await c.person.get(p)).status).toBe(404);
    expect(seen).toEqual([]);
  });

  it('the switch off refuses the list and every read', async () => {
    const f = await firm();
    const c = await collaborator(f);
    await portalSwitch('off');
    try {
      expect((await c.person.get(LIST(c.grantId))).status).toBe(404);
      expect((await c.person.get(READ(c.grantId, 'test-adopter.due'))).status).toBe(404);
    } finally { await portalSwitch('on'); }
  });

  it('another kind\'s section, or an unknown id, is 404 on a project grant', async () => {
    const f = await firm();
    const c = await collaborator(f);
    expect((await c.person.get(READ(c.grantId, 'test-adopter.campaign-only'))).status).toBe(404);
    expect((await c.person.get(READ(c.grantId, 'test-adopter.nope'))).status).toBe(404);
  });

  it('a least view is closed: nothing the reader put beside it is sent', async () => {
    mode = 'least';
    const f = await firm();
    const c = await collaborator(f);
    const r = await c.person.get<{ data: unknown }>(READ(c.grantId, 'test-adopter.due'));
    expect(r.body.data).toEqual({ available: false, message: 'Nothing is due from you.', code: 'test.least_view' });
    expect(r.raw).not.toContain('a builder row');
  });

  it('over 64 KB is 502 section_too_large', async () => {
    mode = 'big';
    const f = await firm();
    const c = await collaborator(f);
    const r = await c.person.get<{ error: { details?: { reason?: string } } }>(READ(c.grantId, 'test-adopter.due'));
    expect(r.status).toBe(502);
    expect(r.raw).toContain('section_too_large');
    expect(r.raw.length).toBeLessThan(2000);
  });

  it('a reader\'s typed 4xx passes its sentence only; a raw fault is a generic 502', async () => {
    const f = await firm();
    const c = await collaborator(f);
    mode = 'refuse';
    const refused = await c.person.get(READ(c.grantId, 'test-adopter.due'));
    expect(refused.status).toBe(409);
    expect(refused.raw).toContain('This project is archived.');
    expect(refused.raw).toContain('test.archived');
    expect(refused.raw).not.toContain('internal');
    mode = 'fault';
    const fault = await c.person.get(READ(c.grantId, 'test-adopter.due'));
    expect(fault.status).toBe(502);
    expect(fault.raw).toContain('section_unavailable');
    expect(fault.raw).not.toContain('ECONNREFUSED');
  });

  it('reads are bounded per grant: the 121st in a minute is 429, another grant is unaffected', async () => {
    mode = 'ok';
    const f = await firm();
    const c = await collaborator(f);
    const other = await collaborator(f);
    // The budget is a FIXED window aligned to the wall-clock minute
    // (`takeShared`, windowS 60). 121 reads that straddle a minute boundary start
    // a fresh window and the 121st is a 200: that reddened the smash-merge gate
    // on main 9e6174c54 under load. Start the burst early in a window instead.
    const intoWindow = Date.now() % 60_000;
    if (intoWindow > 45_000) await new Promise((r) => setTimeout(r, 60_000 - intoWindow + 50));
    for (let i = 0; i < 120; i += 1) expect((await c.person.get(READ(c.grantId, 'test-adopter.dates'))).status).toBe(200);
    expect((await c.person.get(READ(c.grantId, 'test-adopter.dates'))).status).toBe(429);
    expect((await c.person.get(LIST(c.grantId))).status).toBe(429);
    expect((await other.person.get(READ(other.grantId, 'test-adopter.dates'))).status).toBe(200);
  }, 60_000);

  it('the grant view says the portal chat is available', async () => {
    const f = await firm();
    const c = await collaborator(f);
    const on = await c.person.get<{ chat: boolean }>(G(c.grantId));
    expect(on.body.chat).toBe(true);
  });
});

describe('ADR 1099 D11 — a section serves the files it names', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const FILE = (g: string, assetId: string, section = 'test-adopter.files'): string => `${READ(g, section)}/assets/${encodeURIComponent(assetId)}`;
  const fileIn = async (tenantId: string, orgId: string, projectId?: string, contentType = 'image/png', contentBase64 = PNG): Promise<string> => {
    const ownerSubject = projectId ? { kind: 'project' as const, id: projectId } : undefined;
    const { token } = await storeMediaAsset(tenantId, { contentBase64, contentType, owner: { orgId, ...(ownerSubject ? { ownerSubject } : {}) } });
    return (await createAsset({ tenantId, orgId, name: 'drawing', contentType, sizeBytes: 70, storageRef: token, serveToken: token, uploadedBy: 'test', ...(ownerSubject ? { ownerSubject } : {}) })).assetId;
  };

  it('serves a named file, uncached, and records ids only', async () => {
    const f = await firm();
    const c = await collaborator(f);
    await setProjectVisibility(f.tenantId, f.projectId, 'private');
    const own = await fileIn(f.tenantId, f.orgId, f.projectId);
    const shared = await fileIn(f.tenantId, f.orgId);
    named = [own, shared];
    for (const id of named) expect((await c.person.get(FILE(c.grantId, id))).status).toBe(200);
    const markup = await fileIn(f.tenantId, f.orgId, undefined, 'image/svg+xml', Buffer.from('<svg onload="x"/>').toString('base64'));
    named = [own, markup];
    const png = await c.person.head(FILE(c.grantId, own));
    expect([png.get('content-type'), png.get('cache-control'), png.get('x-content-type-options')]).toEqual(['image/png', 'no-store', 'nosniff']);
    const svg = await c.person.head(FILE(c.grantId, markup));
    expect([svg.get('content-type'), svg.get('content-disposition')]).toEqual(['application/octet-stream', 'attachment']);
    const { events } = await listCollaborationAudit(f.tenantId, f.orgId);
    expect(events.filter((e) => e.action === 'collab-asset.read')).toHaveLength(4);
  });

  it('refuses, all alike, a file it does not name, another org\'s, another private project\'s, and one named by no section', async () => {
    const f = await firm();
    const c = await collaborator(f);
    const other = await firm();
    const org2 = await f.admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Another client' });
    const p2 = await f.admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: f.orgId, name: 'Someone else\'s kitchen' });
    await setProjectVisibility(f.tenantId, p2.body.id, 'private');
    const unnamed = await fileIn(f.tenantId, f.orgId);
    const otherOrg = await fileIn(f.tenantId, org2.body.orgId);
    const otherFirm = await fileIn(other.tenantId, other.orgId);
    const otherProject = await fileIn(f.tenantId, f.orgId, p2.body.id);
    named = [otherOrg, otherFirm, otherProject, 'missing'];
    for (const [what, id] of Object.entries({ unnamed, otherOrg, otherFirm, otherProject, missing: 'missing' })) {
      const r = await c.person.get<{ message?: string }>(FILE(c.grantId, id));
      expect([what, r.status, r.body.message]).toEqual([what, 404, 'Not found.']);
    }
    named = [unnamed];
    expect((await c.person.get(FILE(c.grantId, unnamed, 'test-adopter.due'))).status).toBe(404);
    expect((await c.person.get(FILE(c.grantId, unnamed))).status).toBe(200);
    // The grant's end stops the next read.
    expect((await f.admin.del(`${C(f.orgId)}/${c.collaboratorId}/grants/${c.grantId}`)).status).toBeLessThan(300);
    expect((await c.person.get(FILE(c.grantId, unnamed))).status).toBe(404);
  });
});

describe('ADR 1099 D12 — a section button proposes without the model', () => {
  const PRESS = (g: string, id = 'pick', section = 'test-adopter.files'): string => `${READ(g, section)}/actions/${id}`;
  const held = async (tenantId: string) => (await listApprovals(tenantId, 'pending')).filter((a) => a.kind === 'collab-proposal');

  it('holds the answer for the firm on the grant\'s scope, and pressing twice adds nothing', async () => {
    const f = await firm();
    const c = await collaborator(f);
    toolSaw.length = 0; applied = 0;
    const r = await c.person.post(PRESS(c.grantId), { input: { option: 'a' }, scope: { orgId: 'forged' } });
    expect([r.status, r.body]).toEqual([200, { status: 'pending_review', held: 1, alreadySent: 0 }]);
    expect((await c.person.post(PRESS(c.grantId), { input: { option: 'a' } })).body).toEqual({ status: 'pending_review', held: 0, alreadySent: 1 });
    expect(toolSaw[0]).toEqual({ input: { option: 'a' }, scope: { tenantId: f.tenantId, orgId: f.orgId, resourceKind: 'project', resourceId: f.projectId, grantId: c.grantId, collaboratorId: c.collaboratorId } });
    const rows = await held(f.tenantId);
    expect(rows.map((a) => a.collabProposal?.payload)).toEqual([{ option: 'a' }]);
    expect(applied).toBe(0);
    // The firm's approval is what applies it.
    expect((await f.admin.post(`/host/openwop-app/approvals/${encodeURIComponent(rows[0]!.approvalId)}/claim`, {})).status).toBeLessThan(300);
    expect(applied).toBe(1);
  });

  it('refuses a wrong input, a button the grant does not allow, an unknown one, and a stranger; the tool never runs', async () => {
    const f = await firm();
    const c = await collaborator(f);
    toolSaw.length = 0; applied = 0;
    for (const input of [{ option: 'z' }, { option: 'a', projectId: 'p-other' }, [], 'a']) expect((await c.person.post(PRESS(c.grantId), { input })).status).toBe(400);
    expect((await c.person.post(PRESS(c.grantId, 'decide'), { input: {} })).status).toBe(404);
    expect((await c.person.post(PRESS(c.grantId, 'nope'), { input: {} })).status).toBe(404);
    expect((await c.person.post(PRESS(c.grantId, 'pick', 'test-adopter.due'), { input: { option: 'a' } })).status).toBe(404);
    const stranger = client();
    await stranger.post('/host/openwop-app/test/login', { email: `stranger-${n++}@outside.test` });
    expect((await stranger.post(PRESS(c.grantId), { input: { option: 'a' } })).status).toBe(404);
    expect(toolSaw).toEqual([]);
    expect(await held(f.tenantId)).toEqual([]);
  });

  it('shares the grant\'s daily allowance; a press the tool refuses does not spend it', async () => {
    const f = await firm();
    const c = await collaborator(f);
    await __resetCollabTurnCapsForTests();
    process.env.OPENWOP_COLLAB_PROPOSE_CALLS_PER_GRANT_DAY = '1';
    try {
      toolRefuses = true;
      const refused = await c.person.post(PRESS(c.grantId), { input: { option: 'a' } });
      expect(refused.status).toBe(409);
      expect(refused.raw).toContain('This decision is closed.');
      expect(refused.raw).not.toContain('internal');
      toolRefuses = false;
      expect((await c.person.post(PRESS(c.grantId), { input: { option: 'a' } })).status).toBe(200);
      const capped = await c.person.post(PRESS(c.grantId), { input: { option: 'b' } });
      expect(capped.status).toBe(429);
      expect(capped.raw).toContain('collab_proposals_per_day');
    } finally { toolRefuses = false; delete process.env.OPENWOP_COLLAB_PROPOSE_CALLS_PER_GRANT_DAY; }
    expect(await held(f.tenantId)).toHaveLength(1);
  });

  it('registration refuses a tool that is not a propose tool, a missing section, and a scope key', () => {
    const base = { kind: 'project', sectionId: 'test-adopter.files', actionId: 'x', toolId: 'openwop:client.project.test-pick', inputSchema: { type: 'object' } };
    expect(() => registerGrantViewSectionAction({ ...base, toolId: 'openwop:client.project.test-read' })).toThrow(/not a propose tool/);
    expect(() => registerGrantViewSectionAction({ ...base, sectionId: 'test-adopter.nope' })).toThrow(/register the section first/);
    expect(() => registerGrantViewSectionAction({ ...base, inputSchema: { type: 'object', properties: { project_id: { type: 'string' } } } })).toThrow(/scope keys/);
    expect(() => registerGrantViewSectionAction({ ...base, actionId: 'pick' })).toThrow(/already registered/);
  });
});

describe('ADR 1099 D10 — registration', () => {
  const read = async (): Promise<unknown> => ({});
  it('refuses an id without the feature prefix, a duplicate, and a bad order', () => {
    expect(() => registerGrantViewSection({ kind: 'project', id: 'due', featureId: 'acme', order: 1, read })).toThrow(/acme\.<name>/);
    expect(() => registerGrantViewSection({ kind: 'project', id: 'other.due', featureId: 'acme', order: 1, read })).toThrow(/acme\.<name>/);
    expect(() => registerGrantViewSection({ kind: 'project', id: 'test-adopter.due', featureId: 'test-adopter', order: 1, read })).toThrow(/already registered/);
    expect(() => registerGrantViewSection({ kind: 'project', id: 'acme.x', featureId: 'acme', order: Number.NaN, read })).toThrow(/finite order/);
  });
});
