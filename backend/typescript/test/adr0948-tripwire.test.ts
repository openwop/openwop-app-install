/**
 * ADR 0948 (Q3: second) — the tripwire blueprint, `funnels.blueprint.tripwire`:
 * sales → checkout (+ bump) → upsell → downsell → thank you, through five step
 * sub-chains, generated end to end over the generate route (only `callAI` stubbed).
 *
 * Legs:
 *  1. Listed beside lead-magnet (its sub-chains are not); from-chain instantiates it.
 *  2. Generate drafts five pages, submits each for review, and creates ONE draft funnel
 *     whose steps are [sales, checkout, upsell, downsell, thankyou] with fixed stepIds,
 *     the offers built from the caller's product ids (checkout: product + bump; upsell
 *     and downsell: one-click), and the blueprint's routing (upsell accepted → thank
 *     you) — so the P2c viewer sells it and routes on the buyer's decision.
 *  3. Another client's product is refused BEFORE anything is drafted (ADR 1023 D3):
 *     the generate route answers `offer_not_found`, no run, no page, no funnel. In a
 *     gallery copy (no generate route on the path) the blueprint's first node,
 *     `check-offers`, fails the run before the first step drafts its page.
 *  4. ADR 1023 D1 (FN72WF-1) — each step's copy model reads the brief AND the product
 *     it sells, as closed projections: before, two bare edges into `copy` overwrote
 *     each other and `toMessages` sent the product id string as the whole prompt.
 *     No row bookkeeping (cost, tenant, author, run ids, timestamps) reaches it.
 *  5. ADR 1023 D2 — a gallery (from-chain) copy runs to completion.
 *
 * Sabotage-witnessed: collect-steps dropping `offer` or `routing`, step-result
 * dropping `stepId`, and the bump wired to the upsell each turn leg 2 red; restoring
 * the bare `brief→copy` / `products→copy` edges turns leg 4 red; dropping the
 * generate pre-check turns leg 3 red (pages are drafted).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiCallRequest, AiCallResult } from '../src/executor/types.js';

const ai = vi.hoisted(() => ({ mode: 'good' as 'good' | 'bad', calls: [] as AiCallRequest[] }));
vi.mock('../src/aiProviders/aiProvidersHost.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/aiProviders/aiProvidersHost.js')>();
  return {
    ...actual,
    createAiProvidersAdapter: ((...args: Parameters<typeof actual.createAiProvidersAdapter>) => {
      const real = actual.createAiProvidersAdapter(...args);
      return {
        ...real,
        callAI: async (req: AiCallRequest): Promise<AiCallResult> => {
          ai.calls.push(req);
          const props = Object.keys(((req as { responseSchema?: { properties?: object } }).responseSchema?.properties) ?? {});
          if (ai.mode === 'bad') return { content: '', data: { headline: 42 } } as AiCallResult;
          if (props.includes('formHeading')) {
            return { content: '', data: { headline: 'Get the free watercolor starter guide', subheadline: 'For beginners who want their first painting this week.', bullets: ['Which 5 paints to buy', 'Three warm-up exercises'], formHeading: 'Send me the guide' } } as AiCallResult;
          }
          if (props.includes('nextSteps')) {
            return { content: '', data: { headline: 'You are in', message: 'The guide is on its way to your inbox.', nextSteps: ['Open the email', 'Try the first exercise'] } } as AiCallResult;
          }
          return { content: '', data: { headline: 'Paint your first landscape', subheadline: 'A short course for beginners.', bullets: ['Five lessons', 'A printable palette'] } } as AiCallResult;
        },
      };
    }) as typeof actual.createAiProvidersAdapter,
  };
});

import { bootPlanningApp, makeClient, enableToggle, uniqEmail, type Client } from './planningHarness.js';
import { createBrief, updateBrief } from '../src/features/campaign-brief/briefService.js';
import { listFunnels } from '../src/features/funnels/funnelsService.js';
import { getPage, listPages } from '../src/features/cms/cmsService.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import type { Blueprint } from '../src/features/funnels/blueprints.js';
import type { GenerateFunnelResult } from '../src/features/funnels/generateService.js';

/** `POST /host/openwop-app/workflows/from-chain` (routes/workflows.ts). */
interface FromChainBody { workflowId: string; warnings?: string[] }
/** `GET /runs/:runId`: the fields this file reads. */
interface RunBody { status: string; error?: unknown }

let BASE = '';
let close: () => Promise<void>;
let n = 0;
const H = '/host/openwop-app';
const BLUEPRINT = 'funnels.blueprint.tripwire';

beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; close = h.close;
  delete process.env.OPENWOP_DEMO_MODE;
  for (const id of ['users', 'funnels', 'cms', 'campaign-brief', 'commerce']) await enableToggle(id, 'on');
});
afterAll(async () => { await close(); });

async function team() {
  const tenantId = `org:tw-${Date.now()}-${n++}`;
  const owner = makeClient(() => BASE);
  const ownerId = (await owner.post<{ user: { userId: string } }>(`${H}/test/login`, { email: uniqEmail('tw-o'), tenantId })).body.user.userId;
  const orgA = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Client A' })).body.orgId;
  const orgB = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Client B' })).body.orgId;
  const brief = await createBrief(tenantId, orgA, ownerId, { name: 'Landscape course', productName: 'Course', objective: 'Sell the starter course to beginners' } as never);
  await updateBrief(tenantId, brief.id, { status: 'confirmed' } as never);
  const product = async (orgId: string, name: string, price: number): Promise<string> => {
    const r = await owner.post<{ productId: string }>(`${H}/commerce/orgs/${encodeURIComponent(orgId)}/products`, { type: 'digital', name, price, currency: 'USD', description: `${name} — the description`, cost: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.productId;
  };
  const p = { entry: await product(orgA, 'Starter course', 7), bump: await product(orgA, 'Palette', 3), up: await product(orgA, 'Full course', 97), down: await product(orgA, 'Mini course', 27), foreign: await product(orgB, 'Other client', 9) };
  return { tenantId, owner, orgA, orgB, briefId: brief.id, p };
}
const gen = (c: Client, orgId: string, body: Record<string, unknown>) => c.post<GenerateFunnelResult>(`${H}/funnels/orgs/${encodeURIComponent(orgId)}/generate`, body);
async function settle(c: Client, tenantId: string, runId: string): Promise<{ status: string; error?: unknown }> {
  const wire = toWireRunId(runId, tenantId);
  await vi.waitFor(async () => { expect(['completed', 'failed', 'cancelled']).toContain((await c.get<RunBody | undefined>(`/runs/${wire}`)).body?.status); }, { timeout: 30_000, interval: 100 });
  return (await c.get<RunBody>(`/runs/${wire}`)).body;
}

describe('ADR 0948 — the tripwire blueprint', () => {
  it('is listed (its sub-chains are not) and instantiates through from-chain', async () => {
    const t = await team();
    const list = await t.owner.get<{ blueprints: Blueprint[] }>(`${H}/funnels/orgs/${encodeURIComponent(t.orgA)}/blueprints`);
    const ids = list.body.blueprints.map((b) => b.chainId);
    expect(ids).toEqual(expect.arrayContaining([BLUEPRINT, 'funnels.blueprint.lead-magnet']));
    expect(ids.filter((id) => id.startsWith('funnels.step.'))).toEqual([]);
    const inst = await t.owner.post<FromChainBody>(`${H}/workflows/from-chain`, { chainId: BLUEPRINT, params: { orgId: t.orgA, briefId: t.briefId, name: 'Gallery copy', productId: t.p.entry, upsellProductId: t.p.up, downsellProductId: t.p.down } });
    expect(inst.status, JSON.stringify(inst.body)).toBe(201);
    expect(inst.body.warnings ?? []).toEqual([]);
  });

  it('drafts five pages in review and ONE draft funnel with stepIds, offers and the upsell routing', async () => {
    const t = await team();
    const r = await gen(t.owner, t.orgA, { blueprintId: BLUEPRINT, briefId: t.briefId, params: { name: 'Landscape tripwire', productId: t.p.entry, bumpProductId: t.p.bump, upsellProductId: t.p.up, downsellProductId: t.p.down } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const final = await settle(t.owner, t.tenantId, r.body.runId);
    expect(final.status, JSON.stringify(final.error)).toBe('completed');
    const funnels = await listFunnels(t.tenantId, t.orgA);
    expect(funnels.map((f) => [f.name, f.status])).toEqual([['Landscape tripwire', 'draft']]);
    const steps = funnels[0]!.steps;
    expect(steps.map((s) => [s.stepId, s.kind])).toEqual([['sales', 'sales'], ['checkout', 'checkout'], ['upsell', 'upsell'], ['downsell', 'downsell'], ['thankyou', 'thankyou']]);
    expect(steps[0]!.offer).toBeUndefined();
    expect(steps[1]!.offer).toEqual({ productIds: [t.p.entry], bumpProductIds: [t.p.bump] });
    expect(steps[2]!.offer).toEqual({ productIds: [t.p.up], oneClickProductId: t.p.up });
    expect(steps[3]!.offer).toEqual({ productIds: [t.p.down], oneClickProductId: t.p.down });
    expect(steps[2]!.routing).toEqual([{ when: { outcome: 'accepted' }, goto: 'thankyou' }]);
    for (const s of steps) {
      const pg = await getPage(t.tenantId, t.orgA, s.pageId);
      expect(pg?.status, s.stepId).toBe('in_review');
      // Copy only: no price or product id reaches a page (the viewer sells from the offer).
      expect(JSON.stringify(pg?.sections)).not.toMatch(/\$|productId|prod[_:]/);
    }
  });

  it('another client\'s product is refused BEFORE anything is drafted: no run, no page, no funnel', async () => {
    const t = await team();
    const r = await gen(t.owner, t.orgA, { blueprintId: BLUEPRINT, briefId: t.briefId, params: { name: 'Wrong product', productId: t.p.entry, upsellProductId: t.p.up, downsellProductId: t.p.foreign } });
    expect(r.status, JSON.stringify(r.body)).toBe(404);
    expect(JSON.stringify(r.body)).toContain('offer_not_found');
    expect(await listFunnels(t.tenantId, t.orgA)).toEqual([]);
    expect(await listPages(t.tenantId, t.orgA)).toEqual([]);
  });

  it('a gallery copy with another client\'s product fails at check-offers before any page is drafted', async () => {
    const t = await team();
    const inst = await t.owner.post<FromChainBody>(`${H}/workflows/from-chain`, { chainId: BLUEPRINT, params: { orgId: t.orgA, briefId: t.briefId, name: 'Gallery wrong', productId: t.p.entry, upsellProductId: t.p.up, downsellProductId: t.p.foreign } });
    expect(inst.status, JSON.stringify(inst.body)).toBe(201);
    const run = await t.owner.post<{ runId: string }>('/runs', { workflowId: inst.body.workflowId, inputs: {} });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const fin = await vi.waitFor(async () => {
      const st = (await t.owner.get<RunBody>(`/runs/${run.body.runId}`)).body;
      expect(['completed', 'failed', 'cancelled']).toContain(st.status);
      return st;
    }, { timeout: 30_000, interval: 100 });
    expect(fin.status).toBe('failed');
    expect(JSON.stringify(fin.error)).toContain('offer_not_found');
    expect(await listPages(t.tenantId, t.orgA)).toEqual([]);
  });

  it('each copy model reads the brief and the product it sells, as closed projections', async () => {
    const t = await team();
    const before = ai.calls.length;
    const r = await gen(t.owner, t.orgA, { blueprintId: BLUEPRINT, briefId: t.briefId, params: { name: 'Read check', productId: t.p.entry, bumpProductId: t.p.bump, upsellProductId: t.p.up, downsellProductId: t.p.down } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await settle(t.owner, t.tenantId, r.body.runId)).status).toBe('completed');
    const calls = ai.calls.slice(before);
    const sentFor = (marker: string): string => {
      const c = calls.find((x) => JSON.stringify(x).includes(marker));
      expect(c, marker).toBeTruthy();
      return JSON.stringify(c!.messages);
    };
    const expected: Array<[string, string]> = [
      ['short sales page', 'Starter course'],
      ['copy above a checkout form', 'Starter course'],
      ['one-time offer page', 'Full course'],
      ['lighter, lower-commitment alternative', 'Mini course'],
    ];
    for (const [marker, productName] of expected) {
      const sent = sentFor(marker);
      expect(sent, marker).toContain('Landscape course'); // the brief
      expect(sent, marker).toContain(productName); // the product this step sells
      expect(sent, marker).toContain(`${productName} — the description`);
      // AGT-14 — through the real run, all of it sits in the fence and nothing follows it.
      const turn = calls.find((x) => JSON.stringify(x).includes(marker))!.messages.map((x) => String(x.content)).join('\n');
      const [lead, ...fenced] = turn.split('BEGIN UNTRUSTED CONTENT (from the campaign brief and product records)');
      expect(fenced, marker).toHaveLength(1);
      expect(turn.endsWith('\nEND UNTRUSTED CONTENT'), marker).toBe(true);
      for (const v of ['Landscape course', productName]) { expect(lead, marker).not.toContain(v); expect(fenced[0], marker).toContain(v); }
      for (const leak of ['"cost"', 'tenantId', 'createdBy', 'updatedAt', 'downloadAssetTokens', '"price"', t.tenantId]) {
        expect(sent, `${marker}: ${leak}`).not.toContain(leak);
      }
    }
    expect(sentFor('copy above a checkout form')).toContain('Palette'); // the bump
  });

  it('a gallery (from-chain) copy runs to completion', async () => {
    const t = await team();
    const inst = await t.owner.post<FromChainBody>(`${H}/workflows/from-chain`, { chainId: BLUEPRINT, params: { orgId: t.orgA, briefId: t.briefId, name: 'Gallery run', productId: t.p.entry, upsellProductId: t.p.up, downsellProductId: t.p.down } });
    expect(inst.status, JSON.stringify(inst.body)).toBe(201);
    const run = await t.owner.post<{ runId: string }>('/runs', { workflowId: inst.body.workflowId, inputs: {} });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const fin = await vi.waitFor(async () => {
      const st = (await t.owner.get<RunBody>(`/runs/${run.body.runId}`)).body;
      expect(['completed', 'failed', 'cancelled']).toContain(st.status);
      return st;
    }, { timeout: 30_000, interval: 100 });
    expect(fin.status, JSON.stringify(fin.error)).toBe('completed');
    const made = await listFunnels(t.tenantId, t.orgA);
    expect(made.map((f) => f.name)).toEqual(['Gallery run']);
    expect(made[0]!.steps[2]!.offer).toEqual({ productIds: [t.p.up], oneClickProductId: t.p.up });
  });
});
