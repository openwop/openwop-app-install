/**
 * Core-shrink Wave 1 W1d (ADR 1241 P5, SYNTHESIS §5 "tutorials → standalone ←
 * S8 globalOverlays, S4"): `tutorials` leaves core as a STANDALONE feature, with a
 * new `tutorials` toggle, default ON.
 *
 * What this pins:
 *  - the catalog: the id is out of `core` and in no bundle or grouping
 *    (standalone), and the import-closure allowlist no longer audits it or lists
 *    a site for it;
 *  - build scope (U1): no module outside the feature's own directories and the
 *    two registries imports the package. The one host edge,
 *    `host/exampleDataSeeders.ts`, is gone: the seeder rides
 *    `tutorialsFeature.demo.seeders` (ADR 1031). So an include manifest that does
 *    not name `tutorials` drops it from BOTH generated registries, one that names
 *    it keeps it, and the default distribution generates nothing;
 *  - the default behaviour is identical: the toggle is registered default ON, the
 *    routes, the Tutor's tool and `ctx.features.tutorials` serve, and a
 *    standalone feature is never plan-gated, so a narrowed free plan that does
 *    not list it (production's, measured 2026-12-11) still entitles it;
 *  - every lane degrades when it is OFF for one workspace (ADR 1106 D3.2/D3.5):
 *    all four routes 404, the Tutor's tool returns `feature_disabled`, the run
 *    surface refuses; another workspace is untouched (the positive control).
 *
 * Sabotage witnesses: put the `requireFeatureEnabled` line back out of one route
 * and the OFF route case reds; re-add the host seeder import and the importer
 * scan reds; put `tutorials` back in `core` and the catalog case reds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog, featureBuildDeps } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { isSellableBundleFeature, bundleOfFeature } from '../src/host/featureBundles.js';
import { __resetBilling, resolveEntitlements } from '../src/features/billing/billingService.js';
import { EXAMPLE_DATA_SEEDERS } from '../src/host/exampleDataSeeders.js';
import { tutorialsFeature } from '../src/features/tutorials/feature.js';
import { SEED_TUTORIALS } from '../src/features/tutorials/seedTutorials.js';
import { featureTutorialLibrary } from '../src/host/featureContributions.js';
import { TUTORIALS_CATALOG_TOOL_ID } from '../src/features/tutorials/agentTools.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';
import { expectStockDefault, firstPartySources, proofManifest } from './helpers/forkAware.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'tutorials';

interface RawFile { core: string[]; bundles: Record<string, { features: string[] }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

/** U1 importer scan: the shared first-party walk (skips generated *.distribution.ts(x) and a fork's src/adopter). */
const sources = (dir: string): string[] => firstPartySources(dir);

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w1-tutorials-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(proofManifest(manifest)), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W1d — tutorials: catalog and build scope', () => {
  it('is out of core and in no bundle or grouping (standalone); the catalog checks clean', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    // Core-shrink Wave 4 (U14) moved walkthroughs' product half out to standalone too.
    // What tutorials uses is its ENGINE (the player, src/walkthroughs/, and the
    // ui.walkthrough.* nodes), and that stays host.
    expect(f.core).not.toContain('walkthroughs');
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes('walkthroughs')).map(([b]) => b), 'walkthroughs is standalone').toEqual([]);
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b)).toEqual([]);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('the import-closure allowlist no longer audits it or lists a site for it', () => {
    const a = JSON.parse(readFileSync(join(REPO, 'scripts/distribution-import-closure.allowlist.json'), 'utf8')) as {
      auditCore: Record<string, string>; features: Record<string, { sites: unknown[] }>;
    };
    expect(a.auditCore[ID]).toBeUndefined();
    expect(a.features[ID]).toBeUndefined();
    expect(Object.keys(a.features).length, 'non-vacuity: the allowlist was read').toBeGreaterThan(20);
  });

  it('no boot or entry module imports the package: only the registries and the feature itself (U1)', () => {
    const own = [
      join(REPO, 'backend/typescript/src/features/tutorials') + '/',
      join(REPO, 'frontend/react/src/features/tutorials') + '/',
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
        if (/(?:from\s+|import\s*\(\s*)['"][^'"]*\/tutorials\//.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers, 'a static import pins tutorials into every build').toEqual([]);
    expect(readFileSync(registries[0]!, 'utf8')).toContain("from './tutorials/feature.js'");
    expect(readFileSync(registries[1]!, 'utf8')).toContain("from './tutorials/routes.js'");
  });

  it('the seeder rides the feature (ADR 1031), not the host registry', () => {
    expect(EXAMPLE_DATA_SEEDERS.some((s) => s.id === ID)).toBe(false);
    expect(tutorialsFeature.demo?.seeders?.map((s) => s.id)).toEqual([ID]);
  });

  it('the default distribution generates nothing: the stock build keeps it', () => {
    expectStockDefault(generate('default', { write: false }));
  });

  it('an include manifest that does not name it drops it from both registries', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).toContain(ID);
    expect(r.excludedFrontend).toContain(ID);
    expect(r.backendSource).not.toMatch(/\/tutorials\//);
    expect(r.frontendSource).not.toMatch(/\/tutorials\//);
  });

  it('an include manifest that names it keeps it', () => {
    const r = generateInclude({ bundles: ['crm'], features: [ID, 'consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).not.toContain(ID);
    expect(r.backendSource).toContain("from './tutorials/feature.js'");
  });

  it('a build that ships Campaign Studio must ship it: the console and the campaign page require it at build scope', () => {
    // The per-page Campaign Studio tutorials are this feature's seeds. Without the
    // edge an include manifest naming the marketing bundle ships the pages with no
    // tutorials. gen-distribution refuses a manifest that breaks a build dep
    // (witnessed for `buildRequires` in core-shrink-w2-w2d1).
    for (const id of ['campaigns', 'campaign-orchestration']) {
      const src = readFileSync(join(REPO, 'backend/typescript/src/features', id, 'feature.ts'), 'utf8');
      expect(featureBuildDeps(src), id).toContain(ID);
      // Build scope only: a dependsOn would lock the tutorials toggle on.
      expect(src, `${id}: not a runtime dependency`).not.toMatch(/\n {2}dependsOn: \[[^\]]*'tutorials'/);
    }
    expect(SEED_TUTORIALS.filter((t) => t.id.startsWith('campaign-studio-')).length, 'the Campaign Studio tutorials are seeded').toBeGreaterThanOrEqual(18);
  });
});

describe('core-shrink W1d — tutorials: runtime', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;
  let BASE = '';

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_DEMO_MODE;
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  });
  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  function client() {
    let cookie = '';
    return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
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
  async function member() {
    const c = client();
    const tenant = `org:w1t-${Date.now()}-${n++}`;
    const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w1t.test`, tenantId: tenant });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { c, tenant, userId: (r.body.user as { userId: string }).userId };
  }
  async function tutorialsOffFor(tenantId: string): Promise<void> {
    const d = getToggleDefault(ID)!;
    await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
  }
  const T = '/host/openwop-app/tutorials';
  // A tutorial this build ships: an adopter library (issue 7823) replaces the stock ones, so a stock id would 404 there.
  const slug = (): string => featureTutorialLibrary()?.tutorials[0]?.id ?? 'connect-your-ai';

  it('registers a default-ON tenant toggle named `tutorials`', () => {
    expect(getToggleDefault(ID)).toMatchObject({ id: ID, status: 'on', bucketUnit: 'tenant', category: 'Platform' });
  });

  it('is never plan-gated: not sellable, and a narrowed free plan without it still entitles it', async () => {
    expect(isSellableBundleFeature(ID)).toBe(false);
    expect(bundleOfFeature(ID)).toBeUndefined();
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'documents', 'evals', 'model-router'] });
    try {
      await __resetBilling();
      const allowed = (await resolveEntitlements('t-w1-tutorials', true)).allowedFeatures;
      expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
      expect(allowed).toContain(ID);
      expect(allowed, 'positive control: an unlisted SELLABLE feature is excluded').not.toContain('crm');
    } finally {
      delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
      await __resetBilling();
    }
  });

  it('ON (default): routes, the Tutor tool and the run surface serve as before', async () => {
    const m = await member();
    expect((await m.c('GET', T)).status).toBe(200);
    expect((await m.c('GET', `${T}/${slug()}`)).status).toBe(200);
    expect((await m.c('GET', `${T}/progress`)).status).toBe(200);
    expect((await m.c('POST', `${T}/progress`, { tutorialId: slug(), completedStepIds: [] })).status).toBe(200);
    const tool = await createAgentToolProvider({ tenantId: m.tenant, runId: `run-w1t-${n++}`, actingUserId: m.userId }).executeTool({ name: TUTORIALS_CATALOG_TOOL_ID, input: {} });
    expect(tool.isError, String(tool.content)).toBeFalsy();
    expect((JSON.parse(tool.content as string).tutorials as unknown[]).length).toBeGreaterThan(0);
    const surface = buildFeatureSurfaces({ tenantId: m.tenant, runId: `run-w1t-${n++}`, actingUserId: m.userId }).tutorials!;
    expect(((await surface.listTutorials!({})) as { tutorials: unknown[] }).tutorials.length).toBeGreaterThan(0);
  });

  it('OFF for one workspace: all four routes 404; another workspace still serves', async () => {
    const m = await member();
    const other = await member();
    await tutorialsOffFor(m.tenant);
    for (const [method, path, body] of [
      ['GET', T, undefined], ['GET', `${T}/${slug()}`, undefined], ['GET', `${T}/progress`, undefined],
      ['POST', `${T}/progress`, { tutorialId: slug(), completedStepIds: [] }],
    ] as const) {
      const r = await m.c(method, path, body);
      expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBe(404);
    }
    expect((await other.c('GET', T)).status, 'another workspace still serves').toBe(200);
  });

  it('OFF: the Tutor tool returns a typed feature_disabled, never an empty catalog', async () => {
    const m = await member();
    await tutorialsOffFor(m.tenant);
    const r = await createAgentToolProvider({ tenantId: m.tenant, runId: `run-w1t-${n++}`, actingUserId: m.userId }).executeTool({ name: TUTORIALS_CATALOG_TOOL_ID, input: {} });
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content as string) as { error?: string; tutorials?: unknown };
    expect(body.error).toBe('feature_disabled');
    expect(body.tutorials).toBeUndefined();
  });

  it('OFF: ctx.features.tutorials refuses with host_capability_disabled', async () => {
    const m = await member();
    await tutorialsOffFor(m.tenant);
    const surface = buildFeatureSurfaces({ tenantId: m.tenant, runId: `run-w1t-${n++}`, actingUserId: m.userId }).tutorials!;
    await expect(surface.listTutorials!({})).rejects.toMatchObject({ code: 'host_capability_disabled' });
  });
});
