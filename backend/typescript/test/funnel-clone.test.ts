/**
 * Campaign Studio FUN-10 — cloning a funnel makes a DRAFT copy in the same workspace:
 *  - the copy carries the steps in order, their names, pages and routing, and the
 *    complete-state CTA; every step has a NEW id and each rule points at the copy's
 *    own steps, never back at the original's;
 *  - the original is not changed, and a live original stays live;
 *  - the copy's address is the original's with `-copy`, then `-copy-2`; a name can be
 *    given, otherwise it is the original's with "(copy)";
 *  - a Viewer cannot clone; an unknown funnel is a 404; another tenant's user gets a
 *    404 and no copy is made anywhere.
 *
 * Sabotage witness (src/features/funnels/funnelsService.ts `cloneFunnel`): keeping the
 * original's step ids reds the first case ("every step has a new id").
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE: string; let server: http.Server; let n = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'funnels']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T; text: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    // The wire is untyped: each caller names the body shape it then asserts exactly.
    let out: unknown; try { out = JSON.parse(text); } catch { out = undefined; }
    return { status: res.status, body: out as T, text };
  };
  return {
    get: <T = unknown>(p: string) => call<T>('GET', p),
    post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T = unknown>(p: string, b?: unknown) => call<T>('PATCH', p, b),
  };
}
const funnelsAt = (orgId: string, suffix = ''): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/funnels${suffix}`;

interface Rule { when?: { outcome?: string; utm?: { key: string; value: string } }; goto: string }
interface Step { stepId: string; kind: string; pageId: string; name?: string; routing?: Rule[]; experiment?: unknown }
interface FunnelRow { funnelId: string; name: string; slug: string; status: string; steps: Step[]; createdBy: string; updatedAt: string; publishedAt?: string; completionCta?: { label: string; url: string }; primaryHostname?: string }
interface FunnelBody { funnel: FunnelRow }
interface ListBody { funnels: FunnelRow[] }

async function owner() {
  const user = client();
  const login = await user.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `fcl-${Date.now()}-${n++}@acme.test` });
  expect(login.status).toBe(201);
  const org = await user.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Clone Co' });
  expect(org.status).toBe(201);
  const orgId = org.body.orgId;
  const pages: string[] = [];
  for (const title of ['Landing', 'Offer', 'Thanks']) {
    const page = await user.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title });
    expect(page.status).toBe(201);
    expect((await user.post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${page.body.pageId}/publish`)).status).toBe(200);
    pages.push(page.body.pageId);
  }
  const created = await user.post<FunnelBody>(funnelsAt(orgId), {
    name: 'Spring launch', slug: 'spring',
    steps: [
      { stepId: 'st-land', kind: 'landing', pageId: pages[0], name: 'Welcome', routing: [{ when: { utm: { key: 'utm_source', value: 'partner' } }, goto: 'st-thanks' }] },
      { stepId: 'st-offer', kind: 'sales', pageId: pages[1], routing: [{ when: { outcome: 'declined' }, goto: 'st-land' }, { when: { outcome: 'accepted' }, goto: 'st-thanks' }] },
      { stepId: 'st-thanks', kind: 'thankyou', pageId: pages[2], name: 'Thanks' },
    ],
  });
  expect(created.status).toBe(201);
  const cta = await user.patch<FunnelBody>(funnelsAt(orgId, `/${created.body.funnel.funnelId}`), { completionCta: { label: 'Book a call', url: 'https://cal.example/acme' } });
  expect(cta.status).toBe(200);
  return { user, userId: login.body.user.userId, orgId, funnelId: created.body.funnel.funnelId, pages };
}
const read = async (user: ReturnType<typeof client>, orgId: string, funnelId: string): Promise<FunnelRow> => (await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`))).body.funnel;

describe('cloning a funnel', () => {
  it('makes a draft copy with the same steps, names, pages, routing and CTA; every step has a new id', async () => {
    const { user, userId, orgId, funnelId, pages } = await owner();
    const original = await read(user, orgId, funnelId);

    const cloned = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`));
    expect(cloned.status).toBe(201);
    const copy = cloned.body.funnel;
    expect(copy).toMatchObject({ name: 'Spring launch (copy)', slug: 'spring-copy', status: 'draft', createdBy: userId, completionCta: { label: 'Book a call', url: 'https://cal.example/acme' } });
    expect(copy.funnelId).not.toBe(funnelId);
    expect(copy).not.toHaveProperty('publishedAt');
    expect(copy).not.toHaveProperty('primaryHostname');

    expect(copy.steps.map((s) => [s.kind, s.pageId, s.name])).toEqual([['landing', pages[0], 'Welcome'], ['sales', pages[1], undefined], ['thankyou', pages[2], 'Thanks']]);
    const copyIds = copy.steps.map((s) => s.stepId);
    expect(new Set(copyIds).size).toBe(3);
    for (const id of copyIds) expect(['st-land', 'st-offer', 'st-thanks'], 'every step has a new id').not.toContain(id);
    // Each rule keeps its condition and points at the copy's own step in the same place.
    expect(copy.steps[0]!.routing).toEqual([{ when: { utm: { key: 'utm_source', value: 'partner' } }, goto: copyIds[2] }]);
    expect(copy.steps[1]!.routing).toEqual([{ when: { outcome: 'declined' }, goto: copyIds[0] }, { when: { outcome: 'accepted' }, goto: copyIds[2] }]);

    // It is stored, and the original is exactly as it was.
    expect(await read(user, orgId, copy.funnelId)).toEqual(copy);
    expect(await read(user, orgId, funnelId)).toEqual(original);
  });

  it('a live original stays live and its copy is a draft; a second copy gets the next address; a name can be given', async () => {
    const { user, orgId, funnelId } = await owner();
    expect((await user.post(funnelsAt(orgId, `/${funnelId}/publish`))).status).toBe(200);
    const first = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`));
    const second = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`), { name: '  Autumn relaunch  ' });
    expect([first.status, second.status]).toEqual([201, 201]);
    expect([first.body.funnel.slug, second.body.funnel.slug]).toEqual(['spring-copy', 'spring-copy-2']);
    expect([first.body.funnel.status, second.body.funnel.status]).toEqual(['draft', 'draft']);
    expect(second.body.funnel.name).toBe('Autumn relaunch');
    expect((await read(user, orgId, funnelId)).status).toBe('published');
    const list = await user.get<ListBody>(funnelsAt(orgId));
    expect(list.body.funnels.map((f) => f.slug).sort()).toEqual(['spring', 'spring-copy', 'spring-copy-2']);
  });

  it('a long name and a long address still fit their limits', async () => {
    const { user, orgId, pages } = await owner();
    // Words, not one repeated letter: a long unbroken run is redacted as secret-shaped.
    const NAME = `${'word '.repeat(40).slice(0, 199)}x`;
    expect(NAME).toHaveLength(200);
    const long = await user.post<FunnelBody>(funnelsAt(orgId), { name: NAME, slug: 's'.repeat(80), steps: [{ kind: 'landing', pageId: pages[0] }] });
    expect(long.body.funnel.name).toBe(NAME);
    expect(long.status).toBe(201);
    const cloned = await user.post<FunnelBody>(funnelsAt(orgId, `/${long.body.funnel.funnelId}/clone`));
    expect(cloned.status).toBe(201);
    expect(cloned.body.funnel.name).toBe(`${NAME.slice(0, 193)} (copy)`);
    expect(cloned.body.funnel.name).toHaveLength(200);
    expect(cloned.body.funnel.slug).toBe(`${'s'.repeat(75)}-copy`);
  });

  it('an unknown funnel is a 404; a signed-out caller is refused; another tenant gets a 404 and nothing is copied', async () => {
    const { user, orgId, funnelId } = await owner();
    expect((await user.post(funnelsAt(orgId, '/no-such-funnel/clone'))).status).toBe(404);
    expect((await client().post(funnelsAt(orgId, `/${funnelId}/clone`))).status).toBe(401);

    const other = await owner();
    const viaOwnOrg = await other.user.post(funnelsAt(other.orgId, `/${funnelId}/clone`));
    const viaTheirOrg = await other.user.post(funnelsAt(orgId, `/${funnelId}/clone`));
    expect(viaOwnOrg.status).toBe(404);
    expect([403, 404]).toContain(viaTheirOrg.status);
    for (const r of [viaOwnOrg, viaTheirOrg]) expect(r.text).not.toContain('Book a call');
    expect((await user.get<ListBody>(funnelsAt(orgId))).body.funnels.map((f) => f.slug)).toEqual(['spring']);
    expect((await other.user.get<ListBody>(funnelsAt(other.orgId))).body.funnels.map((f) => f.slug)).toEqual(['spring']);
  });
});
