/**
 * Core-shrink W1c (ADR 1241 P5 Wave 1, ADR 1106 Q5 / D3) — task-deck leaves core for
 * the `agents` bundle. Pinned here:
 *
 *  1. THE CATALOG MOVE and the ADR 0820 §8.2 un-retirement: `task-deck` is in
 *     `agents`, not in core, is no longer listed in `RETIRED_TOGGLE_IDS` (a listed id
 *     has every stored override deleted at each boot), and registers a default-ON
 *     tenant toggle.
 *  2. NO BEHAVIOUR CHANGE for the stock distribution: with the default, the route and
 *     the `openwop:tasks.deck` chat tool serve as they did while the feature was core.
 *  3. EVERY LANE REFUSES WHEN IT IS OFF (ADR 1106 D3.2, D3.5): with the toggle OFF for
 *     one workspace, `/host/openwop-app/tasks` answers 404 and the tool returns a typed
 *     `feature_disabled` (never an empty deck). Another workspace keeps serving (the
 *     positive control).
 *
 * The frontend half (the chat-header button and the dashboard tile hidden while OFF)
 * is pinned by `frontend/react/src/chat/__tests__/chatHeaderFeatureActions.test.tsx`
 * and the tile registry's `owningFeatureToggle`.
 *
 * Sabotage-witnessed: drop `requireFeatureEnabled` from the route → the 404 case reds;
 * drop the tool's `resolveFeatureAccess` check → the `feature_disabled` case reds; put
 * `task-deck` back on `RETIRED_TOGGLE_IDS` → the catalog case reds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { TASKS_DECK_TOOL_ID } from '../src/features/task-deck/agentTools.js';

const REPO = join(__dirname, '..', '..', '..');
let BASE: string; let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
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
  const tenant = `org:w1c-${Date.now()}-${n++}`;
  const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w1c.test`, tenantId: tenant });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: (r.body.user as { userId: string }).userId, tenant };
}
/** Turn task-deck OFF for exactly `tenantId` (every other workspace keeps the default ON). */
async function deckOffFor(tenantId: string): Promise<void> {
  const d = getToggleDefault('task-deck')!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
}
const tool = (o: { tenant: string; userId: string }) =>
  createAgentToolProvider({ tenantId: o.tenant, runId: `run-w1c-${n++}`, actingUserId: o.userId }).executeTool({ name: TASKS_DECK_TOOL_ID, input: {} });

describe('catalog — task-deck left core for the agents bundle', () => {
  it('bundles.json lists task-deck in `agents` and not in core', () => {
    const catalog = JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as { core: string[]; bundles: Record<string, { features: string[]; sellable?: boolean }> };
    expect(catalog.core).not.toContain('task-deck');
    expect(catalog.bundles.agents!.features).toContain('task-deck');
  });

  it('registers a default-ON tenant toggle named `task-deck` (the stock distribution keeps it on)', () => {
    expect(getToggleDefault('task-deck')).toMatchObject({ id: 'task-deck', status: 'on', bucketUnit: 'tenant', category: 'Agents' });
  });

  it('task-deck is no longer a retired toggle id (ADR 0820 §8.2: a retired id has its overrides wiped at boot)', () => {
    const src = readFileSync(join(REPO, 'backend', 'typescript', 'src', 'features', 'index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\];/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).not.toContain('task-deck');
  });
});

describe('toggle ON (default) — behaviour as before', () => {
  it('the route and the chat tool serve', async () => {
    const o = await owner();
    const r = await o.c('GET', '/host/openwop-app/tasks');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.deck).toBeDefined();
    const t = await tool(o);
    expect(t.isError, String(t.content)).toBeFalsy();
    expect((JSON.parse(t.content as string) as { deck?: unknown }).deck).toBeDefined();
  });
});

describe('toggle OFF for one workspace — every lane refuses; others are untouched', () => {
  it('the route answers 404 (the feature does not exist for them)', async () => {
    const o = await owner();
    const other = await owner();
    await deckOffFor(o.tenant);
    const r = await o.c('GET', '/host/openwop-app/tasks');
    expect(r.status, JSON.stringify(r.body)).toBe(404);
    expect((await other.c('GET', '/host/openwop-app/tasks')).status, 'another workspace still serves').toBe(200);
  });

  it('the chat tool returns a typed feature_disabled, never an empty deck', async () => {
    const o = await owner();
    const other = await owner();
    await deckOffFor(o.tenant);
    const r = await tool(o);
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content as string) as { error?: string; deck?: unknown };
    expect(body.error).toBe('feature_disabled');
    expect(body.deck).toBeUndefined();
    expect((await tool(other)).isError, 'another workspace still serves').toBeFalsy();
  });
});
