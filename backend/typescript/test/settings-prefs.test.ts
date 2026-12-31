/**
 * ADR 0396 — personal settings, ROUTE + enforcement:
 *   - GET/PUT /settings/prefs is SELF-SCOPED (two users in one tenant never
 *     see each other's prefs; the key is the authenticated user, never input);
 *   - validation typed-400s (cap bounds, warn pct, directive enum);
 *   - the personal BYOK budget lane: off-by-default (no `personal` verdict
 *     without a set cap), the personal VERDICT is exceeded once the cap is
 *     reached, org lane independent, usage recorded per user;
 *   - the per-user reasoning-directive override resolves over the host
 *     posture and falls back when cleared (P4 precedence).
 *
 * Not claimed here: the dispatch-time hard block itself (the 429
 * `byok_personal_budget_exceeded` in host/exchange/dispatchTurn.ts) — this file
 * asserts the budget verdict that block reads. Grade-code lead SETPREF-BLOCK-1.
 * PROTECTED (self-scoping isolation + BYOK budget lane, ADR 0396 / 0693).
 * Sabotage witnesses (grade-tests 8f w2): sp-self-scope, sp-cap-neg, sp-pct,
 * sp-directive, sp-clear, sp-exceeded, sp-active-bucket, sp-off-default.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { checkByokChatBudget, recordByokChatUsage } from '../src/aiProviders/byokChatBudget.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { resolveEnvelopeReasoning } from '../src/host/envelopeReasoningConfig.js';
import { getUserByokUsage, __resetSettingsStores } from '../src/features/settings/prefsStore.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { managedUsageBucket } from '../src/providers/managedUsageScope.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_BYOK_DAILY_TOKEN_CAP; // org lane uncapped — the personal lane is under test
  delete process.env.OPENWOP_ENVELOPE_REASONING_DIRECTIVE;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('users');
  if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** A response body is typed at each call site (no `any` default). */
interface Res<T> { status: number; body: T }
/** GET/PUT /settings/prefs (features/settings/routes.ts). */
interface PrefsBody {
  personalBudget: { dailyTokenCap: number; softWarningPct?: number } | null;
  reasoningDirective: string | null;
  privacy: { analyticsOptOut?: boolean; crashReportsOptOut?: boolean; recentFilesOptOut?: boolean } | null;
  usageToday?: { day: string; tokens: number };
  managedUsageToday?: { tokens: number; scope: string } | null;
}
interface ErrBody { error: string; message: string; details?: { field?: string } }
interface Client {
  get: <T>(p: string) => Promise<Res<T>>;
  post: <T>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T>(p: string, b?: unknown) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
  return {
    get: <T>(p: string) => call<T>('GET', p),
    post: <T>(p: string, b?: unknown) => call<T>('POST', p, b),
    put: <T>(p: string, b?: unknown) => call<T>('PUT', p, b),
  };
}

const PREFS = '/host/openwop-app/settings/prefs';
let n = 0;
async function login(tenantId: string): Promise<{ c: Client; userId: string }> {
  const c = client();
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `set-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: r.body.user.userId };
}

describe('settings prefs — self-scoping + validation', () => {
  it('round-trips prefs per user; two users in one tenant are isolated', async () => {
    const tenantId = `org:test-set-${Date.now()}`;
    const a = await login(tenantId);
    const b = await login(tenantId);

    expect((await a.c.get<PrefsBody>(PREFS)).body.personalBudget).toBeNull();
    const saved = await a.c.put<PrefsBody>(PREFS, { personalBudget: { dailyTokenCap: 5000, softWarningPct: 50 }, reasoningDirective: 'mandatory', privacy: { analyticsOptOut: true } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.personalBudget).toEqual({ dailyTokenCap: 5000, softWarningPct: 50 });

    // Persisted, not only echoed: A's fresh GET reads every saved field back.
    const aPrefs = await a.c.get<PrefsBody>(PREFS);
    expect(aPrefs.body.personalBudget).toEqual({ dailyTokenCap: 5000, softWarningPct: 50 });
    expect(aPrefs.body.reasoningDirective).toBe('mandatory');
    expect(aPrefs.body.privacy).toEqual({ analyticsOptOut: true });

    // B sees NOTHING of A's prefs (self-scoped by the authenticated user).
    const bPrefs = await b.c.get<PrefsBody>(PREFS);
    expect(bPrefs.body.personalBudget).toBeNull();
    expect(bPrefs.body.reasoningDirective).toBeNull();
    expect(bPrefs.body.privacy).toBeNull();

    // clearing: cap 0 (or null) removes the personal budget
    const cleared = await a.c.put<PrefsBody>(PREFS, { personalBudget: { dailyTokenCap: 0 } });
    expect(cleared.body.personalBudget).toBeNull();
    expect((await a.c.get<PrefsBody>(PREFS)).body.personalBudget).toBeNull();
  });

  it('validates typed-400s', async () => {
    const { c } = await login(`org:test-set-val-${Date.now()}`);
    // Each leg is valid except the one property under test, and the refusal is
    // pinned to THAT field, so an earlier validator cannot stand in for it.
    const legs: Array<[unknown, string]> = [
      [{ personalBudget: { dailyTokenCap: -5 } }, 'personalBudget.dailyTokenCap'],
      [{ personalBudget: { dailyTokenCap: 10, softWarningPct: 101 } }, 'personalBudget.softWarningPct'],
      [{ reasoningDirective: 'sometimes' }, 'reasoningDirective'],
    ];
    for (const [body, field] of legs) {
      const r = await c.put<ErrBody>(PREFS, body);
      expect(r.status, field).toBe(400);
      expect(r.body.error, field).toBe('validation_error');
      expect(r.body.details?.field).toBe(field);
    }
  });
});

describe('personal BYOK budget lane (min() with the org backstop)', () => {
  it('off by default; the personal verdict is exceeded at the personal cap; usage recorded per user', async () => {
    await __resetSettingsStores();
    const tenantId = `org:test-budget-${Date.now()}`;
    const { c, userId } = await login(tenantId);

    // Off by default — no personal verdict without a set cap.
    const before = await checkByokChatBudget(tenantId, 'anthropic', userId);
    expect(before.personal).toBeUndefined();
    expect(before.exceeded).toBe(false); // org lane uncapped in this suite

    // Set a tiny personal cap, record usage past it (the post-dispatch path).
    expect((await c.put<PrefsBody>(PREFS, { personalBudget: { dailyTokenCap: 100, softWarningPct: 50 } })).status).toBe(200);
    await recordByokChatUsage(tenantId, 'anthropic', 80, 40, userId);
    const usage = await getUserByokUsage(tenantId, userId, new Date().toISOString().slice(0, 10));
    expect(usage.inputTokens + usage.outputTokens).toBe(120);

    const after = await checkByokChatBudget(tenantId, 'anthropic', userId);
    expect(after.personal).toMatchObject({ exceeded: true, used: 120, cap: 100 });
    // the ORG lane stays independent (uncapped) — a personal cap never raises
    // or replaces the backstop, it only adds a lower bound of its own
    expect(after.exceeded).toBe(false);

    // another user in the tenant is untouched (per-user accounting)
    const other = await login(tenantId);
    const otherCheck = await checkByokChatBudget(tenantId, 'anthropic', other.userId);
    expect(otherCheck.personal).toBeUndefined();
  });

  // ADR 0396 P3 — a run that acts through an API key is under its issuer's budget.
  it('a call made through a key is under the budget of the person who issued it; an untraced key has only the workspace cap', async () => {
    await __resetSettingsStores();
    const tenantId = `org:test-keybudget-${Date.now()}`;
    const { c, userId } = await login(tenantId);
    const other = await login(tenantId);
    const keyOf = async (createdBy: string) => `apikey:${(await issueApiKey({ tenantId, name: 'k', createdBy, scopes: ['runs:create'] })).key.keyId}`;
    const key = await keyOf(userId);
    const day = new Date().toISOString().slice(0, 10);
    const usedBy = async (who: string) => { const u = await getUserByokUsage(tenantId, who, day); return u.inputTokens + u.outputTokens; };

    expect((await checkByokChatBudget(tenantId, 'anthropic', key)).personal, 'no cap set').toBeUndefined();
    expect((await c.put<PrefsBody>(PREFS, { personalBudget: { dailyTokenCap: 100 } })).status).toBe(200);
    await recordByokChatUsage(tenantId, 'anthropic', 40, 20, userId);
    expect((await checkByokChatBudget(tenantId, 'anthropic', key)).personal).toMatchObject({ exceeded: false, used: 60, cap: 100 });
    await recordByokChatUsage(tenantId, 'anthropic', 40, 20, key);
    expect([await usedBy(userId), await usedBy(key)], 'counted once, for the person').toEqual([120, 0]);
    for (const who of [key, userId]) expect((await checkByokChatBudget(tenantId, 'anthropic', who)).personal, who).toMatchObject({ exceeded: true, used: 120, cap: 100 });
    expect((await checkByokChatBudget(tenantId, 'anthropic', await keyOf(other.userId))).personal, "control: somebody else's key").toBeUndefined();

    const untraced = 'apikey:dk:gone';
    process.env.OPENWOP_BYOK_DAILY_TOKEN_CAP = '130';
    try {
      expect(await checkByokChatBudget(tenantId, 'anthropic', untraced), 'the workspace cap').toMatchObject({ exceeded: false, used: 120, cap: 130 });
      await recordByokChatUsage(tenantId, 'anthropic', 10, 0, untraced);
      const after = await checkByokChatBudget(tenantId, 'anthropic', untraced);
      expect(after, 'its use still counts for the workspace').toMatchObject({ exceeded: true, used: 130 });
      expect(after.personal).toBeUndefined();
    } finally { delete process.env.OPENWOP_BYOK_DAILY_TOKEN_CAP; }
    expect([await usedBy(untraced), await usedBy(userId)]).toEqual([0, 120]);
  });
});

describe('per-user reasoning-directive override (P4 precedence)', () => {
  it('override wins; clearing falls back to the host posture', async () => {
    const tenantId = `org:test-reason-${Date.now()}`;
    const { c, userId } = await login(tenantId);
    expect((await resolveEnvelopeReasoning(tenantId, userId)).promptDirective).toBe('advisory'); // host default
    await c.put<PrefsBody>(PREFS, { reasoningDirective: 'mandatory' });
    expect((await resolveEnvelopeReasoning(tenantId, userId)).promptDirective).toBe('mandatory');
    await c.put<PrefsBody>(PREFS, { reasoningDirective: null });
    expect((await resolveEnvelopeReasoning(tenantId, userId)).promptDirective).toBe('advisory');
    // no user context ⇒ host posture (system runs unchanged)
    expect((await resolveEnvelopeReasoning(tenantId, undefined)).promptDirective).toBe('advisory');
  });
});

describe('ADR 0693 phase 5 — the ROUTE reads the ACTIVE workspace bucket, not the home tenant', () => {
  // Measured on kicktodo.com 2026-09-16: two participants switched into the
  // shared `host-kicktodo` workspace both read `scope: 'tenant'`, tokens 0, from
  // GET /settings/prefs — the route composed the bucket from `user.tenantId`
  // (the caller's personal HOME tenant, single-principal by construction) while
  // every turn in the workspace is charged to `(activeTenant, actingUserId)`.
  // The service-level test (`managed-own-usage-read.test.ts`) could not see
  // this: it hands describeOwnManagedUsage the right tenant by hand.
  it('after switching into a real ws: workspace the figure follows the ACTIVE workspace', async () => {
    const { c, userId } = await login(`user:test-home-${Date.now()}-${n++}`);
    const day = new Date().toISOString().slice(0, 10);

    // At home (personal, single-principal): the tenant row, scope 'tenant'.
    const home = (await c.get<PrefsBody>(PREFS)).body.managedUsageToday ?? null;
    expect(home, 'a managed target is configured in tests, so the figure is present').not.toBeNull();
    expect(home!.scope).toBe('tenant');

    const ws = await c.post<{ workspaceId: string }>('/host/openwop-app/workspaces', { name: `Usage WS ${n++}` });
    expect(ws.status, JSON.stringify(ws.body)).toBe(201);
    const wsId = ws.body.workspaceId;
    expect(wsId).toMatch(/^ws:/);
    const sw = await c.post<unknown>(`/host/openwop-app/workspaces/${encodeURIComponent(wsId)}/switch`);
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);

    // The dispatcher's charge: (ACTIVE workspace, acting user) — runs.ts stamps
    // `req.userId ?? principalId` on every run.
    await hostExtStorage().incrementManagedUsage(managedUsageBucket(wsId, userId), 'openwop-free', day, 120, 30);

    const g = await c.get<PrefsBody>(PREFS);
    expect(g.status).toBe(200);
    const mu = g.body.managedUsageToday ?? null;
    expect(mu!.scope, 'a shared workspace meters per subject').toBe('subject');
    expect(mu!.tokens, "the participant's OWN charge on the ACTIVE workspace — 0 here is the home-tenant read").toBe(150);
  });
});
