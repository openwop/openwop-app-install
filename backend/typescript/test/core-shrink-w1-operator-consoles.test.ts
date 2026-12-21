/**
 * Core-shrink W1b (ADR 1241 P5, SYNTHESIS §5/§6): the three operator consoles —
 * `heartbeat-admin`, `managed-tier-admin` and `runtime-posture` — leave core for the
 * `operator-console` grouping, which is `sellable: false` (ADR 1241 U7).
 *
 * What this pins:
 *  - the catalog: each id is out of `core` and in exactly the `operator-console`
 *    grouping, and the grouping is non-sellable;
 *  - build scope (U1 / G2, "core = reachable from the boot and entry graph"): no module
 *    outside each feature's own backend and frontend directory and the two registries
 *    imports it, so a distribution that leaves `operator-console` out drops all three
 *    from BOTH generated registries; one that selects it keeps them; the default
 *    distribution generates nothing (stock build unchanged);
 *  - billing never sees the grouping: no price, plan or paywall, and a narrowed plan
 *    that does not list the ids still entitles them;
 *  - the toggles each gained default ON (today's state);
 *  - through a real boot: the superadmin gate runs FIRST (a non-operator gets 403 with
 *    the toggle on or off), and an operator gets 404 naming the feature while its
 *    toggle is off;
 *  - an EXCLUDED build (the three removed from the backend registry before boot, as
 *    the generated registry does): every route answers 404 and the toggle resolves as
 *    an unknown feature (D7), while a core admin route still serves.
 *
 * Sabotage witnesses (each reds named cases): drop `requireSuperadmin(req)` from a
 * route (the 403 cases); drop `requireFeatureEnabled` from a route (the toggle-off
 * 404 cases); move one id back into `core` (the catalog case and gen-distribution).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { expectStockDefault, firstPartySources, proofManifest } from './helpers/forkAware.js';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { bundleOfFeature, isSellableBundleFeature, knownBundleIds, readBundleCatalog } from '../src/host/featureBundles.js';
import { featureBundleCatalog } from '../src/features/marketplace/bundleCatalog.js';
import { __resetBilling, resolveEntitlements } from '../src/features/billing/billingService.js';
import { __resetToggleDefaults, getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveToggle, saveConfig } from '../src/host/featureToggles/service.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const GROUPING = 'operator-console';
const IDS = ['heartbeat-admin', 'managed-tier-admin', 'runtime-posture'] as const;
type Id = typeof IDS[number];

/** One read route per console (each answers 200 to an operator in a memory boot, off
 *  Cloud Run), plus every route it registers for the excluded-build case. */
const READ: Record<Id, string> = {
  'heartbeat-admin': '/host/openwop-app/heartbeat/settings',
  'managed-tier-admin': '/host/openwop-app/managed-tier/settings',
  'runtime-posture': '/host/openwop-app/runtime-posture',
};
const ALL_ROUTES: Array<[Id, string, string]> = [
  ['heartbeat-admin', 'GET', '/host/openwop-app/heartbeat/settings'],
  ['heartbeat-admin', 'PUT', '/host/openwop-app/heartbeat/settings'],
  ['managed-tier-admin', 'GET', '/host/openwop-app/managed-tier/settings'],
  ['managed-tier-admin', 'PUT', '/host/openwop-app/managed-tier/settings'],
  ['managed-tier-admin', 'DELETE', '/host/openwop-app/managed-tier/settings'],
  ['managed-tier-admin', 'POST', '/host/openwop-app/managed-tier/settings/test'],
  ['runtime-posture', 'GET', '/host/openwop-app/runtime-posture'],
  ['runtime-posture', 'POST', '/host/openwop-app/runtime-posture/change-requests'],
];
const OPERATOR = { authorization: 'Bearer dev-token' };

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

/** U1 importer scan: the shared first-party walk (skips generated *.distribution.ts(x) and a fork's src/adopter). */
const sources = (dir: string): string[] => firstPartySources(dir);

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w1b-opconsole-'));
  try {
    // proofOnly (ADR 1241 G4 fork overlay, 2026-12-20): a test's temp manifest is an
    // upstream proof, so a fork's own features stay out of both closures (else every
    // fork whose adopter code depends on a feature this manifest drops goes red).
    writeFileSync(join(dir, 'm.json'), JSON.stringify(proofManifest(manifest)), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const varOf = (id: string): string => `${id.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())}Feature`;

describe('core-shrink W1b — operator consoles: catalog and build scope', () => {
  it('each is out of core and in exactly the non-sellable operator-console grouping', () => {
    const f = file();
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    // Core-shrink W4 (w4a, ADR 1241 U8): operations and data-health joined the grouping
    // too, so this asserts membership of the three W1b consoles, not the whole list
    // (core-shrink-w4-w4a.test.ts pins the W4 members).
    expect(f.bundles[GROUPING]?.features ?? []).toEqual(expect.arrayContaining([...IDS]));
    for (const id of IDS) {
      expect(f.core, id).not.toContain(id);
      const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(id)).map(([b]) => b);
      expect(homes, id).toEqual([GROUPING]);
    }
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('nothing but the registries and the feature itself imports any of them (U1 / G2)', () => {
    const roots = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')];
    const registries = [
      join(REPO, 'backend/typescript/src/features/index.ts'),
      join(REPO, 'frontend/react/src/features/registry.ts'),
    ];
    const files = roots.flatMap((r) => sources(r));
    expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    for (const id of IDS) {
      const own = [join(REPO, 'backend/typescript/src/features', id) + '/', join(REPO, 'frontend/react/src/features', id) + '/'];
      const edge = new RegExp(`(?:from\\s+|import\\s*\\(\\s*)['"][^'"]*/${id}/`);
      const importers = files
        .filter((p) => !own.some((o) => p.startsWith(o)) && !registries.includes(p))
        .filter((p) => edge.test(readFileSync(p, 'utf8')))
        .map((p) => relative(REPO, p));
      expect(importers, `a static import pins ${id} into every build`).toEqual([]);
      for (const reg of registries) expect(readFileSync(reg, 'utf8'), `${id} in ${relative(REPO, reg)}`).toContain(`./${id}/`);
    }
    // The pages and clients used to live in core shell directories. None is left there.
    const core = readFileSync(join(REPO, 'frontend/react/src/chrome/features.tsx'), 'utf8');
    for (const path of ['/heartbeat-settings', '/free-tier-settings', '/runtime-posture']) {
      expect(core, `core manifest still declares ${path}`).not.toContain(`path: '${path}'`);
    }
  });

  it('each frontend nav entry stays superadmin-only and is gated on its own toggle', () => {
    for (const id of IDS) {
      const src = readFileSync(join(REPO, 'frontend/react/src/features', id, 'routes.tsx'), 'utf8');
      expect(src, id).toContain('superadminOnly: true');
      expect(src, id).toContain(`featureId: '${id}'`);
      expect(src, id).toContain(`id: '${id}'`);
    }
  });

  it('the default distribution generates nothing: the stock build keeps all three', () => {
    expectStockDefault(generate('default', { write: false }));
  });

  it('an include manifest without operator-console drops all three from both registries', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend, id).toContain(id);
      expect(r.excludedFrontend, id).toContain(id);
      expect(r.backendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
      expect(r.frontendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
    }
    const noSales = generate('no-sales', { write: false });
    expect(noSales.generated).toBe(true);
    for (const id of IDS) expect(noSales.excludedBackend, id).toContain(id);
  });

  it('an include manifest that selects operator-console keeps all three', () => {
    const r = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend, id).not.toContain(id);
      expect(r.excludedFrontend, id).not.toContain(id);
      expect(r.backendSource, id).toContain(`from './${id}/feature.js'`);
      expect(r.frontendSource, id).toContain(`from './${id}/routes.js'`);
    }
  });
});

describe('core-shrink W1b — billing never sees the grouping', () => {
  it('the host catalog keeps it out of the sellable bundles and the store', () => {
    const cat = readBundleCatalog();
    expect(cat).not.toBeNull();
    expect(Object.keys(cat!.groupings)).toContain(GROUPING);
    expect(cat!.bundles[GROUPING]).toBeUndefined();
    expect(knownBundleIds()).not.toContain(GROUPING);
    expect(knownBundleIds().length, 'non-vacuity: the sellable bundles are still read').toBeGreaterThan(10);
    for (const id of IDS) {
      expect(isSellableBundleFeature(id), id).toBe(false);
      expect(bundleOfFeature(id), id).toBeUndefined();
    }
    expect(isSellableBundleFeature('crm'), 'positive control').toBe(true);
    expect(featureBundleCatalog().bundles.map((b) => b.id)).not.toContain(GROUPING);
  });

  it('each gained a toggle, default ON (today\'s state)', () => {
    for (const id of IDS) {
      const f = BACKEND_FEATURES.find((x) => x.id === id);
      expect(f?.toggleDefault?.id, id).toBe(id);
      expect(f?.toggleDefault?.status, id).toBe('on');
    }
  });
});

describe('core-shrink W1b — through a real boot', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_BILLING_PLAN_FEATURES', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_SUPERADMIN_TENANTS', 'K_SERVICE'] as const;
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
  async function setStatus(id: Id, status: 'on' | 'off'): Promise<void> {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`${id} registered no toggle default`);
    await saveConfig({ ...d, status }, 'test');
  }
  async function call(method: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: { error?: string; details?: unknown } }> {
    const res = await fetch(`${ORIGIN}${path}`, { method, headers: { ...headers, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
    const text = await res.text();
    let body: { error?: string; details?: unknown } = {};
    try { body = text ? JSON.parse(text) as typeof body : {}; } catch { body = {}; }
    return { status: res.status, body };
  }

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    delete process.env.K_SERVICE; // off Cloud Run: the posture read answers without the network
    await boot();
  }, 60_000);
  afterAll(async () => {
    await stop();
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('the stock build serves each console to an operator (default ON)', async () => {
    for (const id of IDS) expect((await call('GET', READ[id], OPERATOR)).status, id).toBe(200);
  });

  it('a non-operator is refused 403 on every route, with the toggle on AND off (the superadmin gate runs first)', async () => {
    for (const status of ['on', 'off'] as const) {
      for (const id of IDS) await setStatus(id, status);
      try {
        for (const [id, method, path] of ALL_ROUTES) {
          const r = await call(method, path); // no bearer: an anonymous cookie session
          expect(r.status, `${status} ${method} ${path} (${id})`).toBe(403);
          expect(r.body.error, `${status} ${method} ${path}`).toBe('forbidden');
        }
      } finally {
        for (const id of IDS) await setStatus(id, 'on');
      }
    }
  });

  it('an operator gets 404 naming the feature while its toggle is off, and 200 again once on', async () => {
    for (const id of IDS) {
      await setStatus(id, 'off');
      try {
        for (const [owner, method, path] of ALL_ROUTES.filter(([o]) => o === id)) {
          const r = await call(method, path, OPERATOR);
          expect(r.status, `${method} ${path}`).toBe(404);
          expect(r.body.details, `${method} ${path}`).toEqual({ feature: owner });
        }
        for (const other of IDS.filter((x) => x !== id)) {
          expect((await call('GET', READ[other], OPERATOR)).status, `${other} is unaffected by ${id}'s toggle`).toBe(200);
        }
      } finally {
        await setStatus(id, 'on');
      }
      expect((await call('GET', READ[id], OPERATOR)).status, id).toBe(200);
    }
  });

  it('a narrowed plan that does not list them still entitles all three (never paywalled)', async () => {
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'documents', 'evals', 'model-router'] });
    try {
      await __resetBilling();
      const allowed = (await resolveEntitlements('t-w1b-opconsole', true)).allowedFeatures;
      expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
      for (const id of IDS) expect(allowed, id).toContain(id);
      expect(allowed, 'positive control: an unlisted SELLABLE feature is excluded').not.toContain('crm');
    } finally {
      delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
      await __resetBilling();
    }
  });

  it('an excluded build: every route answers 404 and the toggle is unknown', async () => {
    await stop();
    // What the generated registry does: the three entries are gone before boot.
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
      for (const [id, method, path] of ALL_ROUTES) {
        const r = await call(method, path, OPERATOR);
        expect(r.status, `${method} ${path} (${id}) in a build without ${GROUPING}`).toBe(404);
      }
      expect((await call('GET', '/host/openwop-app/feature-toggles/admin/configs', OPERATOR)).status, 'positive control: core admin routes still serve').toBe(200);
    } finally {
      await stop();
      BACKEND_FEATURES.push(...removed);
    }
  }, 60_000);
});
