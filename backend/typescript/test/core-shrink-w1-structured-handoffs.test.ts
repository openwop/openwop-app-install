/**
 * Core-shrink Wave 1 (ADR 1241 P5, 2026-12-16): `structured-handoffs` leaves core
 * for the `agents` bundle (SYNTHESIS §5/§6) and regains a toggle.
 *
 * What this pins:
 *  - the catalog: out of core, in exactly the `agents` bundle (sellable);
 *  - the toggle: `structured-handoffs`, default ON, tenant-bucketed, category Agents,
 *    so the stock build behaves as before (ADR 1106 D3.4);
 *  - build scope (U1): nothing outside the feature's directory and the registry
 *    imports the package (core chat reaches it only over HTTP, gated on the toggle);
 *    the default distribution generates nothing; an include manifest without
 *    `agents` drops it, and one with `agents` keeps it;
 *  - every lane degrades when it is OFF for a workspace (ADR 1106 D3.2/D3.5): the
 *    approval-handoff routes answer 404 for it, and both handoff observers skip its
 *    events; another workspace is untouched;
 *  - the deploy-order hazard (ADR 0820 §6): under a narrowed plan, the feature is
 *    entitled only when the plan names it. Production's free plan must list
 *    `structured-handoffs` before this build ships.
 *
 * Sabotage witness: drop `await gate(req)` from either route in
 * `approvalHandoffs.ts`, or the `whenHandoffsEnabled` check in `feature.ts`, and
 * the OFF cases go red; drop the id from `agents` and the catalog case goes red.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { getSetCookies } from './headerCookies.js';
import { checkBundleCatalog, generate } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { createMember } from '../src/host/accessControlService.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { registerWorkflow as registerHostWorkflow } from '../src/host/workflowsRegistry.js';
import { executeRun } from '../src/executor/executor.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { isSellableBundleFeature, bundleOfFeature } from '../src/host/featureBundles.js';
import { __resetBilling, resolveEntitlements } from '../src/features/billing/billingService.js';
import { structuredHandoffsFeature, whenHandoffsEnabled } from '../src/features/structured-handoffs/feature.js';
import type { HandoffRecorded } from '../src/host/handoff/handoffObservers.js';
import type { RunRecord } from '../src/types.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'structured-handoffs';

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === '__tests__' || e === 'node_modules') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(p);
  }
  return out;
}

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w1-handoffs-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Toggle `structured-handoffs` OFF for exactly `tenantId`. Returns the restore. */
async function offFor(tenantId: string): Promise<() => Promise<void>> {
  const d = getToggleDefault(ID)!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
  return async () => { await saveConfig(d, 'test'); };
}

describe('core-shrink W1 — structured-handoffs: catalog, toggle and build scope', () => {
  it('is out of core and in exactly the sellable agents bundle', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b)).toEqual(['agents']);
    expect(f.bundles.agents?.sellable).toBeUndefined();
    expect(checkBundleCatalog()).toEqual([]);
    expect(bundleOfFeature(ID)).toBe('agents');
    expect(isSellableBundleFeature(ID)).toBe(true);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('registers a default-ON tenant toggle under its own id', () => {
    expect(structuredHandoffsFeature.toggleDefault).toMatchObject({ id: ID, status: 'on', bucketUnit: 'tenant', category: 'Agents' });
  });

  it('no module outside the feature and the registry imports the package (U1)', () => {
    const own = join(REPO, 'backend/typescript/src/features/structured-handoffs') + '/';
    const registry = join(REPO, 'backend/typescript/src/features/index.ts');
    const importers: string[] = [];
    let scanned = 0;
    for (const root of [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')]) {
      for (const p of sources(root)) {
        scanned += 1;
        if (p.startsWith(own) || p === registry) continue;
        if (/(?:from\s+|import\s*\(\s*)['"][^'"]*\/structured-handoffs\//.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers).toEqual([]);
    expect(readFileSync(registry, 'utf8')).toContain("from './structured-handoffs/feature.js'");
    // Core chat reaches it over HTTP only, and gates the control on the toggle (ADR 1106 D3.3).
    expect(readFileSync(join(REPO, 'frontend/react/src/chat/reviews/ReviewHandoff.tsx'), 'utf8')).toContain("useFeatureAccess('structured-handoffs')");
  });

  it('default generates nothing; an include manifest without agents drops it, one with agents keeps it', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.excludedBackend).toContain(ID);
    expect(without.backendSource).not.toMatch(/structured-handoffs/);
    const withAgents = generateInclude({ bundles: ['crm', 'agents'], features: ['consent'] });
    expect(withAgents.excludedBackend).not.toContain(ID);
    expect(withAgents.backendSource).toContain("from './structured-handoffs/feature.js'");
  });
});

describe('core-shrink W1 — structured-handoffs: every lane follows the toggle', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let BASE = '';
  let server: http.Server | undefined;
  let storage: Storage;
  let hostSuite: HostAdapterSuite;
  let n = 0;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = app.locals.storage as Storage;
    hostSuite = app.locals.hostSuite as HostAdapterSuite;
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  });
  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await __resetBilling();
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  function client() {
    let cookie = '';
    const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
      return { status: res.status, body: (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T };
    };
    return { get: <T = unknown>(p: string) => call<T>('GET', p), post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b) };
  }
  const R = '/host/openwop-app/reviews';
  const NOTE = { intent: 'Legal sign-off on the EU copy' };

  /** One tenant with a pending approval gate that A and B may decide (the adr0854 fixture). */
  async function setup() {
    const tenantId = `org:w1sh-${Date.now()}-${n++}`;
    const person = async (k: string) => {
      const c = client();
      const id = (await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `w1sh-${k}-${n++}@acme.test`, tenantId })).body.user.userId;
      return { c, id };
    };
    const a = await person('a');
    const b = await person('b');
    const orgId = (await a.c.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'HandCo' })).body.orgId;
    await createMember({ tenantId, orgId, subject: b.id, displayName: 'b', roles: ['editor'] });
    const wf = `wf.w1sh.${n++}`;
    registerHostWorkflow({
      workflowId: wf,
      nodes: [{ nodeId: 'gate', typeId: 'core.approvalGate', config: { prompt: 'Ship it?', approverRefs: [a.id, b.id] } }, { nodeId: 'after', typeId: 'core.noop', config: {} }],
      edges: [{ edgeId: 'e1', sourceNodeId: 'gate', targetNodeId: 'after' }],
    });
    const now = new Date().toISOString();
    const run: RunRecord = { runId: `run-w1sh-${n++}`, workflowId: wf, tenantId, status: 'pending', inputs: {}, metadata: { approverOrgId: orgId }, configurable: {}, createdAt: now, updatedAt: now };
    await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
    const def = (await hostSuite.workflowCatalog.getWorkflow(wf))!.definition;
    expect((await executeRun(storage, (await storage.getRun(run.runId))!, def)).status.startsWith('waiting')).toBe(true);
    const [it] = await storage.listOpenInterrupts(run.runId);
    return { tenantId, a, b, url: `${R}/interrupt:${it!.interruptId}/handoff` };
  }

  it('ON (default): a decider hands a pending review off and the target reads it', async () => {
    expect(getToggleDefault(ID), 'registered default ON at boot').toMatchObject({ id: ID, status: 'on' });
    const s = await setup();
    const r = await s.a.c.post(s.url, { to: s.b.id, handoff: NOTE });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await s.b.c.get<{ handoff: { to: string } }>(s.url)).body.handoff.to).toBe(s.b.id);
  });

  it('OFF for one workspace: both routes answer 404 for it; another workspace is untouched', async () => {
    const s = await setup();
    const other = await setup();
    const restore = await offFor(s.tenantId);
    try {
      const get = await s.a.c.get<Record<string, unknown>>(s.url);
      const post = await s.a.c.post<Record<string, unknown>>(s.url, { to: s.b.id, handoff: NOTE });
      for (const [name, r] of [['GET', get], ['POST', post]] as const) {
        expect(r.status, name).toBe(404);
        expect(JSON.stringify(r.body), `${name}: the toggle refusal, not "review not found"`).toContain(ID);
      }
      const ok = await other.a.c.post(other.url, { to: other.b.id, handoff: NOTE });
      expect(ok.status, 'positive control: another workspace').toBe(201);
    } finally {
      await restore();
    }
  });

  it('the observers run only for a workspace where the feature is enabled', async () => {
    const on = `org:w1sh-obs-on-${n++}`;
    const off = `org:w1sh-obs-off-${n++}`;
    const seen: string[] = [];
    const observer = whenHandoffsEnabled(async (e) => { seen.push(e.tenantId); });
    const event = (tenantId: string) => ({ tenantId, origin: { kind: 'run', runId: 'r', ref: 'interrupt:i' }, record: { v: 1, intent: 'x' } }) as unknown as HandoffRecorded;
    const restore = await offFor(off);
    try {
      await observer(event(off));
      await observer(event(on));
    } finally {
      await restore();
    }
    expect(seen).toEqual([on]);
  });

  it('deploy order (ADR 0820 §6): a narrowed plan entitles it only when the plan names it', async () => {
    try {
      process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'goals', 'agent-deployments'] });
      await __resetBilling();
      const without = (await resolveEntitlements('t-w1-handoffs', true)).allowedFeatures;
      expect(Array.isArray(without), 'the plan is narrowed, not "*"').toBe(true);
      expect(without, 'unlisted, a sellable agents feature locks: list it on free first').not.toContain(ID);
      process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'goals', 'agent-deployments', ID] });
      await __resetBilling();
      expect((await resolveEntitlements('t-w1-handoffs', true)).allowedFeatures).toContain(ID);
    } finally {
      delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
      await __resetBilling();
    }
  });
});
