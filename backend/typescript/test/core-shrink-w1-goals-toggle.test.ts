/**
 * Core-shrink Wave 1 (ADR 1241 U1, ADR 1106 Q5 / D3) — goals leaves core for the
 * `agents` bundle. Two claims are pinned here:
 *
 *  1. NO BEHAVIOUR CHANGE for the stock distribution: the `goals` toggle is
 *     registered default ON, so the routes, the chat tool, the run surface and an
 *     armed continuation all behave as they did while goals was core.
 *  2. EVERY LANE DEGRADES WHEN IT IS OFF (ADR 1106 D3.2, D3.5): with the toggle
 *     OFF for one workspace, its routes answer 404, the chat tool returns a typed
 *     `feature_disabled`, `ctx.features.goals` refuses with
 *     `host_capability_disabled`, and its continuation does not fire — both a job
 *     armed now (stamped `featureId: 'goals'`, the daemon's owning-feature gate)
 *     and one armed before the stamp (no `featureId`, the goals fire gate).
 *     Another workspace is untouched (the positive control).
 *
 * The catalog half (goals is in `agents`, not core) is held by `bundles.json`
 * and `gen-distribution --check`; this file asserts it too, so a revert of the
 * move reds here as well as there.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { getJob } from '../src/host/schedulingService.js';
import { fireJob } from '../src/host/scheduleDaemon.js';
import type { StartRunDeps } from '../src/host/runStarter.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { continuationJobId } from '../src/features/goals/goalsService.js';
import { GOALS_LIST_TOOL_ID } from '../src/features/goals/agentTools.js';
import { registerGoalVerifier } from '../src/features/goals/goalVerifiers.js';
import type { Storage } from '../src/storage/storage.js';

const REPO = join(__dirname, '..', '..', '..');
let BASE: string; let server: http.Server; let deps: StartRunDeps;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  deps = { storage: app.locals.storage as Storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  registerGoalVerifier('w1g:v', async () => ({ satisfied: false, confidence: 1, runId: 'run-w1g' }));
  // The armed workflow's OWNING feature is campaign-orchestration, which is OFF by
  // default (ADR 0892), and the daemon's launch gate would drop every fire for
  // that reason. Turn it ON so a `feature-disabled` skip below can only be goals'.
  const co = getToggleDefault('campaign-orchestration')!;
  await saveConfig({ ...co, status: 'on' }, 'test');
});
afterAll(async () => { delete process.env.OPENWOP_TEST_AUTH_ENABLED; await new Promise<void>((res) => server.close(() => res())); });

interface Res { status: number; body: Record<string, unknown> }
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
}
let n = 0;
async function owner(): Promise<{ c: ReturnType<typeof client>; userId: string; tenant: string }> {
  const c = client();
  const tenant = `org:w1g-${Date.now()}-${n++}`;
  const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w1g.test`, tenantId: tenant });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: (r.body.user as { userId: string }).userId, tenant };
}
/** Turn goals OFF for exactly `tenantId` (every other workspace keeps the default ON). */
async function goalsOffFor(tenantId: string): Promise<void> {
  const d = getToggleDefault('goals')!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
}
const G = (id = '', suffix = ''): string => `/host/openwop-app/goals${id ? `/${encodeURIComponent(id)}` : ''}${suffix}`;
const WF = 'campaign-studio.campaign-orchestration';
const BOUNDED = { objective: 'Ship the weekly digest', completion: { check: 'verifier', verifierRef: 'w1g:v' }, continuation: { mode: 'schedule' }, bounds: { maxLoopIterations: 5 } };

/** A goal created and armed while goals is ON. */
async function armed(): Promise<{ o: Awaited<ReturnType<typeof owner>>; id: string; jobId: string }> {
  const o = await owner();
  const created = await o.c('POST', G(), BOUNDED);
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const id = created.body.id as string;
  const arm = await o.c('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' });
  expect(arm.status, JSON.stringify(arm.body)).toBe(200);
  return { o, id, jobId: continuationJobId(o.tenant, id) };
}

describe('catalog — goals left core for the agents bundle', () => {
  it('bundles.json lists goals in `agents` and not in core', () => {
    const catalog = JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as { core: string[]; bundles: Record<string, { features: string[] }> };
    expect(catalog.core).not.toContain('goals');
    expect(catalog.bundles.agents!.features).toContain('goals');
  });

  it('registers a default-ON tenant toggle named `goals` (the stock distribution keeps it on)', () => {
    expect(getToggleDefault('goals')).toMatchObject({ id: 'goals', status: 'on', bucketUnit: 'tenant', category: 'Agents' });
  });
});

describe('toggle ON (default) — behaviour as before', () => {
  it('routes, chat tool and run surface serve; the continuation is stamped and is not refused', async () => {
    const { o, id, jobId } = await armed();
    expect((await o.c('GET', G())).status).toBe(200);
    expect((await o.c('GET', G(id))).status).toBe(200);
    const tool = await createAgentToolProvider({ tenantId: o.tenant, runId: `run-w1g-${n++}`, actingUserId: o.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input: {} });
    expect(tool.isError, String(tool.content)).toBeFalsy();
    expect((JSON.parse(tool.content as string).goals as Array<{ id: string }>).map((g) => g.id)).toContain(id);
    const surface = buildFeatureSurfaces({ tenantId: o.tenant, runId: `run-w1g-${n++}`, actingUserId: o.userId }).goals!;
    expect(((await surface.get!({ goalId: id })) as { goal?: { id: string } }).goal?.id).toBe(id);
    const job = (await getJob(jobId))!;
    expect(job.featureId).toBe('goals');
    const outcome = await fireJob(deps, job, { trigger: 'manual', applyBudget: false });
    expect(outcome).not.toEqual({ skipped: 'feature-disabled' });
    expect(outcome).not.toEqual({ skipped: 'goal-closed' });
  });
});

describe('toggle OFF for one workspace — every lane refuses; others are untouched', () => {
  it('routes answer 404 (the feature does not exist for them), reads and writes alike', async () => {
    const { o, id } = await armed();
    const other = await owner();
    await goalsOffFor(o.tenant);
    for (const [method, path, body] of [
      ['GET', G(), undefined], ['GET', G(id), undefined], ['POST', G(), BOUNDED],
      ['PATCH', G(id), { objective: 'x' }], ['POST', G(id, '/pause'), undefined],
      ['POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' }],
    ] as const) {
      const r = await o.c(method, path, body);
      expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBe(404);
    }
    expect((await other.c('GET', G())).status, 'another workspace still serves').toBe(200);
  });

  it('the chat tool returns a typed feature_disabled, never an empty list', async () => {
    const { o } = await armed();
    await goalsOffFor(o.tenant);
    const r = await createAgentToolProvider({ tenantId: o.tenant, runId: `run-w1g-${n++}`, actingUserId: o.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input: {} });
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content as string) as { error?: string; goals?: unknown };
    expect(body.error).toBe('feature_disabled');
    expect(body.goals).toBeUndefined();
  });

  it('ctx.features.goals refuses with host_capability_disabled', async () => {
    const { o, id } = await armed();
    await goalsOffFor(o.tenant);
    const surface = buildFeatureSurfaces({ tenantId: o.tenant, runId: `run-w1g-${n++}`, actingUserId: o.userId }).goals!;
    await expect(surface.get!({ goalId: id })).rejects.toMatchObject({ code: 'host_capability_disabled' });
  });

  it('a stamped continuation is skipped by the daemon (feature-disabled); the row survives', async () => {
    const { o, jobId } = await armed();
    await goalsOffFor(o.tenant);
    const outcome = await fireJob(deps, (await getJob(jobId))!, { trigger: 'manual', applyBudget: false });
    expect(outcome).toEqual({ skipped: 'feature-disabled' });
    expect((await getJob(jobId))?.enabled, 'non-destructive: re-enabling resumes').toBe(true);
  });

  it('a continuation armed before the stamp (no featureId) is skipped by the goals fire gate', async () => {
    const { o, jobId } = await armed();
    await goalsOffFor(o.tenant);
    const { featureId: _stamp, ...legacy } = (await getJob(jobId))!;
    const outcome = await fireJob(deps, legacy, { trigger: 'manual', applyBudget: false });
    expect(outcome).toEqual({ skipped: 'feature-disabled' });
  });

  it('an unstamped continuation still fires past the gate while goals is ON (positive control)', async () => {
    const { jobId } = await armed();
    const { featureId: _stamp, ...legacy } = (await getJob(jobId))!;
    const outcome = await fireJob(deps, legacy, { trigger: 'manual', applyBudget: false });
    expect(outcome).not.toEqual({ skipped: 'feature-disabled' });
  });
});
