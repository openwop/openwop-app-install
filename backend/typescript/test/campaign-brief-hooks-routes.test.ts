/**
 * Angles / hook-bank / targeting routes (ADR 0403 Phases 2-3) — ROUTE harness:
 *   - GET /briefs/:id/angles + DELETE (curation)
 *   - evidence delete blocked 409 while an angle cites it; clean after
 *   - GET /hooks?orgId (uniform 404 for non-members) + POST /hooks/:id/promote
 *     (transition lattice; workspace:write)
 *   - GET/DELETE /briefs/:id/targeting
 *
 * Wave 30 (grade-tests): the status-filtered list holds a candidate AND a tested
 * hook (one hook could not show an ignored filter); the IDOR stranger's login is
 * asserted (a failed login would also read as 404); bodies are typed.
 * Sabotage-witnessed: the 409 guards, both org gates and the absent-pack 404.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { persistVocEvidence } from '../src/features/campaign-brief/vocService.js';
import { persistAngles } from '../src/features/campaign-brief/angleService.js';
import { emitCandidateHooks } from '../src/features/campaign-brief/hookBankService.js';
import { persistTargetingPack } from '../src/features/campaign-brief/targetingService.js';
import { createOrg } from '../src/host/accessControlService.js';
import type { AdAngle } from '../src/features/campaign-brief/angleService.js';
import type { Hook } from '../src/features/campaign-brief/hookBankService.js';
import type { TargetingPack } from '../src/features/campaign-brief/targetingService.js';
import type { CampaignBrief } from '../src/features/campaign-brief/types.js';

let BASE: string;
let server: http.Server;
let n = 0;

const TENANT = 'hooks-route-tenant';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('campaign-brief'); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The response bodies this file reads (each route fills a subset). */
interface Body {
  results?: Array<{ ok: boolean; id?: string; status?: string; reason?: string }>;
  angles?: AdAngle[]; hooks?: Hook[]; hook?: Hook; packs?: TargetingPack[]; brief?: CampaignBrief;
  user?: { userId: string }; details?: { citingAngleIds?: string[]; citingPlatforms?: string[] };
}
interface Res<T = Body> { status: number; body: T }
interface Client { get: (p: string) => Promise<Res>; post: (p: string, b?: unknown) => Promise<Res>; del: (p: string) => Promise<Res> }
function client(): Client {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out = (res.status === 204 ? {} : await res.json().catch(() => ({}))) as Body;
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), del: (p) => call('DELETE', p) };
}

const uniqEmail = (): string => `hb-${Date.now()}-${n++}@acme.test`;
const CB = '/host/openwop-app/campaign-brief';
const REF = { documentId: 'doc-1', sourceKind: 'kb' as const, locator: 'chunk:0', contentHash: 'a'.repeat(64) };

async function ownerWithBrief(): Promise<{ owner: Client; orgId: string; briefId: string }> {
  const owner = client();
  const who = await owner.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId: TENANT });
  expect(who.status).toBe(201);
  // ADR 0815 D1a — creating an org inside a SHARED tenant is owner-tier over HTTP,
  // and every test here shares the tenant; the org under test is minted directly,
  // owned by this caller (the shape `POST /orgs` produces for an owner).
  const org = { body: await createOrg({ tenantId: TENANT, createdBy: who.body.user!.userId, name: 'Acme', ownerSubject: who.body.user!.userId }) };
  const brief = await owner.post(`${CB}/briefs`, { orgId: org.body.orgId, name: 'Q4', productName: 'FlashPick' });
  expect(brief.status, JSON.stringify(brief.body)).toBe(201);
  return { owner, orgId: org.body.orgId, briefId: brief.body.brief!.id };
}

describe('angle routes + the evidence-cited 409 guard', () => {
  it('lists angles; evidence delete is 409 while cited, 204 after the angle is pruned', async () => {
    const { owner, orgId, briefId } = await ownerWithBrief();
    const [ev] = await persistVocEvidence(TENANT, orgId, briefId, 'test', [
      { quote: 'costs too much', sourceRef: REF, theme: 'price', sentiment: 'objection' },
    ]);
    const [angle] = await persistAngles(TENANT, orgId, briefId, 'test', [
      { claim: 'Worth it', positioningLens: 'value', proofRefs: [ev.id], hookVariants: [] },
    ]);
    expect((await owner.get(`${CB}/briefs/${briefId}/angles`)).body.angles!.map((a) => a.id)).toEqual([angle.id]);

    const blocked = await owner.del(`${CB}/briefs/${briefId}/voc/${ev.id}`);
    expect(blocked.status).toBe(409);
    // The error middleware redacts high-entropy strings (UUIDs) in details —
    // assert the citation count, not the raw id.
    expect(blocked.body.details!.citingAngleIds).toHaveLength(1);

    expect((await owner.del(`${CB}/briefs/${briefId}/angles/${angle.id}`)).status).toBe(204);
    expect((await owner.del(`${CB}/briefs/${briefId}/voc/${ev.id}`)).status).toBe(204);
  });

  it('evidence delete is also blocked while a targeting pack cites it', async () => {
    const { owner, orgId, briefId } = await ownerWithBrief();
    const [ev] = await persistVocEvidence(TENANT, orgId, briefId, 'test', [
      { quote: 'slow sync', sourceRef: REF, theme: 'sync', sentiment: 'pain' },
    ]);
    await persistTargetingPack(TENANT, orgId, briefId, 'test', { platform: 'meta', audiences: ['ops'], interests: [], keywords: [], rationale: 'r', evidenceRefs: [ev.id] });
    const blocked = await owner.del(`${CB}/briefs/${briefId}/voc/${ev.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.details!.citingPlatforms).toEqual(['meta']);
    expect((await owner.del(`${CB}/briefs/${briefId}/targeting/meta`)).status).toBe(204);
    expect((await owner.del(`${CB}/briefs/${briefId}/voc/${ev.id}`)).status).toBe(204);
  });
});

describe('hook-bank routes', () => {
  it('lists + promotes through the lattice; illegal transition is a 400-class error', async () => {
    const { owner, orgId } = await ownerWithBrief();
    const { emitted } = await emitCandidateHooks(TENANT, orgId, 'angle-1', [
      { text: 'Stop recounting bins', format: 'bold-claim' },
      { text: 'Already proven line', format: 'question' },
    ], 'test');
    const hookId = emitted.find((h) => h.text === 'Stop recounting bins')!.id;
    const provenId = emitted.find((h) => h.text === 'Already proven line')!.id;
    expect((await owner.post(`${CB}/hooks/${provenId}/promote`, { orgId, status: 'tested' })).status).toBe(200);
    // The status filter is honoured: two hooks in the org, ONE candidate.
    expect((await owner.get(`${CB}/hooks?orgId=${orgId}&status=candidate`)).body.hooks!.map((h) => h.id)).toEqual([hookId]);
    expect((await owner.get(`${CB}/hooks?orgId=${orgId}&status=tested`)).body.hooks!.map((h) => h.id)).toEqual([provenId]);

    const promoted = await owner.post(`${CB}/hooks/${hookId}/promote`, { orgId, status: 'tested', metricRef: 'perf:ad-7' });
    expect(promoted.status).toBe(200);
    expect(promoted.body.hook).toMatchObject({ status: 'tested', metricRef: 'perf:ad-7' });

    expect((await owner.post(`${CB}/hooks/${hookId}/promote`, { orgId, status: 'candidate' })).status).toBe(422);
    expect((await owner.post(`${CB}/hooks/missing/promote`, { orgId, status: 'tested' })).status).toBe(404);
  });

  it('IDOR: a co-tenant stranger gets uniform 404 on list AND promote', async () => {
    const { orgId } = await ownerWithBrief();
    const { emitted } = await emitCandidateHooks(TENANT, orgId, 'angle-1', [{ text: 'Private hook', format: 'question' }], 'test');
    const stranger = client();
    expect((await stranger.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId: TENANT })).status).toBe(201);
    expect((await stranger.get(`${CB}/hooks?orgId=${orgId}`)).status).toBe(404);
    expect((await stranger.post(`${CB}/hooks/${emitted[0].id}/promote`, { orgId, status: 'tested' })).status).toBe(404);
  });
});

describe('ADR-1347 D1/D2 — verdicts on lines', () => {
  const verdicts = (c: Client, orgId: string, items: unknown): Promise<Res> => c.post(`${CB}/orgs/${orgId}/hooks/verdicts`, { items });

  it('rejects several at once, one result per item; a reconsidered line is a candidate that remembers it was rejected', async () => {
    const { owner, orgId } = await ownerWithBrief();
    const { emitted } = await emitCandidateHooks(TENANT, orgId, 'angle-1', [{ text: 'World-class picking', format: 'headline' }, { text: 'Proven opener', format: 'headline' }], 'test');
    const [line, proven] = emitted;
    expect((await owner.post(`${CB}/hooks/${proven!.id}/promote`, { orgId, status: 'tested' })).status).toBe(200);
    const long = `Hello. ${'A long email body. '.repeat(40)}`;
    const out = await verdicts(owner, orgId, [
      { text: 'World-class  picking [src_2]', verdict: 'reject', reasonCode: 'sounds_generic', note: 'We never say world-class.' },
      { text: long, format: 'email_sequence', verdict: 'reject', reasonCode: 'other' },
      { text: 'No reason given', verdict: 'reject' },
      { text: 'Not a listed reason', verdict: 'reject', reasonCode: 'ugly' },
      { text: 'Proven opener', verdict: 'reject', reasonCode: 'off_brand' },
      { text: 'Never seen', verdict: 'reconsider' },
      { text: 'n', verdict: 'reject', reasonCode: 'other', note: 'x'.repeat(201) },
      null,
    ]);
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.results!.map((r) => (r.ok ? r.status : r.reason))).toEqual(['rejected', 'rejected', 'invalid', 'invalid', 'not_allowed', 'not_found', 'too_long', 'invalid']);
    expect(out.body.results![0]!.id).toBe(line!.id); // the same bank line: spacing, case and source markers do not make a new one

    const rejected = (await owner.get(`${CB}/hooks?orgId=${orgId}&status=rejected`)).body.hooks!;
    expect(rejected).toHaveLength(2);
    expect(rejected.find((h) => h.id === line!.id)).toMatchObject({ createdBy: 'test', verdict: { reasonCode: 'sounds_generic', note: 'We never say world-class.' } });
    const stored = rejected.find((h) => h.id !== line!.id)!;
    expect([stored.text.length, stored.format]).toEqual([300, 'email_sequence']);

    // A promotion is not a way round a rejection.
    expect((await owner.post(`${CB}/hooks/${line!.id}/promote`, { orgId, status: 'tested' })).status).toBe(422);
    expect((await verdicts(owner, orgId, [{ text: 'World-class picking', verdict: 'reconsider' }])).body.results).toEqual([{ ok: true, id: line!.id, status: 'candidate' }]);
    const back = (await owner.get(`${CB}/hooks?orgId=${orgId}&status=candidate`)).body.hooks!.find((h) => h.id === line!.id)!;
    expect(back.lastRejectedAt).toBeTruthy();
    expect([back.verdict, back.decidedBy]).toEqual([undefined, undefined]);
  });

  it('ADR 1347 D4: a rejected line keeps the labels its draft was written for; a label of the wrong form refuses the item', async () => {
    const { owner, orgId } = await ownerWithBrief();
    const labels = { personaId: 'per:ops', buyerStage: 'problem_aware', pain: 'slow picking', tone: 'urgent' };
    const out = await verdicts(owner, orgId, [
      { text: 'Pick in half the time', verdict: 'reject', reasonCode: 'wrong_audience', labels },
      { text: 'Unknown stage', verdict: 'reject', reasonCode: 'other', labels: { buyerStage: 'consideration' } },
      { text: 'Extra key', verdict: 'reject', reasonCode: 'other', labels: { channel: 'sms' } },
      { text: 'Long pain', verdict: 'reject', reasonCode: 'other', labels: { pain: 'x'.repeat(201) } },
      { text: 'Bad id', verdict: 'reject', reasonCode: 'other', labels: { personaId: 'has space' } },
    ]);
    expect(out.body.results!.map((r) => (r.ok ? r.status : r.reason))).toEqual(['rejected', 'invalid', 'invalid', 'invalid', 'invalid']);
    const rows = (await owner.get(`${CB}/hooks?orgId=${orgId}&status=rejected`)).body.hooks!;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ text: 'Pick in half the time', labels });
  });

  it('refuses a stranger, an empty batch and an oversized one, and writes nothing', async () => {
    const { owner, orgId } = await ownerWithBrief();
    const one = { text: 'Private line', verdict: 'reject', reasonCode: 'off_brand' };
    const stranger = client();
    expect((await stranger.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId: TENANT })).status).toBe(201);
    expect((await verdicts(stranger, orgId, [one])).status).toBe(404);
    for (const bad of [[], 'x', Array.from({ length: 101 }, () => one)]) expect((await verdicts(owner, orgId, bad)).status).toBe(422);
    expect((await owner.get(`${CB}/hooks?orgId=${orgId}`)).body.hooks).toEqual([]);
  });
});

describe('targeting routes', () => {
  it('lists packs; delete of an absent platform is 404', async () => {
    const { owner, orgId, briefId } = await ownerWithBrief();
    const [ev] = await persistVocEvidence(TENANT, orgId, briefId, 'test', [
      { quote: 'q', sourceRef: REF, theme: 't', sentiment: 'desire' },
    ]);
    await persistTargetingPack(TENANT, orgId, briefId, 'test', { platform: 'linkedin', audiences: ['ops'], interests: [], keywords: ['wms'], rationale: 'r', evidenceRefs: [ev.id] });
    const list = await owner.get(`${CB}/briefs/${briefId}/targeting`);
    expect(list.body.packs!.map((p) => p.platform)).toEqual(['linkedin']);
    expect((await owner.del(`${CB}/briefs/${briefId}/targeting/tiktok`)).status).toBe(404);
    expect((await owner.del(`${CB}/briefs/${briefId}/targeting/not-a-platform`)).status).toBe(404);
  });
});
