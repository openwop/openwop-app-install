/**
 * unique-kill: backend/typescript/src/features/campaign-brief/routes.ts — a brief of one client saved with a persona of another client of the same workspace
 *
 * Campaign Studio PLT-02 — two clients of ONE workspace stay apart, checked together.
 *
 * Every other separation test either crosses TENANTS (adr1185-iso10) or covers one
 * feature. This one puts client A and client B in the same workspace, gives Ana
 * access to A only and Ben to B only, fills B with records that all carry one marker
 * string, and then has Ana ask for B's records every way the app offers:
 *
 *   data    briefs, personas, brands, campaigns (and a campaign's sub-reads and edit)
 *   search  knowledge collections, their documents, search and RAG
 *   files   media assets and collections
 *   AI      the chat-time read tools, run as Ana
 *
 * Each probe goes two ways where the route allows it: through B's own address, and
 * with B's id placed under A's address (the id-confusion route). Ana must get a
 * refusal that does not contain the marker. Every probe has a positive control:
 * Ben gets the record, marker included, so a probe that is refused for a reason
 * other than separation (a wrong body, a feature that is off) fails the control
 * instead of passing quietly.
 *
 * Sabotage (each run, each red): the brief route accepting another client's persona
 * (2); the campaign read not checking the client (1); the brand list tool not
 * checking the client (5). Run and NOT red: removing the mounted knowledge
 * collection guard alone, because the knowledge service checks the client again
 * behind it. Knowledge and media are therefore asserted here but not witnessed.
 *
 * Not covered: the CRM contact list and its CSV export are per workspace, not per
 * client, by design today (contacts carry no client); media serve links are
 * unguessable capability links and are not requested here.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { CAMPAIGN_BRIEF_GET_TOOL_ID } from '../src/features/campaign-brief/agentTools.js';
import { CAMPAIGN_ORCH_GET_TOOL_ID, CAMPAIGN_ORCH_STATUS_TOOL_ID } from '../src/features/campaign-orchestration/agentTools.js';
import { BRAND_LIST_TOOL_ID } from '../src/features/brand/agentTools.js';
import { MEDIA_LIST_TOOL_ID } from '../src/features/media/agentTools.js';

const MARK = 'ZEBRA-B-7731';
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const H = '/host/openwop-app';

let BASE: string; let server: http.Server; let n = 0;
type Answer = { status: number; text: string; json: Record<string, unknown> };
type Client = ReturnType<typeof client>;
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    const text = await res.text();
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { parsed = {}; }
    // The wire is untyped; the cases read named fields off it with `str` below.
    return { status: res.status, text, json: (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown> };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}
/** A string field of an answer, by path (`brand.id`); '' when it is not there. */
function str(a: Answer, path: string): string {
  let v: unknown = a.json;
  for (const k of path.split('.')) v = typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[k] : undefined;
  return typeof v === 'string' ? v : '';
}

interface World {
  tenantId: string; orgA: string; orgB: string;
  ana: Client; anaId: string; ben: Client; benId: string;
  b: { brief: string; persona: string; brand: string; campaign: string; collection: string; document: string; asset: string };
  a: { collection: string };
}
let w: World;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-brief', 'brand', 'kb', 'media', 'users']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }

  const tenantId = `org:plt02-${Date.now()}`;
  const signup = async (c: Client): Promise<string> => {
    const r = await c.post(`${H}/test/login`, { email: `plt02-${n++}@acme.test`, tenantId });
    expect(r.status, r.text).toBe(201);
    return str(r, 'user.userId');
  };
  const join = async (admin: Client, orgId: string, subject: string, displayName: string): Promise<void> => {
    const r = await admin.post(`${H}/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName, subject, roles: ['editor'] });
    expect(r.status, r.text).toBeLessThan(300);
  };
  const admin = client(); const adminId = await signup(admin);
  const orgA = str(await admin.post(`${H}/orgs`, { name: 'Client A' }), 'orgId');
  const orgB = str(await admin.post(`${H}/orgs`, { name: `Client ${MARK}` }), 'orgId');
  expect(orgA && orgB && orgA !== orgB).toBeTruthy();
  const ana = client(); const anaId = await signup(ana); await join(admin, orgA, anaId, 'Ana');
  const ben = client(); const benId = await signup(ben); await join(admin, orgB, benId, 'Ben');

  // Client B's records, each carrying the marker. Made by Ben through the real routes
  // where there is one, so the seed itself proves Ben's access.
  const persona = await ben.post(`${H}/campaign-brief/personas`, { orgId: orgB, name: `Persona ${MARK}`, role: 'Buyer', buyerStage: 'awareness', painPoints: [`pain ${MARK}`], objections: [], goals: [], demographics: '' });
  expect(persona.status, persona.text).toBe(201);
  const brand = await ben.post(`${H}/brand/brands`, { orgId: orgB, name: `Brand ${MARK}` });
  expect(brand.status, brand.text).toBe(201);
  const col = await ben.post(`${H}/kb/orgs/${orgB}/collections`, { name: `Knowledge ${MARK}` });
  expect(col.status, col.text).toBe(201);
  const collection = str(col, 'collectionId');
  const doc = await ben.post(`${H}/kb/orgs/${orgB}/collections/${collection}/documents`, { title: `Doc ${MARK}`, text: `The ${MARK} warehouse robot picks forty crates an hour and never drops one.` });
  expect(doc.status, doc.text).toBe(201);
  const asset = await ben.post(`${H}/media/orgs/${orgB}/assets`, { contentBase64: PNG_1x1, contentType: 'image/png', name: `logo-${MARK}.png` });
  expect(asset.status, asset.text).toBeLessThan(300);
  const brief = await createBrief(tenantId, orgB, benId, { name: `Brief ${MARK}`, productName: `Product ${MARK}`, channels: [{ type: 'email_sequence', enabled: true, config: {} }] });
  const { campaign } = await ensureDraftCampaign(tenantId, brief, benId);
  // Ana's own collection, the "A address" B's ids are placed under.
  const colA = await ana.post(`${H}/kb/orgs/${orgA}/collections`, { name: 'Knowledge A' });
  expect(colA.status, colA.text).toBe(201);

  w = {
    tenantId, orgA, orgB, ana, anaId, ben, benId,
    b: { brief: brief.id, persona: str(persona, 'persona.id'), brand: str(brand, 'brand.id') || str(brand, 'brand.brandId'), campaign: campaign.id, collection, document: str(doc, 'documentId'), asset: str(asset, 'assetId') },
    a: { collection: str(colA, 'collectionId') },
  };
  for (const [k, v] of Object.entries(w.b)) expect(v, `seeded id of B's ${k}`).not.toBe('');
  void adminId;
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** One way of asking. `control` is the same ask made by Ben and must return the marker;
 *  omit it for a probe that has no legitimate form (B's id under A's address). */
interface Probe { name: string; ask: (c: Client) => Promise<Answer>; control?: boolean; /** A list filtered by client: an empty 200 is a refusal too. */ list?: boolean }

async function refusedForAna(probes: Probe[]): Promise<void> {
  for (const p of probes) {
    if (p.control !== false) {
      const ok = await p.ask(w.ben);
      expect(ok.status, `control (Ben) ${p.name}: ${ok.text.slice(0, 300)}`).toBe(200);
      expect(ok.text, `control (Ben) ${p.name} returns B's record`).toContain(MARK);
    }
    const no = await p.ask(w.ana);
    expect(p.list ? [200, 403, 404] : [403, 404], `Ana ${p.name}: got ${no.status} ${no.text.slice(0, 300)}`).toContain(no.status);
    expect(no.text, `Ana ${p.name} leaks the marker`).not.toContain(MARK);
  }
}

describe('PLT-02: two clients of one workspace', () => {
  it('1. data: Ana cannot read or edit client B\'s briefs, personas, brands or campaigns', async () => {
    const B = w.b;
    await refusedForAna([
      { name: 'brief by id', ask: (c) => c.get(`${H}/campaign-brief/briefs/${B.brief}`) },
      { name: 'briefs of B', list: true, ask: (c) => c.get(`${H}/campaign-brief/briefs?orgId=${w.orgB}`) },
      { name: 'brief versions', control: false, ask: (c) => c.get(`${H}/campaign-brief/briefs/${B.brief}/versions`) },
      { name: 'persona by id', ask: (c) => c.get(`${H}/campaign-brief/personas/${B.persona}`) },
      { name: 'personas of B', list: true, ask: (c) => c.get(`${H}/campaign-brief/personas?orgId=${w.orgB}`) },
      { name: 'brand by id', ask: (c) => c.get(`${H}/brand/brands/${B.brand}`) },
      { name: 'brands of B', list: true, ask: (c) => c.get(`${H}/brand/brands?orgId=${w.orgB}`) },
      { name: 'campaign by id', ask: (c) => c.get(`${H}/campaign-orchestration/campaigns/${B.campaign}`) },
      { name: 'campaigns of B', list: true, ask: (c) => c.get(`${H}/campaign-orchestration/campaigns?orgId=${w.orgB}`) },
      { name: 'campaign rename', ask: (c) => c.patch(`${H}/campaign-orchestration/campaigns/${B.campaign}`, { name: `Renamed ${MARK}` }) },
      { name: 'brief edit', ask: (c) => c.patch(`${H}/campaign-brief/briefs/${B.brief}`, { name: `Edited ${MARK}` }) },
    ]);
    // Ana's own lists hold nothing of B's.
    for (const path of [`${H}/campaign-brief/briefs?orgId=${w.orgA}`, `${H}/campaign-brief/personas?orgId=${w.orgA}`, `${H}/brand/brands?orgId=${w.orgA}`, `${H}/campaign-orchestration/campaigns?orgId=${w.orgA}`]) {
      const own = await w.ana.get(path);
      expect(own.status, `${path}: ${own.text.slice(0, 200)}`).toBe(200);
      expect(own.text, path).not.toContain(MARK);
    }
  });

  it('2. data: a brief of client A cannot take client B\'s persona, and B\'s brand or knowledge on it brings nothing of B back', async () => {
    const made = await w.ana.post(`${H}/campaign-brief/briefs`, { orgId: w.orgA, name: 'A brief', productName: 'A product' });
    expect(made.status, made.text).toBe(201);
    const id = str(made, 'brief.id');
    const path = `${H}/campaign-brief/briefs/${id}`;

    // A persona of another client is refused.
    const foreign = await w.ana.patch(path, { personaIds: [w.b.persona] });
    expect(foreign.status, foreign.text.slice(0, 300)).toBe(422);
    expect(foreign.json.details).toMatchObject({ reason: 'persona_not_in_client', field: 'personaIds' });
    expect(foreign.text).not.toContain(MARK);
    // On create too, and nothing is created.
    const born = await w.ana.post(`${H}/campaign-brief/briefs`, { orgId: w.orgA, name: 'Second A brief', personaIds: [w.b.persona] });
    expect(born.status, born.text.slice(0, 300)).toBe(422);
    expect((await w.ana.get(`${H}/campaign-brief/briefs?orgId=${w.orgA}`)).text).not.toContain('Second A brief');
    // Ana's own persona is accepted, and stays acceptable on a later save.
    const mine = await w.ana.post(`${H}/campaign-brief/personas`, { orgId: w.orgA, name: 'Persona A', role: 'Buyer', buyerStage: 'awareness', painPoints: [], objections: [], goals: [], demographics: '' });
    expect(mine.status, mine.text).toBe(201);
    const ok = await w.ana.patch(path, { personaIds: [str(mine, 'persona.id')] });
    expect(ok.status, ok.text.slice(0, 300)).toBe(200);
    expect((await w.ana.patch(path, { name: 'A brief, renamed', personaIds: [str(mine, 'persona.id')] })).status).toBe(200);

    // The brief does not check a brand or a knowledge collection id when it is saved
    // (those belong to other features). What must hold is that naming B's brings
    // nothing of B's back: not on the brief, and not through the AI read of it.
    for (const patch of [{ brandId: w.b.brand }, { kbCollectionId: w.b.collection }]) {
      const r = await w.ana.patch(path, patch);
      expect(r.text, JSON.stringify(patch)).not.toContain(MARK);
    }
    expect((await w.ana.get(path)).text).not.toContain(MARK);
    const viaTool = await createAgentToolProvider({ tenantId: w.tenantId, actingUserId: w.anaId }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: id } });
    const toolText = typeof viaTool.content === 'string' ? viaTool.content : JSON.stringify(viaTool.content);
    expect(toolText).toContain('A brief, renamed'); // the tool did read the brief
    expect(toolText).not.toContain(MARK);
    // And B's persona never reached the row.
    expect((await w.ana.get(path)).text).not.toContain(w.b.persona);
  });

  it('3. search: Ana cannot list, read, search or run RAG over client B\'s knowledge, by B\'s address or under A\'s', async () => {
    const B = w.b; const kbB = `${H}/kb/orgs/${w.orgB}`; const kbA = `${H}/kb/orgs/${w.orgA}`;
    await refusedForAna([
      { name: 'collections of B', ask: (c) => c.get(`${kbB}/collections`) },
      { name: 'collection', ask: (c) => c.get(`${kbB}/collections/${B.collection}`) },
      { name: 'documents', ask: (c) => c.get(`${kbB}/collections/${B.collection}/documents`) },
      { name: 'document', ask: (c) => c.get(`${kbB}/collections/${B.collection}/documents/${B.document}`) },
      { name: 'search', ask: (c) => c.post(`${kbB}/collections/${B.collection}/search`, { query: 'warehouse robot crates' }) },
      { name: 'rag', ask: (c) => c.post(`${kbB}/collections/${B.collection}/rag`, { query: 'warehouse robot crates' }) },
      // B's collection id under A's address: there is no legitimate form, so no control.
      { name: 'collection under A', control: false, ask: (c) => c.get(`${kbA}/collections/${B.collection}`) },
      { name: 'documents under A', control: false, ask: (c) => c.get(`${kbA}/collections/${B.collection}/documents`) },
      { name: 'document under A', control: false, ask: (c) => c.get(`${kbA}/collections/${B.collection}/documents/${B.document}`) },
      { name: 'search under A', control: false, ask: (c) => c.post(`${kbA}/collections/${B.collection}/search`, { query: 'warehouse robot crates' }) },
      { name: 'rag under A', control: false, ask: (c) => c.post(`${kbA}/collections/${B.collection}/rag`, { query: 'warehouse robot crates' }) },
      // B's document id under A's own collection.
      { name: 'B document under A collection', control: false, ask: (c) => c.get(`${kbA}/collections/${w.a.collection}/documents/${B.document}`) },
    ]);
    // Ana's own search works and returns nothing of B's.
    const own = await w.ana.post(`${kbA}/collections/${w.a.collection}/search`, { query: 'warehouse robot crates' });
    expect(own.status, own.text.slice(0, 200)).toBe(200);
    expect(own.text).not.toContain(MARK);
    const list = await w.ana.get(`${kbA}/collections`);
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(MARK);
  });

  it('4. files: Ana cannot list or read client B\'s media, by B\'s address or under A\'s', async () => {
    const mB = `${H}/media/orgs/${w.orgB}`; const mA = `${H}/media/orgs/${w.orgA}`;
    await refusedForAna([
      { name: 'assets of B', ask: (c) => c.get(`${mB}/assets`) },
      { name: 'asset', ask: (c) => c.get(`${mB}/assets/${w.b.asset}`) },
      { name: 'asset usage', control: false, ask: (c) => c.get(`${mB}/assets/${w.b.asset}/usage`) },
      { name: 'asset under A', control: false, ask: (c) => c.get(`${mA}/assets/${w.b.asset}`) },
      { name: 'asset rename under A', control: false, ask: (c) => c.patch(`${mA}/assets/${w.b.asset}`, { name: 'taken.png' }) },
    ]);
    const own = await w.ana.get(`${mA}/assets`);
    expect(own.status, own.text.slice(0, 200)).toBe(200);
    expect(own.text).not.toContain(MARK);
    // Still B's, still named as Ben named it.
    expect((await w.ben.get(`${mB}/assets/${w.b.asset}`)).text).toContain(`logo-${MARK}.png`);
  });

  it('5. AI: the chat-time read tools, run as Ana, return nothing of client B', async () => {
    // `quiet`: the answer for Ben carries no name to look for (a progress read), so
    // there is no control; Ana's answer is still checked.
    const tools: Array<{ name: string; input: Record<string, unknown>; quiet?: boolean }> = [
      { name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: w.b.brief } },
      { name: CAMPAIGN_ORCH_GET_TOOL_ID, input: { campaignId: w.b.campaign } },
      { name: CAMPAIGN_ORCH_GET_TOOL_ID, input: { briefId: w.b.brief } },
      { name: CAMPAIGN_ORCH_STATUS_TOOL_ID, input: { campaignId: w.b.campaign }, quiet: true },
      { name: CAMPAIGN_ORCH_STATUS_TOOL_ID, input: { briefId: w.b.brief } },
      { name: CAMPAIGN_ORCH_STATUS_TOOL_ID, input: { orgId: w.orgB } },
      { name: BRAND_LIST_TOOL_ID, input: { orgId: w.orgB } },
      { name: BRAND_LIST_TOOL_ID, input: {} },
      { name: MEDIA_LIST_TOOL_ID, input: { orgId: w.orgB } },
    ];
    const run = async (actingUserId: string | undefined, t: { name: string; input: Record<string, unknown> }): Promise<string> => {
      const out = await createAgentToolProvider({ tenantId: w.tenantId, ...(actingUserId ? { actingUserId } : {}) }).executeTool({ name: t.name, input: t.input });
      return typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
    };
    for (const t of tools) {
      const label = `${t.name} ${JSON.stringify(t.input)}`;
      if (!t.quiet) expect(await run(w.benId, t), `control (Ben) ${label}`).toContain(MARK);
      expect(await run(w.anaId, t), `Ana ${label}`).not.toContain(MARK);
      // No acting user at all reads nothing either.
      expect(await run(undefined, t), `nobody ${label}`).not.toContain(MARK);
    }
  });
});
