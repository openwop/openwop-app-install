/**
 * Knowledge Base / RAG (ADR 0011) — ROUTE-level harness. Boots the real app and
 * drives the org-scoped, RBAC-gated KB over HTTP: toggle gating, collection +
 * document CRUD, ingest (pasted text + Media-asset token), semantic search with
 * citations, the RAG augment endpoint, and the three-tier RBAC (viewer searches,
 * editor/owner ingests, cross-tenant fail-closed).
 *
 * Ids: ADR 0011 (KB), ADR 0113 (per-collection retrieval config), DEBT-2
 * (tenant-bounded listings). Sabotage witnesses (grade-tests wave 6): reversed dense
 * ranking, an echoed media token, a `workspace:read` ingest or retrieval PATCH, search
 * ignoring the configured mode, a no-op collection delete or one that leaves its
 * document rows, an unbounded listing scan, and an unvalidated mode each turn the
 * matching case red.
 *
 * KNO-06 (ADR 1286): one passage of a document, as the chunker cuts it, with where it
 * sits in the text and the same fingerprint the campaign pack records. A viewer reads
 * it; a stranger, a bad index and one past the end are refused. Sabotages, each red:
 * the passage found from the start each time (a repeated passage placed wrong); the
 * fingerprint over other text; the caller not passed (a stranger reads).
 *
 * KNO-08 (2026-12-18): the rag relevance-floor case. Sabotages, each red: the floor
 * read but not passed to the query; a malformed floor read as no floor; an
 * out-of-range floor accepted.
 *
 * CORRECTED (wave 6): the retrieval case used to send the viewer's write as a POST to
 * a PATCH-only route — a 404 that `.not.toBe(200)` accepted whether or not the write
 * gate existed — and its "search honors it" leg ran over a one-document collection
 * that ranks the same in every mode. The always-on "toggle gating" case (a bare 200
 * every other case implies) and its no-op `enableKb` helper (`kb` has no toggle) are cut.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { passageFingerprint } from '../../../packs/feature.campaign-channels.nodes/platformLimits.mjs';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T = unknown> { status: number; body: T }
interface Client {
  get: <T = unknown>(p: string) => Promise<Res<T>>;
  post: <T = unknown>(p: string, b?: unknown) => Promise<Res<T>>;
  del: (p: string) => Promise<Res>;
  snapshot: () => string;
}
// Wire shapes the cases read (only the fields asserted).
type Col = { collectionId: string; documentCount: number; retrievalConfig?: { mode?: string } };
type Doc = { documentId: string; chunkCount: number; source: unknown };
type SearchRes = { results: Array<{ documentId: string; score: number; title: string }>; rerank?: unknown };
function client(initialCookie = ''): Client {
  let cookie = initialCookie;
  const call = async <T,>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const sc = getSetCookies(res.headers);
    for (const ck of sc as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out: T = await res.text().then((t) => { try { return t ? JSON.parse(t) : undefined; } catch { return undefined; } }); // the wire boundary (no body ⇒ undefined)
    return { status: res.status, body: out };
  };
  return { get: <T,>(p: string) => call<T>('GET', p), post: <T,>(p: string, b?: unknown) => call<T>('POST', p, b), del: (p) => call('DELETE', p), snapshot: () => cookie };
}

let n = 0;
const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
// ADR 0026: real sign-in is Firebase OIDC; tests mint an authenticated user via
// the env-gated auth test seam. Pass a shared `tenantId` to make co-tenant users.
async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: uniqEmail('kb'), ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
async function ownerWithMember(role: string): Promise<{ owner: Client; member: Client; orgId: string; tenantId: string }> {
  // Co-tenant owner + member: mint each into one shared explicit tenantId, each
  // in its own client (org-RBAC requires org.tenantId === caller.user.tenantId).
  const tenantId = `org:test-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, { tenantId });
  const member = client();
  const memberUser = await signup(member, { tenantId });
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.orgId;
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: memberUser.userId, roles: [role] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, member, orgId, tenantId };
}
const u = (orgId: string, suffix = ''): string => `/host/openwop-app/kb/orgs/${encodeURIComponent(orgId)}${suffix}`;

const FELINE = 'Feline companions: cats groom themselves with their tongue and purr when content. A kitten is a young cat that loves to play and pounce.';
const DB = 'Relational databases use B-tree indexes to speed up SQL query execution and JOIN operations across large tables.';

describe('kb — collections + ingest + search', () => {
  it('creates a collection, ingests text, and ranks the relevant doc first', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const col = await owner.post<Col>(u(orgId, '/collections'), { name: 'Handbook' });
    expect(col.status, JSON.stringify(col.body)).toBe(201);
    const cid = col.body.collectionId;

    const dA = await owner.post<Doc>(u(orgId, `/collections/${cid}/documents`), { title: 'Cats', text: FELINE });
    const dB = await owner.post<Doc>(u(orgId, `/collections/${cid}/documents`), { title: 'Databases', text: DB });
    expect(dA.status, JSON.stringify(dA.body)).toBe(201);
    expect(dB.status).toBe(201);
    expect(dA.body.chunkCount).toBeGreaterThan(0);

    // The collection's counts reflect the two docs.
    const got = await owner.get<Col>(u(orgId, `/collections/${cid}`));
    expect(got.body.documentCount).toBe(2);

    const search = await owner.post<SearchRes>(u(orgId, `/collections/${cid}/search`), { query: 'how do cats groom and purr', topK: 3 });
    expect(search.status, JSON.stringify(search.body)).toBe(200);
    expect(search.body.results.length).toBeGreaterThan(0);
    // Lexical-overlap embedder ⇒ the feline doc outranks the database doc.
    expect(search.body.results[0].documentId).toBe(dA.body.documentId);
    expect(search.body.results[0].score).toBeGreaterThan(0);
  });

  it('rag endpoint returns citations + an augmented prompt grounded in the context', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'KB' })).body.collectionId;
    await owner.post(u(orgId, `/collections/${cid}/documents`), { title: 'Cats', text: FELINE });
    const rag = await owner.post<{ citations: Array<{ title: string }>; augmentedPrompt: string }>(u(orgId, `/collections/${cid}/rag`), { query: 'what do kittens do' });
    expect(rag.status, JSON.stringify(rag.body)).toBe(200);
    expect(rag.body.citations.length).toBeGreaterThan(0);
    expect(rag.body.citations[0].title).toBe('Cats');
    expect(rag.body.augmentedPrompt).toContain('kitten');
    expect(rag.body.augmentedPrompt).toContain('Question: what do kittens do');
  });

  // KNO-08 — the optional relevance floor behind the page's coverage check.
  it('rag: a relevance floor decides coverage (none / thin / ok), and a malformed floor is refused', async () => {
    type Rag = { coverage: string; contexts: Array<{ title: string; relevance: number }> };
    const { owner, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'KB' })).body.collectionId;
    await owner.post(u(orgId, `/collections/${cid}/documents`), { title: 'Cats', text: FELINE });
    const ask = (body: Record<string, unknown>) => owner.post<Rag>(u(orgId, `/collections/${cid}/rag`), { query: 'what do kittens do', ...body });
    // No floor: unchanged, every hit counts.
    const open = await ask({});
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const relevances = open.body.contexts.map((c) => c.relevance);
    expect(relevances.length).toBeGreaterThan(0);
    expect(relevances.every((r) => typeof r === 'number' && r >= 0 && r <= 1)).toBe(true);
    expect(open.body.coverage).toBe(relevances.length >= 2 ? 'ok' : 'thin');
    // A floor above every hit: nothing is left, and the coverage says none.
    const best = Math.max(...relevances);
    expect(best).toBeLessThan(1);
    const over = await ask({ minScore: 1 });
    expect(over.body).toMatchObject({ coverage: 'none', contexts: [] });
    // A floor at the best hit keeps exactly the hits at or above it.
    const at = await ask({ minScore: best });
    const kept = relevances.filter((r) => r >= best).length;
    expect(at.body.contexts).toHaveLength(kept);
    expect(at.body.coverage).toBe(kept >= 2 ? 'ok' : 'thin');
    expect(at.body.contexts.every((c) => c.relevance >= best)).toBe(true);
    // Not a number from 0 to 1: refused, never read as "no floor".
    for (const minScore of ['0.25', -0.1, 1.5, null, true]) {
      expect((await ask({ minScore })).status, JSON.stringify(minScore)).toBe(400);
    }
  });

  it('empty collection search returns [] (never an error)', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'Empty' })).body.collectionId;
    const search = await owner.post<SearchRes>(u(orgId, `/collections/${cid}/search`), { query: 'anything' });
    expect(search.status).toBe(200);
    expect(search.body.results).toEqual([]);
  });
});

describe('kb — KNO-06 a passage, where it sits', () => {
  it('serves passage N with its place in the text and the pack\'s fingerprint; refuses a stranger, a bad index and one past the end', async () => {
    const { owner, member, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'Facts' })).body.collectionId;
    // Two IDENTICAL sections (a heading line opens its passage, so the heading repeats
    // too): the second passage must be placed at the second copy, not the first.
    const text = '# Facts\n\nAcme serves 450 warehouses.\n\n# Facts\n\nAcme serves 450 warehouses.';
    const doc = (await owner.post<Doc>(u(orgId, `/collections/${cid}/documents`), { title: 'Company facts', text })).body;
    expect(doc.chunkCount).toBe(2);
    type Passage = { documentId: string; title: string; chunkIndex: number; text: string; headingPath: string[]; fingerprint: string; start?: number; end?: number };
    const path = (i: string): string => u(orgId, `/collections/${cid}/documents/${doc.documentId}/passages/${i}`);
    const first = await member.get<Passage>(path('0'));
    const second = await member.get<Passage>(path('1'));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ documentId: doc.documentId, title: 'Company facts', chunkIndex: 0, headingPath: ['Facts'], fingerprint: passageFingerprint(first.body.text) });
    expect(second.body.text).toBe(first.body.text); // the premise: the same words twice
    expect(text.slice(first.body.start, first.body.end)).toBe(first.body.text);
    expect(text.slice(second.body.start, second.body.end)).toBe(second.body.text);
    expect(second.body.start!).toBeGreaterThan(first.body.start!);
    expect((await member.get(path('2'))).status).toBe(404);
    expect((await member.get(path('-1'))).status).toBe(400);
    expect((await member.get(path('1.5'))).status).toBe(400);
    const stranger = client();
    await signup(stranger);
    expect((await stranger.get(path('0'))).status).toBe(404);
  });
});

describe('kb — Media-token source', () => {
  it('ingests a text/plain Media asset by token, and 415s a binary asset', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'Docs' })).body.collectionId;

    const upload = await owner.post<{ token: string }>('/host/openwop-app/media/upload', {
      contentBase64: Buffer.from(FELINE, 'utf8').toString('base64'),
      contentType: 'text/plain',
      name: 'cats.txt',
    });
    expect(upload.status, JSON.stringify(upload.body)).toBe(201);
    const token = upload.body.token;

    const doc = await owner.post<Doc>(u(orgId, `/collections/${cid}/documents`), { mediaToken: token });
    expect(doc.status, JSON.stringify(doc.body)).toBe(201);
    // The capability token is NOT stored/echoed (it's a credential); provenance
    // is the kind only.
    expect(doc.body.source).toEqual({ kind: 'media' });
    expect(JSON.stringify(doc.body)).not.toContain(token);

    const search = await owner.post<SearchRes>(u(orgId, `/collections/${cid}/search`), { query: 'cats purr' });
    expect(search.body.results[0].documentId).toBe(doc.body.documentId);

    // A binary asset can't be text-extracted → 415.
    const png = await owner.post<{ token: string }>('/host/openwop-app/media/upload', {
      // A real 1×1 PNG: the upload checks the bytes ARE a PNG (ADR 0818 §2).
      contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      contentType: 'image/png',
      name: 'x.png',
    });
    expect(png.status).toBe(201);
    const bad = await owner.post(u(orgId, `/collections/${cid}/documents`), { mediaToken: png.body.token });
    expect(bad.status).toBe(415);
  });
});

describe('kb — RBAC + tenant isolation', () => {
  it('viewer searches but cannot ingest (403); a cross-tenant stranger is fail-closed (404)', async () => {
    const { owner, member, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'KB' })).body.collectionId;
    await owner.post(u(orgId, `/collections/${cid}/documents`), { title: 'Cats', text: FELINE });

    // Viewer (workspace:read) can search…
    const viewerSearch = await member.post<SearchRes>(u(orgId, `/collections/${cid}/search`), { query: 'cats' });
    expect(viewerSearch.status).toBe(200);
    expect(viewerSearch.body.results.length).toBeGreaterThan(0);
    // …but cannot ingest (needs workspace:write).
    expect((await member.post(u(orgId, `/collections/${cid}/documents`), { text: 'x' })).status).toBe(403);
    // …and cannot create a collection.
    expect((await member.post(u(orgId, '/collections'), { name: 'Nope' })).status).toBe(403);
    // …and neither refused write landed.
    expect((await owner.get<Col>(u(orgId, `/collections/${cid}`))).body.documentCount).toBe(1);
    const names = (await owner.get<{ collections: Array<{ name: string }> }>(u(orgId, '/collections'))).body.collections.map((c) => c.name);
    expect(names).not.toContain('Nope');

    // A different tenant's user is not a member of this org → 404 (IDOR guard).
    const stranger = client();
    await signup(stranger);
    expect((await stranger.get(u(orgId, '/collections'))).status).toBe(404);
    expect((await stranger.post(u(orgId, `/collections/${cid}/search`), { query: 'cats' })).status).toBe(404);
  });
});

describe('kb — delete cascades', () => {
  it('deleting a collection removes its documents and search 404s', async () => {
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'Temp' })).body.collectionId;
    const doc = await owner.post<Doc>(u(orgId, `/collections/${cid}/documents`), { title: 'Cats', text: FELINE });
    const docKey = `hostext:kb:document:${tenantId}:${orgId}:${doc.body.documentId}`;
    expect(await __hostExtStorage()!.kvGet(docKey), 'precondition: the durable document row exists').not.toBeNull();
    expect((await owner.del(u(orgId, `/collections/${cid}`))).status).toBe(204);
    expect((await owner.get(u(orgId, `/collections/${cid}`))).status).toBe(404);
    expect((await owner.post(u(orgId, `/collections/${cid}/search`), { query: 'cats' })).status).toBe(404);
    // The HTTP door 404s a document of a deleted collection whether or not the row
    // survived (the collection gate answers first), so the cascade is read from storage.
    expect(await __hostExtStorage()!.kvGet(docKey), 'the collection delete must remove its document rows').toBeNull();
  });
});

describe('kb — ADR 0113 per-collection retrieval config', () => {
  it('PATCH /retrieval sets the mode (write-gated) and search honors it', async () => {
    const { owner, member, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'Retr' })).body.collectionId;
    await owner.post(u(orgId, `/collections/${cid}/documents`), { title: 'Tickets', text: 'Reference ZX-4471 covers the migration runbook in detail.' });

    // A viewer (workspace:read) cannot change retrieval config — through the REAL verb.
    expect((await fetchPatch(member, u(orgId, `/collections/${cid}/retrieval`), { mode: 'hybrid' })).status).toBe(403);
    expect((await owner.get<Col>(u(orgId, `/collections/${cid}`))).body.retrievalConfig?.mode, 'the refused write did not land').toBeUndefined();

    // Owner sets hybrid+rerank; config persists.
    const patched = await fetchPatch<{ collection: Col }>(owner, u(orgId, `/collections/${cid}/retrieval`), { mode: 'hybrid+rerank' });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.collection.retrievalConfig?.mode).toBe('hybrid+rerank');

    // The configured mode is honored by search: only a hybrid+rerank search carries the
    // `rerank` label, so its presence is direct evidence the stored config was used.
    const s = await owner.post<SearchRes>(u(orgId, `/collections/${cid}/search`), { query: 'ZX-4471' });
    expect(s.status).toBe(200);
    expect(s.body.rerank).toEqual({ requested: 'local', applied: 'local' });
    expect(s.body.results[0]?.title).toBe('Tickets');
  });

  it('rejects an invalid mode', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const cid = (await owner.post<Col>(u(orgId, '/collections'), { name: 'Bad' })).body.collectionId;
    const r = await fetchPatch(owner, u(orgId, `/collections/${cid}/retrieval`), { mode: 'nonsense' });
    expect(r.status).toBe(400);
  });
});

// PATCH helper (the test Client only exposes get/post/del).
async function fetchPatch<T = unknown>(c: Client, path: string, body: unknown): Promise<Res<T>> {
  const cookie = c.snapshot();
  const res = await fetch(`${BASE}${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const out: T = await res.text().then((t) => { try { return t ? JSON.parse(t) : undefined; } catch { return undefined; } });
  return { status: res.status, body: out };
}

// ── DEBT-2 — bounded prefix-scan listings (kbService listByPrefix conversion) ──
// KB keys are `${tenantId}:${orgId}:${id}`, so collection/document listings now
// ride an exact storage-level prefix scan of one org's slice instead of a full
// cross-tenant `list()` + in-memory filter. Pin cross-tenant blindness through
// the converted reads: a foreign tenant's collections/documents never appear.
describe('kb — DEBT-2 tenant-bounded listings', () => {
  const tenantOwner = async (): Promise<{ c: Client; orgId: string; tenantId: string }> => {
    const c = client();
    const tenantId = `debt2-kb-${Date.now()}-${n++}`;
    await signup(c, { tenantId });
    const org = await c.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status).toBe(201);
    return { c, orgId: org.body.orgId, tenantId };
  };

  it('collection + document listings are tenant-blind', async () => {
    const a = await tenantOwner();
    const b = await tenantOwner();
    const colA = await a.c.post<Col>(u(a.orgId, '/collections'), { name: 'A-only' });
    expect(colA.status, JSON.stringify(colA.body)).toBe(201);
    await a.c.post(u(a.orgId, `/collections/${colA.body.collectionId}/documents`), { title: 'A doc', text: 'alpha content only for tenant A' });
    const colB = await b.c.post<Col>(u(b.orgId, '/collections'), { name: 'B-only' });
    expect(colB.status).toBe(201);
    // Tenant B lists ONLY its own collection — never tenant A's.
    const listB = await b.c.get<{ collections: Array<{ name: string }> }>(u(b.orgId, '/collections'));
    expect(listB.status).toBe(200);
    const namesB = listB.body.collections.map((c) => c.name);
    expect(namesB).toContain('B-only');
    expect(namesB).not.toContain('A-only');
    // Tenant A's document listing holds exactly its own doc.
    const docsA = await a.c.get<{ documents: Array<{ title: string }> }>(u(a.orgId, `/collections/${colA.body.collectionId}/documents`));
    expect(docsA.status).toBe(200);
    expect(docsA.body.documents.map((d) => d.title)).toEqual(['A doc']);
    // Tenant B cannot enumerate tenant A's collection's documents at all (fail-closed).
    const cross = await b.c.get(u(b.orgId, `/collections/${colA.body.collectionId}/documents`));
    expect(cross.status).toBe(404);
  });
});

// ADR 1283 (KNO-03) — the structure read and the corrections write, over HTTP.
describe('kb — KNO-03 structure and corrections', () => {
  it('a viewer reads the structure but cannot correct; an editor corrects against the revision read; a stranger gets nothing', async () => {
    const viewer = await ownerWithMember('viewer');
    const col = await viewer.owner.post<Col>(u(viewer.orgId, '/collections'), { name: 'Specs' });
    const doc = await viewer.owner.post<Doc>(u(viewer.orgId, `/collections/${col.body.collectionId}/documents`), { title: 'Price sheet', text: '# Prices\nThe starter plan costs $49 per month.' });
    expect(doc.status, JSON.stringify(doc.body)).toBe(201);
    const path = u(viewer.orgId, `/collections/${col.body.collectionId}/documents/${doc.body.documentId}`);
    const read = await viewer.member.get<{ revision: number; headings: Array<{ text: string }>; facts: Array<{ text: string; kinds: string[] }> }>(`${path}/structure`);
    expect(read.status).toBe(200);
    expect([read.body.revision, read.body.headings.map((h) => h.text), read.body.facts.map((f) => [f.text, f.kinds])]).toEqual([1, ['Prices'], [['The starter plan costs $49 per month.', ['money']]]]);
    expect((await viewer.member.post(`${path}/corrections`, { edits: [{ find: '$49', replace: '$59' }], expectedRevision: 1 })).status).toBe(403);

    const editor = await ownerWithMember('editor');
    const ecol = await editor.owner.post<Col>(u(editor.orgId, '/collections'), { name: 'Specs' });
    const edoc = await editor.owner.post<Doc>(u(editor.orgId, `/collections/${ecol.body.collectionId}/documents`), { title: 'Price sheet', text: 'The starter plan costs $49 per month.' });
    const epath = u(editor.orgId, `/collections/${ecol.body.collectionId}/documents/${edoc.body.documentId}`);
    const fixed = await editor.member.post<{ applied: number; document: { revision: number; corrected: { count: number } } }>(`${epath}/corrections`, { edits: [{ find: '$49', replace: '$59' }], expectedRevision: 1 });
    expect([fixed.status, fixed.body.applied, fixed.body.document.revision, fixed.body.document.corrected.count]).toEqual([200, 1, 2, 1]);
    const stale = await editor.member.post<{ details?: { reason?: string; currentRevision?: number } }>(`${epath}/corrections`, { edits: [{ find: '$59', replace: '$69' }], expectedRevision: 1 });
    expect([stale.status, stale.body.details?.reason, stale.body.details?.currentRevision]).toEqual([409, 'revision_conflict', 2]);
    expect((await editor.member.get<{ text: string }>(epath)).body.text).toBe('The starter plan costs $59 per month.');

    const stranger = await ownerWithMember('viewer');
    const s1 = await stranger.owner.get<{ facts?: unknown }>(`${epath}/structure`);
    expect([403, 404]).toContain(s1.status);
    expect(s1.body?.facts).toBeUndefined();
    expect([403, 404]).toContain((await stranger.owner.post(`${epath}/corrections`, { edits: [{ find: '$59', replace: '$1' }], expectedRevision: 2 })).status);
    expect((await editor.member.get<{ text: string }>(epath)).body.text).toBe('The starter plan costs $59 per month.');
  });
});
