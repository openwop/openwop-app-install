/**
 * Core-shrink W2c (ADR 1241 P5 Wave 2, SYNTHESIS §5): two features leave core.
 *
 *  - `team-intent-ledger` → `leadership` ("Planning & Strategy", sellable). It gains a
 *    default-ON toggle (it had none since 2026-10-07; the id was never retired).
 *  - `entities` (the PRODUCT half: routes, UI, chat tools, node pack) → `content`
 *    (sellable; user decision U4). Its default-OFF toggle is unchanged. The kernel it
 *    reads and writes (the entities and taxonomy services, the kernel adapter, the
 *    attribution eraser, the system index sweep) moved to `host/contentKernel/`, which
 *    the host boots, because cms pages, crm rows, products, tickets and tutorials are
 *    kernel rows too.
 *
 * What this pins:
 *  - the catalog: each id is out of `core` and in exactly its bundle;
 *  - build scope (U1 / G2): nothing in core (host, chat, the shell, a core feature)
 *    imports either product package; the only importers left are the registries, the
 *    package itself and named NON-core frontend features (campaign-ops reads the
 *    ledger through `host/projectDecisionLedger.ts`, which the ledger registers); an include manifest that leaves the
 *    bundles out drops both from both generated registries; the default distribution
 *    generates nothing;
 *  - the ledger toggle: default ON serves the routes and chat tool as before; OFF for
 *    one workspace gives 404 on every route and a typed `feature_disabled` from the
 *    tool, while another workspace keeps serving;
 *  - the entities toggle still gates its routes (default OFF ⇒ 404; ON ⇒ 200);
 *  - an EXCLUDED build (both removed from the backend registry before boot, as the
 *    generated registry does): their routes answer 404 and the toggles are unknown,
 *    while the kernel keeps working: a system type mints and a row writes, a
 *    project-scoped type still validates its project (the projects seam), and a DSAR
 *    erasure still anonymizes a kernel row's author (the eraser is the host's now).
 *
 * Sabotage witnesses (each reds named cases): drop `requireFeatureEnabled` from the
 * ledger's `requireProjectAccess` (the toggle-off 404 case); drop the tool's
 * `resolveFeatureAccess` check (the `feature_disabled` case); move the eraser
 * registration back into the entities feature (the excluded-build erasure case);
 * move an id back into core (the catalog case).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { __resetToggleDefaults, getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveToggle, saveConfig } from '../src/host/featureToggles/service.js';
import { TEAM_LEDGER_GET_TOOL_ID } from '../src/features/team-intent-ledger/agentTools.js';
import { createEntityType, getSystemEntity, mintSystemType, putSystemEntity } from '../src/host/contentKernel/entitiesService.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { ERASED } from '../src/host/subjectErasureRedaction.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const MOVES = { 'team-intent-ledger': 'leadership', entities: 'content' } as const;
type Id = keyof typeof MOVES;
const IDS = Object.keys(MOVES) as Id[];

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

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2c-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const varOf = (id: string): string => `${id.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())}Feature`;

/** The only modules outside each package (and the registries) that may still import it:
 *  NON-core features, each recorded in the import-closure allowlist. */
const NON_CORE_IMPORTERS: Record<Id, string[]> = {
  'team-intent-ledger': [
    'frontend/react/src/features/campaign-orchestration/CampaignLedgerSection.tsx',
    'frontend/react/src/features/strategy/StrategyLedgerRollup.tsx',
  ],
  entities: ['frontend/react/src/features/bi/MetricsPage.tsx'],
};

describe('core-shrink W2c — catalog and build scope', () => {
  it('each is out of core and in exactly its (sellable) bundle', () => {
    const f = file();
    for (const id of IDS) {
      expect(f.core, id).not.toContain(id);
      const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(id)).map(([b]) => b);
      expect(homes, id).toEqual([MOVES[id]]);
      expect(f.bundles[MOVES[id]]?.sellable, `${MOVES[id]} is sellable`).toBeUndefined();
    }
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('nothing in core imports either product package (U1 / G2)', () => {
    const roots = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')];
    const registries = [
      join(REPO, 'backend/typescript/src/features/index.ts'),
      join(REPO, 'frontend/react/src/features/registry.ts'),
    ];
    const files = roots.flatMap((r) => sources(r));
    expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    const core = new Set(file().core);
    for (const id of IDS) {
      const own = [join(REPO, 'backend/typescript/src/features', id) + '/', join(REPO, 'frontend/react/src/features', id) + '/'];
      // `features/<id>/` from anywhere, or `../<id>/` from inside another feature package.
      const edge = new RegExp(`(?:from\\s+|import\\s*\\(\\s*)['"](?:[^'"]*/features/${id}/|\\.\\./${id}/|\\.\\./\\.\\./${id}/)`);
      const importers = files
        .filter((p) => !own.some((o) => p.startsWith(o)) && !registries.includes(p))
        .filter((p) => edge.test(readFileSync(p, 'utf8')))
        .map((p) => relative(REPO, p))
        .sort();
      expect(importers, `${id}: an import outside these pins it into builds that leave it out`).toEqual([...NON_CORE_IMPORTERS[id]].sort());
      for (const p of importers) {
        const owner = /\/features\/([^/]+)\//.exec(p)?.[1];
        expect(owner && !core.has(owner), `${p} is a non-core feature`).toBe(true);
      }
      for (const reg of registries) expect(readFileSync(reg, 'utf8'), `${id} in ${relative(REPO, reg)}`).toContain(`./${id}/`);
    }
  });

  it('the kernel the host keeps imports no feature package (ADR 1176)', () => {
    const dir = join(REPO, 'backend/typescript/src/host/contentKernel');
    const kernel = sources(dir);
    expect(kernel.map((p) => relative(dir, p)).sort()).toEqual(expect.arrayContaining(['entitiesService.ts', 'erasure.ts', 'kernelAdapter.ts', 'namespace.ts', 'taxonomyService.ts']));
    for (const p of kernel) expect(readFileSync(p, 'utf8'), relative(REPO, p)).not.toMatch(/from\s+['"][^'"]*\/features\//);
  });

  it('the default distribution generates nothing: the stock build keeps both', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('an include manifest without their bundles drops both from both registries; selecting them keeps both', () => {
    // consent: crm requires it in the build since W2d1 (#6861), chained before this.
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.generated).toBe(true);
    for (const id of IDS) {
      expect(without.excludedBackend, id).toContain(id);
      expect(without.excludedFrontend, id).toContain(id);
      expect(without.backendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
      expect(without.frontendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
    }
    const withThem = generateInclude({ bundles: ['crm', 'content', 'leadership'], features: ['consent'] });
    for (const id of IDS) {
      expect(withThem.excludedBackend, id).not.toContain(id);
      expect(withThem.excludedFrontend, id).not.toContain(id);
    }
  });

  it('neither id is a retired toggle id (its stored overrides would be wiped at boot)', () => {
    const src = readFileSync(join(REPO, 'backend/typescript/src/features/index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\];/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    for (const id of IDS) expect(ids, `${id} must not be retired (its overrides would be wiped at boot)`).not.toContain(id);
  });
});

describe('core-shrink W2c — through a real boot', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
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
  /** A signed-in owner of a fresh workspace, with an org and a project. */
  async function owner(): Promise<{ c: ReturnType<typeof client>; userId: string; tenant: string; projectId: string }> {
    const c = client();
    const tenant = `org:w2c-${Date.now()}-${n++}`;
    const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w2c.test`, tenantId: tenant });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const org = await c('POST', '/host/openwop-app/orgs', { name: `Org ${n++}` });
    expect(org.status, JSON.stringify(org.body)).toBeLessThan(300);
    const p = await c('POST', '/host/openwop-app/projects', { orgId: org.body.orgId, name: `Project ${n++}` });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    return { c, userId: (r.body.user as { userId: string }).userId, tenant, projectId: p.body.id as string };
  }
  async function setTenant(id: Id, tenantId: string, status: 'on' | 'off'): Promise<void> {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`${id} registered no toggle default`);
    await saveConfig({ ...d, tenantOverrides: { ...(d.tenantOverrides ?? {}), [tenantId]: { status } } }, 'test');
  }
  const ledgerTool = (o: { tenant: string; userId: string; projectId: string }) =>
    createAgentToolProvider({ tenantId: o.tenant, runId: `run-w2c-${n++}`, actingUserId: o.userId })
      .executeTool({ name: TEAM_LEDGER_GET_TOOL_ID, input: { projectId: o.projectId } });
  const toolError = (r: { content: unknown }): string | undefined => (JSON.parse(r.content as string) as { error?: string }).error;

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

  it('the ledger registers a default-ON tenant toggle; the entities toggle is unchanged (default OFF)', () => {
    expect(getToggleDefault('team-intent-ledger')).toMatchObject({ id: 'team-intent-ledger', status: 'on', bucketUnit: 'tenant', category: 'Leadership' });
    expect(getToggleDefault('entities')).toMatchObject({ id: 'entities', status: 'off' });
  });

  it('ledger ON (default): the routes and the chat tool serve as before', async () => {
    const o = await owner();
    const r = await o.c('GET', `/host/openwop-app/team-ledger/projects/${o.projectId}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.ledger).toBeNull();
    expect((await o.c('POST', `/host/openwop-app/team-ledger/projects/${o.projectId}`, {})).status).toBeLessThan(300);
    expect((await o.c('GET', `/host/openwop-app/team-ledger/summaries?projectIds=${o.projectId}`)).status).toBe(200);
    const t = await ledgerTool(o);
    expect(t.isError, String(t.content)).toBeFalsy();
  });

  it('ledger OFF for one workspace: every route 404s and the tool says feature_disabled; another workspace serves', async () => {
    const o = await owner();
    const other = await owner();
    await setTenant('team-intent-ledger', o.tenant, 'off');
    for (const [method, path] of [
      ['GET', `/host/openwop-app/team-ledger/projects/${o.projectId}`],
      ['POST', `/host/openwop-app/team-ledger/projects/${o.projectId}`],
      ['GET', `/host/openwop-app/team-ledger/projects/${o.projectId}/deltas`],
      ['GET', `/host/openwop-app/team-ledger/projects/${o.projectId}/suggestions`],
      ['GET', `/host/openwop-app/team-ledger/summaries?projectIds=${o.projectId}`],
    ] as const) {
      const r = await o.c(method, path, method === 'POST' ? {} : undefined);
      expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBe(404);
    }
    const t = await ledgerTool(o);
    expect(t.isError).toBe(true);
    expect(toolError(t)).toBe('feature_disabled');
    expect((await other.c('GET', `/host/openwop-app/team-ledger/projects/${other.projectId}`)).status, 'another workspace still serves').toBe(200);
    // The other workspace has no ledger yet, so its tool answers `no_ledger` — never feature_disabled.
    expect(toolError(await ledgerTool(other)), 'another workspace\'s tool is not refused').toBe('no_ledger');
  });

  it('entities: still its own default-OFF toggle (404), and ON for a workspace serves', async () => {
    const o = await owner();
    expect((await o.c('GET', '/host/openwop-app/entities/types')).status).toBe(404);
    await setTenant('entities', o.tenant, 'on');
    const r = await o.c('GET', '/host/openwop-app/entities/types');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('an excluded build: both products 404 and their toggles are unknown; the kernel keeps working', async () => {
    await stop();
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
      const o = await owner(); // positive control: a core feature (projects) still serves
      expect((await o.c('GET', `/host/openwop-app/team-ledger/projects/${o.projectId}`)).status).toBe(404);
      expect((await o.c('GET', '/host/openwop-app/entities/types')).status).toBe(404);
      expect((await ledgerTool(o)).isError, 'no ledger tool in the build').toBe(true);

      // The kernel: a system type and a row, as cms/crm/commerce write them.
      const author = `user:w2c-author-${n++}`;
      await mintSystemType({ tenantId: o.tenant, name: 'w2c.note', displayName: 'Note', fields: [{ key: 'title', label: 'Title', type: 'string', required: true }], actor: author });
      await putSystemEntity({ tenantId: o.tenant, typeName: 'w2c.note', entityId: 'n1', values: { title: 'Kept' }, actor: author });
      expect((await getSystemEntity(o.tenant, 'w2c.note', 'n1'))?.createdBy).toBe(author);
      // The projects seam: a project-scoped type validates its project with no entities product.
      await expect(createEntityType({ tenantId: o.tenant, projectId: 'no-such-project', name: 'scoped', displayName: 'Scoped', fields: [{ key: 'a', label: 'A', type: 'string' }], createdBy: author })).rejects.toMatchObject({ httpStatus: 404 });
      await createEntityType({ tenantId: o.tenant, projectId: o.projectId, name: 'scoped', displayName: 'Scoped', fields: [{ key: 'a', label: 'A', type: 'string' }], createdBy: author });
      // The host's eraser: a DSAR still reaches kernel rows.
      await eraseSubject(o.tenant, author);
      expect((await getSystemEntity(o.tenant, 'w2c.note', 'n1'))?.createdBy, 'the kernel row\'s author is erased').toBe(ERASED);
    } finally {
      await stop();
      BACKEND_FEATURES.push(...removed);
      __resetToggleDefaults();
      await boot();
    }
  }, 90_000);
});
