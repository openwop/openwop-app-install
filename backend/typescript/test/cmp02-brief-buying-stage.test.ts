/**
 * unique-kill: backend/typescript/src/features/campaign-brief/briefContext.ts — the brief's own buying stage left out of the text the model reads, so copy is written for each persona's stage instead
 *
 * Campaign Studio CMP-02 (part) — a buying stage on the brief itself.
 *
 *  1. A brief is created with a stage, the brief PATCH sets one, and `null` or ''
 *     clears it; a brief without one has no such field.
 *  2. A value outside the closed set is a typed 400 naming the field, on create and
 *     on edit, and nothing is written (not even a valid field sent beside it).
 *  3. The text the model reads says which stage to write for, gives that stage's
 *     guidance, and says it wins over a persona's own stage. Without a brief stage
 *     the section is absent and the persona's stage stands alone.
 *  4. The stage is generation context: changing it on a validated brief bumps the
 *     version, sends the brief back to draft, and the revision kept from before the
 *     edit still shows the old stage. Saving the same stage again changes nothing.
 *
 * Sabotage (each run, each red): the route accepting any string (2); the service
 * dropping the field on update (1); the context section removed (3); the stage
 * left out of the protected fields (4); the stage left out of the revision (4).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { assembleBriefContextText } from '../src/features/campaign-brief/briefContext.js';
import { getBrief, setKernel } from '../src/features/campaign-brief/briefService.js';
import { emitCopyBankLines } from '../src/features/campaign-brief/hookBankService.js';
import type { CampaignBrief, Persona } from '../src/features/campaign-brief/types.js';

let BASE: string; let server: http.Server; let n = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('campaign-brief');
  if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body { brief?: CampaignBrief; versions?: Array<{ version: number; snapshot: { buyerStage?: string } }>; orgId?: string; details?: { field?: string } }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body; text: string }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    const text = await res.text();
    // The wire is untyped: `Body` names only the fields the cases below assert.
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { parsed = {}; }
    return { status: res.status, body: parsed as Body, text };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}
const B = '/host/openwop-app/campaign-brief/briefs';

async function setup() {
  const tenantId = `org:stage-${Date.now()}-${n++}`;
  const user = client();
  expect((await user.post('/host/openwop-app/test/login', { email: `stage-${n++}@acme.test`, tenantId })).status).toBe(201);
  const orgId = (await user.post('/host/openwop-app/orgs', { name: 'Client A' })).body.orgId ?? '';
  return { tenantId, user, orgId };
}

describe('CMP-02: a buying stage on the brief', () => {
  it('1. is set on create and on edit, and null or an empty string clears it', async () => {
    const s = await setup();
    const plain = await s.user.post(B, { orgId: s.orgId, name: 'No stage' });
    expect(plain.status, plain.text).toBe(201);
    expect(plain.body.brief).not.toHaveProperty('buyerStage');

    const made = await s.user.post(B, { orgId: s.orgId, name: 'Staged', buyerStage: 'solution_aware' });
    expect(made.status, made.text).toBe(201);
    expect(made.body.brief?.buyerStage).toBe('solution_aware');
    const path = `${B}/${made.body.brief?.id}`;

    const moved = await s.user.patch(path, { buyerStage: 'product_aware' });
    expect(moved.status, moved.text).toBe(200);
    expect(moved.body.brief?.buyerStage).toBe('product_aware');
    expect((await s.user.get(path)).body.brief?.buyerStage).toBe('product_aware');
    // An edit that does not mention the stage keeps it.
    expect((await s.user.patch(path, { objective: 'Grow trials' })).body.brief?.buyerStage).toBe('product_aware');

    expect((await s.user.patch(path, { buyerStage: null })).body.brief?.buyerStage).toBeUndefined();
    expect((await s.user.patch(path, { buyerStage: 'unaware' })).body.brief?.buyerStage).toBe('unaware');
    expect((await s.user.patch(path, { buyerStage: '' })).body.brief?.buyerStage).toBeUndefined();
    expect((await getBrief(s.tenantId, made.body.brief?.id ?? ''))?.buyerStage).toBeUndefined();
  });

  it('2. refuses a stage outside the closed set, on create and on edit, and writes nothing', async () => {
    const s = await setup();
    const born = await s.user.post(B, { orgId: s.orgId, name: 'Never made', buyerStage: 'ready_to_buy' });
    expect(born.status, born.text).toBe(400);
    expect(born.body.details?.field).toBe('buyerStage');
    expect((await s.user.get(`${B}?orgId=${s.orgId}`)).text).not.toContain('Never made');

    const made = await s.user.post(B, { orgId: s.orgId, name: 'Kept', buyerStage: 'unaware' });
    const path = `${B}/${made.body.brief?.id}`;
    for (const bad of ['ready_to_buy', 'UNAWARE', 3, ['unaware'], { stage: 'unaware' }]) {
      const r = await s.user.patch(path, { buyerStage: bad, name: 'Renamed beside a bad stage' });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.details?.field, JSON.stringify(bad)).toBe('buyerStage');
      expect(r.text).toContain('solution_aware'); // the refusal names the set
    }
    const after = (await s.user.get(path)).body.brief;
    expect(after?.buyerStage).toBe('unaware');
    expect(after?.name).toBe('Kept');
  });

  it('3. the text the model reads names the campaign stage and says it wins over a persona\'s own', async () => {
    const s = await setup();
    const made = await s.user.post(B, { orgId: s.orgId, name: 'Context', productName: 'FlashPick', buyerStage: 'product_aware' });
    const brief = await getBrief(s.tenantId, made.body.brief?.id ?? '');
    if (!brief) throw new Error('brief missing');
    const persona: Persona = {
      id: 'p-1', tenantId: s.tenantId, orgId: s.orgId, name: 'Ops lead', role: 'Operations Director', buyerStage: 'unaware',
      painPoints: ['Mis-picks'], objections: [], goals: [], demographics: '', createdBy: 'u', createdAt: brief.createdAt, updatedAt: brief.updatedAt,
    };
    const text = assembleBriefContextText(brief, [persona]);
    expect(text).toContain('## Buying stage for this campaign');
    expect(text).toContain('Write for the product_aware stage.');
    expect(text).toContain('The audience knows the product — handle objections and drive the CTA.');
    expect(text).toContain("this campaign's stage wins");
    // The persona's own stage is still stated, and the campaign rule comes after the audience.
    expect(text).toContain('buyer stage: unaware.');
    expect(text.indexOf('## Buying stage for this campaign')).toBeGreaterThan(text.indexOf('## Audience'));
    expect(text).not.toMatch(/ {2,}Where/);

    const { buyerStage: _dropped, ...without } = brief;
    const bare = assembleBriefContextText(without, [persona]);
    expect(bare).not.toContain('Buying stage for this campaign');
    expect(bare).toContain('buyer stage: unaware.');
  });

  it('4. changing the stage is a content change: version up, back to draft, and the earlier revision keeps the old stage', async () => {
    const s = await setup();
    const made = await s.user.post(B, { orgId: s.orgId, name: 'Versioned', buyerStage: 'problem_aware' });
    const path = `${B}/${made.body.brief?.id}`;
    const validated = await s.user.patch(path, { status: 'validated' });
    expect(validated.body.brief?.status).toBe('validated');
    const v0 = validated.body.brief?.version ?? 1;

    const same = await s.user.patch(path, { buyerStage: 'problem_aware' });
    expect(same.body.brief?.version ?? 1).toBe(v0);
    expect(same.body.brief?.status).toBe('validated');

    const changed = await s.user.patch(path, { buyerStage: 'solution_aware' });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body.brief?.version).toBe(v0 + 1);
    expect(changed.body.brief?.status).toBe('draft');

    const versions = (await s.user.get(`${path}/versions`)).body.versions ?? [];
    const before = versions.find((v) => v.version === v0);
    expect(before, JSON.stringify(versions.map((v) => v.version))).toBeDefined();
    expect(before?.snapshot.buyerStage).toBe('problem_aware');
  });
});

// ADR 1270 P2 — the brief page's copy bank: the read (its lines, the last run, the
// kernel state) and the start, which shares the chat tool's checks.
describe('ADR 1270 P2: the brief\'s copy bank routes', () => {
  const KERNEL = { headline: 'Pick faster', supportingStatement: 'Save hours', proofPoints: ['40%'], primaryCta: 'Demo', secondaryCta: '', tone: 'direct', channelTones: {}, sourceDocIds: [], generatedAt: '2026-10-31T00:00:00Z' };
  const json = (r: { text: string }): Record<string, unknown> => { try { return JSON.parse(r.text) as Record<string, unknown>; } catch { return {}; } };
  const cb = (briefId: string): string => `${B}/${briefId}/copy-bank`;

  it('reads the brief\'s own lines and kernel state, and starts a run only with an approved, current kernel', async () => {
    const s = await setup();
    const brief = (await s.user.post(B, { orgId: s.orgId, name: 'Copy bank', productName: 'Acme' })).body.brief!;
    const other = (await s.user.post(B, { orgId: s.orgId, name: 'Another', productName: 'Acme' })).body.brief!;
    // No kernel yet: the read says so, and a start is refused before any run.
    expect(json(await s.user.get(cb(brief.id)))).toEqual({ lines: [], lastRun: null, kernel: { approved: false, stale: false }, maxPerFormat: 50 });
    const noKernel = await s.user.post(cb(brief.id), { headlines: 3 });
    expect(noKernel.status, noKernel.text).toBe(409);
    // The closed host error vocabulary carries the specific refusal in details.reason.
    expect(json(noKernel)).toMatchObject({ error: 'conflict', details: { reason: 'kernel_required' } });

    await setKernel(s.tenantId, brief.id, KERNEL);
    await emitCopyBankLines(s.tenantId, s.orgId, brief.id, [{ text: 'Pick in half the time', format: 'headline' }, { text: 'Book a demo', format: 'cta' }], 'u');
    await emitCopyBankLines(s.tenantId, s.orgId, other.id, [{ text: 'Not this brief', format: 'headline' }], 'u');
    const read = json(await s.user.get(cb(brief.id)));
    expect((read.lines as Array<{ text: string; format: string; status: string; briefId: string }>).map((l) => [l.format, l.text, l.status, l.briefId]).sort()).toEqual([
      ['cta', 'Book a demo', 'candidate', brief.id],
      ['headline', 'Pick in half the time', 'candidate', brief.id],
    ]);
    expect(read.kernel).toEqual({ approved: true, stale: false });

    for (const bad of [{ headlines: 51 }, { subheads: -1 }, { ctas: '2' }, { headlines: 0, subheads: 0, ctas: 0 }]) {
      const r = await s.user.post(cb(brief.id), bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(json(r), JSON.stringify(bad)).toMatchObject({ error: 'validation_error' });
    }
    const started = await s.user.post(cb(brief.id), { headlines: 3, ctas: 1, ignored: 9 });
    expect(started.status, started.text).toBe(202);
    const runId = json(started).runId as string;
    expect(runId).toBeTruthy();
    expect(json(started).reused).toBe(false);
    // The same ask again moments later is the same run (the chat tool's duplicate guard).
    expect(json(await s.user.post(cb(brief.id), { headlines: 3, ctas: 1 }))).toEqual({ runId, reused: true });
    expect((json(await s.user.get(cb(brief.id))).lastRun as { runId?: string } | null)?.runId).toBe(runId);
    expect(json(await s.user.get(cb(other.id))).lastRun, "another brief's run is not this brief's").toBeNull();

    // A brief edited after its kernel was approved: stale, so no new run.
    expect((await s.user.patch(`${B}/${brief.id}`, { productName: 'Changed' })).status).toBe(200);
    expect(json(await s.user.get(cb(brief.id))).kernel).toEqual({ approved: true, stale: true });
    const stale = await s.user.post(cb(brief.id), { headlines: 4 });
    expect(stale.status, stale.text).toBe(409);
    expect(json(stale)).toMatchObject({ error: 'conflict', details: { reason: 'kernel_stale' } });
  });

  it('a viewer reads but cannot start; another workspace gets a 404 for both', async () => {
    const s = await setup();
    const brief = (await s.user.post(B, { orgId: s.orgId, name: 'Viewer', productName: 'Acme' })).body.brief!;
    await setKernel(s.tenantId, brief.id, KERNEL);
    const viewer = client();
    const login = await viewer.post('/host/openwop-app/test/login', { email: `viewer-${n++}@acme.test`, tenantId: s.tenantId });
    expect(login.status, login.text).toBe(201);
    const subject = (json(login).user as { userId?: string } | undefined)?.userId ?? '';
    const joined = await s.user.post(`/host/openwop-app/test/orgs/${encodeURIComponent(s.orgId)}/members`, { displayName: 'Viewer', subject, roles: ['viewer'] });
    expect(joined.status, joined.text).toBeLessThan(300);
    expect((await viewer.get(cb(brief.id))).status).toBe(200);
    const refused = await viewer.post(cb(brief.id), { headlines: 2 });
    expect(refused.status, refused.text).toBe(403);
    const outsider = (await setup()).user;
    expect((await outsider.get(cb(brief.id))).status).toBe(404);
    expect((await outsider.post(cb(brief.id), { headlines: 2 })).status).toBe(404);
  });
});
