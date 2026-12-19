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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __putRawEventForTests } from '../src/features/analytics/analyticsService.js';
import { getExperimentRow, mutateExperimentRow } from '../src/host/experiments/store.js';
import { findRunningExperiment } from '../src/features/cms/pageExperimentsService.js';
import { createPage } from '../src/features/cms/cmsService.js';
import { stopBrokenSplits } from '../src/features/experiments/experimentsService.js';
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

interface Body { orgId?: string; user?: { userId: string }; experiment?: { experimentId: string; status: string } }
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
    expect(again).toEqual({ checked: 1, stopped: [], skipped: [{ experimentId: promoting.id, reason: 'promoting' }] });
    expect((await getExperimentRow(s.tenantId, s.orgId, broken.id))!.autoStop!.at).toBe(at);
  });

  it('a client with nothing running reports nothing', async () => {
    const s = await setup();
    expect(await stopBrokenSplits(s.tenantId, s.orgId, 'user:watch')).toEqual({ checked: 0, stopped: [], skipped: [] });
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
