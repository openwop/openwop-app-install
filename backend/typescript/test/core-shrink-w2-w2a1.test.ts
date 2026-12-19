/**
 * Core-shrink W2 (ADR 1241 P5 Wave 2, SYNTHESIS §5) — builder w2a1: `chat-export`
 * (its product half) and `conversation-search` leave core for the non-sellable
 * `chat-extras` grouping. The host half chat-export needed (the conversation-read
 * predicate and the transcript renderer) moved to `host/` first (S10, #6733).
 *
 * Pinned here:
 *  1. THE CATALOG MOVE and the ADR 0820 §8.2 un-retirement: both ids are in
 *     `chat-extras` (sellable:false), not in core, no longer in `RETIRED_TOGGLE_IDS`
 *     (a listed id has every stored override deleted at each boot), and each
 *     registers a default-ON tenant toggle. Neither is sellable, so no plan can lock it.
 *  2. BUILD SCOPE: no module outside each feature's own directory and the registry
 *     imports either package, so an include manifest without `chat-extras` drops
 *     both from the generated registry, and one that selects it keeps both.
 *  3. NO BEHAVIOUR CHANGE by default: the export and import routes, the search
 *     route and both chat tools serve as they did while the features were core.
 *  4. EVERY LANE REFUSES WHEN OFF (ADR 1106 D3.2, D3.5): with a toggle OFF for one
 *     workspace, its routes answer 404 naming the feature and its tool returns a
 *     typed `feature_disabled`; another workspace keeps serving (the positive
 *     control), and turning one feature off leaves the other alone.
 *
 * The frontend half (the Export/Import menu items and the rail's message search
 * hidden while OFF) is pinned by `frontend/react/src/chat/__tests__/chatFeatureGates.test.tsx`.
 *
 * Sabotage-witnessed: drop `requireFeatureEnabled` from the export, import or search
 * route → its 404 case reds; drop either tool's `resolveFeatureAccess` check → its
 * `feature_disabled` case reds; put either id back on `RETIRED_TOGGLE_IDS` → the
 * catalog case reds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { isSellableBundleFeature } from '../src/host/featureBundles.js';
import { CONVERSATIONS_EXPORT_DOCUMENT_TOOL_ID } from '../src/features/chat-export/agentTools.js';
import { CHAT_EXPORT_LABEL } from '../src/features/chat-export/routes.js';
import { CONVERSATIONS_SEARCH_TOOL_ID } from '../src/features/conversation-search/agentTools.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(__dirname, '..', '..', '..');
const GROUPING = 'chat-extras';
const IDS = ['chat-export', 'conversation-search'] as const;
const PKG_DIR: Record<(typeof IDS)[number], string> = { 'chat-export': 'chat-export', 'conversation-search': 'conversation-search' };

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

/** Every non-test source file under `dir`, recursively. */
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
  const dir = mkdtempSync(join(tmpdir(), 'w2a1-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('catalog — chat-export and conversation-search left core for chat-extras', () => {
  it.each(IDS)('%s is out of core and in exactly the non-sellable chat-extras grouping', (id) => {
    const f = file();
    expect(f.core).not.toContain(id);
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(id)).map(([b]) => b);
    expect(homes).toEqual([GROUPING]);
    expect(isSellableBundleFeature(id), 'a non-sellable grouping is invisible to billing').toBe(false);
  });

  it('the catalog checks clean', () => {
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it.each(IDS)('%s registers a default-ON tenant toggle (the stock distribution keeps it on)', (id) => {
    expect(getToggleDefault(id)).toMatchObject({ id, status: 'on', bucketUnit: 'tenant', category: 'Chat' });
  });

  it('neither id is a retired toggle id any more (ADR 0820 §8.2: a retired id has its overrides wiped at boot)', () => {
    const src = readFileSync(join(REPO, 'backend', 'typescript', 'src', 'features', 'index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\]/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length, 'non-vacuity').toBeGreaterThan(10);
    expect(ids).toContain('conversation-tools');
    for (const id of IDS) expect(ids).not.toContain(id);
  });
});

describe('build scope — a distribution without chat-extras ships neither package', () => {
  it.each(IDS)('no module outside %s itself and the registry imports its package', (id) => {
    const roots = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')];
    const own = join(REPO, 'backend/typescript/src/features', PKG_DIR[id]) + '/';
    const registry = join(REPO, 'backend/typescript/src/features/index.ts');
    const pattern = new RegExp(`(?:from\\s+|import\\s*\\(\\s*)['"][^'"]*/${PKG_DIR[id]}/`);
    const importers: string[] = [];
    let scanned = 0;
    for (const root of roots) {
      for (const p of sources(root)) {
        scanned += 1;
        if (p.startsWith(own) || p === registry) continue;
        if (pattern.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers, `a static import pins ${id} into every build`).toEqual([]);
    expect(readFileSync(registry, 'utf8')).toContain(`from './${PKG_DIR[id]}/feature.js'`);
  });

  it('the default distribution generates nothing: the stock build keeps both', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('an include manifest without chat-extras drops both from the generated registry', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend).toContain(id);
      expect(r.backendSource).not.toContain(`'./${PKG_DIR[id]}/feature.js'`);
    }
  });

  it('an include manifest that selects chat-extras keeps both', () => {
    const r = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend).not.toContain(id);
      expect(r.backendSource).toContain(`from './${PKG_DIR[id]}/feature.js'`);
    }
  });
});

let BASE: string; let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { delete process.env.OPENWOP_TEST_AUTH_ENABLED; await new Promise<void>((res) => server.close(() => res())); });

interface Res { status: number; body: Record<string, unknown>; text: string }
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* markdown */ }
    return { status: res.status, body: parsed, text };
  };
}
let n = 0;
async function owner(): Promise<{ c: ReturnType<typeof client>; userId: string; tenant: string }> {
  const c = client();
  const tenant = `org:w2a1-${Date.now()}-${n++}`;
  const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@w2a1.test`, tenantId: tenant });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: (r.body.user as { userId: string }).userId, tenant };
}
/** Turn `id` OFF for exactly `tenantId` (every other workspace keeps the default ON). */
async function offFor(id: string, tenantId: string): Promise<void> {
  const d = getToggleDefault(id)!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
}
const EXPORT = (title: string) => ({
  format: 'openwop',
  data: { version: 'openwop-v1', conversation: { title }, messages: [{ role: 'user', content: 'harbour launch plan' }, { role: 'assistant', content: 'Noted.' }] },
});
const tool = (o: { tenant: string; userId: string }, name: string, input: Record<string, unknown>) =>
  createAgentToolProvider({ tenantId: o.tenant, runId: `run-w2a1-${n++}`, actingUserId: o.userId }).executeTool({ name, input });
const namesFeature = (r: Res, id: string): boolean => r.text.includes(`"feature":"${id}"`);

describe('toggles ON (default) — behaviour as before', () => {
  it('import, export (md + json) and search serve', async () => {
    const o = await owner();
    const imp = await o.c('POST', '/host/openwop-app/chat-export/import', EXPORT('W2a1 default'));
    expect(imp.status, imp.text).toBe(201);
    const sessionId = imp.body.sessionId as string;
    const md = await o.c('GET', `/host/openwop-app/chat-export/${encodeURIComponent(sessionId)}`);
    expect(md.status, md.text).toBe(200);
    expect(md.text).toContain('harbour launch plan');
    const json = await o.c('GET', `/host/openwop-app/chat-export/${encodeURIComponent(sessionId)}?format=json`);
    expect(json.status).toBe(200);
    expect(json.body.version).toBe('openwop-v1');
    const s = await o.c('GET', '/host/openwop-app/chat/search?q=harbour');
    expect(s.status, s.text).toBe(200);
    expect(Array.isArray(s.body.hits)).toBe(true);
  });

  it('both chat tools get past their own feature gate', async () => {
    const o = await owner();
    const search = await tool(o, CONVERSATIONS_SEARCH_TOOL_ID, { query: 'harbour' });
    expect(search.isError, String(search.content)).toBeFalsy();
    expect(Array.isArray((JSON.parse(search.content as string) as { hits?: unknown }).hits)).toBe(true);
    // No conversation in scope: the tool answers past the chat-export gate (it may
    // still refuse for its own reasons, but never as chat-export disabled).
    const exp = await tool(o, CONVERSATIONS_EXPORT_DOCUMENT_TOOL_ID, {});
    expect(String(exp.content)).not.toContain(CHAT_EXPORT_LABEL);
  });
});

describe('chat-export OFF for one workspace — every lane refuses; others are untouched', () => {
  it('the export and import routes answer 404 naming the feature', async () => {
    const o = await owner();
    const other = await owner();
    const imp = await o.c('POST', '/host/openwop-app/chat-export/import', EXPORT('W2a1 off'));
    expect(imp.status, imp.text).toBe(201);
    const sessionId = imp.body.sessionId as string;
    await offFor('chat-export', o.tenant);

    const exp = await o.c('GET', `/host/openwop-app/chat-export/${encodeURIComponent(sessionId)}`);
    expect(exp.status, exp.text).toBe(404);
    expect(namesFeature(exp, 'chat-export'), exp.text).toBe(true);
    expect(exp.text).not.toContain('harbour launch plan');

    const imp2 = await o.c('POST', '/host/openwop-app/chat-export/import', EXPORT('W2a1 off again'));
    expect(imp2.status, imp2.text).toBe(404);
    expect(namesFeature(imp2, 'chat-export'), imp2.text).toBe(true);

    expect((await other.c('POST', '/host/openwop-app/chat-export/import', EXPORT('W2a1 other'))).status, 'another workspace still imports').toBe(201);
    // The other feature in the grouping is untouched.
    expect((await o.c('GET', '/host/openwop-app/chat/search?q=harbour')).status, 'search still serves').toBe(200);
  });

  it('the export-document tool returns a typed feature_disabled', async () => {
    const o = await owner();
    await offFor('chat-export', o.tenant);
    const r = await tool(o, CONVERSATIONS_EXPORT_DOCUMENT_TOOL_ID, {});
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content as string) as { error?: string; message?: string };
    expect(body.error).toBe('feature_disabled');
    expect(body.message).toContain(CHAT_EXPORT_LABEL);
  });
});

describe('conversation-search OFF for one workspace — every lane refuses; others are untouched', () => {
  it('the search route answers 404 naming the feature (GET and POST)', async () => {
    const o = await owner();
    const other = await owner();
    await offFor('conversation-search', o.tenant);
    const g = await o.c('GET', '/host/openwop-app/chat/search?q=harbour');
    expect(g.status, g.text).toBe(404);
    expect(namesFeature(g, 'conversation-search'), g.text).toBe(true);
    const p = await o.c('POST', '/host/openwop-app/chat/search', { q: 'harbour' });
    expect(p.status, p.text).toBe(404);
    expect((await other.c('GET', '/host/openwop-app/chat/search?q=harbour')).status, 'another workspace still searches').toBe(200);
    expect((await o.c('POST', '/host/openwop-app/chat-export/import', EXPORT('W2a1 search off'))).status, 'export/import still serve').toBe(201);
  });

  it('the search tool returns a typed feature_disabled, never an empty result', async () => {
    const o = await owner();
    const other = await owner();
    await offFor('conversation-search', o.tenant);
    const r = await tool(o, CONVERSATIONS_SEARCH_TOOL_ID, { query: 'harbour' });
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content as string) as { error?: string; hits?: unknown };
    expect(body.error).toBe('feature_disabled');
    expect(body.hits).toBeUndefined();
    expect((await tool(other, CONVERSATIONS_SEARCH_TOOL_ID, { query: 'harbour' })).isError, 'another workspace still searches').toBeFalsy();
  });
});
