/**
 * Core-shrink Wave 4 (ADR 1241 P5, U13): every lane of the intent-ledger PRODUCT
 * follows its toggle (ADR 1106 D3.5), and the ENFORCEMENT does not.
 *
 *  1. ON (default): the mission routes serve, as before.
 *  2. OFF for one workspace: every route answers 404 (`feature: 'intent-ledger'`),
 *     both agent tools refuse with `feature_disabled`; another workspace keeps
 *     serving (the positive control).
 *  3. OFF does not lift a mission already approved: the host tool gate still narrows
 *     the conversation's tools. Turning the product off must never hand the agent
 *     back the tools a mission withheld.
 *  4. A BUILD WITHOUT IT: with the feature cut from the registry before boot, the
 *     route is a 404 and the gate still narrows (the store and gate are host).
 *
 * Sabotage-witnessed (review-lane `local/witness`): drop `requireFeatureEnabled` from
 * the GET route in `features/intent-ledger/routes.ts` → the OFF route case reds; drop
 * the toggle check from the draft tool → the OFF tool case reds; read the toggle in
 * `host/conversationToolScope.ts` (skip the ledger while off) → case 3 reds.
 *
 * unique-kill: backend/typescript/src/features/intent-ledger/routes.ts — the GET route stops checking requireFeatureEnabled, so an OFF workspace still serves missions
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { resolveConversationToolGate } from '../src/host/conversationToolScope.js';
import { newLedgerId, saveLedger } from '../src/host/intentLedger/store.js';
import { INTENT_LEDGER_DRAFT_TOOL_ID, INTENT_LEDGER_GET_TOOL_ID } from '../src/features/intent-ledger/agentTools.js';

const ID = 'intent-ledger';
const SECRET = 'test-session-secret-at-least-32-characters-long';
const CEILING = ['tool.read', 'tool.write', 'tool.delete'];

async function approved(tenantId: string, conversationId: string): Promise<void> {
  const now = new Date().toISOString();
  await saveLedger({
    ledgerId: newLedgerId(), tenantId, conversationId, goal: 'Read only', allowed: ['tool.read'], forbidden: [], requireApproval: [],
    successCriteria: [], status: 'approved', proposedBy: 'user', approvedBy: 'owner', approvedAt: now, createdAt: now, updatedAt: now,
  });
}
const gate = (tenantId: string, conversationKey: string) => resolveConversationToolGate({ tenantId, conversationKey, ceiling: CEILING, approvals: [] });

describe('core-shrink W4 — intent-ledger: every product lane follows the toggle; enforcement does not', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;
  let BASE = '';

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = SECRET;
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_DEMO_MODE;
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  }, 120_000);
  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  let n = 0;
  /** A signed-in owner of a fresh workspace with one conversation of their own. */
  async function workspace(): Promise<{ call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>; tenant: string; userId: string; conv: string }> {
    let cookie = '';
    const tenant = `org:w4il-${Date.now()}-${n++}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const h = r.headers as { getSetCookie?: () => string[] };
      for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    };
    const login = await call('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w4il.test`, tenantId: tenant });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    const userId = (login.body.user as { userId: string }).userId;
    const s = await call('POST', '/host/openwop-app/chat/sessions', { title: 'Mission' });
    expect(s.status).toBeLessThan(300);
    return { call, tenant, userId, conv: s.body.sessionId as string };
  }
  const u = (conv: string, suffix = ''): string => `/host/openwop-app/intent-ledger/conversations/${conv}${suffix}`;
  async function offFor(tenantId: string): Promise<void> {
    const d = getToggleDefault(ID)!;
    expect(d, 'the toggle is registered').toBeTruthy();
    await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
  }

  it('ON (default): the mission route serves', async () => {
    const w = await workspace();
    expect((await w.call('GET', u(w.conv))).status).toBe(200);
  });

  it('OFF for one workspace: every route is a 404 naming the feature; another workspace still serves', async () => {
    const w = await workspace();
    const other = await workspace();
    await offFor(w.tenant);
    const routes: Array<[string, string, unknown?]> = [
      ['GET', u(w.conv)], ['GET', u(w.conv, '/reckoning')], ['GET', u(w.conv, '/prefill')],
      ['POST', u(w.conv, '/draft'), { goal: 'g' }], ['PUT', u(w.conv), { goal: 'g' }],
      ['POST', u(w.conv, '/approve'), { ledgerId: 'x', revision: 1, digest: 'd' }], ['POST', u(w.conv, '/reject'), { ledgerId: 'x', revision: 1, digest: 'd' }],
    ];
    for (const [method, path, body] of routes) {
      const r = await w.call(method, path, body);
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(JSON.stringify(r.body), `${method} ${path} names the feature`).toContain(ID);
    }
    expect((await other.call('GET', u(other.conv))).status, 'another workspace still serves').toBe(200);
  });

  it('OFF: both agent tools refuse with feature_disabled', async () => {
    const w = await workspace();
    await offFor(w.tenant);
    const tools = createAgentToolProvider({ tenantId: w.tenant, runId: 'run-w4il', actingUserId: w.userId, conversationId: w.conv });
    for (const [name, input] of [[INTENT_LEDGER_GET_TOOL_ID, { conversationId: w.conv }], [INTENT_LEDGER_DRAFT_TOOL_ID, { goal: 'g' }]] as const) {
      const out = await tools.executeTool({ name, input });
      expect(out.isError, name).toBe(true);
      expect((JSON.parse(out.content) as { error: string }).error, name).toBe('feature_disabled');
    }
  });

  it('OFF does not lift a mission already approved: the host gate still narrows the tools', async () => {
    const w = await workspace();
    await approved(w.tenant, w.conv);
    const on = await gate(w.tenant, w.conv);
    expect(on.scope?.enabled).toEqual(['tool.read']);
    await offFor(w.tenant);
    const off = await gate(w.tenant, w.conv);
    expect(off.scope?.enabled, 'switching the product off keeps the mission in force').toEqual(['tool.read']);
  });
});

describe('core-shrink W4 — intent-ledger: a build without it', () => {
  it('the route is a 404 and a saved mission still narrows the tools', async () => {
    const i = BACKEND_FEATURES.findIndex((f) => f.id === ID);
    expect(i, 'intent-ledger is in the registry before the cut').toBeGreaterThanOrEqual(0);
    const removed = BACKEND_FEATURES.splice(i, 1)[0]!;
    let server: http.Server | undefined;
    const secret = process.env.OPENWOP_SESSION_SECRET;
    process.env.OPENWOP_SESSION_SECRET = SECRET;
    try {
      const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
      const base = await new Promise<string>((res) => { server = app.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`)); });
      const r = await fetch(`${base}/host/openwop-app/intent-ledger/conversations/c-cut`, { headers: { authorization: 'Bearer dev-token' } });
      expect(r.status).toBe(404);
      await approved('t-cut', 'c-cut');
      expect((await gate('t-cut', 'c-cut')).scope?.enabled).toEqual(['tool.read']);
    } finally {
      BACKEND_FEATURES.splice(i, 0, removed);
      if (secret === undefined) delete process.env.OPENWOP_SESSION_SECRET; else process.env.OPENWOP_SESSION_SECRET = secret;
      await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
    }
  }, 120_000);
});
