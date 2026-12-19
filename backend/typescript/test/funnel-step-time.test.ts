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
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlanningApp, makeClient, enableToggle, uniqEmail } from './planningHarness.js';
import { createPage } from '../src/features/cms/cmsService.js';
import { createFunnel } from '../src/features/funnels/funnelsService.js';
import { rebuildFunnelStats, getFunnelStats, typicalStepTime, stepTimeBucket, STEP_TIME_BUCKETS_S } from '../src/features/funnels/funnelStats.js';
import { persistCollectedEvent } from '../src/features/cdp/visitorEventIndex.js';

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
