/**
 * ADR 0627 D1 — the 14 `feature.crm.nodes` WRITE nodes (13 + ADR 0837's
 * record-triage) must never re-execute on
 * a `mode:'replay'` fork. The `users-node-replay.test.ts` shape.
 *
 * WHY (CRMWF-1): at 1.9.0 the 13 write nodes were `role:"action"` with no
 * `side-effectful` capability, so only `gmail-sync` sat in the derived floor.
 * The executor's fork branch re-executed the others live, and the pack's
 * `idFor = <prefix>:<runId>:<nodeId>` keyed on the FORK's runId — so a replay
 * fork of `crm-ops.route-new-lead` minted a SECOND follow-up task, and a fork of
 * `sign-request` re-created an e-sign request (emailing the signers). The pack
 * header claimed "fork-safe — no re-mint". `idFor` is a PER-RUN dedupe key; the
 * classification is the guard, and this file asserts the guard on every leg.
 *
 * Legs:
 *   1. the manifest declares `side-effect` + `side-effectful` for all 14 (and
 *      ONLY those: the 10 reads stay `action`, the 4 pure nodes `pure`), and
 *      EVERY manifest node is in exactly one of those lists (+ gmail-sync) — a
 *      partition, not a literal node count or version that churns per bump;
 *   2. the derived floor holds them AND the fast path SERVES them (membership
 *      alone is undischarged — ADR 0572);
 *   3. `isSideEffectingNode` — the exact predicate `executor.ts` branches on —
 *      returns true for each;
 *   4. pack shape: input + output schemas resolve with the ADR 0525 `$id`, inputs
 *      declare NO `required` (the node reads `{...config, ...inputs}`, so a
 *      required INPUT would be a false claim the chain-conformance ceiling
 *      counts), outputs are closed and require `success`; the feature pin equals
 *      the manifest version;
 *   5. BEHAVIOURAL: a real run of `create-task` through `createApp` creates ONE
 *      task; a `:fork` in replay mode is served the recorded outcome — still ONE
 *      task, and the fork's node completed with the SOURCE run's outputs (the
 *      source run's `task:<runId>:n1` id, not a `task:<forkRunId>:n1`).
 *
 * BORN RED: with the 1.9.0 `action` role this last leg fails at "still ONE task"
 * — the fork re-executes `create-task` under its own runId and a second row
 * appears. Verified by flipping the role back (the sabotage pass in the ADR's
 * P3 record).
 *
 * Re-witnessed by grade-tests w4: create-task's manifest role flipped to
 * `action`, update-contact-stage dropped from the generated floor, the
 * predicate skipping `feature.crm.*`, an open output schema, a stale `$id`
 * version, and a feature pin off the manifest version each turn a case red.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// `index.js` FIRST (see users-node-replay.test.ts — feature-module import order).
import { createApp } from '../src/index.js';
import { MANIFEST_SIDE_EFFECT_FLOOR, MANIFEST_FAST_PATH_SERVED } from '../src/executor/sideEffectFloor.generated.js';
import { isSideEffectingNode } from '../src/executor/sideEffects.js';
import { crmFeature } from '../src/features/crm/feature.js';
import { listTasks } from '../src/features/crm/crmEntitiesService.js';
import { listContacts } from '../src/features/crm/contactsService.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getSetCookies } from './headerCookies.js';
import { bareRunId } from './support/bareRunId.js';
import { featureRequiredPacks } from '../src/features/packPins.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const PACK_DIR = join(REPO, 'packs/feature.crm.nodes');

/** The 14 write nodes ADR 0627 D1 classifies (13 + ADR 0837 D7's record-triage). */
export const CRM_WRITE_NODES = [
  'feature.crm.nodes.grade-lead', // ADR 0954 P1 — records a lead grade (pending-run CAS)
  'feature.crm.nodes.route-lead', // ADR 0954 P2 — routes a lead (ledgered on contactId + epoch)
  'feature.crm.nodes.sla-rung', // ADR 0954 P3 — one speed-to-lead rung (ledgered on round + rung)
  'feature.crm.nodes.lead-evidence', // ADR0954 P4 — freezes erasable evidence once on the primary
  'feature.crm.nodes.create-contact',
  'feature.crm.nodes.update-contact-stage',
  'feature.crm.nodes.update-contact-owner',
  'feature.crm.nodes.convert-contact',
  'feature.crm.nodes.create-company',
  'feature.crm.nodes.create-deal',
  'feature.crm.nodes.move-deal-stage',
  'feature.crm.nodes.create-task',
  'feature.crm.nodes.complete-task',
  'feature.crm.nodes.log-activity',
  'feature.crm.nodes.persist-segment',
  'feature.crm.nodes.booking-create-link',
  'feature.crm.nodes.sign-request',
  'feature.crm.nodes.record-triage', // ADR 0837 D7
] as const;
const READ_NODES = [
  'feature.crm.nodes.list-companies',
  'feature.crm.nodes.get-company',
  'feature.crm.nodes.suppression-summary',
  'feature.crm.nodes.list-deals',
  'feature.crm.nodes.get-deal',
  'feature.crm.nodes.list-tasks',
  'feature.crm.nodes.list-segment-members',
  'feature.crm.nodes.booking-list',
  'feature.crm.nodes.sign-status',
  'feature.crm.nodes.get-contact', // ADR 0837 D7
  'feature.crm.nodes.check-first-touch', // ADR 0954 P3
] as const;
const PURE_NODES = ['feature.crm.nodes.triage', 'feature.crm.nodes.triage-enriched', 'feature.crm.nodes.segment-vocabulary', 'feature.crm.nodes.validate-segment', 'feature.crm.nodes.sla-deadline', 'feature.crm.nodes.routing-result'] as const;
const AI_LOGGED_NODE = 'feature.crm.nodes.assess-lead'; // ADR0326 invocation log, not the ordinary fast path
const ALL_WRITE_NODES = [...CRM_WRITE_NODES, AI_LOGGED_NODE] as const;
const GMAIL_SYNC = 'feature.crm.nodes.gmail-sync'; // side-effect since 1.4.0, classified on its own (ADR 0252)

interface Manifest {
  name: string;
  version: string;
  nodes: Array<{ typeId: string; role?: string; capabilities?: string[]; inputSchemaRef?: string; outputSchemaRef?: string }>;
}
const manifest = JSON.parse(readFileSync(join(PACK_DIR, 'pack.json'), 'utf8')) as Manifest;
const byId = new Map(manifest.nodes.map((n) => [n.typeId, n]));

describe('ADR 0627 D1 — the 18 CRM write nodes are classified, on every leg', () => {
  it('every manifest node is classified exactly once: 19 side-effect writes (one invocation-logged), 11 action reads, 6 pure (+ gmail-sync, side-effect since 1.4.0) — ADR 0837 D7 added record-triage + get-contact', () => {
    // A PARTITION: every manifest node is classified exactly once. (This was a
    // literal `29` + version `'1.11.0'` — numbers that churned on every pack
    // bump and could not catch an unclassified new node that replaced another.)
    const lists: readonly (readonly string[])[] = [CRM_WRITE_NODES, READ_NODES, PURE_NODES, [AI_LOGGED_NODE, GMAIL_SYNC]];
    const classified = lists.flat();
    expect(new Set(classified).size, 'a node is listed in two classifications').toBe(classified.length);
    expect(manifest.nodes.map((n) => n.typeId).filter((id) => !classified.includes(id)), 'unclassified manifest nodes').toEqual([]);
    expect(classified.filter((id) => !byId.has(id)), 'classified ids missing from the manifest').toEqual([]);
    for (const id of ALL_WRITE_NODES) {
      const node = byId.get(id);
      expect(node, `${id} not found in the manifest — this test would pass vacuously`).toBeTruthy();
      expect(node!.role, id).toBe('side-effect');
      expect(node!.capabilities ?? [], id).toContain('side-effectful');
    }
    for (const id of READ_NODES) {
      expect(byId.get(id)?.role, id).toBe('action');
      expect(byId.get(id)?.capabilities ?? [], id).not.toContain('side-effectful');
    }
    for (const id of PURE_NODES) expect(byId.get(id)?.role, id).toBe('pure');
    expect(byId.get(GMAIL_SYNC)?.capabilities).toContain('side-effectful');
  });

  it('the derived floor holds all 18 AND the fast path SERVES all 18 (membership alone is undischarged)', () => {
    for (const id of CRM_WRITE_NODES) {
      expect(MANIFEST_SIDE_EFFECT_FLOOR.has(id), `${id} not in the derived floor`).toBe(true);
      expect(MANIFEST_FAST_PATH_SERVED.has(id), `${id} held but NOT served — undischarged`).toBe(true);
    }
    expect(MANIFEST_SIDE_EFFECT_FLOOR.has(AI_LOGGED_NODE)).toBe(true);
    expect(MANIFEST_FAST_PATH_SERVED.has(AI_LOGGED_NODE)).toBe(false);
    // AI replay is discharged by the real starter/executor/invocation-log
    // witness in adr0954-p4-lead-qualification, including the repair call.
    // …and the reads are NOT in the floor: a read served from a recording is
    // correct, but a read classified side-effecting would be over-classification.
    for (const id of READ_NODES) expect(MANIFEST_SIDE_EFFECT_FLOOR.has(id), `${id} is a read`).toBe(false);
  });

  it('isSideEffectingNode — the exact predicate executor.ts branches on — returns true for all 18 and false for the reads', () => {
    for (const id of CRM_WRITE_NODES) expect(isSideEffectingNode(id, null), id).toBe(true);
    for (const id of READ_NODES) expect(isSideEffectingNode(id, null), id).toBe(false);
  });
});

describe('ADR 0627 D1 — pack shape: ADR 0525 schemas on the 14 writes; the feature pin', () => {
  it('every write node declares input + output refs resolving to files with the <pack>/<version>/<file> $id', () => {
    for (const id of ALL_WRITE_NODES) {
      const node = byId.get(id)!;
      for (const key of ['inputSchemaRef', 'outputSchemaRef'] as const) {
        const ref = node[key];
        expect(ref, `${id} lacks ${key}`).toBeTruthy();
        const path = join(PACK_DIR, ref!);
        expect(existsSync(path), `${id} ${key} → ${ref} does not exist`).toBe(true);
        const schema = JSON.parse(readFileSync(path, 'utf8')) as { $id?: string; type?: string };
        expect(schema.$id).toBe(`https://packs.openwop.dev/${manifest.name}/${manifest.version}/${ref!.replace(/^schemas\//, '')}`);
        expect(schema.type).toBe('object');
      }
    }
  });

  it('inputs declare NO required keys (the node reads {...config, ...inputs}); outputs are closed and require `success`', () => {
    for (const id of ALL_WRITE_NODES) {
      const node = byId.get(id)!;
      const input = JSON.parse(readFileSync(join(PACK_DIR, node.inputSchemaRef!), 'utf8')) as { required?: string[]; additionalProperties?: boolean; properties: Record<string, unknown> };
      expect(input.required ?? [], `${id} input.required — a required INPUT is a false claim when config may supply the key`).toEqual([]);
      expect(Object.keys(input.properties).length, `${id} input declares no properties`).toBeGreaterThan(0);
      const output = JSON.parse(readFileSync(join(PACK_DIR, node.outputSchemaRef!), 'utf8')) as { required?: string[]; additionalProperties?: boolean; properties: Record<string, unknown> };
      expect(output.additionalProperties, `${id} output is open`).toBe(false);
      expect(output.required ?? [], `${id} output.required`).toContain('success');
    }
  });

  it('the crm feature pins the pack at the manifest version and registers the surface', () => {
    expect(crmFeature.surface?.id).toBe('crm');
    expect(featureRequiredPacks(crmFeature).find((p) => p.name === 'feature.crm.nodes')).toEqual({ name: 'feature.crm.nodes', version: manifest.version });
  });
});

describe('BEHAVIOURAL — a replay :fork of create-task is served the recorded outcome and mints no second task', () => {
  let server: http.Server;
  let BASE = '';
  let cookie = '';
  const TENANT = `org:crm625-replay-${Date.now()}`;
  interface Body { runId: string; status: string; error: unknown; orgId: string; events: Array<{ type: string; nodeId?: string; payload?: { outputs?: { success?: boolean; task?: { taskId?: string; title?: string } } } }> }
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
    return { status: res.status, body: (await res.json().catch(() => undefined)) as Body }; // json() is untyped: the one boundary narrowing
  };
  const settleRun = async (runId: string): Promise<string> => {
    // A run-settle wait has no hook to await (the executor runs detached): poll
    // the run snapshot until it is terminal — the honest ceiling, not a sleep.
    let snap: { status?: string; error?: unknown } = {};
    await vi.waitFor(async () => {
      snap = (await call('GET', `/runs/${runId}`)).body ?? snap;
      expect(['completed', 'failed', 'cancelled']).toContain(snap.status ?? '');
    }, { timeout: 5000, interval: 25 });
    return snap.status === 'completed' ? 'completed' : `${snap.status}:${JSON.stringify(snap.error)}`;
  };

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_DEMO_MODE;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    const crm = getToggleDefault('crm');
    if (crm) await saveConfig({ ...crm, status: 'on' }, 'test');
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  it('live run → ONE task keyed task:<runId>:n1; replay fork → still ONE task, and the fork completed with the SOURCE outputs', async () => {
    const login = await call('POST', '/host/openwop-app/test/login', { email: 'crm625-replay-owner@acme.test', tenantId: TENANT });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const orgId = org.body.orgId as string;

    const workflowId = 'crm.replay.create-task';
    const title = 'Follow up with the replay-witness lead';
    registerWorkflow({ workflowId, nodes: [{ nodeId: 'n1', typeId: 'feature.crm.nodes.create-task', config: { orgId, title } }], edges: [] });

    const create = await call('POST', '/runs', { workflowId, inputs: {} });
    expect(create.status, JSON.stringify(create.body)).toBe(201);
    const runId = create.body.runId as string;
    expect(await settleRun(runId)).toBe('completed');

    const afterLive = await listTasks(TENANT, orgId);
    expect(afterLive.map((t) => t.taskId)).toEqual([`task:${bareRunId(runId)}:n1`]);

    // The fork runs under its OWN runId — so `idFor` alone would mint
    // `task:<forkRunId>:n1`. Only the side-effect classification (the fast path
    // serving the recorded outcome) keeps the count at one.
    const fork = await call('POST', `/runs/${runId}:fork`, { mode: 'replay' });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    const forkRunId = fork.body.runId as string;
    expect(forkRunId).not.toBe(runId);
    expect(await settleRun(forkRunId)).toBe('completed');

    const afterFork = await listTasks(TENANT, orgId);
    expect(afterFork.map((t) => t.taskId), 'a replay fork re-executed create-task — the classification is not guarding it').toEqual([`task:${bareRunId(runId)}:n1`]);

    // The fork's node completed WITH the recorded outputs: the SOURCE run's id.
    const bundle = await call('GET', `/host/openwop-app/runs/${bareRunId(forkRunId)}/debug-bundle`);
    const done = (bundle.body?.events ?? [])
      .find((e) => e.type === 'node.completed' && e.nodeId === 'n1');
    expect(done?.payload?.outputs?.success).toBe(true);
    expect(done?.payload?.outputs?.task?.taskId).toBe(`task:${bareRunId(runId)}:n1`);
    expect(done?.payload?.outputs?.task?.title).toBe(title);
  });

  it('a fork that repeats create-contact with an email or a named id leaves one contact: replay is served, a branch gets a clear answer', async () => {
    expect((await call('POST', '/host/openwop-app/test/login', { email: 'crm625-replay-owner@acme.test', tenantId: TENANT })).status).toBe(201);
    const named = async (name: string): Promise<string[]> => (await listContacts(TENANT)).filter((c) => c.name === name).map((c) => c.contactId);
    const forked = async (runId: string, body: Record<string, unknown>): Promise<string> => {
      const fork = await call('POST', `/runs/${runId}:fork`, body);
      expect(fork.status, JSON.stringify(fork.body)).toBe(201);
      return settleRun(fork.body.runId);
    };
    // The id comes from the run, or the workflow names it.
    for (const [name, config, branch] of [
      ['Derived id', { email: 'derived-id@acme.test' }, 'failed'],
      ['Fixed id', { contactId: 'crm:replay-fixed' }, 'completed'],
    ] as const) {
      const workflowId = `crm.replay.create-contact.${branch}`;
      registerWorkflow({ workflowId, nodes: [{ nodeId: 'n1', typeId: 'feature.crm.nodes.create-contact', config: { name, ...config } }], edges: [] });
      const create = await call('POST', '/runs', { workflowId, inputs: {} });
      expect(create.status, JSON.stringify(create.body)).toBe(201);
      expect(await settleRun(create.body.runId)).toBe('completed');
      const made = await named(name);
      expect(made).toHaveLength(1);

      expect(await forked(create.body.runId, { mode: 'replay' }), `${name}: replay`).toBe('completed');
      expect(await named(name)).toEqual(made);
      // A branch runs the step again: the address is taken, or the person can see the contact at that id.
      expect(await forked(create.body.runId, { mode: 'branch', fromSeq: 0 }), `${name}: branch`).toMatch(new RegExp(`^${branch}`));
      expect(await named(name)).toEqual(made);
    }
  });
});
