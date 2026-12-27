/**
 * unique-kill: backend/typescript/src/features/funnels/funnelStats.ts — funnel step time measured from the last view, counting a completion stamped before its view, or shown under the minimum sample
 *
 * Campaign Studio ANL-04 (part) — how long a funnel step takes.
 *
 * Each cohort completion is timed from the visitor's FIRST view of the step to
 * their FIRST completion of it and counted into fixed ranges; the stats route
 * reports the range the median falls in, and nothing under five timed completions.
 *
 * Sabotages (each run, each red): timing from the LAST view reds 1; timing a
 * completion stamped before its view reds 2; the minimum sample removed reds 3;
 * the upper median used reds 4.
 *
 * ADR 1322 D3 — the same counts split by device class and source word. Sabotages:
 * dropping `device` from the step event reds 5; taking the split from the LAST view
 * reds 6; counting an untagged view as desktop reds 6; accepting both filters reds 5.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlanningApp, makeClient, enableToggle, uniqEmail } from './planningHarness.js';
import { createPage } from '../src/features/cms/cmsService.js';
import { createFunnel } from '../src/features/funnels/funnelsService.js';
import { rebuildFunnelStats, getFunnelStats, typicalStepTime, stepTimeBucket, STEP_TIME_BUCKETS_S } from '../src/features/funnels/funnelStats.js';
import { persistCollectedEvent } from '../src/features/cdp/visitorEventIndex.js';
import { listCollectedEvents } from '../src/features/cdp/collectService.js';

interface StatsBody { steps: Array<{ stepId: string; completions: number; typicalTime: { timed: number; bucket: number | null; fromSeconds: number | null; toSeconds: number | null } }> }

let BASE = '';
let close: () => Promise<void>;
let n = 0;
const H = '/host/openwop-app';

beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; close = h.close;
  for (const id of ['users', 'funnels', 'cms', 'cdp']) await enableToggle(id, 'on');
});
afterAll(async () => { await close(); });

async function team() {
  const tenantId = `org:anl04-${Date.now()}-${n++}`;
  const owner = makeClient(() => BASE);
  const ownerId = (await owner.post<{ user: { userId: string } }>(`${H}/test/login`, { email: uniqEmail('anl04'), tenantId })).body.user.userId;
  const orgId = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Client' })).body.orgId;
  const page = await createPage({ tenantId, orgId, title: 'Opt-in', createdBy: ownerId });
  const funnel = await createFunnel({ tenantId, orgId, createdBy: ownerId, name: `Timed ${n}`, steps: [{ stepId: 'optin', kind: 'optin', name: 'Opt-in', pageId: page.pageId }] });
  let e = 0;
  const evt = (type: 'view' | 'complete', at: string, visitor: string) => persistCollectedEvent({
    eventId: `evt:anl04-${n}-${e++}`, tenantId,
    eventType: type === 'view' ? 'funnel.step_viewed' : 'funnel.step_completed',
    payload: { orgId, funnelId: funnel.funnelId, stepId: 'optin', visitor }, piiFields: [], at,
  });
  const read = async () => {
    await rebuildFunnelStats(tenantId, orgId);
    const days = await getFunnelStats(tenantId, orgId, funnel.funnelId);
    const stats = await owner.get<StatsBody>(`${H}/funnels/orgs/${encodeURIComponent(orgId)}/funnels/${funnel.funnelId}/stats`);
    expect(stats.status, JSON.stringify(stats.body)).toBe(200);
    return { days, step: stats.body.steps.find((s) => s.stepId === 'optin')! };
  };
  return { evt, read };
}
const T = (hms: string, day = '2026-11-02') => `${day}T${hms}.000Z`;

describe('ANL-04 — time to complete a step', () => {
  it('1. timed from the FIRST view to the FIRST completion, on the view day', async () => {
    const t = await team();
    // Five visitors, each 45 s from first view to first completion (the 30–60 s range).
    for (const v of ['a', 'b', 'c', 'd', 'e']) {
      await t.evt('view', T('10:00:00'), v);
      await t.evt('view', T('10:00:40'), v); // a second look must not restart the clock
      await t.evt('complete', T('10:00:45'), v);
      await t.evt('complete', T('10:30:00'), v); // nor a repeat completion stretch it
    }
    const { days, step } = await t.read();
    const b = stepTimeBucket(45_000);
    expect(STEP_TIME_BUCKETS_S[b]).toBe(60);
    const want = [0, 0, 0, 0, 0, 0, 0, 0]; want[b] = 5;
    expect(days).toHaveLength(1);
    expect(days[0]!.steps.optin!.timeBuckets).toEqual(want);
    expect(step.typicalTime).toEqual({ timed: 5, bucket: b, fromSeconds: 30, toSeconds: 60 });
  });

  it('2. a completion stamped before its view, or with no tracked view, is counted but never timed', async () => {
    const t = await team();
    for (const v of ['a', 'b', 'c', 'd', 'e']) { await t.evt('view', T('09:00:00'), v); await t.evt('complete', T('09:00:05'), v); }
    await t.evt('complete', T('08:59:00'), 'early'); await t.evt('view', T('09:00:00'), 'early'); // skewed clock
    await t.evt('complete', T('09:10:00'), 'ghost'); // no view at all → unattributed
    const { days, step } = await t.read();
    const cell = days[0]!.steps.optin!;
    expect(cell.completions).toBe(6);
    expect(cell.unattributed).toBe(1);
    expect(cell.timeBuckets!.reduce((x, y) => x + y, 0)).toBe(5);
    expect(step.typicalTime).toMatchObject({ timed: 5, bucket: 0, fromSeconds: 0, toSeconds: 10 });
  });

  it('3. under five timed completions the route says how many, and no time', async () => {
    const t = await team();
    for (const v of ['a', 'b', 'c', 'd']) { await t.evt('view', T('09:00:00'), v); await t.evt('complete', T('09:01:30'), v); }
    const { step } = await t.read();
    expect(step.completions).toBe(4);
    expect(step.typicalTime).toEqual({ timed: 4, bucket: null, fromSeconds: null, toSeconds: null });
  });

  it('4. the range is the median one; one overnight return does not set it; old rows read as not measured', () => {
    // 3 under 10 s, 2 in 10–30 s, 1 over an hour: the 3rd of 6 is still under 10 s.
    expect(typicalStepTime([3, 2, 0, 0, 0, 0, 0, 1])).toEqual({ timed: 6, bucket: 0, fromSeconds: 0, toSeconds: 10 });
    // An even split takes the LOWER middle value's range.
    expect(typicalStepTime([3, 3, 0, 0, 0, 0, 0, 0])).toMatchObject({ bucket: 0 });
    expect(typicalStepTime([0, 0, 0, 0, 0, 0, 0, 5])).toEqual({ timed: 5, bucket: 7, fromSeconds: 3600, toSeconds: null });
    expect(typicalStepTime(undefined)).toEqual({ timed: 0, bucket: null, fromSeconds: null, toSeconds: null });
    expect(stepTimeBucket(9_999)).toBe(0);
    expect(stepTimeBucket(10_000)).toBe(1);
    expect(stepTimeBucket(3_600_000)).toBe(7);
  });
});

describe('ADR 1322 D3 (ANL-04) — step counts by device and by source', () => {
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
  const visit = (path: string, ua: string) => fetch(`${BASE}${path}`, { headers: { 'user-agent': ua } }).then(async (r) => ({ status: r.status, body: await r.json() as unknown }));
  type SplitBody = { steps: Array<{ stepId: string; views: number; completions: number; conversion: number | null }>; split: { by: string; value: string; notMeasuredViews: number } };

  it('5. a public visitor\'s views and completion land under their device and source; nothing else is stored', async () => {
    const tenantId = `org:anl04s-${Date.now()}-${n++}`;
    const owner = makeClient(() => BASE);
    await owner.post(`${H}/test/login`, { email: uniqEmail('anl04s'), tenantId });
    const orgId = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Client' })).body.orgId;
    const o = encodeURIComponent(orgId);
    const pages: string[] = [];
    for (const title of ['Opt-in', 'Thanks']) {
      const p = await owner.post<{ pageId: string }>(`${H}/cms/orgs/${o}/pages`, { title, sections: [] });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      await owner.post(`${H}/cms/orgs/${o}/pages/${p.body.pageId}/publish`);
      pages.push(p.body.pageId);
    }
    const created = await owner.post<{ funnel: { funnelId: string; slug: string; steps: Array<{ stepId: string }> } }>(`${H}/funnels/orgs/${o}/funnels`, {
      name: 'Split', slug: `split-${n}`, steps: [{ kind: 'optin', pageId: pages[0] }, { kind: 'thankyou', pageId: pages[1] }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { funnelId, slug, steps } = created.body.funnel;
    expect((await owner.post(`${H}/funnels/orgs/${o}/funnels/${funnelId}/publish`)).status).toBe(200);
    const [s1, s2] = [steps[0]!.stepId, steps[1]!.stepId];
    const pub = `${H}/public/${o}/funnels/${encodeURIComponent(slug)}`;

    // A phone visitor from a paid ad views step 1, completes it, views step 2.
    expect((await visit(`${pub}?vk=vk-phone&utm_source=google&utm_medium=cpc`, IPHONE)).status).toBe(200);
    expect((await visit(`${pub}/next?from=${s1}&vk=vk-phone&utm_source=google&utm_medium=cpc`, IPHONE)).status).toBe(200);
    // A computer visitor from a search engine (host only) views step 1 and leaves.
    expect((await visit(`${pub}?vk=vk-mac&ref=www.google.com`, MAC)).status).toBe(200);

    // The events carry the class and the word, never the agent or the host.
    const json = JSON.stringify((await listCollectedEvents(tenantId, 100)).map((e) => e.payload));
    for (const s of ['iPhone', 'Macintosh', 'www.google.com']) expect(json).not.toContain(s);

    expect((await owner.post(`${H}/funnels/orgs/${o}/funnels/${funnelId}/stats/rebuild`)).status).toBe(200);
    const read = async (q: string) => owner.get<SplitBody>(`${H}/funnels/orgs/${o}/funnels/${funnelId}/stats?${q}`);
    const phone = await read('device=mobile');
    expect(phone.status, JSON.stringify(phone.body)).toBe(200);
    expect(phone.body.split).toEqual({ by: 'device', value: 'mobile', notMeasuredViews: 0 });
    expect(phone.body.steps.map((s) => [s.stepId, s.views, s.completions])).toEqual([[s1, 1, 1], [s2, 1, 0]]);
    const mac = await read('device=desktop');
    expect(mac.body.steps.map((s) => [s.stepId, s.views, s.completions])).toEqual([[s1, 1, 0], [s2, 0, 0]]);
    expect((await read('source=paid')).body.steps[0]).toMatchObject({ views: 1, completions: 1, conversion: 1 });
    expect((await read('source=search')).body.steps[0]).toMatchObject({ views: 1, completions: 0, conversion: 0 });
    expect((await read('source=direct')).body.steps[0]).toMatchObject({ views: 0, conversion: null });
    // One at a time, from the closed sets.
    expect((await read('device=mobile&source=paid')).status).toBe(400);
    expect((await read('device=watch')).status).toBe(400);
    expect((await read('source=newsletter')).status).toBe(400);
  });

  it('6. the split follows the FIRST view; a view with no tag is counted as not measured, never as a word', async () => {
    const tenantId = `org:anl04t-${Date.now()}-${n++}`;
    const owner = makeClient(() => BASE);
    await owner.post(`${H}/test/login`, { email: uniqEmail('anl04t'), tenantId });
    const orgId = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Client' })).body.orgId;
    const page = await createPage({ tenantId, orgId, title: 'Opt-in', createdBy: 'u' });
    const funnel = await createFunnel({ tenantId, orgId, createdBy: 'u', name: `Split ${n}`, steps: [{ stepId: 'optin', kind: 'optin', name: 'Opt-in', pageId: page.pageId }] });
    let e = 0;
    const evt = (type: 'view' | 'complete', at: string, visitor: string, tag: Record<string, string> = {}) => persistCollectedEvent({
      eventId: `evt:anl04t-${n}-${e++}`, tenantId,
      eventType: type === 'view' ? 'funnel.step_viewed' : 'funnel.step_completed',
      payload: { orgId, funnelId: funnel.funnelId, stepId: 'optin', visitor, ...tag }, piiFields: [], at,
    });
    // First on a phone from email, back later on a computer: one view, under phone + email.
    await evt('view', T('09:00:00'), 'a', { device: 'mobile', source: 'email' });
    await evt('view', T('18:00:00'), 'a', { device: 'desktop', source: 'direct' });
    await evt('complete', T('18:01:00'), 'a', { device: 'desktop', source: 'direct' });
    // A view from before splits existed, and one naming a word outside the set.
    await evt('view', T('10:00:00'), 'old');
    await evt('view', T('10:00:00'), 'odd', { device: 'smartwatch', source: 'carrier-pigeon' });
    await rebuildFunnelStats(tenantId, orgId);
    const cell = (await getFunnelStats(tenantId, orgId, funnel.funnelId))[0]!.steps.optin!;
    expect(cell.views).toBe(3);
    expect(cell.byDevice).toEqual({ mobile: { views: 1, completions: 1 } });
    expect(cell.bySource).toEqual({ email: { views: 1, completions: 1 } });
    const r = await owner.get<SplitBody>(`${H}/funnels/orgs/${encodeURIComponent(orgId)}/funnels/${funnel.funnelId}/stats?device=desktop`);
    expect(r.body.steps[0]).toMatchObject({ views: 0, completions: 0 });
    expect(r.body.split.notMeasuredViews).toBe(2);
  });
});
