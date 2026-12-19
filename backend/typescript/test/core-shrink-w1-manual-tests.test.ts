/**
 * Core-shrink Wave 1 (ADR 1241 P5, 2026-12-16): `manual-tests` leaves core. It is
 * steward-only (`bundles.json` `stewardOnly`, ADR 0630 P3 / ADR 1241 G4), so it goes
 * STANDALONE (never a sellable bundle), and every non-default manifest excludes it.
 *
 * What this pins:
 *  - the catalog: out of core, in no bundle, steward-only with no `inCore` reason, and
 *    the inCore ledger is empty;
 *  - the toggle: `manual-tests`, default ON, tenant-bucketed, so the stock build behaves
 *    as before (ADR 1106 D3.4), and it is never sellable, so a narrowed plan (production's
 *    free plan) still entitles it;
 *  - build scope (U1): nothing outside the feature's own directories and the registries
 *    imports the package; the default distribution generates nothing; the committed
 *    non-default manifests leave it out; a manifest that selects it is refused;
 *  - the routes (ADR 1106 D3.2/D3.5): OFF for one workspace, every route answers 404 for
 *    it, and another workspace is untouched.
 *
 * Sabotage witness: drop the `requireFeatureEnabled` line from any route in
 * `features/manual-tests/routes.ts` and the OFF case goes red; put `manual-tests` back in
 * `core` and the catalog cases go red.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { getSetCookies } from './headerCookies.js';
import { checkBundleCatalog, generate, loadStewardInCoreLedger } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { manualTestsFeature } from '../src/features/manual-tests/feature.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { isSellableBundleFeature } from '../src/host/featureBundles.js';
import { __resetBilling, resolveEntitlements } from '../src/features/billing/billingService.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'manual-tests';

interface RawFile { core: string[]; stewardOnly?: Record<string, { why?: string; inCore?: string }>; bundles: Record<string, { features: string[] }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === '__tests__' || e === 'node_modules') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(p);
  }
  return out;
}

function generateManifest(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w1-manual-tests-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W1 — manual-tests: catalog, toggle and build scope', () => {
  it('is out of core, in no bundle, steward-only without an inCore reason; the inCore ledger is empty', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b)).toEqual([]);
    expect(f.stewardOnly?.[ID]?.why).toBeTruthy();
    expect(f.stewardOnly?.[ID]?.inCore).toBeUndefined();
    expect(loadStewardInCoreLedger()).toEqual({ ids: [], errors: [] });
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('registers a default-ON tenant toggle under its own id, never sellable', () => {
    expect(manualTestsFeature.toggleDefault).toMatchObject({ id: ID, status: 'on', bucketUnit: 'tenant', category: 'Platform' });
    expect(isSellableBundleFeature(ID)).toBe(false);
    expect(isSellableBundleFeature('crm'), 'positive control: a sellable bundle feature').toBe(true);
  });

  it('no module outside the feature and the registries imports the package (U1)', () => {
    const own = [join(REPO, 'backend/typescript/src/features/manual-tests') + '/', join(REPO, 'frontend/react/src/features/manual-tests') + '/'];
    const registries = [join(REPO, 'backend/typescript/src/features/index.ts'), join(REPO, 'frontend/react/src/features/registry.ts')];
    const importers: string[] = [];
    let scanned = 0;
    for (const root of [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')]) {
      for (const p of sources(root)) {
        scanned += 1;
        if (own.some((o) => p.startsWith(o)) || registries.includes(p)) continue;
        if (/(?:from\s+|import\s*\(\s*)['"][^'"]*\/manual-tests\//.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers).toEqual([]);
    for (const r of registries) expect(readFileSync(r, 'utf8')).toMatch(/from '\.\/manual-tests\//);
  });

  it('default generates nothing (the steward build keeps it); the committed non-default manifests leave it out', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
    for (const name of ['no-sales', 'slim-proof']) {
      const r = generate(name, { write: false });
      expect(r.excludedBackend, name).toContain(ID);
      expect(r.excludedFrontend, name).toContain(ID);
    }
  });

  it('a non-default manifest that selects it is refused (steward-only)', () => {
    expect(() => generateManifest({ bundles: ['crm'], features: [ID, 'consent'] })).toThrow(/ships steward-only feature\(s\) 'manual-tests'/);
    expect(() => generateManifest({ bundles: ['crm'], features: ['consent'] }), 'positive control: without it the manifest generates').not.toThrow();
  });
});

describe('core-shrink W1 — manual-tests: the routes follow the toggle', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let BASE = '';
  let server: http.Server | undefined;
  let n = 0;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  });
  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await __resetBilling();
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  async function login(): Promise<{ tenant: string; call: (m: string, p: string, b?: unknown) => Promise<{ status: number; body: Record<string, unknown> }> }> {
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; }
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    const tenant = `org:w1mt-${Date.now()}-${n++}`;
    const r = await call('POST', '/host/openwop-app/test/login', { email: `w1mt-${n++}@acme.test`, tenantId: tenant });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { tenant, call };
  }
  const RUNS = '/host/openwop-app/manual-tests/runs';
  const RESULTS = { results: { 'CHAT-01': { status: 'pass', note: '', ts: '2026-12-16T00:00:00Z' } } };

  it('ON (default): the routes serve as before', async () => {
    expect(getToggleDefault(ID), 'registered default ON at boot').toMatchObject({ id: ID, status: 'on' });
    const u = await login();
    expect((await u.call('PUT', `${RUNS}/chat`, RESULTS)).status).toBe(200);
    expect((await u.call('GET', `${RUNS}/chat`)).status).toBe(200);
    expect((await u.call('GET', RUNS)).status).toBe(200);
  });

  it('OFF for one workspace: every route answers 404 for it; another workspace is untouched', async () => {
    const off = await login();
    const other = await login();
    expect((await off.call('PUT', `${RUNS}/chat`, RESULTS)).status, 'saved while ON').toBe(200);
    const d = getToggleDefault(ID)!;
    await saveConfig({ ...d, tenantOverrides: { [off.tenant]: { status: 'off' } } }, 'test');
    try {
      for (const [m, p, b] of [['GET', RUNS], ['GET', `${RUNS}/chat`], ['PUT', `${RUNS}/chat`, RESULTS]] as const) {
        const r = await off.call(m, p, b);
        expect(r.status, `${m} ${p}`).toBe(404);
        expect(JSON.stringify(r.body), `${m} ${p}`).toContain(ID);
      }
      expect((await other.call('GET', `${RUNS}/chat`)).status, 'positive control: another workspace').toBe(200);
    } finally {
      await saveConfig(d, 'test');
    }
    // Back ON, the run saved before the switch is still there (data outlives the toggle).
    const back = await off.call('GET', `${RUNS}/chat`);
    expect(back.status).toBe(200);
    expect((back.body.run as { suiteKey?: string } | null)?.suiteKey).toBe('chat');
  });

  it('a narrowed plan that does not name it (production free, 2026-12-16) still entitles it', async () => {
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'goals'] });
    await __resetBilling();
    const allowed = (await resolveEntitlements('t-w1-manual-tests', true)).allowedFeatures;
    expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
    expect(allowed).toContain(ID);
    expect(allowed, 'positive control: an unlisted sellable feature is excluded').not.toContain('crm');
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    await __resetBilling();
  });
});
