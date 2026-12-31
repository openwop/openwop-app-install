/**
 * ADR 1192 review H3 — the `warehouse/event-counts` route, booted for real.
 *
 *  - the `analytics` toggle off → 404 (the org's uniform gate);
 *  - a bad range → 400;
 *  - the engine not installed → 503 `analytics_engine_unavailable`;
 *  - over the process concurrency limit → 503 with `Retry-After`;
 *  - a good request → 200 with deduplicated counts.
 *
 * The engine and the file store are test stubs (`__setAnalyticsEngineForTests`,
 * `__setAnalyticsFileStoreForTests`), so this runs without the optional
 * native package. The real engine's sandbox is covered in
 * `adr1192-analytics-parquet.test.ts`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __setAnalyticsEngineForTests, type AnalyticsEngine } from '../src/host/analytics/analyticsEngine.js';
import { __setAnalyticsFileStoreForTests, createLocalAnalyticsStore } from '../src/host/analytics/analyticsFileStore.js';
import { __resetAnalyticsQueryStateForTests } from '../src/host/analytics/analyticsQuery.js';
import { partFileKey } from '../src/host/analytics/analyticsLayout.js';

let BASE: string;
let server: http.Server;
let dir: string;
const DAY = '2026-11-27';
const SAVED_CONCURRENCY = process.env.OPENWOP_ANALYTICS_QUERY_CONCURRENCY;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  dir = await mkdtemp(path.join(tmpdir(), 'adr1192-route-'));
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await enable('users', 'on');
  await enable('analytics', 'on');
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  __setAnalyticsEngineForTests(null);
  __setAnalyticsFileStoreForTests(null);
  __resetAnalyticsQueryStateForTests();
  if (SAVED_CONCURRENCY === undefined) delete process.env.OPENWOP_ANALYTICS_QUERY_CONCURRENCY;
  else process.env.OPENWOP_ANALYTICS_QUERY_CONCURRENCY = SAVED_CONCURRENCY;
});

async function enable(id: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  if (d) await saveConfig({ ...d, status }, 'test');
}

interface Res { status: number; body: unknown; retryAfter: string | null }
function client() {
  let cookie = '';
  const call = async (method: string, p: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of typeof h.getSetCookie === 'function' ? h.getSetCookie() : []) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
    const parsed: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: parsed, retryAfter: res.headers.get('retry-after') };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b) };
}

const field = (v: unknown, k: string): unknown => (v !== null && typeof v === 'object' && k in v ? Object.getOwnPropertyDescriptor(v, k)?.value : undefined);

let n = 0;
async function ownerWithOrg(): Promise<{ owner: ReturnType<typeof client>; orgId: string; tenantId: string }> {
  const owner = client();
  const su = await owner.post('/host/openwop-app/test/login', { email: `wh-${Date.now()}-${n++}@acme.test` });
  expect(su.status, JSON.stringify(su.body)).toBe(201);
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const user = field(su.body, 'user');
  const tenantId = String(field(user, 'tenantId') ?? field(su.body, 'tenantId') ?? '');
  return { owner, orgId: String(field(org.body, 'orgId')), tenantId };
}

const url = (orgId: string, from: string, to: string): string =>
  `/host/openwop-app/analytics/orgs/${orgId}/warehouse/event-counts?from=${from}&to=${to}`;

/** An engine that counts one `pageview` per file, and can be held mid-query. */
function stubEngine(): AnalyticsEngine & { hold: () => { entered: Promise<void>; release: () => void } } {
  let gate: Promise<void> | null = null;
  let onEnter: (() => void) | null = null;
  return {
    name: 'stub',
    async writeParquet() { /* not used by the route */ },
    async countEventsByTypeAndDay({ files }) {
      onEnter?.();
      if (gate) await gate;
      return files.length === 0 ? [] : [{ eventType: 'pageview', day: DAY, count: files.length }];
    },
    hold() {
      let release: () => void = () => {};
      gate = new Promise<void>((r) => { release = r; });
      const entered = new Promise<void>((r) => { onEnter = r; });
      return { entered, release: () => { gate = null; release(); } };
    },
  };
}

describe('ADR 1192 — warehouse/event-counts route', () => {
  it('404 while the analytics toggle is off', async () => {
    const { owner, orgId } = await ownerWithOrg();
    await enable('analytics', 'off');
    try {
      expect((await owner.get(url(orgId, DAY, DAY))).status).toBe(404);
    } finally {
      await enable('analytics', 'on');
    }
  });

  it('400 for a bad or reversed range', async () => {
    const { owner, orgId } = await ownerWithOrg();
    __setAnalyticsEngineForTests(stubEngine());
    expect((await owner.get(url(orgId, '2026-02-30', DAY))).status).toBe(400);
    expect((await owner.get(url(orgId, DAY, '2026-11-01'))).status).toBe(400);
    expect((await owner.get(url(orgId, '2025-01-01', '2026-11-27'))).status).toBe(400);
  });

  it('503 analytics_engine_unavailable when the engine is not installed', async () => {
    const { owner, orgId } = await ownerWithOrg();
    __setAnalyticsEngineForTests('@duckdb/node-api is not installed');
    const r = await owner.get(url(orgId, DAY, DAY));
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).toContain('analytics_engine_unavailable');
  });

  it('workflows/stats (ADR 1226 D2): an older install reads its cost history live; warehouse without the engine is a 503', async () => {
    const { owner } = await ownerWithOrg();
    const live = await owner.get('/host/openwop-app/workflows/stats');
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(field(live.body, 'source')).toBe('live');
    __setAnalyticsEngineForTests('not installed');
    const saved = process.env.OPENWOP_ANALYTICS_DASHBOARD_READS;
    process.env.OPENWOP_ANALYTICS_DASHBOARD_READS = 'warehouse';
    try {
      const r = await owner.get('/host/openwop-app/workflows/stats');
      expect(r.status).toBe(503);
      expect(JSON.stringify(r.body)).toContain('analytics_engine_unavailable');
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_ANALYTICS_DASHBOARD_READS; else process.env.OPENWOP_ANALYTICS_DASHBOARD_READS = saved;
    }
  });

  it('200 with counts, and 503 + Retry-After over the concurrency limit', async () => {
    const { owner, orgId, tenantId } = await ownerWithOrg();
    const store = createLocalAnalyticsStore(dir);
    await store.put(partFileKey(DAY, tenantId, '20261129T120000Z-0123456789ab'), Buffer.from('x'));
    __setAnalyticsFileStoreForTests(store);
    const engine = stubEngine();
    __setAnalyticsEngineForTests(engine);
    process.env.OPENWOP_ANALYTICS_QUERY_CONCURRENCY = '1';

    const held = engine.hold();
    const first = owner.get(url(orgId, DAY, DAY));
    await held.entered;
    const second = await owner.get(url(orgId, DAY, DAY));
    expect(second.status).toBe(503);
    expect(Number(second.retryAfter)).toBeGreaterThan(0);
    expect(JSON.stringify(second.body)).toContain('analytics_query_busy');
    held.release();

    const ok = await first;
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // ADR 1226 D2 — always the warehouse here, with the last export (none yet) and no rollup day (the stub reads none).
    expect(ok.body).toEqual({ from: DAY, to: DAY, files: 1, rollupDays: 0, rows: [{ eventType: 'pageview', day: DAY, count: 1 }], source: 'warehouse', asOf: null });
  });
});
