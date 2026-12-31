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
 *
 * The hourly pass also keeps each ended test's outcome (EXP-20, ADR 0949 D14): the
 * last describe.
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
import { isSplitWatchSweepRunning, outcomeBatch, startSplitWatchSweep, sweepSplitWatch } from '../src/features/experiments/splitWatchSweep.js';
import { listRunningDecideClients } from '../src/host/experiments/store.js';
import { outcomeFromVerdict, OUTCOME_SETTLE_DAYS, recordOutcome, settleOutcome } from '../src/host/experiments/outcome.js';
import { decideVerdict, lockPlan, parsePlanInput } from '../src/host/experiments/decide.js';
import { CONVERSION_WINDOW_DAYS } from '../src/features/cms/experimentConversions.js';
import type { ExperimentOutcome } from '../src/host/experiments/types.js';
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

interface ExperimentBody { experimentId: string; status: string; outcome?: ExperimentOutcome; outcomeHidden?: boolean }
interface Body { orgId?: string; user?: { userId: string }; experiment?: ExperimentBody; experiments?: ExperimentBody[]; splitWatch?: { mode: string; changedAt?: string }; changed?: boolean; notifications?: Array<{ type: string; title: string; message: string; actionUrl?: string; metadata?: Record<string, unknown> }> }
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

/** A conversion joined to its visitor by key, as the server records one. */
const convert = (s: S, orgId: string, sessionKey: string, ts: string): Promise<void> =>
  __putRawEventForTests({ eventId: `ev-${n++}`, tenantId: s.tenantId, orgId, type: 'conversion', name: 'signup', ts, sessionKey });

/** A launched 50/50 Decide experiment on its own page, with this many units per arm. */
async function running(s: S, orgId: string, control: number, b: number, opts: { plan?: typeof PLAN; converted?: { control: number; b: number } } = {}): Promise<{ id: string; pageId: string }> {
  const page = await createPage({ tenantId: s.tenantId, orgId, title: `LP ${n++}`, createdBy: 'u', sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
  const made = await s.call('POST', X(orgId, '/experiments'), { name: `Hero ${n}`, ...WHY, surface: { kind: 'cms.page', ref: page.pageId }, arms: ARMS });
  expect(made.status).toBe(201);
  const id = made.body.experiment!.experimentId;
  expect((await s.call('POST', X(orgId, `/experiments/${encodeURIComponent(id)}/lock`), { plan: opts.plan ?? PLAN })).status).toBe(200);
  expect((await s.call('POST', X(orgId, `/experiments/${encodeURIComponent(id)}/launch`))).body.experiment!.status).toBe('running');
  const ts = new Date().toISOString();
  const writes: Promise<void>[] = [];
  for (const [arm, units] of [['control', control], ['b', b]] as const) {
    for (let i = 0; i < units; i++) {
      writes.push(__putRawEventForTests({ eventId: `ev-${n++}`, tenantId: s.tenantId, orgId, type: 'pageview', ts, sessionKey: `${id}-${arm}-${i}`, experiment: { id, variant: arm, derived: true as const } }));
      if (i < (opts.converted?.[arm] ?? 0)) writes.push(convert(s, orgId, `${id}-${arm}-${i}`, ts));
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


// Campaign Studio EXP-20 / ADR 0949 D14 — every ended test keeps its outcome. Red when:
// a loss is stored as a win, or not stored; abandoning a lost test hides the loss; a
// late conversion is ignored, or still counts after the outcome is final; a test
// stopped outside the service never gets one; a promoted test is judged on its moved
// traffic; the list shows a page test's outcome to someone without Analytics.
describe('EXP-20 — an ended test keeps its outcome', () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // A large effect, so a call needs few visitors.
  const BIG = { ...PLAN, baselineRate: 0.5, mde: 0.3 };
  /** 80% against 40%: the original wins clearly. Backdated past the plan's minimum days. */
  const losing = async (s: S): Promise<{ id: string; pageId: string }> => {
    const e = await running(s, s.orgId, 200, 200, { plan: BIG, converted: { control: 160, b: 80 } });
    await mutateExperimentRow(s.tenantId, s.orgId, e.id, (row) => ({ ...row, startedAt: new Date(Date.now() - 8 * DAY).toISOString() }));
    return e;
  };
  const outcomeOf = async (s: S, id: string): Promise<ExperimentOutcome | undefined> => (await getExperimentRow(s.tenantId, s.orgId, id))!.outcome;
  const E = (s: S, id: string, leaf = ''): string => X(s.orgId, `/experiments/${encodeURIComponent(id)}${leaf}`);

  it('a stop stores the loss, the list carries it, and abandoning the test afterwards does not hide it', async () => {
    const s = await setup();
    const e = await losing(s);
    const stopped = await s.call('POST', E(s, e.id, '/stop'));
    expect(stopped.body.experiment).toMatchObject({ status: 'stopped', outcome: { kind: 'lost', arm: 'b', planIntact: true, final: false, cellsHash: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(stopped.body.experiment!.outcome!.delta).toBeCloseTo(-0.4, 6);
    expect(stopped.body.experiment!.outcome!.range![1]).toBeLessThan(0);
    const listed = (await s.call('GET', X(s.orgId, '/experiments'))).body.experiments!;
    expect(listed.find((x) => x.experimentId === e.id)?.outcome?.kind).toBe('lost');

    const gone = await s.call('POST', E(s, e.id, '/abandon'));
    expect(gone.body.experiment).toMatchObject({ status: 'abandoned', outcome: { kind: 'lost', final: true } });
  });

  it('without Analytics a page test\'s outcome is left out, and the row says so', async () => {
    const s = await setup();
    const e = await losing(s);
    await s.call('POST', E(s, e.id, '/stop'));
    const d = getToggleDefault('analytics')!;
    await saveConfig({ ...d, status: 'off' }, 'test');
    try {
      const listed = (await s.call('GET', X(s.orgId, '/experiments'))).body.experiments!.find((x) => x.experimentId === e.id)!;
      expect([listed.outcome, listed.outcomeHidden]).toEqual([undefined, true]);
      const one = (await s.call('GET', E(s, e.id))).body.experiment!;
      expect([one.outcome, one.outcomeHidden]).toEqual([undefined, true]);
      // A workflow run reads under the same rule, on every op that returns the row.
      const run = buildExperimentsSurface({ tenantId: s.tenantId, actingUserId: s.userId });
      const viaList = (await run.list!({ orgId: s.orgId }) as { experiments: ExperimentBody[] }).experiments.find((x) => x.experimentId === e.id)!;
      const viaGet = (await run.get!({ orgId: s.orgId, experimentId: e.id }) as { experiment: ExperimentBody }).experiment;
      const viaStop = (await run.stop!({ orgId: s.orgId, experimentId: e.id }) as { experiment: ExperimentBody }).experiment;
      for (const x of [viaList, viaGet, viaStop]) expect([x.outcome, x.outcomeHidden]).toEqual([undefined, true]);
    } finally { await saveConfig({ ...d, status: 'on' }, 'test'); }
    expect((await s.call('GET', E(s, e.id))).body.experiment!.outcome?.kind).toBe('lost');
    const allowed = buildExperimentsSurface({ tenantId: s.tenantId, actingUserId: s.userId });
    expect((await allowed.get!({ orgId: s.orgId, experimentId: e.id }) as { experiment: ExperimentBody }).experiment.outcome?.kind).toBe('lost');
  });

  it('the hourly pass: finds a test stopped elsewhere, takes late conversions at most daily, and settles after the window', async () => {
    const s = await setup();
    const e = await losing(s);
    const at = Date.now();
    // Stopped by its surface, not through the service (a funnel step removed, a page route).
    await mutateExperimentRow(s.tenantId, s.orgId, e.id, (row) => ({ ...row, status: 'stopped', stoppedAt: new Date(at).toISOString() }));
    expect(await outcomeOf(s, e.id)).toBeUndefined();
    expect((await sweepSplitWatch(at + 2 * HOUR)).outcomes).toBeGreaterThanOrEqual(1);
    expect(await outcomeOf(s, e.id)).toMatchObject({ kind: 'lost', final: false });

    // 80 of b's visitors convert late: both arms are now at 80%.
    await Promise.all(Array.from({ length: 80 }, (_, i) => convert(s, s.orgId, `${e.id}-b-${80 + i}`, new Date(at + DAY).toISOString())));
    await sweepSplitWatch(at + 4 * HOUR);
    expect((await outcomeOf(s, e.id))!.kind, 'worked out less than a day ago').toBe('lost');
    await sweepSplitWatch(at + 27 * HOUR);
    const later = (await outcomeOf(s, e.id))!;
    expect(later).toMatchObject({ kind: 'no_clear_difference', final: false });
    expect(later.delta).toBeCloseTo(0, 6);

    await sweepSplitWatch(at + (OUTCOME_SETTLE_DAYS + 1) * DAY);
    const settled = (await outcomeOf(s, e.id))!;
    expect(settled).toMatchObject({ kind: 'no_clear_difference', final: true });
    await sweepSplitWatch(at + (OUTCOME_SETTLE_DAYS + 3) * DAY);
    expect(await outcomeOf(s, e.id)).toEqual(settled);
  });

  it('a promoted test keeps the result it was promoted on; one still ramping has none yet', async () => {
    const s = await setup();
    // 300 / 100 on a 50/50 plan: judged on these counts it would read as a broken split.
    const e = await running(s, s.orgId, 300, 100);
    const now = new Date().toISOString();
    await mutateExperimentRow(s.tenantId, s.orgId, e.id, (row) => ({ ...row, promotion: { winner: 'b', holdoutPct: 2 }, promotionGate: { winner: 'b', planHash: row.plan!.planHash, cellsHash: 'gate-hash', checkedAt: now } }));
    expect(await recordOutcome(s.tenantId, s.orgId, e.id, now)).toBeNull();
    await mutateExperimentRow(s.tenantId, s.orgId, e.id, (row) => ({ ...row, promotion: { ...row.promotion!, finalizedAt: now } }));
    expect((await recordOutcome(s.tenantId, s.orgId, e.id, now))!.outcome).toEqual({ kind: 'won', arm: 'b', cellsHash: 'gate-hash', planIntact: true, at: now, final: true });
    // Rolled back afterwards: it still won the test; the status says what the rollout did.
    await mutateExperimentRow(s.tenantId, s.orgId, e.id, (row) => {
      const { outcome: _o, ...rest } = row;
      return { ...rest, status: 'rolled_back', stoppedAt: now, promotion: { winner: 'b', holdoutPct: 2, rolledBackAt: now } };
    });
    const back = (await recordOutcome(s.tenantId, s.orgId, e.id, now))!;
    expect([back.status, back.outcome]).toMatchObject(['rolled_back', { kind: 'won', arm: 'b', final: true }]);
    // Another client of the same workspace cannot reach it.
    expect(await recordOutcome(s.tenantId, s.otherOrgId, e.id, now)).toBeNull();
  });

  it('the rules: each verdict has its word, and a look that cannot judge never replaces a call', () => {
    const arms = [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }];
    const judge = (c: [number, number], b: [number, number], over: { stoppedAt?: string; coverage?: 'complete' | 'partial'; refunds?: [number, number] } = {}) => {
      const guardrails = over.refunds ? [{ metric: { kind: 'conversion', name: 'refunded' }, direction: 'up_is_bad', niMargin: 0.02 }] : [];
      const plan = lockPlan(parsePlanInput({ ...BIG, guardrails }), arms, '2026-01-01T00:00:00.000Z');
      const total = (key: string, [units, conversions]: [number, number], refunded: number) => ({ key, units, conversions, guardrails: { refunded } });
      const stoppedAt = over.stoppedAt ?? '2026-01-15T00:00:00.000Z';
      return outcomeFromVerdict('control', decideVerdict({ arms, plan, status: 'stopped', startedAt: '2026-01-01T00:00:00.000Z', stoppedAt },
        [total('control', c, over.refunds?.[0] ?? 0), total('b', b, over.refunds?.[1] ?? 0)], over.coverage ?? 'complete', stoppedAt));
    };
    expect(judge([500, 200], [500, 400])).toMatchObject({ kind: 'won', arm: 'b', delta: 0.4 });
    expect(judge([500, 400], [500, 200])).toMatchObject({ kind: 'lost', arm: 'b', delta: -0.4 });
    expect(judge([500, 250], [500, 250])).toMatchObject({ kind: 'no_clear_difference', arm: 'b', delta: 0 });
    expect(judge([500, 250], [200, 100])).toEqual({ kind: 'invalid' });
    expect(judge([500, 250], [500, 250], { stoppedAt: '2026-01-03T00:00:00.000Z' })).toEqual({ kind: 'not_enough_data', reason: 'min_days' });
    expect(judge([500, 250], [500, 250], { coverage: 'partial' })).toEqual({ kind: 'not_enough_data', reason: 'coverage' });
    // More sales, and many more refunds: a loss, and it names the limit.
    expect(judge([5000, 2500], [5000, 4000], { refunds: [50, 1000] })).toEqual({ kind: 'lost', arm: 'b', metric: 'refunded' });

    const lost: ExperimentOutcome = { kind: 'lost', arm: 'b', cellsHash: 'h', planIntact: true, at: '2026-01-15T00:00:00.000Z', final: false };
    const blind: ExperimentOutcome = { kind: 'not_enough_data', reason: 'coverage', cellsHash: 'h2', planIntact: true, at: '2026-01-20T00:00:00.000Z', final: false };
    const won: ExperimentOutcome = { ...lost, kind: 'won', at: '2026-01-20T00:00:00.000Z' };
    expect(settleOutcome(lost, blind)).toEqual({ ...lost, final: true });
    expect(settleOutcome(undefined, blind)).toBe(blind);
    // Nobody left to count, on complete coverage: the loss stays, open until the window ends.
    const empty: ExperimentOutcome = { ...outcomeFromVerdict('control', { verdict: { kind: 'insufficient_data', reason: 'no_units' }, arms: [], gates: { minDays: 7, daysElapsed: 14, minSamplePerArm: 70, smallestArm: 0, met: false } }), cellsHash: 'h3', planIntact: true, at: '2026-01-21T00:00:00.000Z', final: false };
    expect(settleOutcome(lost, empty)).toEqual({ ...lost, at: empty.at });
    expect(settleOutcome(lost, { ...empty, final: true })).toEqual({ ...lost, at: empty.at, final: true });
    expect(settleOutcome({ ...lost, at: empty.at }, won)).toBe(won);
    expect(settleOutcome(undefined, empty)).toBe(empty);
    expect(settleOutcome(lost, won)).toBe(won);
    expect(settleOutcome({ ...lost, final: true }, won).kind).toBe('lost');
    // The engine imports no feature, so its window is pinned to the surface's here.
    expect(OUTCOME_SETTLE_DAYS).toBe(CONVERSION_WINDOW_DAYS);
    // A long queue is worked through in turns.
    const due = Array.from({ length: 7 }, (_, i) => i);
    expect([0, 1, 2].map((slot) => outcomeBatch(due, slot, 3))).toEqual([[0, 1, 2], [3, 4, 5], [6, 0, 1]]);
    expect(outcomeBatch(due, 5, 50)).toEqual(due);
  });
});
