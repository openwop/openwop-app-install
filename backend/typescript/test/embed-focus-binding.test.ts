/**
 * ADR 0777 — embed focus: bind an embedded chat to the entity beside it.
 *
 * The binding is a tool DEFAULT, never a grant:
 *  - the server stores it only after verifying the caller may READ the entity
 *    (a refusal stores nothing — a forged request binds nothing);
 *  - an ephemeral embed session (no meta yet) gets a meta OWNED BY THE CALLER;
 *  - `cad.get-design` without `canvasId` reads the bound canvas, still through
 *    THE canvas predicate (a focus the caller can no longer read → not_found);
 *  - CANVAS only: a builder workflow's binding is ADR 0773's pairing context.
 *
 * Tracker TST-CXE-2. Red when: the canvas read predicate is skipped
 * (canvasSurface.ts `getCanvasForCaller`); a created meta loses its owner
 * (conversationStore.ts); the route stops checking the existing meta's
 * visibility or the `kind` (chatSessions.ts); or the tool stops defaulting to
 * the bound canvas (conversationFocus.ts). ADR 1040 D4: the helper now also
 * re-authorizes per call, so a focus the caller cannot read resolves to nothing,
 * and a model-supplied id is checked (case below; CAD re-checks it too).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createCanvasForTenant } from '../src/host/canvasSurface.js';
import { createMember } from '../src/host/accessControlService.js';
import { getConversationMeta } from '../src/host/conversationStore.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { NOT_OWNER_HINT, withTurnStarter } from '../src/host/runOwnerActor.js';
import { CAD_GET_DESIGN_TOOL_ID, CAD_RENDER_TOOL_ID } from '../src/features/cad/agentTools.js';

let server: http.Server;
let BASE = '';
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['projects', 'cad', 'workflow-author']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 60_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The fields these cases read from the routes' JSON bodies. */
interface Body { user?: { userId: string }; orgId?: string; id?: string; focus?: unknown; error?: string; message?: string }
interface Res { status: number; body: Body }
interface Client { userId: string; put: (p: string, b?: unknown) => Promise<Res>; post: (p: string, b?: unknown) => Promise<Res>; patch: (p: string, b?: unknown) => Promise<Res> }
async function loginTo(tenantId: string, who: string): Promise<Client> {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    return { status: res.status, body: res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Body) };
  };
  const r = await call('POST', '/host/openwop-app/test/login', { email: `${who}-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { userId: r.body.user?.userId ?? '', put: (p, b) => call('PUT', p, b), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b) };
}

/** A private project with a CAD canvas; A is the owner, B an org viewer outside it. */
async function fixture() {
  const tenantId = `org:efb-${Date.now()}-${n++}`;
  const a = await loginTo(tenantId, 'owner');
  const orgId = (await a.post('/host/openwop-app/orgs', { name: 'Acme' })).body.orgId ?? '';
  const projectId = (await a.post('/host/openwop-app/projects', { orgId, name: 'Secret' })).body.id ?? '';
  await a.patch(`/host/openwop-app/projects/${projectId}/visibility`, { visibility: 'private' });
  const b = await loginTo(tenantId, 'viewer');
  await createMember({ tenantId, orgId, subject: b.userId, displayName: 'B', roles: ['viewer'] });
  const canvasId = (await createCanvasForTenant(tenantId, { canvasTypeId: 'canvas.cad', name: 'Bracket', ownerSubject: { kind: 'project', id: projectId }, initialState: { name: 'Bracket', solids: [] } })).canvasId;
  return { tenantId, orgId, a, b, canvasId };
}

const FOCUS = (sid: string) => `/host/openwop-app/chat/sessions/${sid}/focus`;

describe('focus route', () => {
  it('binds for a caller who may read the canvas, creating a caller-owned meta for an ephemeral session', async () => {
    const f = await fixture();
    const r = await f.a.put(FOCUS('embed-a-1'), { kind: 'canvas', id: f.canvasId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const meta = await getConversationMeta(f.tenantId, 'embed-a-1');
    expect(meta).toMatchObject({ focus: { kind: 'canvas', id: f.canvasId }, ownerUserId: f.a.userId });
  });

  it('refuses a caller who may NOT read the canvas — uniform 404, and NOTHING is stored', async () => {
    const f = await fixture();
    const r = await f.b.put(FOCUS('embed-b-1'), { kind: 'canvas', id: f.canvasId });
    expect(r.status).toBe(404);
    // The envelope redacts the high-entropy id (errorEnvelope sanitizer).
    expect(r.body).toMatchObject({ error: 'not_found', message: 'canvas "<redacted:high-entropy>" not found.' });
    expect(await getConversationMeta(f.tenantId, 'embed-b-1')).toBeNull();
  });

  it('refuses to re-focus another user\'s conversation', async () => {
    const f = await fixture();
    await f.a.put(FOCUS('embed-a-2'), { kind: 'canvas', id: f.canvasId });
    const open = (await createCanvasForTenant(f.tenantId, { canvasTypeId: 'canvas.cad', name: 'Open', initialState: { solids: [] } })).canvasId;
    const refused = await f.b.put(FOCUS('embed-a-2'), { kind: 'canvas', id: open });
    expect(refused.status).toBe(404);
    expect(refused.body.error).toBe('not_found');
    expect((await getConversationMeta(f.tenantId, 'embed-a-2'))?.focus?.id).toBe(f.canvasId);
  });

  it('rejects an unregistered kind (a workflow binding is ADR 0773 pairing, not this)', async () => {
    const f = await fixture();
    const r = await f.a.put(FOCUS('embed-a-3'), { kind: 'workflow', id: 'x' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: 'validation_error', message: 'focus MUST be { kind, id } with a registered kind.' });
    expect(await getConversationMeta(f.tenantId, 'embed-a-3')).toBeNull();
  });
});

describe('tools default to the focus, never widen with it', () => {
  it('cad.get-design with no canvasId reads the bound canvas', async () => {
    const f = await fixture();
    await f.a.put(FOCUS('embed-a-4'), { kind: 'canvas', id: f.canvasId });
    const out = await createAgentToolProvider({ tenantId: f.tenantId, actingUserId: f.a.userId, conversationId: 'embed-a-4' })
      .executeTool({ name: CAD_GET_DESIGN_TOOL_ID, input: { orgId: f.orgId } });
    expect(out.isError, out.content).toBeFalsy();
    expect(JSON.parse(out.content)).toMatchObject({ canvasId: f.canvasId });
  });

  it('a colleague\'s message does not read the owner\'s private model beside the chat, by focus or by id, and the agent is told why', async () => {
    const f = await fixture();
    const own = (await createCanvasForTenant(f.tenantId, { canvasTypeId: 'canvas.cad', name: 'Own', ownerSubject: { kind: 'user', id: f.a.userId }, initialState: { name: 'Own', solids: [] } })).canvasId;
    expect((await f.a.put(FOCUS('embed-a-own'), { kind: 'canvas', id: own })).status).toBe(200);
    const read = (startedByOther: boolean, input: Record<string, unknown> = {}) => withTurnStarter(startedByOther, () =>
      createAgentToolProvider({ tenantId: f.tenantId, actingUserId: f.a.userId, conversationId: 'embed-a-own' })
        .executeTool({ name: CAD_GET_DESIGN_TOOL_ID, input: { orgId: f.orgId, ...input } }));
    expect(JSON.parse((await read(false)).content)).toMatchObject({ canvasId: own });
    for (const input of [{}, { canvasId: own }]) {
      const out = await read(true, input);
      expect(out.isError).toBe(true);
      const body = JSON.parse(out.content) as { error?: string; message?: string };
      expect(body.error).toBe('not_found');
      expect(body.message).toContain(NOT_OWNER_HINT);
      expect(out.notOwner).toBe(true);
    }
    // Said the same about a missing model, but only the owner check's own refusal is
    // flagged: that is what hands a one-call approval back, on a read and on a write.
    const write = (canvasId: string) => withTurnStarter(true, () =>
      createAgentToolProvider({ tenantId: f.tenantId, actingUserId: f.a.userId, conversationId: 'embed-a-own' })
        .executeTool({ name: CAD_RENDER_TOOL_ID, input: { orgId: f.orgId, canvasId, baseVersion: 1, model: { name: 'New', units: 'mm', solids: [{ kind: 'box', x: 0, y: 0, z: 0, width: 10, height: 10, depth: 10 }] } } }));
    for (const [out, flag] of [[await read(true, { canvasId: 'canvas-missing' }), undefined], [await write('canvas-missing'), undefined], [await write(own), true]] as const) {
      expect(out.content).toContain(NOT_OWNER_HINT);
      expect(out.notOwner).toBe(flag);
    }
    // Control: the owner's own message about a missing model gets the plain not-found.
    const missing = JSON.parse((await read(false, { canvasId: 'canvas-missing' })).content) as { error?: string; message?: string };
    expect(missing.error).toBe('not_found');
    expect(missing.message).not.toContain(NOT_OWNER_HINT);
  });

  it('a focus the caller cannot read resolves to nothing (the per-call check, ADR 1040 D4)', async () => {
    const f = await fixture();
    await f.a.put(FOCUS('embed-a-5'), { kind: 'canvas', id: f.canvasId });
    // B acting on A's conversation id (a stale/forged scope): the focus does not
    // resolve for B at all, so the tool has no model to read — and says so
    // without naming A's canvas.
    const out = await createAgentToolProvider({ tenantId: f.tenantId, actingUserId: f.b.userId, conversationId: 'embed-a-5' })
      .executeTool({ name: CAD_GET_DESIGN_TOOL_ID, input: { orgId: f.orgId } });
    const body = JSON.parse(out.content) as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'validation_error' });
    expect(out.content).not.toContain(f.canvasId);
  });

  // ADR 1040 D4 (review B2) — `resolveFocusedId` returns a model-supplied id
  // unchecked. Not a live bypass today: every tool that takes a canvas id
  // re-applies THE canvas predicate to whatever id it resolved.
  it('a model-supplied canvasId the caller cannot read is not_found on read AND on write, focus or not', async () => {
    const f = await fixture();
    for (const conversationId of [undefined, 'embed-b-6']) {
      const tools = createAgentToolProvider({ tenantId: f.tenantId, actingUserId: f.b.userId, ...(conversationId ? { conversationId } : {}) });
      const read = await tools.executeTool({ name: CAD_GET_DESIGN_TOOL_ID, input: { orgId: f.orgId, canvasId: f.canvasId } });
      expect(JSON.parse(read.content), read.content).toMatchObject({ error: 'not_found' });
      const write = await tools.executeTool({ name: CAD_RENDER_TOOL_ID, input: { orgId: f.orgId, canvasId: f.canvasId, baseVersion: 1, model: { name: 'Hijack', solids: [] } } });
      expect(JSON.parse(write.content), write.content).toMatchObject({ error: expect.stringMatching(/^(not_found|forbidden_scope)$/) });
    }
  });
});

