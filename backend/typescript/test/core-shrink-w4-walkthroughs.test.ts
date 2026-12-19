/**
 * Core-shrink Wave 4, U14 (ADR 1241 P5; user decision 2026-12-19): the product half
 * of `walkthroughs` leaves core as a STANDALONE feature (the tutorials precedent,
 * #6841). Its toggle stays exactly as it was (default OFF, tenant bucket), so no
 * workspace changes. The walkthrough ENGINE stays host.
 *
 * What this pins:
 *  - the catalog: the id is out of core and in no bundle or grouping (standalone),
 *    and the import-closure allowlist no longer audits it or lists a site for it;
 *  - build scope (U1): no module outside the feature's own directories and the two
 *    registries imports the package. The three host edges are gone:
 *    `RETIRED_CHAIN_ALIASES` lives in `host/retiredChainAliases.ts`, the demo seed
 *    rides `walkthroughsFeature.demo.seeders`, and the `/walkthroughs` page is the
 *    feature's own registry entry instead of a `chrome/features.tsx` route;
 *  - the engine stays host: the ui.walkthrough.* nodes register from the boot node
 *    list (so stored walkthrough and tutorial runs replay in a build without the
 *    feature), and the player, overlay and bus stay in `src/walkthroughs/`;
 *  - an include manifest that does not name it drops it from both registries, one
 *    that names it keeps it, and the default distribution generates nothing;
 *  - the toggle is unchanged (default OFF), and every route 404s while it is off for
 *    a workspace, while another workspace that turned it on is served (the positive
 *    control). This mounts the feature's routes alone on a bare app, so it does not
 *    import the whole feature index.
 *
 * Sabotage witnesses: re-add the RETIRED_CHAIN_ALIASES import from the feature in
 * `host/seedWorkflows.ts` and the importer scan reds; drop `registerWalkthroughNodes()`
 * from `bootstrap/nodes.ts` and the engine case reds; drop `requireFeatureEnabled`
 * from the progress GET and the OFF route case reds; put `walkthroughs` back in
 * `core` and the catalog case reds.
 *
 * unique-kill: backend/typescript/src/host/retiredChainAliases.ts — host code imports the walkthroughs package again for the retired-chain map
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { enableTenantOverride } from '../src/host/featureToggles/service.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { ensureNodesRegistered } from '../src/bootstrap/nodes.js';
import { OpenwopError } from '../src/types.js';
import { EXAMPLE_DATA_SEEDERS } from '../src/host/exampleDataSeeders.js';
import { RETIRED_CHAIN_ALIASES as HOST_ALIASES, LEGACY_CAMPAIGN_STUDIO_ID, CAMPAIGN_STUDIO_WALKTHROUGH_ID } from '../src/host/retiredChainAliases.js';
import { RETIRED_CHAIN_ALIASES as FEATURE_ALIASES } from '../src/features/walkthroughs/walkthroughIds.js';
import { walkthroughsFeature } from '../src/features/walkthroughs/feature.js';
import type { RouteDeps } from '../src/routes/registerAllRoutes.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'walkthroughs';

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
  const dir = mkdtempSync(join(tmpdir(), 'w4-walkthroughs-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W4 U14 — walkthroughs: catalog and build scope', () => {
  it('is out of core and in no bundle or grouping (standalone); the catalog checks clean', () => {
    const f = file();
    expect(f.core.length, 'non-vacuity: core was read').toBeGreaterThan(10);
    expect(f.core).not.toContain(ID);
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

  it('no module outside the feature and the two registries imports the package (U1)', () => {
    const own = [
      join(REPO, 'backend/typescript/src/features/walkthroughs') + '/',
      join(REPO, 'frontend/react/src/features/walkthroughs') + '/',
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
        if (/(?:from\s+|import\s*\(\s*)['"][^'"]*\/features\/walkthroughs\//.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers, 'a static import pins walkthroughs into every build').toEqual([]);
    expect(readFileSync(registries[0]!, 'utf8')).toContain("from './walkthroughs/feature.js'");
    expect(readFileSync(registries[1]!, 'utf8')).toContain("from './walkthroughs/routes.js'");
    const chrome = readFileSync(join(REPO, 'frontend/react/src/chrome/features.tsx'), 'utf8');
    expect(chrome, 'the core manifest no longer routes the page').not.toMatch(/WalkthroughsPage|path: '\/walkthroughs'/);
  });

  it('the retired-chain map is host code, re-exported by the feature as the same object', () => {
    expect(HOST_ALIASES.get(LEGACY_CAMPAIGN_STUDIO_ID)).toBe(CAMPAIGN_STUDIO_WALKTHROUGH_ID);
    expect(FEATURE_ALIASES).toBe(HOST_ALIASES);
    for (const host of ['backend/typescript/src/host/seedWorkflows.ts', 'backend/typescript/src/routes/workflows.ts']) {
      expect(readFileSync(join(REPO, host), 'utf8'), host).toMatch(/import \{ RETIRED_CHAIN_ALIASES \} from '[./]+(host\/)?retiredChainAliases\.js'/);
    }
  });

  it('the seeder rides the feature (ADR 1031), not the host registry; the demo toggle too', () => {
    expect(EXAMPLE_DATA_SEEDERS.some((s) => s.id === 'demo-walkthroughs')).toBe(false);
    expect(walkthroughsFeature.demo?.seeders?.map((s) => s.id)).toEqual(['demo-walkthroughs']);
    expect(walkthroughsFeature.demo?.enableToggles).toEqual([ID]);
  });

  it('the default distribution generates nothing: the stock build keeps it', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('an include manifest that does not name it drops it from both registries', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).toContain(ID);
    expect(r.excludedFrontend).toContain(ID);
    expect(r.backendSource).not.toMatch(/\/walkthroughs\//);
    expect(r.frontendSource).not.toMatch(/\/walkthroughs\//);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('an include manifest that names it keeps it in both registries', () => {
    const r = generateInclude({ bundles: ['crm'], features: [ID, 'consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).not.toContain(ID);
    expect(r.excludedFrontend).not.toContain(ID);
    expect(r.backendSource).toContain("from './walkthroughs/feature.js'");
    expect(r.frontendSource).toContain("from './walkthroughs/routes.js'");
  }, CATALOG_WALK_TIMEOUT_MS);
});

describe('core-shrink W4 U14 — the engine stays host', () => {
  it('the boot node list registers the ui.walkthrough.* nodes and their pre-rename aliases', async () => {
    ensureNodesRegistered();
    const reg = getNodeRegistry();
    for (const typeId of ['ui.walkthrough.step', 'ui.walkthrough.checkpoint', 'ui.tour.step', 'ui.tour.checkpoint']) {
      expect(reg.isResolvable(typeId), typeId).toBe(true);
    }
    const nodes = readFileSync(join(REPO, 'backend/typescript/src/bootstrap/nodes.ts'), 'utf8');
    expect(nodes).toContain("import { registerWalkthroughNodes } from '../host/walkthroughNodes.js';");
  });

  it('the player, overlay and bus stay in src/walkthroughs/ (host), outside the feature', () => {
    const app = readFileSync(join(REPO, 'frontend/react/src/App.tsx'), 'utf8');
    expect(app).toContain("import('./walkthroughs/WalkthroughOverlayHost.js')");
    for (const f of ['useWalkthroughPlayer.ts', 'walkthroughBus.ts', 'WalkthroughOverlayHost.tsx', 'actionRegistry.ts']) {
      expect(statSync(join(REPO, 'frontend/react/src/walkthroughs', f)).isFile(), f).toBe(true);
    }
  });
});

describe('core-shrink W4 U14 — the toggle is unchanged and gates every route', () => {
  let server: http.Server | undefined;
  let BASE = '';
  const ON = 't-w4-walk-on';
  const OFF = 't-w4-walk-off';

  beforeAll(async () => {
    const storage = await openStorage('memory://');
    initHostExtPersistence(storage);
    registerToggleDefault(walkthroughsFeature.toggleDefault!);
    expect(await enableTenantOverride(ID, ON, 'test')).toBe('enabled');
    const app = express();
    app.use(express.json());
    // The tenant a request acts in, as the auth middleware would set it.
    app.use((req, _res, next) => { req.tenantId = String(req.headers['x-test-tenant'] ?? 'default'); next(); });
    walkthroughsFeature.registerRoutes({ app, storage } as unknown as RouteDeps);
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof OpenwopError) res.status(err.httpStatus).json({ error: err.code, message: err.message });
      else res.status(500).json({ error: 'internal', message: String(err) });
    });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  });
  afterAll(async () => { if (server) await new Promise<void>((res) => server!.close(() => res())); });

  const call = async (tenant: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-tenant': tenant },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json() as { error?: string; message?: string; progress?: unknown[] } };
  };

  it('keeps today\'s toggle: default OFF, tenant bucket, Platform', () => {
    expect(walkthroughsFeature.toggleDefault).toMatchObject({ id: ID, status: 'off', bucketUnit: 'tenant', category: 'Platform' });
  });

  it('every route answers 404 while the toggle is off for the workspace', async () => {
    const H = '/host/openwop-app/walkthroughs';
    const reads = [
      await call(OFF, 'GET', `${H}/progress`),
      await call(OFF, 'POST', `${H}/progress`, { walkthroughId: 'walkthrough.x', status: 'started', runId: 'r1' }),
      await call(OFF, 'GET', `${H}/funnel?walkthroughId=walkthrough.x`),
    ];
    for (const r of reads) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: 'not_found', message: 'Walkthroughs is not enabled for this tenant.' });
    }
  });

  it('the positive control: a workspace that turned it on is served', async () => {
    const r = await call(ON, 'GET', '/host/openwop-app/walkthroughs/progress');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ progress: [] });
  });
});
