/**
 * unique-kill: backend/typescript/src/features/experiments/experimentsService.ts — a running experiment whose traffic split is broken left serving visitors after the split watch ran, or a healthy, promoting or other-client experiment stopped by it.
 *
 * Campaign Studio EXP-09 — the split watch.
 *
 * The claim: `stopBrokenSplits` stops every running Decide experiment of ONE
 * client whose split fails the plan's sample-ratio check; a stopped experiment
 * is no longer served; the row records what the check saw; nothing else in that
 * client and nothing in another client is touched; a second run changes
 * nothing; and a run acts only with the client's write floor.
 *
 * The broken split is 300 control / 100 treatment on a 50/50 plan (chi-square
 * 100 on 1 degree of freedom); the healthy one is 200 / 200 (chi-square 0).
 *
 * Sabotage (each run, each red): the watch judging but not stopping; stopping a
 * healthy experiment; not skipping a promoting one; reading every client's
 * experiments; `autoStop` rewritten on a second run; `autoStop` not recorded;
 * the surface using the read floor; the node missing from the pack; the chain
 * not binding `orgId`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Post-merge review of #7088: a notice-only send that fails must leave the row
// unmarked so the next pass tells again. `failSplitNotices.on` makes the split
// watch's emits throw; every other emit goes through untouched.
const failSplitNotices = vi.hoisted(() => ({ on: false }));
vi.mock('../src/notifications/emitter.js', async (orig) => {
  const real = await orig<typeof import('../src/notifications/emitter.js')>();
  return {
    ...real,
    getNotificationEmitter: () => {
      const e = real.getNotificationEmitter();
      return { ...e, emit: async (n: Parameters<typeof e.emit>[0]) => {
        if (failSplitNotices.on && n.type === 'experiments.split-broken') throw new Error('notification store unavailable');
        return e.emit(n);
      } };
    },
  };
});
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __putRawEventForTests } from '../src/features/analytics/analyticsService.js';
import { getExperimentRow, mutateExperimentRow } from '../src/host/experiments/store.js';
import { findRunningExperiment } from '../src/features/cms/pageExperimentsService.js';
import { createPage } from '../src/features/cms/cmsService.js';
import { createMember } from '../src/host/accessControlService.js';
import { stopBrokenSplits, SPLIT_WATCH_NOTICE_TYPE } from '../src/features/experiments/experimentsService.js';
import { isSplitWatchSweepRunning, startSplitWatchSweep, sweepSplitWatch } from '../src/features/experiments/splitWatchSweep.js';
import { listRunningDecideClients } from '../src/host/experiments/store.js';
import { buildExperimentsSurface } from '../src/features/experiments/surface.js';
import { defaultWorkflowChainPackRoots, expandChain, getChain, loadWorkflowChainPacks } from '../src/host/workflowChainPackLoader.js';

const WHY = { hypothesis: 'A shorter hero lifts signups', rationale: { evidence: 'Most visitors leave before the form.', change: 'A shorter hero section.', audience: 'New visitors.' } } as const;
const PLAN = { primaryMetric: { kind: 'conversion', name: 'signup' }, guardrails: [], baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, minDays: 7, maxDays: 30 };
const ARMS = [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }];

let BASE: string; let server: http.Server; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['experiments', 'analytics']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body { orgId?: string; user?: { userId: string }; experiment?: { experimentId: string; status: string }; splitWatch?: { mode: string; changedAt?: string }; changed?: boolean; notifications?: Array<{ type: string; title: string; message: string; actionUrl?: string; metadata?: Record<string, unknown> }> }
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; }
    return { status: res.status, body: ((await res.json().catch(() => ({}))) ?? {}) as Body };
  };
}
const X = (orgId: string, suffix = ''): string => `/host/openwop-app/experiments/orgs/${encodeURIComponent(orgId)}${suffix}`;

async function setup() {
  const tenantId = `org:exp09-${Date.now()}-${n++}`;
  const call = client();
  const login = await call('POST', '/host/openwop-app/test/login', { email: `exp09-${n++}@acme.test`, tenantId });
  const orgId = (await call('POST', '/host/openwop-app/orgs', { name: 'Client A' })).body.orgId!;
  const otherOrgId = (await call('POST', '/host/openwop-app/orgs', { name: 'Client B' })).body.orgId!;
  // A real user of the same tenant who is in neither client.
  const outsider = await client()('POST', '/host/openwop-app/test/login', { email: `exp09-out-${n++}@acme.test`, tenantId });
  return { tenantId, orgId, otherOrgId, call, userId: login.body.user!.userId, outsiderId: outsider.body.user!.userId };
}
type S = Awaited<ReturnType<typeof setup>>;

/** A launched 50/50 Decide experiment on its own page, with this many units per arm. */
async function running(s: S, orgId: string, control: number, b: number): Promise<{ id: string; pageId: string }> {
  const page = await createPage({ tenantId: s.tenantId, orgId, title: `LP ${n++}`, createdBy: 'u', sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
  const made = await s.call('POST', X(orgId, '/experiments'), { name: `Hero ${n}`, ...WHY, surface: { kind: 'cms.page', ref: page.pageId }, arms: ARMS });
  expect(made.status).toBe(201);
  const id = made.body.experiment!.experimentId;
  expect((await s.call('POST', X(orgId, `/experiments/${encodeURIComponent(id)}/lock`), { plan: PLAN })).status).toBe(200);
  expect((await s.call('POST', X(orgId, `/experiments/${encodeURIComponent(id)}/launch`))).body.experiment!.status).toBe('running');
  const ts = new Date().toISOString();
  const writes: Promise<void>[] = [];
  for (const [arm, units] of [['control', control], ['b', b]] as const) {
    for (let i = 0; i < units; i++) {
      writes.push(__putRawEventForTests({ eventId: `ev-${n++}`, tenantId: s.tenantId, orgId, type: 'pageview', ts, sessionKey: `${id}-${arm}-${i}`, experiment: { id, variant: arm, derived: true as const } }));
    }
  }
  await Promise.all(writes);
  return { id, pageId: page.pageId };
}

describe('stopBrokenSplits', () => {
  it('stops the broken one, records what it saw, stops serving it, and leaves the rest of the client and the other client alone', async () => {
    const s = await setup();
    const broken = await running(s, s.orgId, 300, 100);
    const healthy = await running(s, s.orgId, 200, 200);
    const promoting = await running(s, s.orgId, 300, 100);
    await mutateExperimentRow(s.tenantId, s.orgId, promoting.id, (row) => ({ ...row, promotion: { winner: 'b', holdoutPct: 2 } }));
    const elsewhere = await running(s, s.otherOrgId, 300, 100);
    // Before: the broken test is what its page serves.
    expect((await findRunningExperiment(s.tenantId, s.orgId, broken.pageId))?.experimentId).toBe(broken.id);

    const at = '2026-12-18T15:00:00.000Z';
    const out = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch', at);

    expect(out.checked).toBe(2);
    expect(out.stopped).toHaveLength(1);
    expect(out.stopped[0]).toMatchObject({ experimentId: broken.id, units: { control: 300, b: 100 } });
    // (300-200)^2/200 + (100-200)^2/200 = 100.
    expect(out.stopped[0]!.chiSquare).toBeCloseTo(100, 6);
    expect(out.stopped[0]!.pValue).toBeLessThan(0.001);
    expect(out.skipped).toEqual([{ experimentId: promoting.id, reason: 'promoting' }]);

    const row = await getExperimentRow(s.tenantId, s.orgId, broken.id);
    expect(row).toMatchObject({ status: 'stopped', autoStop: { reason: 'sample_ratio_mismatch', at, units: { control: 300, b: 100 } } });
    expect(typeof row!.stoppedAt).toBe('string');
    // Serving stopped: the page no longer has a running test to assign visitors to.
    expect(await findRunningExperiment(s.tenantId, s.orgId, broken.pageId)).toBeNull();

    for (const [orgId, e] of [[s.orgId, healthy], [s.orgId, promoting], [s.otherOrgId, elsewhere]] as const) {
      const kept = await getExperimentRow(s.tenantId, orgId, e.id);
      expect(kept, e.id).toMatchObject({ status: 'running' });
      expect(kept!.autoStop, e.id).toBeUndefined();
      expect((await findRunningExperiment(s.tenantId, orgId, e.pageId))?.experimentId, e.id).toBe(e.id);
    }

    // A second run finds nothing to do and does not rewrite the record.
    const again = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch', '2026-12-18T16:00:00.000Z');
    expect(again).toEqual({ checked: 1, stopped: [], noticed: [], mode: 'stop', notified: 0, skipped: [{ experimentId: promoting.id, reason: 'promoting' }] });
    expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.autoStop!.at).toBe(at);
  });

  it('a client with nothing running reports nothing', async () => {
    const s = await setup();
    expect(await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch')).toEqual({ checked: 0, stopped: [], noticed: [], mode: 'stop', notified: 0, skipped: [] });
  });
});

describe('through a workflow run', () => {
  it('a member\'s run stops the broken test; a non-member\'s run is refused and stops nothing', async () => {
    const s = await setup();
    const broken = await running(s, s.orgId, 300, 100);
    const outsider = buildExperimentsSurface({ tenantId: s.tenantId, actingUserId: s.outsiderId });
    await expect(outsider.splitWatch!({ orgId: s.orgId })).rejects.toMatchObject({ httpStatus: 403 });
    expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.status).toBe('running');

    const member = buildExperimentsSurface({ tenantId: s.tenantId, actingUserId: s.userId });
    const out = await member.splitWatch!({ orgId: s.orgId }) as { stopped: Array<{ experimentId: string }> };
    expect(out.stopped.map((x) => x.experimentId)).toEqual([broken.id]);
    expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.status).toBe('stopped');
    await expect(member.splitWatch!({})).rejects.toMatchObject({ httpStatus: 400 });
  });

  it('the pack ships the node as a side effect, and the chain loads and binds the client', async () => {
    const pack = await import('../../../packs/feature.experiments.nodes/index.mjs') as { nodes?: Record<string, unknown>; default?: { nodes?: Record<string, unknown> } };
    const nodes = pack.nodes ?? pack.default?.nodes ?? {};
    expect(typeof nodes['feature.experiments.nodes.split-watch']).toBe('function');

    const { errors } = loadWorkflowChainPacks({ roots: defaultWorkflowChainPackRoots() });
    expect(errors.filter((e) => /experiments/.test(e.pack))).toEqual([]);
    const found = getChain('experiments.split-watch');
    expect(found?.packName).toBe('core.openwop.workflows.experiments');
    const def = expandChain(found!.chain, { params: { orgId: 'org-1' } });
    expect(def.nodes).toHaveLength(1);
    // The loader reduces `typeId@x.y.z` to the bare id and records the pin (ADR 0766 D1).
    expect(def.nodes[0]!.typeId).toBe('feature.experiments.nodes.split-watch');
    expect(found!.chain.nodePins?.['feature.experiments.nodes.split-watch']).toBe('1.0.0');
    expect(def.nodes[0]!.inputs).toEqual({ orgId: 'org-1' });
    expect(JSON.stringify(expandChain(found!.chain, { params: { orgId: 'org-1' } }))).toBe(JSON.stringify(def));
  });
});

// EXP-09 follow-up (user decision 2026-12-19) — hourly for every client, the owner
// told, a client may choose notice only. Red when: notice-only still stops; the
// owner is not told, or told twice; someone outside the client is told; the
// setting is not kept or a bad one accepted; the hourly pass runs twice in one
// hour, skips a client, or reads a workspace with Experiments off; boot does
// not start it.
describe('EXP-09 — hourly for every client, the owner told, notice only by choice', () => {
  const noticesOf = async (s: S): Promise<NonNullable<Body['notifications']>> =>
    ((await s.call('GET', '/host/openwop-app/notifications')).body.notifications ?? []).filter((x) => x.type === SPLIT_WATCH_NOTICE_TYPE);

  it('stop (the default): the owner is told once, with a link to the test', async () => {
    const s = await setup();
    const broken = await running(s, s.orgId, 300, 100);
    const out = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch');
    expect([out.mode, out.stopped.length, out.notified]).toEqual(['stop', 1, 1]);
    const told = await noticesOf(s);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: expect.stringMatching(/^Test stopped: /), actionUrl: `/experiments/${encodeURIComponent(broken.id)}?org=${encodeURIComponent(s.orgId)}`, metadata: { experimentId: broken.id, orgId: s.orgId, action: 'stopped' } });
    expect(told[0]!.message).toMatch(/control 300, b 100/);
    await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch');
    expect(await noticesOf(s)).toHaveLength(1);
  });

  it('notice only: the test keeps running, its owner is told once, and an owner outside the client is not told', async () => {
    const s = await setup();
    expect((await s.call('GET', X(s.orgId, '/split-watch'))).body.splitWatch).toEqual({ mode: 'stop' });
    for (const bad of [{}, { mode: 'pause' }, { mode: 'notify', extra: 1 }]) expect((await s.call('PUT', X(s.orgId, '/split-watch'), bad)).status, JSON.stringify(bad)).toBe(400);
    const set = await s.call('PUT', X(s.orgId, '/split-watch'), { mode: 'notify' });
    expect([set.status, set.body.splitWatch?.mode, set.body.changed]).toEqual([200, 'notify', true]);
    expect((await s.call('PUT', X(s.orgId, '/split-watch'), { mode: 'notify' })).body.changed).toBe(false);
    // The outsider (in neither client) can neither read nor change it.
    const outsider = client();
    await outsider('POST', '/host/openwop-app/test/login', { email: `exp09-o2-${n++}@acme.test`, tenantId: s.tenantId });
    const outsiderPut = await outsider('PUT', X(s.orgId, '/split-watch'), { mode: 'stop' });
    expect([outsiderPut.status, (outsiderPut.body as { error?: string }).error]).toEqual([403, 'forbidden_scope']);
    // A client member who may only read can see the choice, not change it.
    const viewer = client();
    const v = await viewer('POST', '/host/openwop-app/test/login', { email: `exp09-v-${n++}@acme.test`, tenantId: s.tenantId });
    await createMember({ tenantId: s.tenantId, orgId: s.orgId, subject: v.body.user!.userId, displayName: 'viewer', roles: ['viewer'] });
    expect((await viewer('GET', X(s.orgId, '/split-watch'))).body.splitWatch?.mode).toBe('notify');
    const denied = await viewer('PUT', X(s.orgId, '/split-watch'), { mode: 'stop' });
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect((await s.call('GET', X(s.orgId, '/split-watch'))).body.splitWatch?.mode).toBe('notify');

    const broken = await running(s, s.orgId, 300, 100);
    const at = '2026-12-19T15:00:00.000Z';
    const out = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch', at);
    expect([out.mode, out.stopped, out.noticed.map((x) => x.experimentId), out.notified]).toEqual(['notify', [], [broken.id], 1]);
    const row = await getExperimentRow(s.tenantId, s.orgId, broken.id);
    expect(row).toMatchObject({ status: 'running', splitNotice: { reason: 'sample_ratio_mismatch', at, units: { control: 300, b: 100 } } });
    expect(row!.autoStop).toBeUndefined();
    expect((await findRunningExperiment(s.tenantId, s.orgId, broken.pageId))?.experimentId).toBe(broken.id);
    const told = await noticesOf(s);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: expect.stringMatching(/^Broken split: /), metadata: { action: 'noticed' } });
    // Told once.
    const again = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch');
    expect([again.noticed, again.notified]).toEqual([[], 0]);
    expect(await noticesOf(s)).toHaveLength(1);

    // An owner who can no longer read the client is not told: the test made by
    // someone outside the other client is stopped there, and nobody is told.
    const theirs = await running(s, s.otherOrgId, 300, 100);
    await mutateExperimentRow(s.tenantId, s.otherOrgId, theirs.id, (r) => ({ ...r, createdBy: s.outsiderId }));
    const elsewhere = await stopBrokenSplits(s.tenantId, s.otherOrgId, 'user:watch');
    expect([elsewhere.stopped.length, elsewhere.notified]).toEqual([1, 0]);
  });

  it('notice only, owner who cannot be told: the workspace admins are told instead, and the notice is recorded', async () => {
    const s = await setup();
    expect((await s.call('PUT', X(s.otherOrgId, '/split-watch'), { mode: 'notify' })).status).toBe(200);
    const theirs = await running(s, s.otherOrgId, 300, 100);
    await mutateExperimentRow(s.tenantId, s.otherOrgId, theirs.id, (r) => ({ ...r, createdBy: s.outsiderId }));
    const out = await stopBrokenSplits(s.tenantId, s.otherOrgId, 'user:watch');
    expect([out.mode, out.stopped, out.noticed.map((x) => x.experimentId), out.notified]).toEqual(['notify', [], [theirs.id], 1]);
    expect((await getExperimentRow(s.tenantId, s.otherOrgId, theirs.id))).toMatchObject({ status: 'running', splitNotice: { reason: 'sample_ratio_mismatch' } });
    // The workspace's admin (the person who made the workspace) is told, with the link.
    const told = await noticesOf(s);
    expect(told.filter((x) => x.metadata?.experimentId === theirs.id)).toHaveLength(1);
    expect(told.find((x) => x.metadata?.experimentId === theirs.id)).toMatchObject({ title: expect.stringMatching(/^Broken split: /), metadata: { action: 'noticed', orgId: s.otherOrgId } });
  });

  it('notice only, the send fails: nothing is recorded, so the next pass tells and records it', async () => {
    const s = await setup();
    expect((await s.call('PUT', X(s.orgId, '/split-watch'), { mode: 'notify' })).status).toBe(200);
    const broken = await running(s, s.orgId, 300, 100);
    failSplitNotices.on = true;
    try {
      const failed = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch');
      expect([failed.noticed, failed.notified, failed.skipped]).toEqual([[], 0, [{ experimentId: broken.id, reason: 'notice_failed' }]]);
      expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.splitNotice, 'an untold notice is not recorded').toBeUndefined();
    } finally { failSplitNotices.on = false; }
    const retried = await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch');
    expect([retried.noticed.map((x) => x.experimentId), retried.notified]).toEqual([[broken.id], 1]);
    expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.splitNotice).toMatchObject({ reason: 'sample_ratio_mismatch' });
    expect(await noticesOf(s)).toHaveLength(1);
  });

  it('the hourly pass: started at boot, once per hour, every client of a workspace with Experiments on', async () => {
    expect(isSplitWatchSweepRunning()).toBe(true);
    const s = await setup();
    const a = await running(s, s.orgId, 300, 100);
    const b = await running(s, s.otherOrgId, 300, 100);
    const clients = await listRunningDecideClients(1);
    for (const orgId of [s.orgId, s.otherOrgId]) expect(clients).toContainEqual({ tenantId: s.tenantId, orgId });
    // Experiments off: the pass claims its hour but checks nobody.
    const d = getToggleDefault('experiments')!;
    const hour = Date.parse('2031-01-01T05:10:00.000Z');
    await saveConfig({ ...d, status: 'off' }, 'test');
    try {
      const off = await sweepSplitWatch(hour);
      expect([off.claimed, off.clients]).toEqual([true, 0]);
    } finally { await saveConfig({ ...d, status: 'on' }, 'test'); }
    expect((await getExperimentRow(s.tenantId, s.orgId, a.id))!.status).toBe('running');
    // The same hour is not run twice; the next hour is.
    expect((await sweepSplitWatch(hour + 60_000)).claimed).toBe(false);
    const on = await sweepSplitWatch(hour + 3_600_000);
    expect(on.claimed).toBe(true);
    expect(on.stopped).toBeGreaterThanOrEqual(2);
    for (const [orgId, e] of [[s.orgId, a], [s.otherOrgId, b]] as const) expect((await getExperimentRow(s.tenantId, orgId, e.id))!.status, e.id).toBe('stopped');
    // Nothing running there now, so neither client is listed.
    const after = await listRunningDecideClients();
    expect(after.filter((c) => c.tenantId === s.tenantId)).toEqual([]);
  });

  it('a freshly started watch runs its first pass soon after boot, not an hour later', async () => {
    const s = await setup();
    const broken = await running(s, s.orgId, 300, 100);
    // Restart the boot-started daemon with no first-tick delay. The interval is
    // still an hour, so only the first tick can stop this test in time.
    startSplitWatchSweep().stop();
    startSplitWatchSweep({ firstTickMs: 0 });
    await vi.waitFor(async () => {
      expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.status).toBe('stopped');
    }, { timeout: 10_000, interval: 100 });
  });
});

