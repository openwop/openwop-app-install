/**
 * Core-shrink Wave 2 (ADR 1241 P5, user decision U2): `profile-memory` and
 * `memory-auto-extract` leave core TOGETHER for the non-sellable `chat-extras`
 * grouping (ADR 1241 U7). Personal Memory's Memory tab holds the extraction consent
 * switch and the review of learned facts, which is why they move as a pair.
 *
 * What this pins:
 *  1. THE CATALOG MOVE and the ADR 0820 §8.2 un-retirement: both ids are in exactly
 *     `chat-extras`, not core, off `RETIRED_TOGGLE_IDS`, with default-ON tenant
 *     toggles; memory-auto-extract declares `buildRequires: ['profile-memory']` (build
 *     scope only since merge chain T16; it was a runtime `dependsOn`).
 *  2. BUILD SCOPE (U1): nothing outside the features' own directories and the two
 *     registries imports either package (the profile page reads the tabs through the
 *     `profileTabs` slot), so an include manifest without `chat-extras` drops both
 *     and one that selects it keeps both; the default distribution generates nothing.
 *  3. ROUTES (ADR 1106 D3.5): ON (default) they serve; with `profile-memory` OFF for
 *     one workspace the memory and knowledge routes are 404, with
 *     `memory-auto-extract` OFF the grant route is 404; another workspace serves.
 *  4. THE EXTRACTION LANE: with either toggle OFF for the person's workspace it skips
 *     (`feature-off`) before any model call, EVEN WITH a grant; with both ON and no
 *     grant it still fails closed (`no-consent`), so the toggle gate adds, never opens.
 *  5. A BUILD WITHOUT THEM: cut from the registry before boot, every route is a 404.
 *
 *  6. WITHDRAWAL AND DELETION ARE NEVER REFUSED (review of #6863): opting out of
 *     extraction succeeds whatever either toggle says, in any workspace; the grant read
 *     and opt-in follow the HOME workspace's toggles (where the grant and the lane are);
 *     deleting a note or a knowledge binding succeeds while Personal Memory is off,
 *     because host recall keeps using what exists.
 *
 * Core-shrink W2 (user decision 2026-12-17, "Personal Memory OFF means OFF"): while
 * `profile-memory` is off for a workspace (or absent from the build), a `per-user`
 * agent neither recalls the person's own memory nor writes to it
 * (`host/personalMemoryGate.ts`); the notes stay stored, and listing and deleting
 * them is never refused, so the person can always see and erase what is kept.
 *
 * Sabotage-witnessed: drop the recall gate (`withPersonalMemoryGate`) → the "OFF means
 * OFF" and build-without cases red; drop the twin borrowed-recall gate
 * (`features/twin/borrowedRecall.ts`) → the twin OFF case reds; gate the opt-out route on the toggle again → the "home OFF" case
 * reds (review-lane `local/witness`); drop `requireFeatureEnabled` from a profile-memory route → the
 * 404 case reds; drop the `extractionFeatureOn` check from the binding → both
 * feature-off cases red; drop the `profile-memory` half of `extractionFeatureOn` → the
 * "Personal Memory off" case reds; put either id back on `RETIRED_TOGGLE_IDS` → the
 * catalog case reds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generate, checkBundleCatalog, featureBuildDeps } from '../../../scripts/gen-distribution.mjs';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { __resetToggleDefaults, getToggleDefault, registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { upsertAgentProfile } from '../src/host/agentProfileService.js';
import { resolveAgentKnowledgeRetrieve, resolveDispatchMemory } from '../src/host/agentKnowledgeComposition.js';
import { createAgentMemoryPort, isSentinelMemoryScope } from '../src/host/agentMemoryAdapter.js';
import { addSubjectNote, listSubjectNotes, subjectMemoryScope } from '../src/host/subjectMemory.js';
import { resolveBorrowedRecall } from '../src/features/twin/borrowedRecall.js';
import { getUser } from '../src/features/users/usersService.js';
import { isSellableBundleFeature } from '../src/host/featureBundles.js';
import { setExtractionGrant } from '../src/features/memory-auto-extract/grantService.js';
import { extractConversationMemory } from '../src/features/memory-auto-extract/extractionBinding.js';
import type { ExtractorResult } from '../src/features/memory-auto-extract/memoryExtractor.js';
import { personalChat } from './helpers/personalChatRun.js';
import express from 'express';
import { registerMemoryExtractRoutes } from '../src/features/memory-auto-extract/routes.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const IDS = ['profile-memory', 'memory-auto-extract'] as const;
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
function resolvedImports(file: string, src: string): string[] {
  return [...src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => resolve(dirname(file), m[1]!));
}
function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2-memory-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W2 — profile-memory + memory-auto-extract: catalog and build scope', () => {
  it('both are out of core and in exactly the non-sellable chat-extras grouping', () => {
    const f = file();
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    for (const id of IDS) {
      expect(f.core, id).not.toContain(id);
      const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(id)).map(([b]) => b);
      expect(homes, id).toEqual([GROUPING]);
      expect(isSellableBundleFeature(id), id).toBe(false);
    }
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('both are off RETIRED_TOGGLE_IDS with default-ON tenant toggles; extraction depends on Personal Memory', () => {
    const src = readFileSync(join(REPO, 'backend/typescript/src/features/index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\];/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const retired = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(retired.length).toBeGreaterThan(10);
    for (const id of IDS) {
      expect(retired, id).not.toContain(id);
      expect(BACKEND_FEATURES.find((x) => x.id === id)?.toggleDefault, id).toMatchObject({ id, status: 'on', bucketUnit: 'tenant' });
    }
    const mae = BACKEND_FEATURES.find((x) => x.id === 'memory-auto-extract');
    // Build scope only (merge chain T16): Personal Memory ships with it, with no toggle lock.
    expect(mae?.buildRequires).toEqual(['profile-memory']);
    expect(mae?.dependsOn ?? [], 'not a runtime dependsOn').not.toContain('profile-memory');
    expect(featureBuildDeps(readFileSync(join(REPO, 'backend/typescript/src/features/memory-auto-extract/feature.ts'), 'utf8'))).toContain('profile-memory');
  });

  it('nothing but the registries and the features themselves imports either package (U1)', () => {
    const owned = [
      join(REPO, 'backend/typescript/src/features/profile-memory'),
      join(REPO, 'backend/typescript/src/features/memory-auto-extract'),
      join(REPO, 'frontend/react/src/features/profile-memory'),
    ];
    const registries = [join(REPO, 'backend/typescript/src/features/index.ts'), join(REPO, 'frontend/react/src/features/registry.ts')];
    const files = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')].flatMap((r) => sources(r));
    expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    const inside = (t: string) => owned.some((o) => t.startsWith(o + '/'));
    const importers = files
      .filter((p) => !inside(p) && !registries.includes(p))
      .filter((p) => resolvedImports(p, readFileSync(p, 'utf8')).some(inside))
      .map((p) => relative(REPO, p));
    expect(importers, 'a static import pins them into every build').toEqual([]);
    expect(readFileSync(registries[0]!, 'utf8')).toContain("from './memory-auto-extract/feature.js'");
    expect(readFileSync(registries[1]!, 'utf8')).toContain("from './profile-memory/routes.js'");
  });

  it('the default distribution generates nothing; an include manifest drops or keeps both with the grouping', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.generated).toBe(true);
    for (const id of IDS) expect(without.excludedBackend, id).toContain(id);
    expect(without.excludedFrontend).toContain('profile-memory');
    const withIt = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    for (const id of IDS) expect(withIt.excludedBackend, id).not.toContain(id);
    expect(withIt.excludedFrontend).not.toContain('profile-memory');
  });
});

const MEMORY = '/host/openwop-app/profiles/me/memory';
const KNOWLEDGE = '/host/openwop-app/profiles/me/knowledge';
const GRANT = '/host/openwop-app/profiles/me/memory-extraction';
const facts = (...f: string[]) => async (): Promise<ExtractorResult> => ({ status: 'ok', facts: f.map((fact) => ({ fact, category: 'other' as const })), rejected: 0 });
/** Core-shrink W2 ("off means off") — a `per-user` knowledge agent and one of the
 *  person's own notes, in a fresh workspace. `recall` is what the agent's knowledge
 *  composition retrieves for that person; `dispatch` is the scope a turn may write. */
let r = 0;
async function personalRecallCase(): Promise<{ tenant: string; userId: string; fact: string; recall: () => Promise<string>; dispatch: () => ReturnType<typeof resolveDispatchMemory> }> {
  const tenant = `org:w2m-recall-${Date.now()}-${r++}`;
  const userId = `u-w2m-recall-${r++}`;
  const agentId = `test.w2m-recall-${Date.now()}-${r++}`;
  getAgentRegistry().register({
    agentId, persona: agentId, modelClass: 'chat', systemPrompt: 'You help this person.',
    packName: 'test', packVersion: '0', toolAllowlist: [], memoryShape: { longTerm: true },
  });
  await upsertAgentProfile(tenant, agentId, { roleKey: 'copywriter', autonomy: { specLevel: 'recommend' }, memoryScope: 'per-user', capabilities: ['knowledge'] });
  const fact = `W2M-RECALL-${r++} I take my coffee black`;
  await addSubjectNote(tenant, { kind: 'user', id: userId }, fact);
  const memory = createAgentMemoryPort(tenant);
  return {
    tenant, userId, fact,
    recall: async () => {
      const retrieve = await resolveAgentKnowledgeRetrieve(tenant, agentId, memory, { userId });
      return retrieve ? JSON.stringify(await retrieve('coffee black')) : '';
    },
    dispatch: () => resolveDispatchMemory(tenant, agentId, { userId }),
  };
}

async function offFor(id: string, tenantId: string): Promise<void> {
  const d = getToggleDefault(id)!;
  await saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
}

describe('core-shrink W2 — profile-memory + memory-auto-extract: every lane follows the toggles', () => {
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
  async function person(): Promise<{ get: (path: string) => Promise<number>; call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>; tenant: string }> {
    let cookie = '';
    const tenant = `org:w2m-${Date.now()}-${n++}`;
    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `p-${n++}@w2m.test`, tenantId: tenant }),
    });
    const h = login.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    expect(login.status).toBe(201);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${BASE}${path}`, { method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    };
    return { tenant, call, get: async (path) => (await fetch(`${BASE}${path}`, { headers: { cookie } })).status };
  }

  it('ON (default): the memory, knowledge and grant routes serve', async () => {
    const p = await person();
    expect(await p.get(MEMORY)).toBe(200);
    expect(await p.get(KNOWLEDGE)).toBe(200);
    expect(await p.get(GRANT)).toBe(200);
  });

  it('profile-memory OFF for one workspace: adding memory and knowledge is 404, listing still serves; another workspace adds', async () => {
    const p = await person();
    const other = await person();
    await offFor('profile-memory', p.tenant);
    expect((await p.call('POST', MEMORY, { content: 'x' })).status, 'adding a note is gated').toBe(404);
    expect((await p.call('POST', `${KNOWLEDGE}/collections`, { name: 'x' })).status, 'adding knowledge is gated').toBe(404);
    // User decision 2026-12-17 ("off means off"): nothing is recalled or written while
    // off, but the person can always see what is stored, so they can erase it.
    expect(await p.get(MEMORY), 'listing notes is never refused').toBe(200);
    expect(await p.get(KNOWLEDGE), 'the knowledge view is never refused').toBe(200);
    expect((await other.call('POST', MEMORY, { content: 'y' })).status, 'another workspace still adds').toBe(201);
  });

  it('profile-memory OFF: deleting a note (forgetting a learned fact) and a knowledge binding are never refused', async () => {
    // Recall (host/subjectMemory.ts) keeps using a note while Personal Memory is off,
    // so its owner must always be able to delete it.
    const p = await person();
    expect((await p.call('POST', MEMORY, { content: 'I take my coffee black' })).status).toBe(201);
    await offFor('profile-memory', p.tenant);
    expect((await p.call('POST', MEMORY, { content: 'x' })).status, 'adding is gated').toBe(404);
    // The id is read AFTER switching off: the list is what lets the person find what to erase.
    const listed = await p.call('GET', MEMORY);
    expect(listed.status, 'listing is never refused').toBe(200);
    const noteId = (listed.body.notes as Array<{ id: string; content: string }>).find((x) => x.content === 'I take my coffee black')!.id;
    const del = await p.call('DELETE', `${MEMORY}/${encodeURIComponent(noteId)}`);
    expect([200, 204], JSON.stringify(del.body)).toContain(del.status);
    const unbind = await p.call('DELETE', `${KNOWLEDGE}/bindings/kbc-none`);
    expect(JSON.stringify(unbind.body), 'the knowledge DELETE is not refused by the toggle').not.toContain('is not enabled for this tenant');
  });

  it('Personal Memory ON (default): a per-user agent recalls the person\'s own note and may write their scope', async () => {
    const c = await personalRecallCase();
    expect(await c.recall(), 'the note is recalled').toContain(c.fact);
    expect(await c.dispatch()).toEqual({ scope: subjectMemoryScope({ kind: 'user', id: c.userId }), writable: true });
  });

  it('Personal Memory OFF means OFF: recall injects nothing and an agent write is refused; the notes stay stored', async () => {
    const c = await personalRecallCase();
    expect(await c.recall(), 'precondition: recalled while ON').toContain(c.fact);
    await offFor('profile-memory', c.tenant);
    expect(await c.recall(), 'nothing from the person\'s memory is recalled').not.toContain(c.fact);
    const off = await c.dispatch();
    expect(off.writable, 'no turn may write the person\'s scope').toBe(false);
    expect(isSentinelMemoryScope(off.scope), 'the fail-closed sentinel, never the person\'s scope').toBe(true);
    expect(off.scope).not.toBe(subjectMemoryScope({ kind: 'user', id: c.userId }));
    expect((await listSubjectNotes(c.tenant, { kind: 'user', id: c.userId })).map((x) => x.content), 'nothing is deleted').toContain(c.fact);
  });

  /** A person, a roster agent in their workspace linked as their twin, and an active
   *  `memory` grant: what twin borrowed recall reads (`features/twin/borrowedRecall.ts`). */
  async function twinCase(): Promise<{ recall: () => Promise<string>; home: string; fact: string; userId: string }> {
    let cookie = '';
    const tenant = `org:w2m-twin-${Date.now()}-${n++}`;
    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `twin-${n++}@w2m.test`, tenantId: tenant }),
    });
    expect(login.status).toBe(201);
    const userId = ((await login.json()) as { user: { userId: string } }).user.userId;
    const h = login.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
    };
    const fact = `W2M-TWIN-${n++} I always cc finance on vendor contracts`;
    expect((await call('POST', MEMORY, { content: fact })).status).toBe(201);
    const roster = await call('POST', '/host/openwop-app/roster', { persona: 'Aide', agentRef: { agentId: 'core.openwop.agents.brief-writer' } });
    expect(roster.status, JSON.stringify(roster.body)).toBe(201);
    const rosterId = roster.body.rosterId as string;
    expect((await call('PUT', `/host/openwop-app/agents/${encodeURIComponent(rosterId)}/twin`, { userId })).status).toBe(200);
    expect((await call('POST', '/host/openwop-app/profiles/me/twin-grants', { agentId: rosterId, scopes: ['memory'] })).status).toBe(201);
    const home = (await getUser(userId))!.tenantId;
    return {
      home, fact, userId,
      recall: async () => {
        const src = await resolveBorrowedRecall(tenant, rosterId, { callerUserId: userId });
        return src ? JSON.stringify(await src.retrieve('vendor contracts finance')) : '';
      },
    };
  }

  it('twin borrowed recall: with Personal Memory ON the linked owner\'s note is recalled', async () => {
    const d = getToggleDefault('twin-recall');
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    const c = await twinCase();
    expect(await c.recall()).toContain(c.fact);
  });

  it('twin borrowed recall: with Personal Memory OFF in the owner\'s home workspace the note is not recalled (link and grant active)', async () => {
    const d = getToggleDefault('twin-recall');
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    const c = await twinCase();
    expect(await c.recall(), 'precondition: recalled while ON').toContain(c.fact);
    await offFor('profile-memory', c.home);
    expect(await c.recall(), 'nothing from the owner\'s Personal Memory is recalled').not.toContain(c.fact);
    expect((await listSubjectNotes(c.home, { kind: 'user', id: c.userId })).map((x) => x.content), 'nothing is deleted').toContain(c.fact);
  });

  it('the lane skips with feature-off while memory-auto-extract is off, even with a grant, before any model call', async () => {
    const c = await personalChat(`w2m-own-${n++}`);
    await setExtractionGrant(c.home, c.userId, true, c.userId);
    await offFor('memory-auto-extract', c.home);
    const extract = vi.fn(facts('the user prefers dark mode'));
    expect(await extractConversationMemory(await c.run(), ['I prefer dark mode'], extract)).toEqual({ status: 'skipped', reason: 'feature-off' });
    expect(extract).not.toHaveBeenCalled();
  });

  it('the lane skips with feature-off while Personal Memory is off (its tab holds the switch), even with a grant', async () => {
    const c = await personalChat(`w2m-pm-${n++}`);
    await setExtractionGrant(c.home, c.userId, true, c.userId);
    await offFor('profile-memory', c.home);
    const extract = vi.fn(facts('the user prefers dark mode'));
    expect(await extractConversationMemory(await c.run(), ['I prefer dark mode'], extract)).toEqual({ status: 'skipped', reason: 'feature-off' });
    expect(extract).not.toHaveBeenCalled();
  });

  it('both ON and no grant: still fail-closed (the toggles add a gate, never open one)', async () => {
    const c = await personalChat(`w2m-nogrant-${n++}`);
    const extract = vi.fn(facts('x'));
    expect(await extractConversationMemory(await c.run(), ['chat'], extract)).toEqual({ status: 'skipped', reason: 'no-consent' });
    expect(extract).not.toHaveBeenCalled();
  });
});

let m = 0;
describe('core-shrink W2 — the grant routes follow the HOME workspace, and opting out is never refused', () => {
  // Mounted like memory-extraction-grant-key.test.ts: an OIDC caller whose HOME is
  // `user:<sub>-home` (the shape personalChat builds) and whose ACTIVE workspace is
  // `x-active`. The toggle defaults are registered by the boot in the describe above.
  let srv: http.Server | undefined; let grant = '';
  beforeAll(async () => {
    const app = express();
    app.use((req, _res, next) => {
      const sub = req.header('x-sub') ?? 'none';
      (req as { principal?: unknown }).principal = { principalId: `oidc:${sub}`, tenants: ['*'], token: 't' };
      (req as { personalTenant?: string }).personalTenant = `user:${sub}-home`;
      (req as { tenantId?: string }).tenantId = req.header('x-active') ?? `user:${sub}-home`;
      next();
    });
    registerMemoryExtractRoutes({ app } as never);
    app.use((err: { httpStatus?: number; code?: string }, _req: unknown, res: express.Response, _next: unknown) => { res.status(err.httpStatus ?? 500).json({ error: err.code ?? null }); });
    srv = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    grant = `http://127.0.0.1:${(srv.address() as AddressInfo).port}${GRANT}`;
  });
  afterAll(async () => { await new Promise<void>((r) => (srv ? srv.close(() => r()) : r())); });
  const as = (sub: string, active: string) => ({ 'x-sub': sub, 'x-active': active });

  it('shared workspace OFF, home ON: opting in and out both work there, and opting out stops extraction', async () => {
    const sub = `w2m-shared-${m++}`;
    const c = await personalChat(sub);
    const shared = `ws:w2m-team-${m++}`;
    await offFor('memory-auto-extract', shared);
    expect((await fetch(grant, { method: 'PUT', headers: as(sub, shared) })).status, 'the home toggle decides, not the shared one').toBe(200);
    const extract = vi.fn(facts('the user prefers dark mode'));
    expect((await extractConversationMemory(await c.run(), ['I prefer dark mode'], extract)).status, 'precondition: granted, so the lane reaches the model').not.toBe('skipped');
    const del = await fetch(grant, { method: 'DELETE', headers: as(sub, shared) });
    expect(del.status, 'withdrawal from the shared workspace succeeds').toBe(204);
    const after = vi.fn(facts('x'));
    expect(await extractConversationMemory(await c.run(), ['chat'], after)).toEqual({ status: 'skipped', reason: 'no-consent' });
    expect(after).not.toHaveBeenCalled();
  });

  it('home OFF: reading the grant and opting in are 404, and opting OUT still succeeds', async () => {
    const sub = `w2m-homeoff-${m++}`;
    const c = await personalChat(sub);
    await setExtractionGrant(c.home, c.userId, true, c.userId);
    await offFor('memory-auto-extract', c.home);
    expect((await fetch(grant, { headers: as(sub, c.home) })).status).toBe(404);
    expect((await fetch(grant, { method: 'PUT', headers: as(sub, c.home) })).status).toBe(404);
    expect((await fetch(grant, { method: 'DELETE', headers: as(sub, c.home) })).status, 'withdrawal is never refused').toBe(204);
  });
});

describe('core-shrink W2 — profile-memory + memory-auto-extract: a build without them', () => {
  it('every route is a 404 when both are cut from the registry before boot', async () => {
    const removed = IDS.map((id) => {
      const i = BACKEND_FEATURES.findIndex((f) => f.id === id);
      expect(i, `${id} is in the registry before the cut`).toBeGreaterThanOrEqual(0);
      return BACKEND_FEATURES.splice(i, 1)[0]!;
    });
    let server: http.Server | undefined;
    const secret = process.env.OPENWOP_SESSION_SECRET;
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    try {
      const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
      const base = await new Promise<string>((res) => { server = app.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`)); });
      for (const path of [MEMORY, KNOWLEDGE, GRANT]) {
        const res = await fetch(`${base}${path}`, { headers: { authorization: 'Bearer dev-token' } });
        expect(res.status, path).toBe(404);
      }
      // "Off means off" holds in a build without the feature too: no registered
      // `profile-memory` toggle reads as off, so a per-user agent recalls nothing.
      // (Toggle defaults are process state an earlier boot filled; rebuild them from the
      // cut registry, as a fresh process of this build would have them.)
      __resetToggleDefaults();
      for (const f of BACKEND_FEATURES) {
        if (f.toggleDefault) registerToggleDefault(f.toggleDefault);
        for (const t of f.extraToggleDefaults ?? []) registerToggleDefault(t);
      }
      expect(getToggleDefault('profile-memory'), 'precondition: the build has no profile-memory toggle').toBeNull();
      const c = await personalRecallCase();
      expect(await c.recall(), 'nothing is recalled').not.toContain(c.fact);
      expect((await c.dispatch()).writable, 'nothing may be written').toBe(false);
    } finally {
      BACKEND_FEATURES.push(...removed);
      if (secret === undefined) delete process.env.OPENWOP_SESSION_SECRET; else process.env.OPENWOP_SESSION_SECRET = secret;
      await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
    }
  });
});
