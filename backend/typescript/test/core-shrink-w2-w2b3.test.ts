/**
 * Core-shrink Wave 2 (W2b3, ADR 1241 P5) — the assistant leaves core for the
 * sellable `agents` bundle, after its pending-action queue moved to host (#6880).
 * Pinned here:
 *
 *  1. A BUILD WITHOUT IT (what the generated registry does): its routes answer 404,
 *     its toggle is unknown, and the service desk still drafts, owns and decides a
 *     support reply through the host queue. An assistant kind has no owner and
 *     refuses typed. This case boots FIRST, so the assistant never registered.
 *  2. THE CATALOG MOVE and the ADR 0820 §8.2 restore: `assistant` is in `agents`,
 *     not in core, is not a retired toggle id, and registers a default-ON tenant
 *     toggle. The G2 ledger records it as `moves`.
 *  3. NO BEHAVIOUR CHANGE for the stock distribution: with the default ON, the
 *     routes and the chat tools serve as before, and the loop workflows belong to
 *     the `assistant` toggle at run start.
 *  4. EVERY LANE REFUSES WHEN IT IS OFF for one workspace (ADR 1106 D3.2, D3.5):
 *     the routes answer 404, the chat tools return a typed `feature_disabled`, and
 *     the demo seeder skips. Another workspace keeps serving (the positive control),
 *     and a support reply in the OFF workspace is still drafted AND EDITED (the queue
 *     and its edit route are host).
 *  5. EDITING A SUPPORT REPLY never goes through the assistant toggle: in a build
 *     without the assistant (1d) and with it OFF (4d), the inboxes' edit route
 *     (`PATCH /host/openwop-app/assistant/pending-actions/:id`) still edits the
 *     reply's text and still refuses re-pointing its ticket (422).
 *
 * Red when: `requireFeatureEnabled` leaves the route wrapper (4a); a tool loses its
 * `resolveFeatureAccess` check (4b); the loop workflows lose their featureId (3b);
 * the service desk's fallback owner or the host approval wiring stops working
 * without the assistant (1c); the draft edit goes back behind the assistant toggle
 * or into the assistant feature (1d, 4d); `assistant` goes back to core (2a).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { workflowOwningFeature } from '../src/host/workflowFeatureGate.js';
import { createTicket } from '../src/features/service-desk/tickets.js';
import { enqueueActionWithApproval, decideActionViaApproval, contentHashOf } from '../src/host/actionQueue/approval.js';
import { getPendingAction } from '../src/host/actionQueue/store.js';
import { getApproval } from '../src/host/approvalService.js';
import { ASSISTANT_LIST_COMMITMENTS_TOOL_ID, ASSISTANT_COMPOSE_BRIEFING_TOOL_ID } from '../src/features/assistant/agentTools.js';
import { ASSISTANT_LOOPS } from '../src/features/assistant/loops.js';
import { seedDemoAssistant } from '../src/features/assistant/demoAssistantSeed.js';

const REPO = join(__dirname, '..', '..', '..');
let BASE = '';
let server: http.Server | null = null;

async function boot(): Promise<void> {
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
}
async function stop(): Promise<void> {
  if (server) await new Promise<void>((res) => server!.close(() => res()));
  server = null;
}

beforeAll(() => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
});
afterAll(async () => { delete process.env.OPENWOP_TEST_AUTH_ENABLED; await stop(); });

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
  const tenant = `org:w2b3-${Date.now()}-${n++}`;
  const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w2b3.test`, tenantId: tenant });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: (r.body.user as { userId: string }).userId, tenant };
}
async function assistantOffFor(tenantId: string): Promise<void> {
  const d = getToggleDefault('assistant')!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
}
const tool = (o: { tenant: string; userId: string }, name: string) =>
  createAgentToolProvider({ tenantId: o.tenant, runId: `run-w2b3-${n++}`, actingUserId: o.userId }).executeTool({ name, input: {} });

/** Edit a support reply through the inboxes' edit route, as the workspace owner:
 *  the text edit lands, and re-pointing the ticket is refused (422). */
async function editsSupportReply(o: { c: ReturnType<typeof client>; tenant: string }): Promise<void> {
  const org = await o.c('POST', '/host/openwop-app/orgs', { name: `Support ${n++}` });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const { ticket } = await createTicket({ tenantId: o.tenant, orgId: org.body.orgId as string, subject: 'Refund please', channel: 'manual', createdBy: 'system' });
  const action = await enqueueActionWithApproval(o.tenant, { kind: 'servicedesk.reply', payload: { ticketId: ticket.ticketId }, draft: 'first draft' });
  const path = `/host/openwop-app/assistant/pending-actions/${encodeURIComponent(action.actionId)}`;
  const edited = await o.c('PATCH', path, { draft: 'Your refund is on its way.', expectedContentHash: contentHashOf(action) });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect(edited.body.draft).toBe('Your refund is on its way.');
  expect((await getPendingAction(o.tenant, action.actionId))?.draft).toBe('Your refund is on its way.');
  const repointed = await o.c('PATCH', path, { payload: { ticketId: 'tkt-other' }, expectedContentHash: edited.body.contentHash });
  expect(repointed.status, JSON.stringify(repointed.body)).toBe(422);
}

async function supportReply(tenantId: string): Promise<{ actionId: string; approvalId: string }> {
  const { ticket } = await createTicket({ tenantId, orgId: `${tenantId}:org`, subject: 'Where is my order', channel: 'manual', createdBy: 'system' });
  const action = await enqueueActionWithApproval(tenantId, { kind: 'servicedesk.reply', payload: { ticketId: ticket.ticketId }, draft: 'It ships tomorrow.' });
  return { actionId: action.actionId, approvalId: action.approvalId! };
}

describe('1. a build without the assistant (boots first)', () => {
  let removed: (typeof BACKEND_FEATURES)[number] | undefined;
  beforeAll(async () => {
    const i = BACKEND_FEATURES.findIndex((f) => f.id === 'assistant');
    expect(i, 'the assistant is in the registry before the cut').toBeGreaterThanOrEqual(0);
    removed = BACKEND_FEATURES.splice(i, 1)[0];
    await boot();
  }, 60_000);
  afterAll(async () => {
    await stop();
    if (removed) BACKEND_FEATURES.push(removed);
  });

  it('1a. its routes answer 404 and its toggle is unknown', async () => {
    const o = await owner();
    for (const path of ['/host/openwop-app/assistant/commitments', '/host/openwop-app/assistant/briefing', '/host/openwop-app/assistant/loops']) {
      expect((await o.c('GET', path)).status, path).toBe(404);
    }
    expect(getToggleDefault('assistant')).toBeNull();
  });

  it('1b. an assistant kind has no owner and refuses typed', async () => {
    await expect(enqueueActionWithApproval(`org:w2b3-none-${n++}`, { kind: 'email.send', payload: { to: ['a@example.com'] }, draft: 'hi' }))
      .rejects.toMatchObject({ code: 'conflict', httpStatus: 409 });
  });

  it('1c. the service desk still drafts, owns and decides a support reply through the host queue', async () => {
    const tenantId = `org:w2b3-sd-${n++}`;
    const { actionId, approvalId } = await supportReply(tenantId);
    expect(await getApproval(approvalId)).toMatchObject({ kind: 'assistant-action', rosterId: '', persona: 'Service desk', status: 'pending' });
    const action = (await getPendingAction(tenantId, actionId))!;
    const decided = await decideActionViaApproval(tenantId, approvalId, 'approved', {
      decidedByUserId: 'approver-1', expectedContentHash: contentHashOf(action), decider: { spellings: ['approver-1'], isOperator: true },
    });
    expect(decided?.changed).toBe(true);
    expect(['sent', 'failed']).toContain((await getPendingAction(tenantId, actionId))!.status);
  });

  it('1d. the inboxes can still edit a support reply (the edit route is host, not the assistant\'s)', async () => {
    await editsSupportReply(await owner());
  });
});

describe('with the assistant in the build', () => {
  beforeAll(async () => { await boot(); }, 60_000);

  it('2a. bundles.json lists `assistant` in `agents` and not in core; the G2 ledger records the move', () => {
    const catalog = JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as { core: string[]; bundles: Record<string, { features: string[]; sellable?: boolean }> };
    expect(catalog.core).not.toContain('assistant');
    expect(catalog.bundles.agents!.features).toContain('assistant');
    expect(catalog.bundles.agents!.sellable).not.toBe(false);
    const ledger = JSON.parse(readFileSync(join(REPO, 'scripts', 'core-reachability.ledger.json'), 'utf8')) as { unreachableCore: { features: Record<string, { disposition: string }> } };
    expect(ledger.unreachableCore.features.assistant?.disposition).toBe('moves');
  });

  it('2b. it registers a default-ON tenant toggle and is not a retired toggle id', () => {
    expect(getToggleDefault('assistant')).toMatchObject({ id: 'assistant', status: 'on', bucketUnit: 'tenant', category: 'Agents' });
    const src = readFileSync(join(REPO, 'backend', 'typescript', 'src', 'features', 'index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\];/.exec(src)?.[1];
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).not.toContain('assistant');
  });

  it('3a. toggle ON (the default): the routes and the chat tools serve', async () => {
    const o = await owner();
    const r = await o.c('GET', '/host/openwop-app/assistant/commitments');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const t = await tool(o, ASSISTANT_LIST_COMMITMENTS_TOOL_ID);
    expect(t.isError, String(t.content)).toBeFalsy();
  });

  it('3b. every loop workflow belongs to the `assistant` toggle at run start', () => {
    expect(ASSISTANT_LOOPS.length).toBe(3);
    for (const loop of ASSISTANT_LOOPS) expect(workflowOwningFeature(loop.workflowId), loop.workflowId).toBe('assistant');
  });

  it('4a. OFF for one workspace: its routes answer 404; another workspace still serves', async () => {
    const o = await owner();
    const other = await owner();
    await assistantOffFor(o.tenant);
    for (const path of ['/host/openwop-app/assistant/commitments', '/host/openwop-app/assistant/briefing', '/host/openwop-app/assistant/pending-actions']) {
      expect((await o.c('GET', path)).status, path).toBe(404);
    }
    expect((await o.c('POST', '/host/openwop-app/assistant/workspace-conversation', {})).status).toBe(404);
    expect((await other.c('GET', '/host/openwop-app/assistant/commitments')).status, 'positive control').toBe(200);
  });

  it('4b. OFF: the chat tools return a typed feature_disabled, never an empty result', async () => {
    const o = await owner();
    const other = await owner();
    await assistantOffFor(o.tenant);
    for (const name of [ASSISTANT_LIST_COMMITMENTS_TOOL_ID, ASSISTANT_COMPOSE_BRIEFING_TOOL_ID]) {
      const r = await tool(o, name);
      expect(r.isError, name).toBe(true);
      expect((JSON.parse(r.content as string) as { error?: string }).error, name).toBe('feature_disabled');
    }
    expect((await tool(other, ASSISTANT_LIST_COMMITMENTS_TOOL_ID)).isError, 'positive control').toBeFalsy();
  });

  it('4c. OFF: the demo seeder skips, and a support reply is still drafted (the queue is host)', async () => {
    const o = await owner();
    await assistantOffFor(o.tenant);
    expect(await seedDemoAssistant(o.tenant)).toMatchObject({ created: 0, details: { skipped: ['assistant'] } });
    const { actionId } = await supportReply(o.tenant);
    expect((await getPendingAction(o.tenant, actionId))?.status).toBe('pending');
  });

  it('4d. OFF: the inboxes can still edit a support reply (the edit route ignores the assistant toggle)', async () => {
    const o = await owner();
    await assistantOffFor(o.tenant);
    expect((await o.c('GET', '/host/openwop-app/assistant/commitments')).status, 'the assistant itself is off here').toBe(404);
    await editsSupportReply(o);
  });
});
