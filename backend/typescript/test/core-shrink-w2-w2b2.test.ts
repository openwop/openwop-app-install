/**
 * Core-shrink Wave 2 (w2b2, ADR 1241 P5, SYNTHESIS §5 "marketplace
 * (registry/reviews/composer) → standalone ← S10 (revocation + enablement), S8
 * upsell slot, commerce-connect dependsOn"; user decision 2026-12-17; the edge is
 * `buildRequires`, not `dependsOn`, since the T16 merge chain, see below):
 * `marketplace` leaves core as a STANDALONE feature.
 *
 * What this pins:
 *  - the catalog: the id is out of `core` and in no bundle or grouping; the G2
 *    ledger records it as `moves`; the import-closure allowlist no longer audits
 *    it or lists a site for it;
 *  - build scope (U1): outside the two registries and the feature's own
 *    directories, ONLY commerce-connect imports the package, and it declares
 *    `buildRequires: ['billing', 'marketplace']` (build scope only, W2d1: no ADR 0194
 *    disable-lock on the marketplace's toggle). So a manifest that keeps commerce-connect but
 *    drops the marketplace is refused, one that names neither drops the
 *    marketplace from both generated registries, and the stock build keeps it;
 *  - the S10 halves are core: the revocation kill switch is a core route module,
 *    and the per-workspace pack deny store, its eraser and its exporter are host
 *    code, so the authoring surfaces keep honouring saved deny rows in a build
 *    without the marketplace;
 *  - runtime is unchanged in the stock build: the toggle is still default OFF;
 *    while it is off the marketplace routes 404 naming the feature and the kill
 *    switch still serves; it is never plan-gated;
 *  - an excluded build (marketplace and commerce-connect cut from the registry
 *    before boot): the toggle is unknown, the marketplace routes 404, the kill
 *    switch, the deny-store eraser and the deny rows still work.
 *
 * Sabotage witnesses: move the revocation routes back into the marketplace's
 * registration and the excluded-build kill-switch case reds; register the deny
 * eraser from the marketplace feature instead of the host list and the
 * excluded-build eraser case reds; drop `marketplace` from commerce-connect's
 * `buildRequires` and the
 * closure case reds; put `marketplace` back in `core` and the catalog case reds.
 */// proofline-kit: asserts behaviour over HTTP (routes 404 when OFF, serve when ON, the kill switch serves) and plan entitlement, not only a registry fact.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog, featureBuildDeps } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { isSellableBundleFeature, bundleOfFeature } from '../src/host/featureBundles.js';
import { __resetBilling, resolveEntitlements } from '../src/features/billing/billingService.js';
import { __resetToggleDefaults, getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveToggle, saveConfig } from '../src/host/featureToggles/service.js';
import { registeredSubjectEraserIds } from '../src/host/subjectErasure.js';
import { registeredSubjectExporterIds } from '../src/host/subjectExport.js';
import { disablePack, enablePack } from '../src/host/packEnablementStore.js';
import { __resetDisabledPacksResolver, resolveDisabledPacks } from '../src/host/packVisibility.js';
import { isPackRevoked } from '../src/host/packRevocations.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'marketplace';
const MKT = '/host/openwop-app/marketplace';
const OPERATOR = { authorization: 'Bearer dev-token' };

interface RawFile { core: string[]; bundles: Record<string, { features: string[] }> }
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

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2b2-marketplace-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W2 w2b2 — marketplace: catalog and build scope', () => {
  it('is out of core and in no bundle or grouping (standalone); the catalog checks clean', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    // The store pages call billing's client. billing left core for the non-sellable
    // `monetization` grouping in W2d2 (#6859), which this change is chained after.
    expect(f.core, 'billing left core in W2d2').not.toContain('billing');
    expect(f.bundles.monetization?.features, 'billing ships in the monetization grouping').toContain('billing');
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b)).toEqual([]);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('the G2 ledger records the move, and the import-closure allowlist no longer audits it', () => {
    const ledger = JSON.parse(readFileSync(join(REPO, 'scripts/core-reachability.ledger.json'), 'utf8')) as {
      unreachableCore: { features: Record<string, { disposition: string; why: string }> };
    };
    expect(ledger.unreachableCore.features[ID]?.disposition).toBe('moves');
    expect(ledger.unreachableCore.features[ID]?.why).toContain('2026-12-17');
    const a = JSON.parse(readFileSync(join(REPO, 'scripts/distribution-import-closure.allowlist.json'), 'utf8')) as {
      auditCore: Record<string, string>; features: Record<string, { sites: unknown[] }>;
    };
    expect(a.auditCore[ID]).toBeUndefined();
    expect(a.features[ID], 'commerce-connect now declares the edge, so it is no allowlisted site').toBeUndefined();
    expect(Object.keys(a.features).length, 'non-vacuity: the allowlist was read').toBeGreaterThan(20);
  });

  it('outside the registries and its own directories, only commerce-connect imports the package, and it declares buildRequires', () => {
    const own = [
      join(REPO, 'backend/typescript/src/features/marketplace') + '/',
      join(REPO, 'frontend/react/src/features/marketplace') + '/',
    ];
    const registries = [
      join(REPO, 'backend/typescript/src/features/index.ts'),
      join(REPO, 'frontend/react/src/features/registry.ts'),
    ];
    const importers: string[] = [];
    let scanned = 0;
    for (const root of [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')]) {
      for (const p of sources(root)) {
        scanned += 1;
        if (own.some((o) => p.startsWith(o)) || registries.includes(p)) continue;
        if (/(?:from\s+|import\s*\(\s*)['"][^'"]*\/marketplace\//.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers.sort()).toEqual([
      'backend/typescript/src/features/commerce-connect/feature.ts',
      'backend/typescript/src/features/commerce-connect/routes.ts',
    ]);
    const cc = BACKEND_FEATURES.find((f) => f.id === 'commerce-connect');
    expect(cc?.buildRequires, 'billing (W2d2) and the marketplace, build scope').toEqual(['billing', ID]);
    // Build scope only: no runtime disable-lock on the marketplace's toggle.
    expect(cc?.dependsOn ?? [], 'not a runtime dependsOn').not.toContain(ID);
    // gen-distribution reads the same edge from the source.
    expect(featureBuildDeps(readFileSync(join(REPO, 'backend/typescript/src/features/commerce-connect/feature.ts'), 'utf8'))).toContain(ID);
  });

  it('the S10 halves are core code: the kill switch routes and the deny store are not in the feature', () => {
    const routes = readFileSync(join(REPO, 'backend/typescript/src/features/marketplace/routes.ts'), 'utf8');
    expect(routes).not.toMatch(/\/revocations`/);
    expect(routes).not.toContain('revokePack');
    const allRoutes = readFileSync(join(REPO, 'backend/typescript/src/routes/registerAllRoutes.ts'), 'utf8');
    expect(allRoutes).toContain('registerPackRevocationRoutes(app, { storage })');
    const hostBoot = readFileSync(join(REPO, 'backend/typescript/src/host/hostSubjectErasers.ts'), 'utf8');
    expect(hostBoot).toContain('registerPackEnablementErasure();');
  });

  it('the default distribution generates nothing: the stock build keeps it', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('a manifest that keeps commerce-connect but not the marketplace is refused (build closure)', () => {
    // Every OTHER build requirement is met (crm needs consent, commerce-connect needs
    // monetization's billing), so the only violation left is the marketplace.
    const manifest = { bundles: ['crm', 'monetization'], features: ['consent', 'commerce-connect'] };
    let message = '';
    try { generateInclude(manifest); } catch (err) { message = (err as Error).message; }
    expect(message, 'refused').toContain('violates the dependsOn closure');
    expect(message).toContain("'commerce-connect' (included) hard-depends on 'marketplace' (excluded)");
    expect(message, 'the marketplace is the only missing requirement').not.toMatch(/hard-depends on '(?!marketplace')/);
    // Control: the same manifest with the marketplace builds.
    expect(generateInclude({ ...manifest, features: [...manifest.features, ID] }).generated).toBe(true);
  });

  it('an include manifest that names neither drops it from both registries', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).toContain(ID);
    expect(r.excludedFrontend).toContain(ID);
    expect(r.backendSource).not.toMatch(/\/marketplace\//);
    expect(r.frontendSource).not.toMatch(/\/marketplace\//);
  });

  it('an include manifest that names it keeps it (and so may keep commerce-connect)', () => {
    const r = generateInclude({ bundles: ['crm', 'monetization'], features: [ID, 'commerce-connect', 'consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).not.toContain(ID);
    expect(r.backendSource).toContain("from './marketplace/feature.js'");
    expect(r.frontendSource).toContain("from './marketplace/routes.js'");
  });
});

describe('core-shrink W2 w2b2 — marketplace: through a real boot', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE', 'OPENWOP_BILLING_PLAN_FEATURES', 'OPENWOP_FEATURE_TOGGLES_DEV_OPEN'] as const;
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
  async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${ORIGIN}${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { parsed = {}; }
    return { status: res.status, body: parsed };
  }
  /** Revoke, list and lift one pack version as the operator: the kill switch works end to end. */
  async function killSwitchWorks(pack: string): Promise<void> {
    const r = await call('POST', `${MKT}/packs/${pack}/revocations`, OPERATOR, { version: '9.9.9', reason: 'w2b2 fixture' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(isPackRevoked(pack, '9.9.9')).toBe(true);
    const list = await call('GET', `${MKT}/revocations`, OPERATOR);
    expect(list.status).toBe(200);
    expect(((list.body.revocations ?? []) as Array<{ key: string }>).map((x) => x.key)).toContain(`${pack}@9.9.9`);
    expect((await call('DELETE', `${MKT}/packs/${pack}/revocations/9.9.9`, OPERATOR)).status).toBe(204);
    expect(isPackRevoked(pack, '9.9.9')).toBe(false);
  }

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_DEMO_MODE;
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    delete process.env.OPENWOP_FEATURE_TOGGLES_DEV_OPEN;
    await boot();
  }, 60_000);
  afterAll(async () => {
    await stop();
    __resetDisabledPacksResolver();
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('keeps its toggle as it was: default OFF, tenant-bucketed', () => {
    expect(getToggleDefault(ID)).toMatchObject({ id: ID, status: 'off', bucketUnit: 'tenant', category: 'Platform' });
  });

  it('is never plan-gated: not sellable, and a narrowed free plan without it still entitles it', async () => {
    expect(isSellableBundleFeature(ID)).toBe(false);
    expect(bundleOfFeature(ID)).toBeUndefined();
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'documents', 'evals', 'model-router'] });
    try {
      await __resetBilling();
      const allowed = (await resolveEntitlements('t-w2b2-marketplace', true)).allowedFeatures;
      expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
      expect(allowed).toContain(ID);
      expect(allowed, 'positive control: an unlisted SELLABLE feature is excluded').not.toContain('crm');
    } finally {
      delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
      await __resetBilling();
    }
  });

  it('OFF (the default): its routes 404 naming the feature, while the kill switch serves', async () => {
    for (const [method, path] of [['GET', `${MKT}/listings`], ['GET', `${MKT}/feature-bundles`], ['GET', `${MKT}/pack-enablement`]] as const) {
      const r = await call(method, path, OPERATOR);
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(r.body.details, `${method} ${path}`).toEqual({ feature: ID });
    }
    await killSwitchWorks('acme.w2b2-stock');
  });

  it('ON: the listings serve', async () => {
    const d = getToggleDefault(ID)!;
    await saveConfig({ ...d, status: 'on' }, 'test');
    try {
      // The listings need a signed-in user (not the bearer operator): a test-login session.
      const login = await fetch(`${ORIGIN}/host/openwop-app/test/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `w2b2-${Date.now()}@x.test` }),
      });
      expect(login.status).toBe(201);
      const cookie = /(__session=[^;]+)/.exec((login.headers as Headers & { getSetCookie: () => string[] }).getSetCookie().join(';'))?.[1] ?? '';
      expect(cookie, 'the login set a session cookie').not.toBe('');
      const r = await call('GET', `${MKT}/listings`, { cookie });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(Array.isArray(r.body.listings)).toBe(true);
    } finally {
      await saveConfig({ ...d, status: 'off' }, 'test');
    }
  });

  it('an excluded build: the toggle is unknown and the routes 404, but the kill switch, the deny store and its eraser remain', async () => {
    await stop();
    // What the generated registry does: the entries are gone before boot.
    // commerce-connect goes too, because it requires the marketplace in the build.
    const removed = [ID, 'commerce-connect'].map((id) => {
      const i = BACKEND_FEATURES.findIndex((f) => f.id === id);
      expect(i, `${id} is in the registry before the cut`).toBeGreaterThanOrEqual(0);
      return BACKEND_FEATURES.splice(i, 1)[0]!;
    });
    __resetToggleDefaults();
    try {
      await boot();
      expect(getToggleDefault(ID)).toBeNull();
      expect(await resolveToggle(ID, { tenantId: 'default' }), 'resolves as an unknown feature').toBeNull();
      expect((await call('GET', `${MKT}/listings`, OPERATOR)).status).toBe(404);
      expect((await call('GET', `${MKT}/pack-enablement`, OPERATOR)).status).toBe(404);
      await killSwitchWorks('acme.w2b2-excluded');
      // The deny store: its eraser and exporter are registered by the host, and the
      // authoring surfaces still read its rows through the default resolver.
      expect(registeredSubjectEraserIds()).toContain('erasePackEnablementSubject');
      expect(registeredSubjectExporterIds()).toContain('exportPackEnablementSubject');
      __resetDisabledPacksResolver();
      const tenant = `t-w2b2-${Date.now()}`;
      await disablePack(tenant, 'feature.example.nodes', 'user:w2b2');
      expect((await resolveDisabledPacks(tenant)).has('feature.example.nodes')).toBe(true);
      expect((await resolveDisabledPacks(`${tenant}-other`)).size, 'another workspace is untouched').toBe(0);
      await enablePack(tenant, 'feature.example.nodes');
      expect((await resolveDisabledPacks(tenant)).has('feature.example.nodes')).toBe(false);
    } finally {
      await stop();
      BACKEND_FEATURES.push(...removed);
    }
  }, 60_000);
});
