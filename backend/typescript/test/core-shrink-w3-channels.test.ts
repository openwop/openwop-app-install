/**
 * Core-shrink W3 (ADR 1241 P5 Wave 3) — builder w3ch: `channels` leaves core for the
 * sellable `team-collaboration` bundle. The seams and the catalog are pinned, without
 * booting the app, by `core-shrink-w3-channels-seams.test.ts`; this file boots it
 * (the route and tool lanes need the composed registry).
 *
 * Pinned here:
 *  1. TOGGLE: `channels` registers a default-ON tenant toggle (category Chat), so the
 *     stock distribution keeps today's behaviour (ADR 1106 D3.4).
 *  2. NO BEHAVIOUR CHANGE by default: create, list and read a channel, the
 *     scheduled-chat channel route, and the `openwop:channels.list` tool all serve.
 *  3. EVERY LANE REFUSES WHEN OFF (ADR 1106 D3.5): with the toggle OFF for one
 *     workspace, the channel routes and the scheduled-chat CHANNEL route answer 404
 *     naming the feature, and the tool returns a typed `feature_disabled`; another
 *     workspace keeps serving (the positive control), and the org-scoped scheduled
 *     chats route is untouched.
 *  4. A SCHEDULED CHAT BOUND TO A CHANNEL does not fire while channels is off: the
 *     fire gate (`scheduledChatFireRefusal`) answers `target-refused` before a run
 *     starts, so no model is called and no message is written; with channels on the
 *     same schedule fires, and turning channels back on resumes it.
 *
 * The frontend half (the rail's Channels section and its actions hidden while OFF)
 * is pinned by `frontend/react/src/chat/__tests__/channelsGate.test.tsx`.
 *
 * Sabotage-witnessed: make the routes' `gate` a no-op again → the route 404 case reds;
 * drop the tool's `resolveFeatureAccess` check → the `feature_disabled` case reds;
 * drop the `channels` check from scheduled-agent-chats' `channelCaller` → the
 * scheduled-route case reds; drop the channel check from `scheduledChatFireRefusal`
 * → the scheduled-fire OFF case reds.
 *
 * unique-kill: backend/typescript/src/features/channels/feature.ts — a channel route, the scheduled-chat channel route or the channels tool still serving with the channels toggle off
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { CHANNELS_LIST_TOOL_ID } from '../src/features/channels/agentTools.js';
import { CHANNELS_LABEL } from '../src/features/channels/routes.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import type { StartRunDeps } from '../src/host/runStarter.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import type { Storage } from '../src/storage/storage.js';
import { getJob } from '../src/host/schedulingService.js';
import { fireJob } from '../src/host/scheduleDaemon.js';
import { ensureConversationMeta } from '../src/host/conversationStore.js';
import { createScheduledChat } from '../src/features/scheduled-agent-chats/scheduledChatService.js';

let BASE: string; let server: http.Server; let storage: Storage; let deps: StartRunDeps;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
  getAgentRegistry().register({ agentId: 'w3ch.agent', persona: 'Standup Agent', modelClass: 'general', systemPrompt: 'Post the standup.', packName: 'test.w3ch', packVersion: '0.0.1' });
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { delete process.env.OPENWOP_TEST_AUTH_ENABLED; await new Promise<void>((res) => server.close(() => res())); });

interface Res { status: number; body: Record<string, unknown>; text: string }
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
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* not json */ }
    return { status: res.status, body: parsed, text };
  };
}
let n = 0;
async function owner(): Promise<{ c: ReturnType<typeof client>; userId: string; tenant: string }> {
  const c = client();
  const tenant = `org:w3ch-${Date.now()}-${n++}`;
  const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w3ch.test`, tenantId: tenant });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: (r.body.user as { userId: string }).userId, tenant };
}
/** Turn `channels` OFF for exactly `tenantId` (every other workspace keeps the default ON). */
async function offFor(tenantId: string): Promise<void> {
  const d = getToggleDefault('channels')!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
}
async function makeChannel(o: Awaited<ReturnType<typeof owner>>, name: string): Promise<string> {
  const r = await o.c('POST', '/host/openwop-app/channels', { name, visibility: 'public' });
  expect(r.status, r.text).toBe(201);
  return (r.body.channel as { conversationId: string }).conversationId;
}
const tool = (o: { tenant: string; userId: string }) =>
  createAgentToolProvider({ tenantId: o.tenant, runId: `run-w3ch-${n++}`, actingUserId: o.userId }).executeTool({ name: CHANNELS_LIST_TOOL_ID, input: {} });
const namesFeature = (r: Res): boolean => r.text.includes('"feature":"channels"');
const scheduledChannelPath = (id: string) => `/host/openwop-app/scheduled-chats/channels/${encodeURIComponent(id)}/chats`;

describe('toggle', () => {
  it('channels registers a default-ON tenant toggle (the stock distribution keeps it on)', () => {
    expect(getToggleDefault('channels')).toMatchObject({ id: 'channels', status: 'on', bucketUnit: 'tenant', category: 'Chat', label: CHANNELS_LABEL });
  });
});

describe('channels ON (default) — behaviour as before', () => {
  it('create, list, read, the scheduled-chat channel route and the tool all serve', async () => {
    const o = await owner();
    const id = await makeChannel(o, 'w3ch-default');
    const list = await o.c('GET', '/host/openwop-app/channels');
    expect(list.status, list.text).toBe(200);
    expect(JSON.stringify(list.body.channels)).toContain(id);
    expect((await o.c('GET', `/host/openwop-app/channels/${encodeURIComponent(id)}`)).status).toBe(200);
    const sched = await o.c('GET', scheduledChannelPath(id));
    expect(sched.status, sched.text).toBe(200);
    const t = await tool(o);
    expect(t.isError, String(t.content)).toBeFalsy();
    expect(String(t.content)).toContain(id);
  });
});

describe('channels OFF for one workspace — every lane refuses; others are untouched', () => {
  it('the channel routes answer 404 naming the feature', async () => {
    const o = await owner();
    const other = await owner();
    const id = await makeChannel(o, 'w3ch-off');
    await offFor(o.tenant);

    const list = await o.c('GET', '/host/openwop-app/channels');
    expect(list.status, list.text).toBe(404);
    expect(namesFeature(list), list.text).toBe(true);
    const read = await o.c('GET', `/host/openwop-app/channels/${encodeURIComponent(id)}`);
    expect(read.status, read.text).toBe(404);
    expect(read.text).not.toContain('w3ch-off');
    const create = await o.c('POST', '/host/openwop-app/channels', { name: 'w3ch-off-again', visibility: 'public' });
    expect(create.status, create.text).toBe(404);
    const post = await o.c('POST', `/host/openwop-app/channels/${encodeURIComponent(id)}/messages`, { content: 'hello' });
    expect(post.status, post.text).toBe(404);
    expect(namesFeature(post), post.text).toBe(true);

    expect((await other.c('GET', '/host/openwop-app/channels')).status, 'another workspace still lists').toBe(200);
  });

  it('the scheduled-chat CHANNEL route refuses too; the org-scoped scheduled route does not', async () => {
    const o = await owner();
    const id = await makeChannel(o, 'w3ch-sched');
    await offFor(o.tenant);
    const r = await o.c('GET', scheduledChannelPath(id));
    expect(r.status, r.text).toBe(404);
    expect(namesFeature(r), r.text).toBe(true);
    const org = await o.c('GET', `/host/openwop-app/scheduled-chats/orgs/${encodeURIComponent(o.tenant)}/chats`);
    expect(namesFeature(org), 'the org route never asks the channels toggle').toBe(false);
  });

  it('the channels.list tool returns a typed feature_disabled, never an empty list', async () => {
    const o = await owner();
    const other = await owner();
    await offFor(o.tenant);
    const r = await tool(o);
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content as string) as { error?: string; message?: string; channels?: unknown };
    expect(body.error).toBe('feature_disabled');
    expect(body.message).toContain(CHANNELS_LABEL);
    expect(body.channels).toBeUndefined();
    expect((await tool(other)).isError, 'another workspace still lists').toBeFalsy();
  });
});

describe('a scheduled chat bound to a channel — the fire gate asks channels', () => {
  /** A public channel in `tenant` owned by `ownerUserId`, with `agent:w3ch.agent` as a member. */
  async function channelWithAgent(tenant: string, ownerUserId: string): Promise<string> {
    const id = `chan-w3ch-${n++}`;
    const now = new Date().toISOString();
    await storage.createChatSession({ sessionId: id, tenantId: tenant, title: 'Standup', createdAt: now, updatedAt: now, messageCount: 0 });
    await ensureConversationMeta(tenant, id, { type: 'channel', ownerUserId, participants: ['agent:w3ch.agent'], channel: { name: `standup-${n}`, visibility: 'public' } });
    return id;
  }
  const fire = async (jobId: string) => fireJob(deps, (await getJob(jobId))!, { trigger: 'manual', applyBudget: false });
  const runsOf = async (jobId: string): Promise<number> => (await storage.listRuns({ limit: 500 })).filter((r) => {
    const sch: unknown = r.metadata['schedule'];
    return typeof sch === 'object' && sch !== null && 'jobId' in sch && sch.jobId === jobId;
  }).length;
  const messagesIn = async (id: string): Promise<number> => storage.countChatSessionMessages(id);

  it('OFF: target-refused, no run (so no model call), no message; ON again: it fires', async () => {
    const o = await owner();
    const ch = await channelWithAgent(o.tenant, o.userId);
    const chat = await createScheduledChat(o.tenant, { channelId: ch }, o.userId, { agentId: 'w3ch.agent', prompt: 'standup', conversationId: ch, cronExpr: '0 9 * * 1-5' });
    const jobId = `schedchat-${chat.chatId}`;
    await offFor(o.tenant);

    expect(await fire(jobId)).toEqual({ skipped: 'target-refused' });
    expect(await runsOf(jobId), 'no run started, so nothing could call a model').toBe(0);
    expect(await messagesIn(ch), 'nothing written to the channel').toBe(0);
    expect((await getJob(jobId))?.enabled, 'non-destructive: the job stays armed').toBe(true);

    // Channels back on for this workspace: the same job fires (the skip resumed).
    const d = getToggleDefault('channels')!;
    await saveConfig({ ...d, tenantOverrides: {} }, 'test');
    expect(await fire(jobId)).toHaveProperty('runId');
    expect(await runsOf(jobId)).toBe(1);
  });

  it('ON (default): the channel schedule fires', async () => {
    const o = await owner();
    const ch = await channelWithAgent(o.tenant, o.userId);
    const chat = await createScheduledChat(o.tenant, { channelId: ch }, o.userId, { agentId: 'w3ch.agent', prompt: 'standup', conversationId: ch, cronExpr: '0 9 * * 1-5' });
    expect(await fire(`schedchat-${chat.chatId}`)).toHaveProperty('runId');
  });
});

