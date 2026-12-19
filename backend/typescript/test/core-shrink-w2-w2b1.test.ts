/**
 * Core-shrink Wave 2, builder w2b1 (ADR 1241 P5 Wave 2, SYNTHESIS §5): two SPLITS.
 *
 * interactive-artifacts (producer half) → the sellable `canvases` bundle. What this pins:
 *  - the catalog: the id is out of `core`, in exactly `canvases`, and the bundle is
 *    sellable; `checkBundleCatalog` is clean;
 *  - the ADR 0820 §8.2 un-retirement: the id is off `RETIRED_TOGGLE_IDS` (a listed id
 *    has every stored override deleted at each boot) and registers a default-ON tenant
 *    toggle, so the stock distribution behaves as before (ADR 1106 D3.4);
 *  - build scope (U1): nothing outside the package and the backend registry imports it,
 *    and an include manifest without `canvases` drops it from the generated registry;
 *  - the S10 split: the `interactive.*` artifact types are registered by the HOST, so a
 *    build without the feature (spliced out of the registry before boot, as the generated
 *    registry does) still validates a BI chart as a typed `interactive.chart`;
 *  - every lane refuses while it is OFF (ADR 1106 D3.2/D3.5): with the toggle off for one
 *    workspace, `render` and `get` return a typed `feature_disabled`, and another
 *    workspace keeps rendering (the positive control). A narrowed plan entitles it only
 *    when the plan names it (it is sellable now: the ADR 0820 §6 deploy order).
 *
 * usage-analytics (dashboard half) → the sellable `governance` bundle. The writer
 * (`recordUsage`, the `usage:rollup` store) is host code since S10.3, and the S8 tiles
 * and client moved into the feature. What this pins: the catalog and the G2 ledger flip
 * (`stays` → `moves`); the unchanged default-OFF toggle; build scope over BOTH trees and
 * all three registries; the route's 404 while off and 200 while on; the narrowed-plan
 * entitlement; and an excluded build whose route is gone while the host still records
 * usage.
 *
 * Sabotage witnesses: drop the `resolveFeatureAccess` check from `render` → the OFF case
 * reds; put the id back on `RETIRED_TOGGLE_IDS` → the catalog case reds; drop the boot
 * registration from `createApp` → the excluded-build case reds; move the AI spend tile
 * back to `dashboard/allTiles.ts` → the usage-analytics build-scope case reds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { __resetToggleDefaults, getToggleDefault } from '../src/host/featureToggles/registry.js';
import { isSellableBundleFeature, bundleOfFeature } from '../src/host/featureBundles.js';
import { __resetBilling, resolveEntitlements } from '../src/features/billing/billingService.js';
import { __resetArtifactTypes, isRegisteredArtifactType, validateArtifact } from '../src/host/artifactTypes.js';
import { getUsageRollup, recordUsage } from '../src/host/usageRollup.js';
import {
  INTERACTIVE_ARTIFACTS_GET_TOOL_ID,
  INTERACTIVE_ARTIFACTS_RENDER_TOOL_ID,
} from '../src/features/interactive-artifacts/agentTools.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

function retiredToggleIds(): string[] {
  const src = readFileSync(join(REPO, 'backend/typescript/src/features/index.ts'), 'utf8');
  const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\] as const;/.exec(src)?.[1];
  if (!list) throw new Error('RETIRED_TOGGLE_IDS literal not found');
  const ids = [...list.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  expect(ids.length, 'non-vacuity: the retired list was read').toBeGreaterThan(10);
  return ids;
}

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === '__tests__' || e === 'node_modules') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(p);
  }
  return out;
}

/** Files outside `own` and `registries` that import `features/<id>/`. */
function importersOf(id: string, own: string[], registries: string[]): string[] {
  const files = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')].flatMap((r) => sources(r));
  expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
  const edge = new RegExp(`(?:from\\s+|import\\s*\\(\\s*)['"][^'"]*/${id}/`);
  return files
    .filter((p) => !own.some((o) => p.startsWith(o)) && !registries.includes(p))
    .filter((p) => edge.test(readFileSync(p, 'utf8')))
    .map((p) => relative(REPO, p));
}

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2b1-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const BI_CHART = { chartType: 'line', data: { labels: ['x'], datasets: [{ label: 'm', data: [null, 2] }] } };

describe('w2b1 — interactive-artifacts: catalog and build scope', () => {
  const ID = 'interactive-artifacts';

  it('is out of core and in exactly the sellable canvases bundle', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b);
    expect(homes).toEqual(['canvases']);
    expect(f.bundles.canvases?.sellable, 'canvases is a sellable bundle (no `sellable: false`)').toBeUndefined();
    expect(isSellableBundleFeature(ID)).toBe(true);
    expect(bundleOfFeature(ID)).toBe('canvases');
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('is off RETIRED_TOGGLE_IDS and registers a default-ON tenant toggle (ADR 0820 §8.2)', () => {
    expect(retiredToggleIds()).not.toContain(ID);
    expect(BACKEND_FEATURES.find((f) => f.id === ID)?.toggleDefault).toMatchObject({ id: ID, status: 'on', bucketUnit: 'tenant', category: 'Canvases' });
  });

  it('nothing but the backend registry imports the package (U1)', () => {
    const registry = join(REPO, 'backend/typescript/src/features/index.ts');
    expect(importersOf(ID, [join(REPO, 'backend/typescript/src/features', ID) + '/'], [registry])).toEqual([]);
    expect(readFileSync(registry, 'utf8')).toContain(`./${ID}/feature.js`);
  });

  it('an include manifest without canvases drops it; one with canvases keeps it; default generates nothing', () => {
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.generated).toBe(true);
    expect(without.excludedBackend).toContain(ID);
    expect(without.backendSource).not.toMatch(/\binteractiveArtifactsFeature\b/);
    const withIt = generateInclude({ bundles: ['crm', 'canvases'], features: ['consent'] });
    expect(withIt.excludedBackend).not.toContain(ID);
    expect(withIt.backendSource).toContain(`from './${ID}/feature.js'`);
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('the type registration is host code: the feature no longer registers the types', () => {
    const feature = readFileSync(join(REPO, 'backend/typescript/src/features', ID, 'feature.ts'), 'utf8');
    expect(feature).not.toContain('registerInteractiveArtifactTypes');
    const index = readFileSync(join(REPO, 'backend/typescript/src/index.ts'), 'utf8');
    expect(index).toContain("from './host/interactiveArtifactTypes.js'");
    expect(index).toMatch(/\n\s+registerInteractiveArtifactTypes\(\);/);
  });
});

describe('w2b1 — through a real boot', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_BILLING_PLAN_FEATURES', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_DEMO_MODE'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;
  let ORIGIN = '';
  let n = 0;

  async function boot(): Promise<void> {
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { ORIGIN = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  }
  async function stop(): Promise<void> {
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
    server = undefined;
  }
  /** Turn `id` OFF for exactly `tenantId`; every other workspace keeps the default. */
  async function offFor(id: string, tenantId: string): Promise<void> {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`${id} registered no toggle default`);
    await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
  }
  const workspace = () => ({ tenantId: `org:w2b1-${Date.now()}-${n++}`, actingUserId: `u-w2b1-${n++}`, conversationId: `conv-w2b1-${n++}` });
  const render = (s: ReturnType<typeof workspace>) =>
    createAgentToolProvider(s).executeTool({ name: INTERACTIVE_ARTIFACTS_RENDER_TOOL_ID, input: { kind: 'mermaid', source: 'graph TD; A-->B' } });
  const get = (s: ReturnType<typeof workspace>, handle: string) =>
    createAgentToolProvider(s).executeTool({ name: INTERACTIVE_ARTIFACTS_GET_TOOL_ID, input: { artifactKey: handle } });

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_DEMO_MODE;
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    await boot();
  }, 60_000);
  afterAll(async () => {
    await stop();
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  describe('interactive-artifacts', () => {
    it('ON (default): render draws and returns a handle', async () => {
      const r = await render(workspace());
      expect(r.isError, String(r.content)).toBeFalsy();
      expect((JSON.parse(r.content as string) as { handle?: string }).handle).toMatch(/^render:[0-9a-f]{12}$/);
    });

    it('OFF for one workspace: render and get return a typed feature_disabled; another workspace still renders', async () => {
      const off = workspace();
      const other = workspace();
      await offFor('interactive-artifacts', off.tenantId);
      const r = await render(off);
      expect(r.isError).toBe(true);
      const body = JSON.parse(r.content as string) as { error?: string; handle?: unknown };
      expect(body.error).toBe('feature_disabled');
      expect(body.handle).toBeUndefined();
      const g = await get(off, 'render:000000000000');
      expect(g.isError).toBe(true);
      expect((JSON.parse(g.content as string) as { error?: string }).error).toBe('feature_disabled');
      expect((await render(other)).isError, 'another workspace still renders').toBeFalsy();
    });

    it('deploy order (ADR 0820 §6): a narrowed plan entitles it only when the plan names it (sellable now)', async () => {
      try {
        process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs'] });
        await __resetBilling();
        const without = (await resolveEntitlements('t-w2b1-ia', true)).allowedFeatures;
        expect(Array.isArray(without), 'the plan is narrowed, not "*"').toBe(true);
        expect(without, 'unlisted, a sellable canvases feature locks: list it on free first').not.toContain('interactive-artifacts');
        process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'interactive-artifacts'] });
        await __resetBilling();
        expect((await resolveEntitlements('t-w2b1-ia', true)).allowedFeatures).toContain('interactive-artifacts');
      } finally {
        delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
        await __resetBilling();
      }
    });

    it('an excluded build still registers the interactive.* types (S10: host substrate)', async () => {
      await stop();
      const i = BACKEND_FEATURES.findIndex((f) => f.id === 'interactive-artifacts');
      expect(i, 'in the registry before the cut').toBeGreaterThanOrEqual(0);
      const removed = BACKEND_FEATURES.splice(i, 1)[0]!;
      __resetToggleDefaults();
      __resetArtifactTypes();
      try {
        await boot();
        expect(getToggleDefault('interactive-artifacts'), 'the toggle is unknown in this build').toBeNull();
        for (const t of ['interactive.html', 'interactive.react', 'interactive.mermaid', 'interactive.chart']) {
          expect(isRegisteredArtifactType(t), t).toBe(true);
        }
        expect(validateArtifact('interactive.chart', BI_CHART).valid, 'a BI chart still validates as a typed chart').toBe(true);
        expect(validateArtifact('interactive.chart', { chartType: 'pie', data: BI_CHART.data }).valid, 'and the closed world still holds').toBe(false);
      } finally {
        await stop();
        BACKEND_FEATURES.splice(i, 0, removed);
        __resetToggleDefaults();
        await boot();
      }
    }, 60_000);
  });
  describe('usage-analytics', () => {
    const ROLLUP = (orgId: string) => `/host/openwop-app/usage/orgs/${orgId}/rollup`;
    function client() {
      let cookie = '';
      return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
        const res = await fetch(`${ORIGIN}${path}`, {
          method,
          headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const h = res.headers as { getSetCookie?: () => string[] };
        for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
        return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
      };
    }
    /** A workspace owner (an admin: `host:members:manage`) with one organization. */
    async function owner(): Promise<{ c: ReturnType<typeof client>; tenant: string; orgId: string }> {
      const c = client();
      const tenant = `org:w2b1-u-${Date.now()}-${n++}`;
      const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w2b1.test`, tenantId: tenant });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const made = await c('POST', '/host/openwop-app/orgs', { name: 'Acme' });
      expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
      return { c, tenant, orgId: made.body.orgId as string };
    }
    async function onFor(tenantId: string): Promise<void> {
      const d = getToggleDefault('usage-analytics');
      if (!d) throw new Error('usage-analytics registered no toggle default');
      await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'on' } } }, 'test');
    }

    it('catalog: out of core, in exactly the sellable governance bundle; the G2 ledger records the move', () => {
      const f = file();
      expect(f.core).not.toContain('usage-analytics');
      const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes('usage-analytics')).map(([b]) => b);
      expect(homes).toEqual(['governance']);
      expect(isSellableBundleFeature('usage-analytics')).toBe(true);
      expect(checkBundleCatalog()).toEqual([]);
      const ledger = JSON.parse(readFileSync(join(REPO, 'scripts/core-reachability.ledger.json'), 'utf8')) as { unreachableCore: { features: Record<string, { disposition: string }> } };
      expect(ledger.unreachableCore.features['usage-analytics']?.disposition).toBe('moves');
    });

    it('keeps its toggle, default OFF as before (ADR 1106 D3.4)', () => {
      expect(getToggleDefault('usage-analytics')).toMatchObject({ id: 'usage-analytics', status: 'off', bucketUnit: 'tenant' });
    });

    it('build scope: nothing outside the package and the registries imports it, and the host keeps the writer', () => {
      const own = [join(REPO, 'backend/typescript/src/features/usage-analytics') + '/', join(REPO, 'frontend/react/src/features/usage-analytics') + '/'];
      const registries = [
        join(REPO, 'backend/typescript/src/features/index.ts'),
        join(REPO, 'frontend/react/src/features/registry.ts'),
        join(REPO, 'frontend/react/src/features/dashboardTiles.registry.ts'),
      ];
      expect(importersOf('usage-analytics', own, registries)).toEqual([]);
      // The client and the two tiles used to live in core directories.
      for (const gone of ['frontend/react/src/client/usageAnalyticsClient.ts', 'frontend/react/src/features/dashboard/tiles/AiSpendTile.tsx', 'frontend/react/src/features/dashboard/tiles/CostByModelTile.tsx']) {
        expect(() => statSync(join(REPO, gone)), gone).toThrow();
      }
      const hostTiles = readFileSync(join(REPO, 'frontend/react/src/features/dashboard/allTiles.ts'), 'utf8');
      expect(hostTiles).not.toContain("id: 'ai-spend'");
      expect(hostTiles).not.toContain("id: 'cost-by-model'");
      // The per-turn writer is host code (S10.3), so every build keeps recording usage.
      const dispatch = readFileSync(join(REPO, 'backend/typescript/src/host/exchange/dispatchTurn.ts'), 'utf8');
      expect(dispatch).toContain("from '../usageRollup.js'");
    });

    it('an include manifest without governance drops it from all three registries; with governance keeps it', () => {
      const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
      expect(without.excludedBackend).toContain('usage-analytics');
      expect(without.excludedFrontend).toContain('usage-analytics');
      expect(without.backendSource).not.toMatch(/\busageAnalyticsFeature\b/);
      expect(without.frontendSource).not.toMatch(/\busageAnalyticsFeature\b/);
      const withIt = generateInclude({ bundles: ['crm', 'governance'], features: ['consent'] });
      expect(withIt.excludedBackend).not.toContain('usage-analytics');
      expect(withIt.excludedFrontend).not.toContain('usage-analytics');
    });

    it('OFF (default): the rollup route answers 404; ON for one workspace: it serves; others stay 404', async () => {
      const off = await owner();
      const on = await owner();
      await onFor(on.tenant);
      const refused = await off.c('GET', ROLLUP(off.orgId));
      expect(refused.status, JSON.stringify(refused.body)).toBe(404);
      const served = await on.c('GET', ROLLUP(on.orgId));
      expect(served.status, JSON.stringify(served.body)).toBe(200);
      expect(Array.isArray(served.body.rollup)).toBe(true);
    });

    it('deploy order (ADR 0820 §6): a narrowed plan entitles it only when the plan names it (sellable now)', async () => {
      try {
        process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'environments', 'evals', 'model-router'] });
        await __resetBilling();
        const without = (await resolveEntitlements('t-w2b1-ua', true)).allowedFeatures;
        expect(Array.isArray(without), 'the plan is narrowed, not "*"').toBe(true);
        expect(without, 'unlisted, a sellable governance feature locks: list it on free first').not.toContain('usage-analytics');
        process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'environments', 'evals', 'model-router', 'usage-analytics'] });
        await __resetBilling();
        expect((await resolveEntitlements('t-w2b1-ua', true)).allowedFeatures).toContain('usage-analytics');
      } finally {
        delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
        await __resetBilling();
      }
    });

    it('an excluded build: the route is gone, the toggle is unknown, and the host still records usage', async () => {
      await stop();
      const i = BACKEND_FEATURES.findIndex((f) => f.id === 'usage-analytics');
      expect(i, 'in the registry before the cut').toBeGreaterThanOrEqual(0);
      const removed = BACKEND_FEATURES.splice(i, 1)[0]!;
      __resetToggleDefaults();
      try {
        await boot();
        expect(getToggleDefault('usage-analytics')).toBeNull();
        const o = await owner();
        expect((await o.c('GET', ROLLUP(o.orgId))).status).toBe(404);
        await recordUsage(o.tenant, { provider: 'anthropic', model: 'w2b1-model', inputTokens: 7, outputTokens: 3, at: new Date().toISOString() });
        const rows = await getUsageRollup(o.tenant);
        expect(rows.find((r) => r.model === 'w2b1-model')).toMatchObject({ inputTokens: 7, outputTokens: 3, calls: 1 });
      } finally {
        await stop();
        BACKEND_FEATURES.splice(i, 0, removed);
        __resetToggleDefaults();
        await boot();
      }
    }, 60_000);
  });
});
