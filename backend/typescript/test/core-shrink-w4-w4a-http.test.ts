/**
 * Core-shrink W4 (ADR 1241 P5 Wave 4, builder w4a; user decisions U8 and U9) — the
 * HTTP half. The catalog half, which never boots, is `core-shrink-w4-w4a.test.ts`.
 *
 * Through a real boot:
 *  - THE STOCK BUILD is unchanged: an operator reads the Operations health summary,
 *    Data health and the data catalog, and the alerts token reads the alerts subtree
 *    (U8: "keep the alerts endpoint working for apps that include it"). The toggles
 *    keep their defaults: operations OFF (it gates the compensation routes, 404
 *    naming the feature), multi-tab-chat ON.
 *  - AN EXCLUDED BUILD (the four removed from the backend registry before boot, as
 *    the generated registry does): every operations and data-health route answers
 *    404, the alerts subtree is no longer public (the token reaches nothing), and
 *    all four toggles resolve as unknown features, so the frontend falls back (the
 *    single-session chat shell, no inspectors). A core admin route still serves.
 *
 * Sabotage-witnessed: drop `requireFeatureEnabled` from the compensation read (the
 * toggle-off 404 case reds); keep `dataHealthFeature` registered in the excluded boot
 * (the excluded-build case reds).
 *
 * unique-kill: backend/typescript/src/features/data-health/feature.ts — the alerts subtree declared public outside the feature, so a build without operator-console still answers the alerts token
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { __resetToggleDefaults, getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveToggle } from '../src/host/featureToggles/service.js';
import { ALERTS_TOKEN_ENV, loadAlertsToken } from '../src/features/data-health/alertsToken.js';

const IDS = ['operations', 'data-health', 'developer-tools', 'multi-tab-chat'] as const;
const TOKEN = 'b1c2d3e4f5a60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
const OPERATOR = { authorization: 'Bearer dev-token' };
const ALERTS = { authorization: `Bearer ${TOKEN}` };
const READS: Array<[string, string]> = [
  ['operations', '/host/openwop-app/operations/health/summary'],
  ['data-health', '/host/openwop-app/data-health'],
  ['data-health', '/host/openwop-app/data-catalog'],
];
const COMPENSATION = '/host/openwop-app/operations/runs/run-w4a/compensation';
const ALERTS_PATH = '/host/openwop-app/data-health/alerts';

describe('core-shrink W4a — through a real boot', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_SUPERADMIN_TENANTS', 'OPENWOP_IN_GATE', ALERTS_TOKEN_ENV] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;
  let ORIGIN = '';

  async function boot(): Promise<void> {
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { ORIGIN = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  }
  async function stop(): Promise<void> {
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
    server = undefined;
  }
  async function call(path: string, headers: Record<string, string>): Promise<{ status: number; body: { error?: string; details?: unknown } }> {
    const res = await fetch(`${ORIGIN}${path}`, { headers });
    const text = await res.text();
    let body: { error?: string; details?: unknown } = {};
    try { body = text ? JSON.parse(text) as typeof body : {}; } catch { body = {}; }
    return { status: res.status, body };
  }

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env[ALERTS_TOKEN_ENV] = TOKEN;
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    delete process.env.OPENWOP_IN_GATE;
    await boot();
  }, 60_000);
  afterAll(async () => {
    await stop();
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    loadAlertsToken();
  });

  it('the stock build serves the consoles to an operator and the alerts subtree to the token', async () => {
    for (const [id, path] of READS) expect((await call(path, OPERATOR)).status, `${id} ${path}`).toBe(200);
    expect((await call(ALERTS_PATH, ALERTS)).status, 'the alerts token reads the alerts subtree').toBe(200);
  });

  it('the toggles keep their defaults; operations OFF gates the compensation routes with a 404 naming it', async () => {
    expect(getToggleDefault('operations')?.status).toBe('off');
    expect(getToggleDefault('multi-tab-chat')?.status).toBe('on');
    expect(getToggleDefault('data-health'), 'data-health has no toggle (always-on where it ships)').toBeNull();
    const r = await call(COMPENSATION, OPERATOR);
    expect(r.status).toBe(404);
    expect(r.body.details).toEqual({ feature: 'operations' });
  });

  it('an excluded build: every route answers 404, the alerts subtree is not public, and the toggles are unknown', async () => {
    await stop();
    // What the generated registry does: the four entries are gone before boot.
    const removed = IDS.map((id) => {
      const i = BACKEND_FEATURES.findIndex((f) => f.id === id);
      expect(i, `${id} is in the registry before the cut`).toBeGreaterThanOrEqual(0);
      return BACKEND_FEATURES.splice(i, 1)[0]!;
    });
    __resetToggleDefaults();
    try {
      await boot();
      for (const id of IDS) {
        expect(getToggleDefault(id), id).toBeNull();
        expect(await resolveToggle(id, { tenantId: 'default' }), `${id} resolves as an unknown feature`).toBeNull();
      }
      for (const [id, path] of [...READS, ['operations', COMPENSATION] as [string, string]]) {
        expect((await call(path, OPERATOR)).status, `${path} (${id}) in a build without it`).toBe(404);
      }
      const alerts = await call(ALERTS_PATH, ALERTS);
      expect(alerts.status, 'the token reaches nothing once data-health is out of the build').not.toBe(200);
      expect([401, 404], `alerts answered ${alerts.status}`).toContain(alerts.status);
      expect((await call('/host/openwop-app/feature-toggles/admin/configs', OPERATOR)).status, 'positive control: core admin routes still serve').toBe(200);
    } finally {
      await stop();
      BACKEND_FEATURES.push(...removed);
    }
  }, 60_000);
});
