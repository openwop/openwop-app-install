/**
 * Core-shrink Wave 2 (ADR 1241 P5, SYNTHESIS §5): the prompt library (`prompts`)
 * leaves core for the non-sellable `chat-extras` grouping (ADR 1241 U7).
 *
 * What this pins:
 *  1. THE CATALOG MOVE and the ADR 0820 §8.2 un-retirement: `prompts` is in exactly
 *     `chat-extras`, not core; it is off `RETIRED_TOGGLE_IDS` (a listed id has every
 *     stored override deleted at boot) and registers a default-ON tenant toggle.
 *  2. BUILD SCOPE (U1): nothing outside the feature's own backend and frontend
 *     directories and the two registries imports the package (portability reads it
 *     through `host/portabilityKindSeam.ts`; the chat's `/p-` commands ride the
 *     `chatMounts` slot), so an include manifest without `chat-extras` drops it from
 *     both generated registries, one that selects it keeps it, and the default
 *     distribution generates nothing (the stock build is unchanged).
 *  3. TOGGLE ON (default) — behaviour as before: the library route serves, and the
 *     RFC 0098 export carries the entries.
 *  4. TOGGLE OFF for one workspace — every lane refuses (ADR 1106 D3.5): the routes
 *     answer 404, the `ctx.features.prompts` surface refuses with
 *     `host_capability_disabled`, the export carries no prompts and an import skips
 *     each one with a reason; the share resolver is keyed on the toggle. Another
 *     workspace keeps serving (the positive control).
 *  5. A BUILD WITHOUT IT: with no provider on the seam, portability exports no
 *     prompts and skips each imported one (never `failed`); with the feature removed
 *     from the registry before boot, the library route is a 404.
 *
 * The provider uses portability's dedup claim, lent through the seam (`ctx.claimImport`):
 * a claimed item is skipped. Sabotage-witnessed (review-lane `local/witness`): lend an
 * always-true claim from `portabilityService.ts` → the claim case reds.
 *
 * Sabotage-witnessed: drop the toggle from `authorizeOrgScope` in `routes.ts` → the
 * 404 case reds; drop `promptsOnFor` from the provider → the export/import OFF cases
 * red; put `prompts` back on `RETIRED_TOGGLE_IDS` → the catalog case reds; import the
 * service from portability again → the build-scope case reds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg } from '../src/host/accessControlService.js';
import { buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { isSellableBundleFeature } from '../src/host/featureBundles.js';
import { __unregisterPortabilityKindProviderForTests, portabilityKindProvider } from '../src/host/portabilityKindSeam.js';
import { shareResolverFor } from '../src/features/sharing/shareResolverRegistry.js';
import { createEntry } from '../src/features/prompts/promptLibraryService.js';
import { applyImport, buildExportBundle } from '../src/features/portability/portabilityService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'prompts';
const GROUPING = 'chat-extras';

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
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

/** The relative import specifiers of `src`, resolved against `file` (static and dynamic). */
function resolvedImports(file: string, src: string): string[] {
  return [...src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => resolve(dirname(file), m[1]!));
}

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2-prompts-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W2 — prompts: catalog and build scope', () => {
  it('is out of core and in exactly the non-sellable chat-extras grouping', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    expect(f.bundles[GROUPING]?.features).toContain(ID);
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b);
    expect(homes).toEqual([GROUPING]);
    expect(isSellableBundleFeature(ID), 'a non-sellable grouping is invisible to billing').toBe(false);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('is off RETIRED_TOGGLE_IDS and declares a default-ON tenant toggle', () => {
    const src = readFileSync(join(REPO, 'backend/typescript/src/features/index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\];/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).not.toContain(ID);
    const f = BACKEND_FEATURES.find((x) => x.id === ID);
    expect(f?.toggleDefault).toMatchObject({ id: ID, status: 'on', bucketUnit: 'tenant' });
  });

  it('nothing but the registries and the feature itself imports the package (U1)', () => {
    const owned = [join(REPO, 'backend/typescript/src/features/prompts'), join(REPO, 'frontend/react/src/features/prompts')];
    const registries = [join(REPO, 'backend/typescript/src/features/index.ts'), join(REPO, 'frontend/react/src/features/registry.ts')];
    const files = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')].flatMap((r) => sources(r));
    expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    const importers = files
      .filter((p) => !owned.some((o) => p.startsWith(o + '/')) && !registries.includes(p))
      .filter((p) => resolvedImports(p, readFileSync(p, 'utf8')).some((t) => owned.some((o) => t.startsWith(o + '/'))))
      .map((p) => relative(REPO, p));
    expect(importers, 'a static import pins prompts into every build').toEqual([]);
    for (const reg of registries) expect(readFileSync(reg, 'utf8'), relative(REPO, reg)).toContain("from './prompts/");
    // The page used to live in the core manifest; the RFC 0028 primitives stay in src/prompts.
    expect(readFileSync(join(REPO, 'frontend/react/src/chrome/features.tsx'), 'utf8')).not.toContain("path: '/prompts'");
  });

  it('the default distribution generates nothing: the stock build keeps it', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('an include manifest without chat-extras drops it from both registries; one with it keeps it', () => {
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.generated).toBe(true);
    expect(without.excludedBackend).toContain(ID);
    expect(without.excludedFrontend).toContain(ID);
    expect(without.backendSource).not.toContain("from './prompts/");
    expect(without.frontendSource).not.toContain("from './prompts/");
    const withIt = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    expect(withIt.excludedBackend).not.toContain(ID);
    expect(withIt.excludedFrontend).not.toContain(ID);
    expect(withIt.backendSource).toContain("from './prompts/feature.js'");
  });
});

describe('core-shrink W2 — prompts: every lane follows the toggle', () => {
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

  let n = 0;
  /** A signed-in owner of a fresh workspace with one org and one org-visible entry. */
  async function workspace(): Promise<{ get: (path: string) => Promise<number>; tenant: string; userId: string; orgId: string }> {
    let cookie = '';
    const tenant = `org:w2p-${Date.now()}-${n++}`;
    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `owner-${n++}@w2p.test`, tenantId: tenant }),
    });
    const h = login.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const body = (await login.json()) as { user: { userId: string } };
    expect(login.status, JSON.stringify(body)).toBe(201);
    const userId = body.user.userId;
    const org = await createOrg({ tenantId: tenant, createdBy: userId, name: 'Team', ownerSubject: userId });
    await createEntry(tenant, org.orgId, userId, { name: 'greeting', template: { kind: 'user', text: 'Hello {{name}}' }, visibility: 'org' });
    const get = async (path: string) => (await fetch(`${BASE}${path}`, { headers: { cookie } })).status;
    return { get, tenant, userId, orgId: org.orgId };
  }
  const entries = (orgId: string) => `/host/openwop-app/prompts/orgs/${encodeURIComponent(orgId)}/entries`;
  async function offFor(tenantId: string): Promise<void> {
    const d = getToggleDefault(ID)!;
    await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
  }
  const importBundle = (name: string, orgId: string) => ({
    bundleVersion: '1', source: { origin: 'host:elsewhere' },
    items: [{ kind: 'prompt-template', ref: `pt:${name}`, payload: { name, orgId, template: { kind: 'user', text: 'Hi' }, visibility: 'org' } }],
  });

  it('ON (default): the route serves and the export carries the entry', async () => {
    const w = await workspace();
    expect(await w.get(entries(w.orgId))).toBe(200);
    const bundle = await buildExportBundle(w.tenant, ['prompt-template'], w.userId);
    expect(bundle.items.map((i) => i.payload.name)).toContain('greeting');
  });

  it('OFF for one workspace: the route is a 404, another workspace still serves', async () => {
    const w = await workspace();
    const other = await workspace();
    await offFor(w.tenant);
    expect(await w.get(entries(w.orgId))).toBe(404);
    expect(await other.get(entries(other.orgId)), 'another workspace still serves').toBe(200);
  });

  it('OFF: the ctx.features.prompts surface refuses with host_capability_disabled', async () => {
    const w = await workspace();
    const on = buildFeatureSurfaces({ tenantId: w.tenant, actingUserId: w.userId }).prompts!;
    expect(((await on.listLibrary!({ orgId: w.orgId })) as { entries: unknown[] }).entries.length).toBe(1);
    await offFor(w.tenant);
    const off = buildFeatureSurfaces({ tenantId: w.tenant, actingUserId: w.userId }).prompts!;
    await expect(off.listLibrary!({ orgId: w.orgId })).rejects.toMatchObject({ code: 'host_capability_disabled' });
  });

  it('OFF: the export carries no prompts and an import skips each one, saying why', async () => {
    const w = await workspace();
    await offFor(w.tenant);
    expect((await buildExportBundle(w.tenant, ['prompt-template'], w.userId)).items).toEqual([]);
    const r = await applyImport(w.tenant, w.userId, importBundle('incoming', w.orgId));
    expect(r.imported).toBe(0);
    expect(r.items).toEqual([expect.objectContaining({ status: 'skipped', message: expect.stringContaining('prompt library is off') })]);
  });

  it('portability lends its own dedup claim through the seam: an item already claimed is skipped, not imported twice', async () => {
    // The claim (`portability:import-claims`) is portability's row; the provider must use
    // it, not its own. Seed the claim an earlier import of this org-visible item left, with
    // no entry behind it, so only the claim can refuse the second import.
    const w = await workspace();
    const claims = new DurableCollection<{ key: string; tenantId: string; createdAt: string }>('portability:import-claims', (c) => c.key);
    await claims.put({ key: `${w.tenant}:prompt:${w.orgId}:claimed-once`, tenantId: w.tenant, createdAt: new Date().toISOString() });
    const r = await applyImport(w.tenant, w.userId, importBundle('claimed-once', w.orgId));
    expect(r.imported).toBe(0);
    expect(r.items).toEqual([expect.objectContaining({ status: 'skipped', message: expect.stringContaining('already imported') })]);
    const fresh = await applyImport(w.tenant, w.userId, importBundle('never-claimed', w.orgId));
    expect(fresh.imported, 'positive control: an unclaimed item imports').toBe(1);
  });

  it('the share resolver for `prompt` is keyed on the toggle (a link 404s while it is off)', () => {
    expect(shareResolverFor('prompt')?.toggleId).toBe(ID);
    expect(getToggleDefault(ID), 'the toggle the resolver names is registered').not.toBeNull();
  });

  it('a build without it: no provider on the seam ⇒ no prompts exported, each import skipped (never failed)', async () => {
    const w = await workspace();
    expect(portabilityKindProvider('prompt-template'), 'the feature registered its provider').toBeDefined();
    const restore = __unregisterPortabilityKindProviderForTests('prompt-template');
    try {
      expect((await buildExportBundle(w.tenant, ['prompt-template'], w.userId)).items).toEqual([]);
      const r = await applyImport(w.tenant, w.userId, importBundle('incoming-2', w.orgId));
      expect(r.items).toEqual([expect.objectContaining({ status: 'skipped', message: expect.stringContaining('no prompt library') })]);
    } finally {
      restore();
    }
    expect(portabilityKindProvider('prompt-template')).toBeDefined();
  });
});

describe('core-shrink W2 — prompts: a build without it', () => {
  it('the library route is a 404 when the feature is cut from the registry before boot', async () => {
    const i = BACKEND_FEATURES.findIndex((f) => f.id === ID);
    expect(i, 'prompts is in the registry before the cut').toBeGreaterThanOrEqual(0);
    const removed = BACKEND_FEATURES.splice(i, 1)[0]!;
    let server: http.Server | undefined;
    const secret = process.env.OPENWOP_SESSION_SECRET;
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    try {
      const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
      const base = await new Promise<string>((res) => { server = app.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`)); });
      const r = await fetch(`${base}/host/openwop-app/prompts/orgs/default/entries`, { headers: { authorization: 'Bearer dev-token' } });
      expect(r.status).toBe(404);
    } finally {
      BACKEND_FEATURES.splice(i, 0, removed);
      if (secret === undefined) delete process.env.OPENWOP_SESSION_SECRET; else process.env.OPENWOP_SESSION_SECRET = secret;
      await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
    }
  });
});
