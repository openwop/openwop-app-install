/**
 * ADR 1236 PR 2 — host-event binding writes require `workspace:write`.
 *
 * A binding starts a workflow on every matching event, so it is a workflow
 * write. The three write verbs (`POST`, `PATCH /:id`, `DELETE /:id` under
 * `/host/openwop-app/host-events/bindings`) checked only `tenantOf`, so a
 * viewer in a shared workspace could bind, disable or delete the workspace's
 * automations. They now call the ADR 0770 D1 gate (`requireWorkflowWrite`).
 *
 * Route-level (createApp + real member principals), because the decision is
 * only observable at the HTTP boundary.
 *
 * Sabotage witness: delete the `await requireWorkflowWrite(req);` line from
 * any one of the three verbs in `src/routes/hostEvents.ts` → case 1 red (that
 * verb answers 201/200/204 or 404 to the viewer instead of 403).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { createMember, createOrg } from '../src/host/accessControlService.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';

const TENANT = 'tenant-1236-bindings';
const TENANT_ENV_KEY = 'tenv1236-tenant-operator-key';
const EDITOR_SUBJECT = 'user:editor-1236';
const VIEWER_SUBJECT = 'user:viewer-1236';
const WORKFLOW_ID = 'wf.adr1236.binding-target';
const EVENT_TYPE = 'host.adr1236.thing-happened';
let EDITOR = '';
let VIEWER = '';
const saved: Record<string, string | undefined> = {};
let BASE = '';
let server: http.Server;

interface Body {
  error?: string;
  details?: { requiredScope?: string };
  bindingId?: string;
  enabled?: boolean;
  bindings?: Array<{ bindingId: string; enabled: boolean }>;
}

async function call(method: string, path: string, opts: { key?: string; body?: unknown } = {}): Promise<{ status: number; json: Body }> {
  const headers: Record<string, string> = { authorization: `Bearer ${opts.key ?? TENANT_ENV_KEY}` };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
  const text = await res.text();
  let json: Body = {};
  try { json = JSON.parse(text) as Body; } catch { /* non-JSON body (204) */ }
  return { status: res.status, json };
}
const host = (p: string) => `/host/openwop-app${p}`;
const BINDINGS = host('/host-events/bindings');

beforeAll(async () => {
  for (const k of ['OPENWOP_API_KEYS', 'OPENWOP_AUTH_ENFORCE_BEARER', 'OPENWOP_DEPLOY_POSTURE']) saved[k] = process.env[k];
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_API_KEYS = `${TENANT_ENV_KEY}:${TENANT}`;
  process.env.OPENWOP_AUTH_ENFORCE_BEARER = 'true';
  process.env.OPENWOP_DEPLOY_POSTURE = 'bearer-shared';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await createOrg({ tenantId: TENANT, orgId: TENANT, name: 'Root', createdBy: 'test' });
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: EDITOR_SUBJECT, displayName: 'Editor', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: VIEWER_SUBJECT, displayName: 'Viewer', roles: ['viewer'] });
  EDITOR = (await issueApiKey({ scopes: ['*'], tenantId: TENANT, name: 'editor', createdBy: EDITOR_SUBJECT })).token;
  VIEWER = (await issueApiKey({ scopes: ['*'], tenantId: TENANT, name: 'viewer', createdBy: VIEWER_SUBJECT })).token;
  const wf = await call('POST', host('/workflows'), {
    key: EDITOR,
    body: {
      workflowId: WORKFLOW_ID,
      metadata: { name: 'Binding target' },
      nodes: [{ nodeId: 'a', typeId: 'core.noop', position: { x: 40, y: 80 } }],
      edges: [],
    },
  });
  expect(wf.status).toBe(201);
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise<void>((res) => server.close(() => res()));
});

describe('ADR 1236 PR 2 — host-event binding writes require workspace:write', () => {
  it('a viewer is refused create, toggle and delete with forbidden_scope, before any id lookup, and can still list', async () => {
    const made = await call('POST', BINDINGS, { key: EDITOR, body: { eventType: EVENT_TYPE, workflowId: WORKFLOW_ID } });
    expect(made.status).toBe(201);
    const id = made.json.bindingId;
    expect(typeof id).toBe('string');

    const refused = [
      await call('POST', BINDINGS, { key: VIEWER, body: { eventType: EVENT_TYPE, workflowId: WORKFLOW_ID } }),
      await call('PATCH', `${BINDINGS}/${id}`, { key: VIEWER, body: { enabled: false } }),
      await call('DELETE', `${BINDINGS}/${id}`, { key: VIEWER }),
      // an id that does not exist is refused the same way: no existence oracle
      await call('DELETE', `${BINDINGS}/binding-never-existed`, { key: VIEWER }),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(r.json.error).toBe('forbidden_scope');
      expect(r.json.details?.requiredScope).toBe('workspace:write');
    }

    const listed = await call('GET', BINDINGS, { key: VIEWER });
    expect(listed.status).toBe(200);
    // the refused verbs changed nothing: one binding, still enabled
    expect(listed.json.bindings).toEqual([expect.objectContaining({ bindingId: id, enabled: true })]);
  });

  it('an editor and a tenant-pinned operator key may toggle and delete', async () => {
    const made = await call('POST', BINDINGS, { key: TENANT_ENV_KEY, body: { eventType: `${EVENT_TYPE}-2`, workflowId: WORKFLOW_ID } });
    expect(made.status).toBe(201);
    const id = made.json.bindingId;
    const off = await call('PATCH', `${BINDINGS}/${id}`, { key: EDITOR, body: { enabled: false } });
    expect(off.status).toBe(200);
    expect(off.json.enabled).toBe(false);
    expect((await call('DELETE', `${BINDINGS}/${id}`, { key: EDITOR })).status).toBe(204);
  });
});
