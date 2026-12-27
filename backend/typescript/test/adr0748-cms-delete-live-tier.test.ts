/**
 * ADR 0748 correction (2026-09-27): deleting a LIVE page through the vendor CMS
 * editor route needs the admin tier (`host:members:manage`), the same as the
 * protocol `deleteContentPage` and as the editor's own unpublish. It used to need
 * `workspace:write` for a page in ANY status, so an editor could delete what they
 * could not unpublish. Drafts stay `workspace:write`. The approval gate does not
 * apply, because removal is the fail-safe direction.
 *
 * Route-level (cookie sessions through `createApp`), because authority is only
 * observable at the HTTP boundary.
 *
 * Sabotage (w16 probes): dropping the `status !== 'draft'` admin re-check in the
 * delete route's `authorize` reds case 2; making it unconditional reds case 1;
 * skipping `pages.delete` reds cases 1 and 3 (both read the page back); adding an
 * approval-gate refusal to the delete reds case 3.
 *
 * ADR 0942 D13 (Campaign Studio GOV-01): a custom role carrying `host:content:publish`
 * publishes and takes down a page and still cannot add a member; an editor is told
 * the right it lacks. Red when the publish routes ask for `host:members:manage`
 * again, or when publishing stops needing the right.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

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
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body {
  user?: { userId: string };
  orgId?: string;
  pageId?: string;
  error?: string;
  details?: { requiredScope?: string };
}
interface Res { status: number; body: Body | undefined }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out = res.status === 204 ? undefined : (await res.json().catch(() => undefined)) as Body | undefined; // wire JSON
    return { status: res.status, body: out };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown) => call('POST', p, b),
    del: (p: string) => call('DELETE', p),
  };
}
type Client = ReturnType<typeof client>;

let n = 0;
async function signup(c: Client, tenantId: string): Promise<{ userId: string }> {
  const r = await c.post('/host/openwop-app/test/login', { email: `del-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body!.user!;
}
const u = (orgId: string, s = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${s}`;

async function ownerWithEditor(): Promise<{ owner: Client; editor: Client; orgId: string }> {
  const tenantId = `org:del-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, tenantId);
  const editor = client();
  const editorUser = await signup(editor, tenantId);
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body!.orgId!;
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'E', subject: editorUser.userId, roles: ['editor'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, editor, orgId };
}

async function page(c: Client, orgId: string, title: string, publish: boolean): Promise<string> {
  const r = await c.post(u(orgId, '/pages'), { title, sections: [{ type: 'hero', data: { heading: title } }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const pageId = r.body!.pageId!;
  if (publish) expect((await c.post(u(orgId, `/pages/${encodeURIComponent(pageId)}/publish`))).status).toBe(200);
  return pageId;
}

describe('ADR 0942 D13 — publishing is its own right (GOV-01)', () => {
  it('a custom Publisher publishes and takes a page down, and still cannot add a member; an editor is refused', async () => {
    const tenantId = `org:pub-${Date.now()}-${n++}`;
    const owner = client();
    await signup(owner, tenantId);
    const publisher = client();
    const pubUser = await signup(publisher, tenantId);
    const editor = client();
    const edUser = await signup(editor, tenantId);
    const org = await owner.post('/host/openwop-app/orgs', { name: 'Publisher Co' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const orgId = org.body!.orgId!;
    const role = await owner.post(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}/roles`, { name: 'Publisher', scopes: ['workspace:read', 'workspace:write', 'host:content:publish'] });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    const roleId = (role.body as { roleId?: string })!.roleId!;
    const member = (subject: string, roles: string[]) => owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: subject.slice(0, 8), subject, roles });
    expect((await member(pubUser.userId, [roleId])).status).toBe(201);
    expect((await member(edUser.userId, ['editor'])).status).toBe(201);

    // The publisher publishes and takes it down.
    const id = await page(publisher, orgId, 'Pub one', true);
    expect((await publisher.post(u(orgId, `/pages/${encodeURIComponent(id)}/unpublish`))).status).toBe(200);
    // …and cannot add a member.
    const add = await publisher.post(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'Nope', roles: ['viewer'] });
    expect(add.status, JSON.stringify(add.body)).toBe(403);
    expect(add.body?.details?.requiredScope).toBe('host:members:manage');

    // An editor cannot publish, and is told which right is missing.
    const draft = await page(editor, orgId, 'Ed one', false);
    const ed = await editor.post(u(orgId, `/pages/${encodeURIComponent(draft)}/publish`));
    expect(ed.status, JSON.stringify(ed.body)).toBe(403);
    expect(ed.body?.details?.requiredScope).toBe('host:content:publish');
    // The owner (admin tier) publishes it.
    expect((await owner.post(u(orgId, `/pages/${encodeURIComponent(draft)}/publish`))).status).toBe(200);
  });
});

describe('CMS editor delete — live pages are admin tier (ADR 0748 correction)', () => {
  it('an editor deletes a DRAFT (workspace:write, unchanged)', async () => {
    const { owner, editor, orgId } = await ownerWithEditor();
    const id = await page(owner, orgId, 'Draft one', false);
    expect((await editor.del(u(orgId, `/pages/${encodeURIComponent(id)}`))).status).toBe(204);
    expect((await owner.get(u(orgId, `/pages/${encodeURIComponent(id)}`))).status).toBe(404);
  });

  it('an editor is refused a PUBLISHED page (403 host:content:publish, ADR 0942 D13) and the page survives', async () => {
    const { owner, editor, orgId } = await ownerWithEditor();
    const id = await page(owner, orgId, 'Live one', true);
    const r = await editor.del(u(orgId, `/pages/${encodeURIComponent(id)}`));
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body?.details?.requiredScope).toBe('host:content:publish');
    expect((await owner.get(u(orgId, `/pages/${encodeURIComponent(id)}`))).status).toBe(200);
  });

  it('the owner (admin tier) deletes a published page, also with the approval gate ON', async () => {
    const { owner, orgId } = await ownerWithEditor();
    const id = await page(owner, orgId, 'Live two', true);
    const d = getToggleDefault('cms-approval-gate');
    await saveConfig({ ...d!, status: 'on' }, 'test');
    try {
      expect((await owner.del(u(orgId, `/pages/${encodeURIComponent(id)}`))).status).toBe(204);
    } finally {
      await saveConfig({ ...d!, status: 'off' }, 'test');
    }
    expect((await owner.get(u(orgId, `/pages/${encodeURIComponent(id)}`))).status).toBe(404);
  });
});
