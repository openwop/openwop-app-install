/**
 * ADR 1250 — folder and grouped tags over HTTP: who may set them, what a filtered list,
 * search and answer return, and that another organization learns neither the names nor
 * whether a document exists.
 *
 * Red when: either write route drops to `workspace:read` or skips the org scope; the search
 * or answer route stops reading `folder` / `tags`; an unknown tag is treated as no filter; or
 * a create forwards the labels without the parser.
 * Cross-TENANT refusal of the two write routes is in `adr1185-iso10-cross-tenant-routes`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE = '';
let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_RATELIMIT_DISABLED = 'true'; // this file makes more writes than one address may in a minute
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const users = getToggleDefault('users');
  if (users) await saveConfig({ ...users, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T; text: string }
type Call = <T = unknown>(method: string, path: string, body?: unknown) => Promise<Res<T>>;
type Doc = { documentId: string; title: string; folder?: string; tags?: Record<string, string[]> };
type Hits = { results: Array<{ title: string }> };

function client(): Call {
  let cookie = '';
  return async <T,>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    const text = await res.text();
    const parsed: T = text ? JSON.parse(text) : undefined; // the wire boundary
    return { status: res.status, body: parsed, text };
  };
}

let n = 0;
async function signedIn(tenantId: string): Promise<{ call: Call; userId: string }> {
  const call = client();
  const r = await call<{ user: { userId: string } }>('POST', '/host/openwop-app/test/login', { email: `kbl-${n++}@acme.test`, tenantId });
  expect(r.status, r.text).toBe(201);
  return { call, userId: r.body.user.userId };
}
const enc = encodeURIComponent;
const docsUrl = (orgId: string, col: string, rest = ''): string => `/host/openwop-app/kb/orgs/${enc(orgId)}/collections/${enc(col)}${rest}`;

/**
 * Two organizations of ONE tenant. `owner` creates both, because only an owner may
 * create a second organization (ADR 0815 D1a). `outsider` is an editor of South and
 * holds NO membership in North, which is the fence these tests probe.
 */
async function twoOrgs(): Promise<{ owner: Call; viewer: Call; outsider: Call; orgId: string; otherOrg: string; col: string; otherCol: string; guide: Doc }> {
  const tenantId = `org:kbl-${n++}`;
  const owner = await signedIn(tenantId); const viewer = await signedIn(tenantId); const outsider = await signedIn(tenantId);
  const org = await owner.call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'North' });
  const other = await owner.call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'South' });
  expect([org.status, other.status]).toEqual([201, 201]);
  const south = await owner.call('POST', `/host/openwop-app/test/orgs/${enc(other.body.orgId)}/members`, { displayName: 'O', subject: outsider.userId, roles: ['editor'] });
  expect(south.status, south.text).toBe(201);
  const member = await owner.call('POST', `/host/openwop-app/test/orgs/${enc(org.body.orgId)}/members`, { displayName: 'V', subject: viewer.userId, roles: ['viewer'] });
  expect(member.status, member.text).toBe(201);
  const col = (await owner.call<{ collectionId: string }>('POST', `/host/openwop-app/kb/orgs/${enc(org.body.orgId)}/collections`, { name: 'Library' })).body.collectionId;
  const otherLib = await outsider.call<{ collectionId: string }>('POST', `/host/openwop-app/kb/orgs/${enc(other.body.orgId)}/collections`, { name: 'Library' });
  expect(otherLib.status, otherLib.text).toBe(201);
  const otherCol = otherLib.body.collectionId;
  const guide = await owner.call<Doc>('POST', docsUrl(org.body.orgId, col, '/documents'), { title: 'Guide', text: 'Forklift guide for grocery sites.', folder: ' Guides ', tags: { industry: ['Grocery', 'grocery '] } });
  expect(guide.status, guide.text).toBe(201);
  const note = await owner.call('POST', docsUrl(org.body.orgId, col, '/documents'), { title: 'Note', text: 'Forklift guide for fashion sites.' });
  expect(note.status, note.text).toBe(201);
  return { owner: owner.call, viewer: viewer.call, outsider: outsider.call, orgId: org.body.orgId, otherOrg: other.body.orgId, col, otherCol, guide: guide.body };
}

describe('document folder and tags over HTTP', () => {
  it('sets them at create, edits one document, and refuses what is over a limit', async () => {
    const { owner, orgId, col, guide } = await twoOrgs();
    expect(guide).toMatchObject({ folder: 'Guides', tags: { industry: ['grocery'] } });
    const one = docsUrl(orgId, col, `/documents/${enc(guide.documentId)}`);
    const saved = await owner<Doc>('PATCH', one, { tags: { product: ['Shuttle'] } });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body).toMatchObject({ folder: 'Guides', tags: { product: ['shuttle'], industry: ['grocery'] } });
    expect(saved.body).not.toHaveProperty('text');
    expect((await owner('PATCH', one, {})).status).toBe(400);
    expect((await owner('PATCH', one, { tags: { colour: ['red'] } })).status).toBe(400);
    expect((await owner('POST', docsUrl(orgId, col, '/documents'), { title: 'X', text: 'x', tags: 'grocery' })).status).toBe(400);
    expect((await owner('PATCH', docsUrl(orgId, col, '/documents/missing'), { folder: 'x' })).status).toBe(404);
    expect((await owner<Doc>('GET', one)).body.tags).toEqual({ product: ['shuttle'], industry: ['grocery'] });
  });

  it('filters the list, search and the answer, and an unknown tag returns nothing', async () => {
    const { viewer, orgId, col } = await twoOrgs();
    const list = async (query: string): Promise<string[]> => {
      const r = await viewer<{ documents: Doc[] }>('GET', docsUrl(orgId, col, `/documents${query}`));
      expect(r.status, r.text).toBe(200);
      return r.body.documents.map((d) => d.title).sort();
    };
    expect(await list('')).toEqual(['Guide', 'Note']);
    expect(await list('?folder=guides&industry=grocery&industry=fashion')).toEqual(['Guide']);
    expect(await list('?industry=unknown')).toEqual([]);
    expect((await viewer('GET', docsUrl(orgId, col, '/documents?industry='))).status).toBe(400);

    const find = async (filter: Record<string, unknown>): Promise<string[]> => {
      const r = await viewer<Hits>('POST', docsUrl(orgId, col, '/search'), { query: 'forklift guide', ...filter });
      expect(r.status, r.text).toBe(200);
      return r.body.results.map((h) => h.title).sort();
    };
    expect(await find({})).toEqual(['Guide', 'Note']);
    expect(await find({ tags: { industry: ['grocery'] } })).toEqual(['Guide']);
    expect(await find({ folder: 'guides' })).toEqual(['Guide']);
    expect(await find({ tags: { industry: ['unknown'] } })).toEqual([]);
    expect((await viewer('POST', docsUrl(orgId, col, '/search'), { query: 'forklift', tags: { industry: [] } })).status).toBe(400);
    const rag = await viewer<{ citations: Array<{ title: string }> }>('POST', docsUrl(orgId, col, '/rag'), { query: 'forklift guide', folder: 'Guides' });
    expect(rag.body.citations.map((c) => c.title)).toEqual(['Guide']);
  });

  it('KNO-10: sets and clears a review and an expiry date; an expired document leaves search and the answer', async () => {
    const { owner, viewer, orgId, col, guide } = await twoOrgs();
    const one = docsUrl(orgId, col, `/documents/${enc(guide.documentId)}`);
    const gone = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    type Dated = Doc & { reviewBy?: string; expiresAt?: string };
    type Found = Hits & { skippedExpired?: number };
    const find = async (): Promise<Found> => {
      const r = await viewer<Found>('POST', docsUrl(orgId, col, '/search'), { query: 'forklift guide' });
      expect(r.status, r.text).toBe(200);
      return r.body;
    };
    expect((await find()).results.map((h) => h.title).sort(), 'control: both answer before the date').toEqual(['Guide', 'Note']);

    // A bad date is refused and writes nothing, even beside a good label.
    const bad = await owner<{ details?: { field?: string; reason?: string } }>('PATCH', one, { folder: 'Moved', expiresAt: '2027-02-30' });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.details).toMatchObject({ field: 'expiresAt', reason: 'date_invalid' });
    expect((await viewer('PATCH', one, { expiresAt: gone })).status).toBe(403);
    expect((await owner<Dated>('GET', one)).body).toMatchObject({ folder: 'Guides' });
    expect((await owner<Dated>('GET', one)).body).not.toHaveProperty('expiresAt');

    const saved = await owner<Dated>('PATCH', one, { reviewBy: '2031-01-31', expiresAt: gone });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body).toMatchObject({ folder: 'Guides', tags: { industry: ['grocery'] }, reviewBy: '2031-01-31', expiresAt: gone });
    const after = await find();
    expect(after.results.map((h) => h.title)).toEqual(['Note']);
    expect(after.skippedExpired).toBe(1);
    const rag = await viewer<{ citations: Array<{ title: string }> }>('POST', docsUrl(orgId, col, '/rag'), { query: 'forklift guide' });
    expect(rag.body.citations.map((c) => c.title)).toEqual(['Note']);
    // Still listed, with its dates, so someone can see why it is not used.
    const listed = await viewer<{ documents: Dated[] }>('GET', docsUrl(orgId, col, '/documents'));
    expect(listed.body.documents.find((d) => d.title === 'Guide')).toMatchObject({ expiresAt: gone, reviewBy: '2031-01-31' });

    const cleared = await owner<Dated>('PATCH', one, { expiresAt: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body).not.toHaveProperty('expiresAt');
    expect(cleared.body.reviewBy).toBe('2031-01-31');
    const back = await find();
    expect(back.results.map((h) => h.title).sort()).toEqual(['Guide', 'Note']);
    expect(back).not.toHaveProperty('skippedExpired');
  });

  it('a viewer reads the labels but may not change them', async () => {
    const { viewer, owner, orgId, col, guide } = await twoOrgs();
    const one = docsUrl(orgId, col, `/documents/${enc(guide.documentId)}`);
    expect((await viewer<Doc>('GET', one)).body.folder).toBe('Guides');
    expect((await viewer('PATCH', one, { folder: 'Mine' })).status).toBe(403);
    expect((await viewer('POST', docsUrl(orgId, col, '/documents/labels'), { documentIds: [guide.documentId], folder: 'Mine' })).status).toBe(403);
    expect((await owner<Doc>('GET', one)).body.folder).toBe('Guides');
  });

  it('another organization of the same tenant can neither read nor change them, nor learn the names', async () => {
    const { outsider, owner, orgId, otherOrg, col, otherCol, guide } = await twoOrgs();
    const one = docsUrl(orgId, col, `/documents/${enc(guide.documentId)}`);
    for (const [method, path, body] of [
      ['GET', docsUrl(orgId, col, '/documents?folder=guides'), undefined],
      ['POST', docsUrl(orgId, col, '/search'), { query: 'forklift', folder: 'Guides' }],
      ['PATCH', one, { folder: 'Taken' }],
      ['POST', docsUrl(orgId, col, '/documents/labels'), { documentIds: [guide.documentId], folder: 'Taken' }],
      // The outsider's own org in the path, the other org's collection or document below it.
      ['PATCH', docsUrl(otherOrg, col, `/documents/${enc(guide.documentId)}`), { folder: 'Taken' }],
      ['PATCH', docsUrl(otherOrg, otherCol, `/documents/${enc(guide.documentId)}`), { folder: 'Taken' }],
    ] as const) {
      const r = await outsider(method, path, body);
      expect([403, 404], `${method} ${path} answered ${r.status}`).toContain(r.status);
      expect(r.text.toLowerCase()).not.toContain('grocery');
      expect(r.text).not.toContain('Guides');
    }
    const bulk = await outsider('POST', docsUrl(otherOrg, otherCol, '/documents/labels'), { documentIds: [guide.documentId, 'never-existed'], folder: 'Taken' });
    expect(bulk.body, 'a foreign document and a missing one are the same answer').toEqual({ updated: [], failed: [{ documentId: guide.documentId, reason: 'not_found' }, { documentId: 'never-existed', reason: 'not_found' }] });
    expect((await owner<Doc>('GET', one)).body).toMatchObject({ folder: 'Guides', tags: { industry: ['grocery'] } });
  });

  it('changes many at once', async () => {
    const { owner, orgId, col } = await twoOrgs();
    const all = (await owner<{ documents: Doc[] }>('GET', docsUrl(orgId, col, '/documents'))).body.documents;
    const r = await owner<{ updated: Doc[]; failed: unknown[] }>('POST', docsUrl(orgId, col, '/documents/labels'), { documentIds: all.map((d) => d.documentId), addTags: { campaign: ['Spring'] }, removeTags: { industry: ['grocery'] } });
    expect(r.status, r.text).toBe(200);
    expect(r.body.failed).toEqual([]);
    expect(r.body.updated.map((d) => d.tags)).toEqual([{ campaign: ['spring'] }, { campaign: ['spring'] }]);
    expect((await owner('POST', docsUrl(orgId, col, '/documents/labels'), { documentIds: all.map((d) => d.documentId) })).status).toBe(400);
  });
});
