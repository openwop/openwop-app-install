/**
 * ADR 0162 correction — genuine app / in-memory SQLite / normal pack loader /
 * :fork / executor witnesses. No hand-built source events and no fixture-assigned
 * sideEffecting flag. Direct two-run calls in campaign-channels-publish.test.ts
 * are independent-intent controls, not replay evidence.
 *
 * Requires normal floor + steward generation after the reviewed manifest edit.
 * A stale/untrusted pack or failed source is a prerequisite failure, not a red
 * replay witness.
 *
 * Rescued 2026-12-04 (held until ADR 1151 #6519 and ADR 0162 #6601 both landed):
 * page ids follow main's CMS2WF-6 fork-stable key, not a per-run pageId.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// App first: feature composition must precede feature-service imports.
import { createApp } from '../src/index.js';
import { loadPackFromManifest } from '../src/packs/tarballLoader.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { isSideEffectingNode, classifyUnbuiltPackNode } from '../src/executor/sideEffects.js';
import { MANIFEST_SIDE_EFFECT_FLOOR } from '../src/executor/sideEffectFloor.generated.js';
import { pinnedPackRef } from '../src/features/packPins.js';
import { registerWorkflowDurable } from '../src/host/workflowsRegistry.js';
import type { NodeModule, WorkflowDefinition } from '../src/executor/types.js';
import { effectCountForRun } from '../src/host/runEffectContext.js';
import { getPage, listPages } from '../src/features/cms/cmsService.js';
import { getSetCookies } from './headerCookies.js';
import { bareRunId } from './support/bareRunId.js';

const TYPE = 'feature.campaign-channels.nodes.publish-landing-page';
const GATE = 'test.cch-landing.pure-prerequisite';
const FORWARDER = 'test.cch-landing.unclassified-forwarder';
const PACK_DIR = fileURLToPath(new URL('../../../packs/feature.campaign-channels.nodes', import.meta.url));
const TENANT = `org:cch-landing-replay-${Date.now()}`;
const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE', 'OPENWOP_RATELIMIT_SESSION_RUNS_PER_MIN'] as const;
const savedEnv = new Map(ENV_KEYS.map(k => [k, process.env[k]]));
let server: Server | undefined;
let base = '';
let serial = 0;
let gateBlocked = false;
let gateCalls = 0;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected object: ${JSON.stringify(value)}`);
  return Object.fromEntries(Object.entries(value));
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Expected nonempty string: ${JSON.stringify(value)}`);
  return value;
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('Expected event sequence');
  return value;
}
function publisher(): NodeModule {
  const module = getNodeRegistry().get(TYPE);
  if (!module) throw new Error('The actual landing publisher did not load');
  if (module.executionRefusal) throw new Error(`Publisher cold refusal: ${JSON.stringify(module.executionRefusal)}`);
  return module;
}
function draft(title: string) {
  return { channel: 'landing_page', briefId: 'fixture-brief', title, sections: [
    { type: 'hero', heading: title, body: `Body for ${title}`, ctaText: 'Read more' },
    { type: 'features', heading: 'Details', body: `Details for ${title}` },
  ] };
}
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    for (const value of getSetCookies(res.headers)) {
      const match = /(__session=[^;]+)/.exec(value);
      const session = match?.[1];
      if (session) cookie = session;
    }
    const value: unknown = await res.json();
    return { status: res.status, body: record(value) };
  };
}
type Client = ReturnType<typeof client>;
/** A second user in the same tenant who is NOT a member of any fixture org. */
async function outsider() {
  const api = client();
  const login = await api('POST', '/host/openwop-app/test/login', { email: `cch-outsider-${++serial}@example.test`, tenantId: TENANT });
  expect(login.status, JSON.stringify(login.body)).toBe(201);
  return { api };
}
async function owner() {
  const api = client();
  const suffix = ++serial;
  // Only the tenant's owner may create an org (routes/accessControl.ts); the first
  // login to TENANT is that owner, so every fixture org is created by the same owner.
  const login = await api('POST', '/host/openwop-app/test/login', { email: 'cch-owner@example.test', tenantId: TENANT });
  expect(login.status, JSON.stringify(login.body)).toBe(201);
  const org = await api('POST', '/host/openwop-app/orgs', { name: `CCH fixture ${suffix}` });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { api, orgId: text(org.body.orgId) };
}
async function definition(orgId: string, options: { typeId?: string; gate?: boolean } = {}) {
  const workflowId = `cch.landing.fixture.${++serial}`;
  const def: WorkflowDefinition = {
    workflowId,
    nodes: [
      ...(options.gate ? [{ nodeId: 'prerequisite', typeId: GATE, config: {} }] : []),
      { nodeId: 'landing', typeId: options.typeId ?? TYPE,
        inputs: { orgId, draft: { type: 'variable', variableName: 'lp_draft' } }, config: {} },
    ],
    // Existing implicit-linear execution is intentional for this test-only
    // workflow. No shipping chain or catalog registration is introduced.
    edges: [],
    variables: [{ name: 'lp_draft', type: 'object' }],
    metadata: { deferredParameterAliases: { draft: 'lp_draft' } },
  };
  await registerWorkflowDurable(def);
  return workflowId;
}
async function start(api: Client, workflowId: string, title: string) {
  const created = await api('POST', '/runs', { workflowId, inputs: { lp_draft: draft(title) } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return text(created.body.runId);
}
async function fork(api: Client, source: string, body: Record<string, unknown>) {
  const created = await api('POST', `/runs/${encodeURIComponent(source)}:fork`, body);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = text(created.body.runId);
  expect(bareRunId(id)).not.toBe(bareRunId(source));
  return id;
}
async function settled(api: Client, runId: string) {
  const capture: { row?: Record<string, unknown> } = {};
  await vi.waitFor(async () => {
    const got = await api('GET', `/runs/${encodeURIComponent(runId)}`);
    expect(got.status).toBe(200);
    capture.row = got.body;
    expect(['completed', 'failed', 'cancelled']).toContain(got.body.status);
  }, { timeout: 5000, interval: 25 });
  const row = capture.row;
  if (!row) throw new Error('No actual terminal snapshot');
  return row;
}
async function events(api: Client, runId: string) {
  const got = await api('GET', `/host/openwop-app/runs/${encodeURIComponent(bareRunId(runId))}/debug-bundle`);
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  if (!Array.isArray(got.body.events)) throw new Error('Missing actual event array');
  return got.body.events.map(record);
}
function terminal(rows: Record<string, unknown>[], type: string, nodeId?: string) {
  const found = rows.filter(e => e.type === type && (nodeId === undefined || e.nodeId === nodeId));
  expect(found, `Exactly one actual ${type}/${nodeId ?? 'run'} terminal`).toHaveLength(1);
  const row = found[0];
  if (!row) throw new Error(`Missing ${type} terminal`);
  return row;
}
function pageOutput(event: Record<string, unknown>) {
  return record(record(event.payload).outputs);
}
async function stored(orgId: string, pageId: string) {
  const page = await getPage(TENANT, orgId, pageId);
  if (!page) throw new Error(`Expected persisted page ${pageId}`);
  return page;
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://'; // real SQLite :memory:, not a fake store
  process.env.OPENWOP_SESSION_SECRET = 'cch-fixture-session-secret-at-least-32-characters';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  // Every case runs in one tenant (one org owner); its runs and forks exceed the default 10/min.
  process.env.OPENWOP_RATELIMIT_SESSION_RUNS_PER_MIN = '1000';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((resolve, reject) => {
    const opened = app.listen(0, '127.0.0.1', () => {
      const address = opened.address();
      if (!address || typeof address === 'string') { reject(new Error('No loopback listener')); return; }
      base = `http://127.0.0.1:${address.port}`;
      resolve();
    });
    server = opened;
    opened.once('error', reject);
  });
  // Real in-tree pack and normal trust/import/runtime-floor pipeline. No fake
  // install marker, copied module, forced module flag or custom publisher body.
  if (!(await loadPackFromManifest(PACK_DIR))) throw new Error('Normal pack loader refused actual source');
  publisher();
  getNodeRegistry().register({ typeId: GATE, version: '1.0.0', async execute() {
    gateCalls += 1;
    return gateBlocked ? { status: 'failure', error: { code: 'fixture_source_stopped', message: 'Source prerequisite intentionally stopped' } }
      : { status: 'success', outputs: { reached: true } };
  } });
  getNodeRegistry().register({ typeId: FORWARDER, version: '1.0.0', async execute(ctx) {
    // Deliberately unclassified CALLER, not a changed publisher classification.
    // Invoke the actual normal-loader module under the executor's ambient ctx.
    return publisher().execute(ctx);
  } });
});
afterAll(async () => {
  try {
    const listener = server;
    if (listener) await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
  } finally {
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

describe('ADR 0162 — landing publisher classification and real mode-specific effects', () => {
  it('the actual manifest/default pin/generated floor/selected module carry one binding classification', () => {
    const manifest = record(JSON.parse(readFileSync(`${PACK_DIR}/pack.json`, 'utf8')));
    if (!Array.isArray(manifest.nodes)) throw new Error('Missing actual manifest nodes');
    const entries = manifest.nodes.map(record).filter(n => n.typeId === TYPE);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (!entry) throw new Error('No publisher declaration');
    expect(entry.role).toBe('side-effect');
    expect(entry.capabilities).toContain('side-effectful');
    expect(pinnedPackRef('feature.campaign-channels.nodes').version).toBe(manifest.version);
    expect(MANIFEST_SIDE_EFFECT_FLOOR.has(TYPE)).toBe(true);
    expect(classifyUnbuiltPackNode(TYPE, { role: entry.role, capabilities: entry.capabilities })).toEqual({ served: true, why: 'role-side-effect' });
    const module = publisher();
    expect(module.sideEffecting).toBe(true); // observed loader result, never assigned
    expect(module.packOrigin?.packVersion).toBe(manifest.version);
    expect(realpathSync(text(module.packOrigin?.packDir))).toBe(realpathSync(PACK_DIR));
    expect(isSideEffectingNode(TYPE, module)).toBe(true);
  });

  it('replay from zero serves the genuine source terminal and performs no publisher call or second write', async () => {
    const { api, orgId } = await owner();
    const workflowId = await definition(orgId);
    const module = publisher();
    const execute = vi.spyOn(module, 'execute'); // real call-through; not a fake outcome
    try {
      const source = await start(api, workflowId, 'Source landing');
      expect((await settled(api, source)).status).toBe('completed');
      const sourceEvents = await events(api, source);
      const sourceDone = terminal(sourceEvents, 'node.completed', 'landing');
      const outputs = pageOutput(sourceDone);
      const pageId = text(record(outputs.page).pageId);
      // Main's CMS2WF-6 fork-stable key (node + brief + content hash), not Codex's per-run pageId (ADR 0162 rescue note).
      expect(pageId).toMatch(/^page:landing:fixture-brief:/);
      const before = await stored(orgId, pageId);
      expect(before.status).toBe('draft');
      expect(before.sections[0]?.data.heading).toBe('Source landing');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(effectCountForRun(bareRunId(source))).toBe(1);
      const replay = await fork(api, source, { mode: 'replay', fromSeq: 0 });
      expect((await settled(api, replay)).status).toBe('completed');
      expect(pageOutput(terminal(await events(api, replay), 'node.completed', 'landing'))).toEqual(outputs);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(effectCountForRun(bareRunId(replay))).toBe(0);
      expect(await listPages(TENANT, orgId)).toEqual([before]);
      expect(await stored(orgId, pageId)).toEqual(before);
      expect(getNodeRegistry().get(TYPE)).toBe(module);
    } finally { execute.mockRestore(); }
  });

  it('branch tail before the publisher executes changed intent into a distinct draft without changing the source', async () => {
    const { api, orgId } = await owner();
    const workflowId = await definition(orgId);
    const source = await start(api, workflowId, 'Original intent');
    expect((await settled(api, source)).status).toBe('completed');
    const sourceId = text(record(pageOutput(terminal(await events(api, source), 'node.completed', 'landing')).page).pageId);
    const original = await stored(orgId, sourceId);
    const changed = draft('Branch intent');
    const branch = await fork(api, source, { mode: 'branch', fromSeq: 0, runOptionsOverlay: { draft: changed } });
    expect((await settled(api, branch)).status).toBe('completed');
    const branchId = text(record(pageOutput(terminal(await events(api, branch), 'node.completed', 'landing')).page).pageId);
    expect(branchId).toMatch(/^page:landing:fixture-brief:/); // changed content => different content hash => distinct draft
    expect(branchId).not.toBe(sourceId);
    const created = await stored(orgId, branchId);
    expect(created.status).toBe('draft');
    expect(created.title).toBe(changed.title);
    expect(created.sections[0]?.data.heading).toBe('Branch intent');
    expect(created.sections[0]?.data.subheading).toBe('Body for Branch intent');
    expect(await listPages(TENANT, orgId)).toHaveLength(2);
    expect(await stored(orgId, sourceId)).toEqual(original);
    expect(effectCountForRun(bareRunId(branch))).toBe(1);
  });

  it('branch prefix after the publisher inherits its terminal and neither calls nor writes the publisher again', async () => {
    const { api, orgId } = await owner();
    const workflowId = await definition(orgId);
    const execute = vi.spyOn(publisher(), 'execute');
    try {
      const source = await start(api, workflowId, 'Completed prefix');
      expect((await settled(api, source)).status).toBe('completed');
      const sourceEvents = await events(api, source);
      const done = terminal(sourceEvents, 'node.completed', 'landing');
      const runDone = terminal(sourceEvents, 'run.completed');
      const fromSeq = number(runDone.sequence); // excludes run terminal, includes node terminal
      expect(fromSeq).toBeGreaterThan(number(done.sequence));
      const before = await listPages(TENANT, orgId);
      expect(before).toHaveLength(1);
      const branch = await fork(api, source, { mode: 'branch', fromSeq });
      expect((await settled(api, branch)).status).toBe('completed');
      expect(pageOutput(terminal(await events(api, branch), 'node.completed', 'landing'))).toEqual(pageOutput(done));
      expect(execute).toHaveBeenCalledTimes(1);
      expect(effectCountForRun(bareRunId(branch))).toBe(0);
      expect(await listPages(TENANT, orgId)).toEqual(before);
    } finally { execute.mockRestore(); }
  });

  it('a genuine source stopped before publishing yields replay_source_missing, not a synthetic success or a new page', async () => {
    const { api, orgId } = await owner();
    const workflowId = await definition(orgId, { gate: true });
    gateBlocked = true;
    const beforeCalls = gateCalls;
    const execute = vi.spyOn(publisher(), 'execute');
    try {
      const source = await start(api, workflowId, 'Never published by source');
      const stopped = await settled(api, source);
      expect(stopped.status).toBe('failed');
      expect(record(stopped.error).code).toBe('openwop-app.fixture_source_stopped'); // run snapshot namespaces non-spec codes
      const sourceEvents = await events(api, source);
      terminal(sourceEvents, 'node.failed', 'prerequisite');
      expect(sourceEvents.filter(e => e.nodeId === 'landing')).toEqual([]);
      expect(await listPages(TENANT, orgId)).toEqual([]);
      // A controlled PURE prerequisite changes its live result under current
      // code. No source event is invented/deleted and no effect flag is forced.
      gateBlocked = false;
      const replay = await fork(api, source, { mode: 'replay', fromSeq: 0 });
      const refused = await settled(api, replay);
      expect(refused.status).toBe('failed');
      expect(record(refused.error).code).toBe('replay_source_missing');
      const replayEvents = await events(api, replay);
      terminal(replayEvents, 'node.completed', 'prerequisite');
      const failed = terminal(replayEvents, 'node.failed', 'landing');
      expect(record(record(failed.payload).error).code).toBe('replay_source_missing');
      expect(gateCalls - beforeCalls).toBe(2);
      expect(execute).not.toHaveBeenCalled();
      expect(await listPages(TENANT, orgId)).toEqual([]);
    } finally { gateBlocked = false; execute.mockRestore(); }
  });

  it('an unclassified caller of the actual publisher reaches the CMS backstop and retains its typed refusal', async () => {
    const { api, orgId } = await owner();
    const caller = getNodeRegistry().get(FORWARDER);
    if (!caller) throw new Error('Missing unclassified caller fixture');
    expect(isSideEffectingNode(FORWARDER, caller)).toBe(false);
    const workflowId = await definition(orgId, { typeId: FORWARDER });
    const source = await start(api, workflowId, 'Backstop source');
    expect((await settled(api, source)).status).toBe('completed');
    terminal(await events(api, source), 'node.completed', 'landing');
    const before = await listPages(TENANT, orgId);
    expect(before).toHaveLength(1);
    const saved = before[0];
    if (!saved) throw new Error('No actual backstop-source page');
    expect(saved.status).toBe('draft');
    expect(saved.sections[0]?.data.heading).toBe('Backstop source');
    const execute = vi.spyOn(publisher(), 'execute');
    try {
      const replay = await fork(api, source, { mode: 'replay', fromSeq: 0 });
      const refused = await settled(api, replay);
      expect(refused.status).toBe('failed');
      expect(record(refused.error).code).toBe('replay_source_missing');
      expect(record(record(terminal(await events(api, replay), 'node.failed', 'landing').payload).error).code).toBe('replay_source_missing');
      expect(execute).toHaveBeenCalledTimes(1); // proves the backstop was reached
      expect(effectCountForRun(bareRunId(replay))).toBe(0);
      expect(await listPages(TENANT, orgId)).toEqual(before);
    } finally { execute.mockRestore(); }
  });

  it('the actual CMS org authorization still refuses a caller outside the target org', async () => {
    const target = await owner();
    const actor = await outsider();
    const workflowId = await definition(target.orgId);
    const id = await start(actor.api, workflowId, 'Unauthorized draft');
    const refused = await settled(actor.api, id);
    expect(refused.status).toBe('failed');
    expect(record(refused.error).code).toBe('openwop-app.publish_failed'); // existing node boundary; run snapshot namespaces non-spec codes
    expect(await listPages(TENANT, target.orgId)).toEqual([]);
    expect(effectCountForRun(bareRunId(id))).toBe(0); // gate refuses before CMS guard
  });
});
