/**
 * ADR 0673 D1 (`WFAWF-24`) — the workflow-author WRITE nodes must not re-execute on a
 * `mode:'replay'` fork.
 *
 * WHY: all four nodes shipped `role:"action"` with no `side-effectful` capability, so none
 * reached `MANIFEST_FAST_PATH_SERVED` and `isSideEffectingNode` returned false for every one.
 * `executor.ts:983` gates the recorded-outcome serve on exactly that predicate, so `persist`
 * re-executed and could durably register a SECOND workflow. The pack header claimed the
 * opposite ("replay/fork read the recorded result"), and the executor reads `role` zero times.
 *
 * **WHY THIS TEST NEEDS A STAGED DIVERGENCE — and why the obvious version is born GREEN.**
 * A plain replay fork serves `draft`'s `ctx.callAI` from the SOURCE run's invocation record
 * (`aiProvidersHost.ts:729`), so the re-drafted definition is byte-identical, `persist` upserts
 * the same id, and "assert no second row" passes with the BROKEN manifest. The CRM precedent
 * was born red for a mechanism that does not exist here (a per-run id key, which ADR 0596
 * deliberately removed from `parseDefinition`).
 *
 * So the divergence is staged: a pending mock program makes `aiProvidersHost.ts:728` skip the
 * source-run fallback by design (that is how the RFC 0041 §B divergence witness reaches the
 * mock), and the fork's `draft` returns a DIFFERENT workflowId. Only the side-effect
 * classification then keeps the durable count at one.
 *
 * BORN RED on the `role:"action"` manifest: the fork re-executes `persist` with definition B
 * and a second owned workflow appears.
 *
 * The divergence is a PRECONDITION, so it is asserted: if the fork's `draft` ever stops
 * returning B (the pending-mock skip at `aiProvidersHost.ts` no longer applies), the end
 * state is `['authored.A']` even with `persist` re-executing, and the witness would pass
 * over the exact defect it guards. MEASURED wave 18: with `mockProgramPending` forced
 * false, the pre-upgrade version of this file stayed GREEN.
 *
 * SABOTAGE (wave 18, probe-witnessed): making `isSideEffectingNode` return false for
 * `feature.workflow-author.*` (both legs — the generated served set AND the typeId
 * pattern) turns this red.
 *
 * CORRECTED 2026-12-01 (ADR 1151). The staged divergence above can no longer come from
 * `draft`: its manifest says `role:"side-effect"`, and ADR 1151 makes that role binding on
 * the loaded pack module ahead of the build's AI holdback, so a replay fork SERVES `draft`'s
 * recorded definition and the pending mock program is never consumed. The divergence now
 * comes from an in-process, UNCLASSIFIED `shape` node between `draft` and `persist` that
 * hands `persist` definition B on the fork. The precondition is unchanged in kind: if the
 * fork's `shape` did not produce B, a re-executed `persist` would be invisible. The test
 * also pins the new `draft` behaviour: served from the source, zero model calls.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { bareRunId } from './support/bareRunId.js';
import { createApp } from '../src/index.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { listOwned } from '../src/host/workflowOwnership.js';
import { programMock, resetMockPrograms, hasPendingMockProgram } from '../src/providers/dispatchMock.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';

const TENANT = `org:wfa-replay-${Date.now()}`;
const DRAFT_NODE = 'd1';
const SHAPE_TYPE = 'test.wfa-replay.shape';
/** What the in-process `shape` node hands `persist`. Flipped between the live run and the fork. */
let shapedWorkflowId = 'authored.A';
let server: http.Server;
let BASE = '';
let cookie = '';

interface Body {
  runId?: string;
  orgId?: string;
  status?: string;
  error?: unknown;
  events?: Array<{ type: string; nodeId?: string; payload?: { outputs?: Record<string, unknown> } }>;
}

const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
  return { status: res.status, body: (await res.json().catch(() => undefined)) as Body }; // json() is untyped: the one boundary narrowing
};

const settleRun = async (runId: string): Promise<string> => {
  // A run-settle wait has no hook to await (the executor runs detached): poll the
  // snapshot until terminal — the honest ceiling, not a fixed sleep.
  let snap: Body = {};
  await vi.waitFor(async () => {
    snap = (await call('GET', `/runs/${runId}`)).body ?? snap;
    expect(['completed', 'failed', 'cancelled']).toContain(snap.status ?? '');
  }, { timeout: 5000, interval: 25 });
  return snap.status === 'completed' ? 'completed' : `${snap.status}:${JSON.stringify(snap.error)}`;
};

/** A minimal VALID definition the closed-world validator accepts. */
const defWith = (workflowId: string): Record<string, unknown> => ({
  workflowId,
  nodes: [{ nodeId: 'a', typeId: 'core.flow.noop' }],
  edges: [],
});

const program = (def: Record<string, unknown>): void => {
  programMock(DRAFT_NODE, [{ content: JSON.stringify(def), stopReason: 'end_turn', inputTokens: 8, outputTokens: 8 }]);
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { resetMockPrograms(); await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 0673 D1 — a replay :fork must not author a second workflow', () => {
  it('live run authors ONE workflow; a DIVERGED replay fork still leaves ONE, and persist reports the SOURCE id', async () => {
    const login = await call('POST', '/host/openwop-app/test/login', { email: 'wfa-replay@acme.test', tenantId: TENANT });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const orgId = org.body.orgId as string;

    // An in-process node with NO side-effect classification: it re-executes on a replay
    // fork, which is what stages the divergence `persist` must not act on.
    getNodeRegistry().register({
      typeId: SHAPE_TYPE, version: '1.0.0',
      // eslint-disable-next-line @typescript-eslint/require-await
      async execute() { return { status: 'success', outputs: { definition: defWith(shapedWorkflowId) } }; },
    });
    const workflowId = 'wfa.replay.witness';
    registerWorkflow({
      workflowId,
      nodes: [
        // This pack reads `ctx.inputs` ONLY (`index.mjs:181`), unlike the CRM pack which
        // merges `{...config, ...inputs}` itself — so these are node INPUTS, not config.
        { nodeId: DRAFT_NODE, typeId: 'feature.workflow-author.nodes.draft', inputs: { intent: 'a witness workflow', provider: 'mock', model: DRAFT_NODE, orgId } },
        { nodeId: 's1', typeId: SHAPE_TYPE },
        { nodeId: 'p1', typeId: 'feature.workflow-author.nodes.persist', inputs: { orgId } },
      ],
      edges: [
        { edgeId: 'e1', sourceNodeId: DRAFT_NODE, targetNodeId: 's1' },
        { edgeId: 'e2', sourceNodeId: 's1', targetNodeId: 'p1' },
      ],
    });

    // ── the live run authors definition A ────────────────────────────────────
    program(defWith('authored.A'));
    const create = await call('POST', '/runs', { workflowId, inputs: {} });
    expect(create.status, JSON.stringify(create.body)).toBe(201);
    const runId = create.body.runId as string;
    expect(await settleRun(runId)).toBe('completed');

    const afterLive = await listOwned(TENANT);
    expect(afterLive.map((r) => r.workflowId), 'the live run authors exactly one').toEqual(['authored.A']);

    // ── the fork is DIVERGED: the unclassified `shape` hands persist B. A pending
    //    draft program for B is staged too; ADR 1151 must leave it UNCONSUMED ───
    program(defWith('authored.B'));
    shapedWorkflowId = 'authored.B';
    const fork = await call('POST', `/runs/${runId}:fork`, { mode: 'replay' });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    const forkRunId = fork.body.runId as string;
    expect(forkRunId).not.toBe(runId);
    expect(await settleRun(forkRunId)).toBe('completed');

    const afterFork = await listOwned(TENANT);
    expect(afterFork.map((r) => r.workflowId).sort(),
      'the fork must not durably author a SECOND workflow — persist is replay-served',
    ).toEqual(['authored.A']);

    const bundle = await call('GET', `/host/openwop-app/runs/${bareRunId(forkRunId)}/debug-bundle`);
    expect(bundle.status, JSON.stringify(bundle.body)).toBe(200);
    const completed = (nodeId: string): Record<string, unknown> | undefined =>
      (bundle.body.events ?? []).find((e) => e.type === 'node.completed' && e.nodeId === nodeId)?.payload?.outputs;
    // PRECONDITION — the fork really diverged: `shape` handed persist B, not A.
    expect((completed('s1')?.definition as { workflowId?: string } | undefined)?.workflowId,
      'the fork did not diverge — this witness cannot see a re-executed persist').toBe('authored.B');
    // ADR 1151 — `draft` (role:"side-effect") is SERVED its source outcome: A, and the
    // staged B program is never reached because the node made no model call.
    expect((completed(DRAFT_NODE)?.definition as { workflowId?: string } | undefined)?.workflowId,
      'draft must be served the source run\'s definition').toBe('authored.A');
    expect(hasPendingMockProgram(DRAFT_NODE), 'a served draft makes no model call').toBe(true);
    // The claim in the title: the fork's persist was SERVED the source run's outcome.
    expect(completed('p1')?.workflowId, 'persist must report the SOURCE run\'s id').toBe('authored.A');
  });
});
