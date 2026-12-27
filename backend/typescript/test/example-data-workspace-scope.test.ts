/**
 * ADR 0292 (`0292-resilient-example-data-seeding`) §Correction 2026-11-07 + ADR 0321
 * (`0321-demo-provision-idempotency-and-seed-lock`): a seed write is bound to the
 * workspace the caller INTENDED. `expectedTenantId` is an assertion only; the
 * session's real tenant (OIDC bearer + `__session` cookie, never the body) stays the
 * authority. Guard: `requireExpectedSeedTenant` in `src/routes/agentOps.ts`, called by
 * `run`, `clear`, `provision-demo` and the legacy `seed` BEFORE the seed-lock CAS, the
 * NDJSON header flush and any seeder. A missing/empty/non-string assertion is a 400
 * `example_data_workspace_required`; a mismatch is a 409 `example_data_workspace_mismatch`
 * answered as JSON. The read-only dry-run preview needs no assertion and writes nothing;
 * `provision-demo` keeps its superadmin 403 first.
 *
 * Real HTTP through `createApp` (the claim is the route wiring + middleware tenant
 * resolution), a local RS256 JWKS issuer, `memory://` storage.
 *
 * Sabotage-witnessed (w94 probes): mismatch check `if (false)` reds cases 1–2; dropping the
 * empty-string half reds the `''` row; moving the check inside `withSeedLock` (run) or after
 * `provisionDemoFeatures` reds the CAS spy rows; dropping the call from `seed` / `clear`
 * reds their rows; gating the dry-run on the assertion, seeding on a "dry run", or removing
 * `requireSuperadmin` reds case 5; `wantsStream → false` reds case 4.
 */
import http from 'node:http';
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { resetCachedMasterKey } from '../src/byok/encryption.js';
import { createApp } from '../src/index.js';
import { _resetOidcVerifier } from '../src/middleware/auth.js';
import { getOwned } from '../src/host/workflowOwnership.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { deleteConfig, getStoredConfig, saveConfig } from '../src/host/featureToggles/service.js';
import type { ToggleConfig } from '../src/host/featureToggles/types.js';

let base = '';
let issuer = '';
let privateKey: KeyObject;
let server: http.Server | undefined;
let storage: Storage;
let issuerServer: http.Server | undefined;
const ownedEnv = ['OPENWOP_OIDC_ISSUER', 'OPENWOP_OIDC_AUDIENCE', 'OPENWOP_OIDC_JWKS_URL', 'OPENWOP_SESSION_SECRET', 'OPENWOP_DEMO_SEED_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_SUPERADMIN_TENANTS', 'OPENWOP_BYOK_ENCRYPTION_KEY'] as const;
const priorEnv = new Map(ownedEnv.map((key) => [key, process.env[key]] as const));
async function closeOwned(server: http.Server | undefined): Promise<void> {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
let usersToggle: { saved: boolean; prior: ToggleConfig | null } = { saved: false, prior: null };
async function restoreUsersToggle(): Promise<void> {
  if (!usersToggle.saved) return;
  const { prior } = usersToggle;
  usersToggle = { saved: false, prior: null };
  if (prior) await saveConfig(prior, 'seed-scope-test-restore');
  else await deleteConfig('users', 'seed-scope-test-restore');
}
async function cleanup(): Promise<void> {
  try {
    try { await restoreUsersToggle(); } finally {
      try { await closeOwned(server); } finally { await closeOwned(issuerServer); }
    }
  } finally {
    for (const key of ownedEnv) {
      const previous = priorEnv.get(key);
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
    _resetOidcVerifier();
    resetCachedMasterKey();
  }
}
const H = '/host/openwop-app';
const tour = 'walkthrough.campaign-studio.first-brief';
const chat = 'walkthrough.chat.first-message';
function token(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${encode({ alg: 'RS256', kid: 'scope-key', typ: 'JWT' })}.${encode({ iss: issuer, aud: 'seed-scope-test', sub, iat: now, exp: now + 300 })}`;
  return `${input}.${createSign('sha256').update(input).sign(privateKey).toString('base64url')}`;
}
interface ReplyBody { active?: string; personal?: string; selectionToken?: string; workspaceId?: string; dryRun?: boolean; summary?: { created?: number; errors?: number }; details?: { reason?: string }; error?: string }
interface Reply { status: number; body: ReplyBody; contentType: string }
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Narrow a parsed body to the fields these cases read; anything mistyped is dropped, never cast. */
function readBody(value: unknown): ReplyBody {
  if (!isRecord(value)) throw new Error(`Response body is not an object: ${JSON.stringify(value)}`);
  const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
  const num = (v: unknown): number | undefined => typeof v === 'number' ? v : undefined;
  const body: ReplyBody = {};
  const active = str(value.active); if (active !== undefined) body.active = active;
  const personal = str(value.personal); if (personal !== undefined) body.personal = personal;
  const selectionToken = str(value.selectionToken); if (selectionToken !== undefined) body.selectionToken = selectionToken;
  const workspaceId = str(value.workspaceId); if (workspaceId !== undefined) body.workspaceId = workspaceId;
  const error = str(value.error); if (error !== undefined) body.error = error;
  if (typeof value.dryRun === 'boolean') body.dryRun = value.dryRun;
  if (isRecord(value.summary)) body.summary = { created: num(value.summary.created), errors: num(value.summary.errors) };
  if (isRecord(value.details)) body.details = { reason: str(value.details.reason) };
  return body;
}
function caller(bearer: string, useCookie = true) {
  let cookie = '';
  return async (path: string, body?: Record<string, unknown>, accept?: string, extra: Record<string, string> = {}): Promise<Reply> => {
    const response = await fetch(`${base}${H}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', ...(accept ? { accept } : {}), ...(useCookie && cookie ? { cookie } : {}), ...extra },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    for (const header of response.headers.getSetCookie()) {
      const match = /(__session=[^;]+)/.exec(header);
      if (match) cookie = match[1];
    }
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    const bodyText = contentType.includes('application/x-ndjson') ? text.trim().split('\n')[0] : text;
    const parsed: unknown = JSON.parse(bodyText);
    return { status: response.status, body: readBody(parsed), contentType };
  };
}
beforeAll(async () => {
  try {
    process.env.OPENWOP_BYOK_ENCRYPTION_KEY = '42'.repeat(32); // Synthetic test-only key; never read disk material.
    resetCachedMasterKey();
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = keys.privateKey;
    const app = express();
    app.get('/.well-known/jwks.json', (_req, res) => res.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'scope-key', alg: 'RS256', use: 'sig' }] }));
    issuerServer = await new Promise<http.Server>((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    const address = issuerServer.address();
    if (!address || typeof address === 'string') throw new Error('Issuer did not bind');
    issuer = `http://127.0.0.1:${address.port}`;
    process.env.OPENWOP_OIDC_ISSUER = issuer;
    process.env.OPENWOP_OIDC_AUDIENCE = 'seed-scope-test';
    process.env.OPENWOP_OIDC_JWKS_URL = `${issuer}/.well-known/jwks.json`;
    process.env.OPENWOP_SESSION_SECRET = 'seed-scope-test-session-secret-at-least-32-characters';
    process.env.OPENWOP_DEMO_SEED_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    _resetOidcVerifier();
    const host = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'seed-scope', serviceVersion: '0', enableConsoleTracer: false });
    storage = host.locals.storage as Storage;
    server = await new Promise<http.Server>((resolve) => { const listening = host.listen(0, '127.0.0.1', () => resolve(listening)); });
    const hostAddress = server.address();
    if (!hostAddress || typeof hostAddress === 'string') throw new Error('Host did not bind');
    base = `http://127.0.0.1:${hostAddress.port}`;
    const users = getToggleDefault('users');
    if (users) {
      usersToggle = { saved: true, prior: await getStoredConfig('users') };
      await saveConfig({ ...users, status: 'on' }, 'seed-scope-test');
    }
  } catch (error) {
    try { await cleanup(); } catch { /* Preserve the setup failure; teardown still restores env/cache. */ }
    throw error;
  }
});
afterAll(cleanup);

afterEach(() => vi.restoreAllMocks());

describe('seed workspace assertion before effects', () => {
  it('rejects a Personal-resolving bearer on a QA-intended write, then seeds only QA with its real cookie', async () => {
    const bearer = token('seed-owner');
    const owner = caller(bearer);
    const home = (await owner('/me/workspaces')).body.active;
    if (!home) throw new Error('Personal host workspace is missing');
    // ADR 1360 — a bearer with NO cookie now lands in the workspace its person
    // switched to, so the Personal-resolving caller here is one whose own cookie
    // was minted before the switch and still names the personal workspace (an
    // explicit personal cookie outranks the preference, R10).
    const direct = caller(bearer);
    expect((await direct('/me/workspaces')).body.active).toBe(home);
    const ws = (await owner('/workspaces', { name: 'Controlled seed workspace' })).body.workspaceId;
    if (!ws) throw new Error('Shared workspace was not created');
    expect((await owner(`/workspaces/${encodeURIComponent(ws)}/switch`, {})).status).toBe(200);
    expect((await owner('/me/workspaces')).body.active).toBe(ws);
    const refusal = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson');
    expect(refusal.status).toBe(409);
    expect(refusal.body.details?.reason).toBe('example_data_workspace_mismatch');
    expect(refusal.contentType).toContain('application/json');
    expect(await getOwned(home, tour)).toBeNull();
    expect(await getOwned(ws, tour)).toBeNull();
    const seeded = await owner('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws });
    expect(seeded.status).toBe(200);
    expect(seeded.body.summary?.created).toBe(1); // one step (demo-walkthroughs) created; its two rows are checked below
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    expect(await getOwned(ws, chat)).toMatchObject({ workflowId: chat });
    expect(await getOwned(home, tour)).toBeNull();
    const repeat = await owner('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws });
    expect(repeat.status).toBe(200);
    expect(repeat.body.summary?.created).toBe(0);
    expect(repeat.body.summary?.errors).toBe(0); // 0 created because present, not because every item failed
  });

  it.each(['run', 'clear', 'provision-demo', 'seed'])('refuses a mismatched scope before %s emits NDJSON or writes', async (path) => {
    const admin = caller('dev-token', false);
    const writes = vi.spyOn(storage, 'kvSet');
    const compareWrites = vi.spyOn(storage, 'kvCompareAndSwap');
    const refused = await admin(`/example-data/${path}`, { expectedTenantId: 'ws:foreign', steps: ['demo-walkthroughs'] }, 'application/x-ndjson');
    expect(refused.status).toBe(409);
    expect(refused.body.details?.reason).toBe('example_data_workspace_mismatch');
    expect(refused.contentType).toContain('application/json');
    expect(await getOwned('default', tour)).toBeNull();
    expect(await getOwned('ws:foreign', tour)).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    expect(compareWrites).not.toHaveBeenCalled();
    writes.mockRestore();
    compareWrites.mockRestore();
  });

  it.each([undefined, '', 42])('requires an explicit nonempty opaque workspace assertion: %s', async (expectedTenantId) => {
    const refused = await caller('dev-token', false)('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_request');
    expect(refused.body.details?.reason).toBe('example_data_workspace_required');
    expect(await getOwned('default', tour)).toBeNull();
  });

  it('retains a correctly asserted Personal direct NDJSON seed', async () => {
    const personal = caller(token('personal-stream-owner'), false);
    const active = (await personal('/me/workspaces')).body.active;
    if (!active) throw new Error('Personal workspace was not resolved');
    const seeded = await personal('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: active }, 'application/x-ndjson');
    expect(seeded.status).toBe(200);
    expect(seeded.contentType).toContain('application/x-ndjson');
    expect(await getOwned(active, tour)).toMatchObject({ tenantId: active, workflowId: tour });
  });

  it('permits assertion-free read-only preview and retains the superadmin provisioning denial', async () => {
    const owner = caller(token('preview-owner'));
    const personal = (await owner('/me/workspaces')).body.active;
    if (!personal) throw new Error('Personal workspace was not resolved');
    const preview = await owner('/example-data/run', { steps: ['demo-walkthroughs'], dryRun: true });
    expect(preview.status).toBe(200);
    expect(preview.body.dryRun).toBe(true);
    expect(await getOwned(personal, tour)).toBeNull();
    expect(await getOwned(personal, chat)).toBeNull();
    const refusal = await owner('/example-data/provision-demo', { expectedTenantId: 'ws:foreign' });
    expect(refusal.status).toBe(403);
    expect(refusal.body.error).toBe('forbidden');
  });
});

/**
 * ADR 1158 — a request sent straight to the backend host (no `/api` cookie) carries the
 * active workspace on the selection token the same-origin workspace list hands out. The
 * bearer lane takes it in place of the cookie's selection and runs the same membership
 * check; the guard above is unchanged.
 *
 * Sabotage-witnessed: dropping the token read in `auth.ts` reds the first case (409);
 * skipping `isWorkspaceMember` for a token's selection reds the non-member case (200);
 * writing the token's selection into the cookie reds the "cookie unchanged" assertion.
 * Not binding the token to the personal tenant reds only the direct reader assertions:
 * over the route a borrowed token is ALSO refused by the membership check (a recorded
 * double guard — with the binding gone, the route assertions alone stay green).
 */
describe('ADR 1158 — the direct stream carries the active workspace', () => {
  const SEL = 'x-openwop-workspace-selection';
  async function sharedWorkspace(sub: string, opts: { switchBack?: boolean } = {}) {
    const bearer = token(sub);
    const owner = caller(bearer);
    const listed = await owner('/me/workspaces');
    const home = listed.body.active;
    if (!home) throw new Error('Personal host workspace is missing');
    expect(listed.body.selectionToken, 'no token while the personal workspace is active').toBeUndefined();
    const ws = (await owner('/workspaces', { name: `Direct stream ${sub}` })).body.workspaceId;
    if (!ws) throw new Error('Shared workspace was not created');
    expect((await owner(`/workspaces/${encodeURIComponent(ws)}/switch`, {})).status).toBe(200);
    const now = await owner('/me/workspaces');
    expect(now.body.active).toBe(ws);
    if (!now.body.selectionToken) throw new Error('No selection token for the active shared workspace');
    // ADR 1360 — a bearer with no cookie and no token now lands in the workspace
    // the person last switched to. These cases pin the TOKEN lane, whose premise
    // is a direct host that resolves personal without the token, so the person
    // switches back first. The token, minted while `ws` was active, stays valid.
    if (opts.switchBack !== false) expect((await owner(`/workspaces/${encodeURIComponent(home)}/switch`, {})).status).toBe(200);
    return { bearer, owner, home, ws, selectionToken: now.body.selectionToken };
  }

  it('a member\'s direct run and clear land in the active workspace; a wrong assertion is still 409; the cookie is not changed', async () => {
    const { bearer, home, ws, selectionToken } = await sharedWorkspace('direct-owner');
    const direct = caller(bearer); // its OWN cookie jar: the direct host's cookie, never switched
    const withSel = { [SEL]: selectionToken };
    const ran = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(ran.status).toBe(200);
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    expect(await getOwned(home, tour)).toBeNull();
    // The guard is unchanged: the token selects the workspace, the assertion must still match it.
    const wrong = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: home }, 'application/x-ndjson', withSel);
    expect(wrong.status).toBe(409);
    expect(wrong.body.details?.reason).toBe('example_data_workspace_mismatch');
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    const cleared = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(cleared.status).toBe(200);
    expect(await getOwned(ws, tour)).toBeNull();
    // The token is per request: the direct host's cookie still names the personal workspace.
    expect((await direct('/me/workspaces')).body.active).toBe(home);
  });

  /** A direct-host caller that authenticates by THIS host's cookie alone (no bearer):
   *  a deployment whose direct origin signs in by cookie. The cookie is first minted
   *  by one bearer request on the direct host, so it names the PERSONAL workspace. */
  async function cookieOnlyDirect(bearer: string) {
    let cookie = '';
    const mint = await fetch(`${base}${H}/me/workspaces`, { headers: { authorization: `Bearer ${bearer}` } });
    for (const header of mint.headers.getSetCookie()) { const m = /(__session=[^;]+)/.exec(header); if (m) cookie = m[1]; }
    if (!cookie) throw new Error('The direct host minted no session cookie');
    return async (path: string, body?: Record<string, unknown>, accept?: string, extra: Record<string, string> = {}): Promise<Reply> => {
      const response = await fetch(`${base}${H}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { cookie, 'content-type': 'application/json', ...(accept ? { accept } : {}), ...extra },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      const contentType = response.headers.get('content-type') ?? '';
      const parsed: unknown = JSON.parse(contentType.includes('application/x-ndjson') ? text.trim().split('\n')[0] : text);
      return { status: response.status, body: readBody(parsed), contentType };
    };
  }

  it('ISS-029: a cookie-only direct caller carries the selection too; a non-member token falls back to personal', async () => {
    // CasaVoga: on a split-origin deploy whose direct host authenticates by cookie,
    // every shared-workspace example-data clear returned 409 example_data_workspace_mismatch:
    // only the bearer lane read the selection token. Red without the cookie-lane read.
    const { bearer, home, ws, selectionToken } = await sharedWorkspace('direct-cookie-owner');
    const direct = await cookieOnlyDirect(bearer);
    expect((await direct('/me/workspaces')).body.active, 'the direct cookie names the personal workspace').toBe(home);
    const withSel = { [SEL]: selectionToken };
    const ran = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(ran.status).toBe(200);
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    expect(await getOwned(home, tour)).toBeNull();
    const cleared = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(cleared.status).toBe(200);
    expect(await getOwned(ws, tour)).toBeNull();
    // Per request: without the header the same cookie still resolves personal.
    expect((await direct('/me/workspaces')).body.active).toBe(home);
    // A validly signed selection of a workspace this person is not a member of.
    const { mintWorkspaceSelection } = await import('../src/host/workspaceSelectionToken.js');
    const other = await sharedWorkspace('direct-cookie-stranger');
    const forged = mintWorkspaceSelection(home, other.ws);
    const refused = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: other.ws }, 'application/x-ndjson', { [SEL]: forged });
    expect(refused.status).toBe(409);
    expect(await getOwned(other.ws, tour)).toBeNull();
  });

  it('ADR 1360 on a cookie host: no cookie and no token lands in the switched-to workspace and mints its cookie; an explicit personal cookie still wins (R10)', async () => {
    const bearer = token('direct-pref-owner');
    // A direct-host caller whose FIRST request is made before the switch: its
    // cookie names the personal workspace.
    const withPersonalCookie = caller(bearer);
    const home = (await withPersonalCookie('/me/workspaces')).body.active;
    if (!home) throw new Error('Personal host workspace is missing');
    const owner = caller(bearer);
    const ws = (await owner('/workspaces', { name: 'Direct pref' })).body.workspaceId;
    if (!ws) throw new Error('Shared workspace was not created');
    expect((await owner(`/workspaces/${encodeURIComponent(ws)}/switch`, {})).status).toBe(200);
    // A fresh direct host (no cookie, no token): the deliberate switch decides.
    expect((await caller(bearer, false)('/me/workspaces')).body.active).toBe(ws);
    const direct = await cookieOnlyDirect(bearer);
    expect((await direct('/me/workspaces')).body.active, 'the cookie that request minted names the chosen workspace').toBe(ws);
    // R10 (user decision 2026-12-23): a same-identity cookie naming personal outranks the preference.
    expect((await withPersonalCookie('/me/workspaces')).body.active).toBe(home);
  });

  it('a token is only the selection of the person it was minted for: another person, a tampered token and a non-member are refused', async () => {
    const a = await sharedWorkspace('direct-member');
    const otherBearer = token('direct-outsider');
    const outsider = caller(otherBearer, false);
    const outsiderPersonal = (await outsider('/me/workspaces')).body.personal;
    if (!outsiderPersonal) throw new Error('Outsider has no personal workspace');
    const body = { steps: ['demo-walkthroughs'], expectedTenantId: a.ws };
    // Another person presenting the member's token: bound to the member's identity, so ignored.
    const borrowed = await outsider('/example-data/run', body, 'application/x-ndjson', { [SEL]: a.selectionToken });
    expect(borrowed.status).toBe(409);
    // A tampered signature: ignored.
    const tampered = `${a.selectionToken.slice(0, -2)}xx`;
    expect((await caller(a.bearer, false)('/example-data/run', body, 'application/x-ndjson', { [SEL]: tampered })).status).toBe(409);
    // A validly signed selection of a workspace the caller is NOT a member of: the
    // membership check refuses it, exactly as for a stale cookie.
    const { mintWorkspaceSelection, readWorkspaceSelection } = await import('../src/host/workspaceSelectionToken.js');
    // The identity binding, witnessed on its own: over the route the membership check
    // below ALSO refuses a borrowed token (a recorded double guard), so the reader is
    // asked directly. Minted for one personal tenant, it reads as nothing for another.
    expect(readWorkspaceSelection(a.selectionToken, a.home)).toBe(a.ws);
    expect(readWorkspaceSelection(a.selectionToken, outsiderPersonal)).toBeUndefined();
    expect(readWorkspaceSelection(tampered, a.home)).toBeUndefined();
    const forged = mintWorkspaceSelection(outsiderPersonal, a.ws);
    const nonMember = await outsider('/example-data/run', body, 'application/x-ndjson', { [SEL]: forged });
    expect(nonMember.status).toBe(409);
    expect(nonMember.body.details?.reason).toBe('example_data_workspace_mismatch');
    expect(await getOwned(a.ws, tour)).toBeNull();
    expect(await getOwned(outsiderPersonal, tour)).toBeNull();
  });
});

/**
 * ADR 1187 P1/P3 — a person BOUND to a durable user (the OIDC bind re-keyed their
 * membership rows to `user:<userId>`) calls the direct host with a bearer only, no
 * cookie there yet. The bearer lane learned the `userId` only from a cookie, so it
 * resolved `oidc:<sub>`, the membership check missed, the selection fell back to
 * personal, and every shared-workspace clear answered 409 (CasaVoga ISS-029, R-0277).
 * The canonical read the lane already runs now names the `userId`.
 *
 * Corrected during P1: a durable row is NOT proof of a bind (rows are also made
 * lazily; an unbound human's member rows stay `oidc:<sub>`), so the row's id is the
 * canonical subject only for a shared workspace `oidc:<sub>` is not a member of and
 * `user:<userId>` is. Everything else keeps today's `oidc:<sub>` lane.
 *
 * Sabotage-witnessed: discarding the returned `userId` in `assertPersonalSubjectLive`
 * reds the first case (409) and the cookie-carries-userId case.
 */
describe('ADR 1187 — a bound person\'s bearer-only direct request keeps its shared workspace', () => {
  const SEL = 'x-openwop-workspace-selection';
  async function boundSharedWorkspace(sub: string) {
    const bearer = token(sub);
    const owner = caller(bearer);
    const bound = await owner('/users/auth/oidc/bind', {});
    expect(bound.status, 'the OIDC bind succeeds').toBe(200);
    const home = (await owner('/me/workspaces')).body.active;
    if (!home) throw new Error('Personal host workspace is missing');
    const ws = (await owner('/workspaces', { name: `Bound direct ${sub}` })).body.workspaceId;
    if (!ws) throw new Error('Shared workspace was not created');
    expect((await owner(`/workspaces/${encodeURIComponent(ws)}/switch`, {})).status).toBe(200);
    const now = await owner('/me/workspaces');
    expect(now.body.active).toBe(ws);
    if (!now.body.selectionToken) throw new Error('No selection token for the active shared workspace');
    // ADR 1360 — as in `sharedWorkspace` above: switch back, so a request with no
    // token resolves personal, the premise these token-lane cases need.
    expect((await owner(`/workspaces/${encodeURIComponent(home)}/switch`, {})).status).toBe(200);
    return { bearer, home, ws, selectionToken: now.body.selectionToken };
  }

  it('a bound member\'s bearer-only direct run and clear land in the shared workspace (was 409)', async () => {
    const { bearer, home, ws, selectionToken } = await boundSharedWorkspace('bound-direct-owner');
    const direct = caller(bearer, false); // a fresh direct host: no cookie, ever
    const withSel = { [SEL]: selectionToken };
    expect((await direct('/me/workspaces', undefined, undefined, withSel)).body.active).toBe(ws);
    const ran = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(ran.status).toBe(200);
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    expect(await getOwned(home, tour)).toBeNull();
    const cleared = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(cleared.status).toBe(200);
    expect(await getOwned(ws, tour)).toBeNull();
    // The guard is unchanged: a wrong assertion is still refused.
    const wrong = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: home }, 'application/x-ndjson', withSel);
    expect(wrong.status).toBe(409);
  });

  it('the cookie a selected bearer request mints carries the userId, so a cookie-only follow-up resolves the shared workspace too', async () => {
    const { bearer, home, ws, selectionToken } = await boundSharedWorkspace('bound-direct-cookie');
    const withSel = { [SEL]: selectionToken };
    const direct = await cookieOnly(bearer, withSel);
    expect((await direct('/me/workspaces')).body.active, 'the cookie still names personal').toBe(home);
    expect((await direct('/me/workspaces', undefined, undefined, withSel)).body.active).toBe(ws);
    const ran = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(ran.status).toBe(200);
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    const cleared = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(cleared.status).toBe(200);
  });

  it('a bound person in their PERSONAL workspace keeps the oidc:<sub> principal and an unbound cookie; another person\'s token is still refused', async () => {
    const a = await boundSharedWorkspace('bound-direct-member');
    // No selection: nothing about this request changed, so the cookie stays unbound.
    const plain = await fetch(`${base}${H}/me/workspaces`, { headers: { authorization: `Bearer ${a.bearer}` } });
    const minted = plain.headers.getSetCookie().map((h) => /__session=([^;]+)/.exec(h)?.[1]).find(Boolean);
    if (!minted) throw new Error('No cookie minted');
    const payload: unknown = JSON.parse(Buffer.from(minted.split('.')[0] ?? '', 'base64url').toString('utf8'));
    expect(isRecord(payload) ? payload.userId : 'not-a-record', 'a personal-workspace request never binds on the fly').toBeUndefined();
    const stranger = caller(token('unbound-direct-stranger'), false); // never bound
    const body = { steps: ['demo-walkthroughs'], expectedTenantId: a.ws };
    const borrowed = await stranger('/example-data/run', body, 'application/x-ndjson', { [SEL]: a.selectionToken });
    expect(borrowed.status).toBe(409);
    expect(await getOwned(a.ws, tour)).toBeNull();
  });

  it('D3: the fallback cookie a selected bearer-only request mints names the same identity as the bind\'s own cookie, field by field', async () => {
    // ADR 1187 D3 follow-up. The P1 case above proves the fallback cookie WORKS;
    // this proves it says the same thing as the cookie the OIDC bind itself
    // minted, so the direct host cannot drift from the /api origin's identity.
    const bearer = token('bound-direct-parity');
    let cookie = '';
    const call = async (path: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${H}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      for (const header of response.headers.getSetCookie()) { const m = /(__session=[^;]+)/.exec(header); if (m) cookie = m[1]; }
      return { status: response.status, body: readBody(JSON.parse(await response.text())) };
    };
    expect((await call('/users/auth/oidc/bind', {})).status, 'the OIDC bind succeeds').toBe(200);
    const bindCookie = cookie;
    const ws = (await call('/workspaces', { name: 'Bound direct parity' })).body.workspaceId;
    if (!ws) throw new Error('Shared workspace was not created');
    expect((await call(`/workspaces/${encodeURIComponent(ws)}/switch`, {})).status).toBe(200);
    const selectionToken = (await call('/me/workspaces')).body.selectionToken;
    if (!selectionToken) throw new Error('No selection token for the active shared workspace');

    const fresh = await fetch(`${base}${H}/me/workspaces`, { headers: { authorization: `Bearer ${bearer}`, [SEL]: selectionToken } });
    const fallback = fresh.headers.getSetCookie().map((h) => /__session=([^;]+)/.exec(h)?.[1]).find(Boolean);
    if (!fallback) throw new Error('The selected bearer-only request minted no cookie');
    const decode = (raw: string): Record<string, unknown> => {
      const value = raw.startsWith('__session=') ? raw.slice('__session='.length) : raw;
      const parsed: unknown = JSON.parse(Buffer.from(value.split('.')[0] ?? '', 'base64url').toString('utf8'));
      if (!isRecord(parsed)) throw new Error('Session payload is not a record');
      return parsed;
    };
    const bound = decode(bindCookie);
    const minted = decode(fallback);
    expect(typeof bound.userId, 'the bind cookie names the durable user').toBe('string');
    for (const field of ['userId', 'subject', 'personalTenant', 'epoch', 'tier'] as const) {
      expect(minted[field], `fallback cookie ${field} matches the bind's cookie`).toEqual(bound[field]);
    }
  });

  it('P2: an UNBOUND cookie (minted with no selection, as before P1) plus the token resolves the shared workspace; without the token it stays personal', async () => {
    // ADR 1187 P2. The cookie names no userId (a personal-workspace mint, asserted
    // in the case above), so the cookie lane resolved `oidc:<sub>`, missed the
    // re-keyed member row and refused the shared-workspace write (409).
    const { bearer, home, ws, selectionToken } = await boundSharedWorkspace('bound-unbound-cookie');
    const direct = await cookieOnly(bearer);
    const withSel = { [SEL]: selectionToken };
    expect((await direct('/me/workspaces')).body.active, 'no token: personal').toBe(home);
    expect((await direct('/me/workspaces', undefined, undefined, withSel)).body.active).toBe(ws);
    const ran = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(ran.status).toBe(200);
    expect(await getOwned(ws, tour)).toMatchObject({ workflowId: tour });
    expect(await getOwned(home, tour)).toBeNull();
    const cleared = await direct('/example-data/clear', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(cleared.status).toBe(200);
    expect(await getOwned(ws, tour)).toBeNull();
    // Per request: the cookie is not changed by the token.
    expect((await direct('/me/workspaces')).body.active).toBe(home);
    // Another person's unbound cookie cannot borrow this token.
    const stranger = await cookieOnly(token('unbound-cookie-stranger'));
    const borrowed = await stranger('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: ws }, 'application/x-ndjson', withSel);
    expect(borrowed.status).toBe(409);
    expect(await getOwned(ws, tour)).toBeNull();
  });

  it('P2: a disabled canonical row refuses the unbound cookie too (401), and grants nothing', async () => {
    const { getUserByPrincipal, setUserStatus, listUsers } = await import('../src/features/users/usersService.js');
    const a = await boundSharedWorkspace('bound-unbound-cookie-disabled');
    const direct = await cookieOnly(a.bearer);
    const personal = (await direct('/me/workspaces')).body.personal;
    if (!personal) throw new Error('No personal workspace');
    const row = (await listUsers(personal))[0] ?? await getUserByPrincipal(personal, 'oidc:bound-unbound-cookie-disabled');
    if (!row) throw new Error('No durable row');
    await setUserStatus(row.userId, 'disabled', { reason: 'admin' });
    const refused = await direct('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: a.ws }, 'application/x-ndjson', { [SEL]: a.selectionToken });
    expect(refused.status).toBe(401);
    expect(await getOwned(a.ws, tour)).toBeNull();
  });

  it('a disabled or erased canonical row is still refused on the bearer-only request; an authority fault is 503 and grants nothing', async () => {
    const { getUserByPrincipal, setUserStatus, deleteUser } = await import('../src/features/users/usersService.js');
    const { registerPersonalTenantSessionAuthority } = await import('../src/host/sessionAuthority.js');
    const { usersPersonalTenantSessionAuthority } = await import('../src/features/users/feature.js');
    const disabled = await boundSharedWorkspace('bound-direct-disabled');
    const personal = (await caller(disabled.bearer, false)('/me/workspaces')).body.personal;
    if (!personal) throw new Error('No personal workspace');
    const { listUsers } = await import('../src/features/users/usersService.js');
    const row = (await listUsers(personal))[0] ?? await getUserByPrincipal(personal, 'oidc:bound-direct-disabled');
    if (!row) throw new Error('No durable row for the bound person');
    await setUserStatus(row.userId, 'disabled', { reason: 'admin' });
    const body = { steps: ['demo-walkthroughs'], expectedTenantId: disabled.ws };
    const refused = await caller(disabled.bearer, false)('/example-data/run', body, 'application/x-ndjson', { [SEL]: disabled.selectionToken });
    expect(refused.status).toBe(401);
    expect(await getOwned(disabled.ws, tour)).toBeNull();

    const erased = await boundSharedWorkspace('bound-direct-erased');
    const erasedPersonal = (await caller(erased.bearer, false)('/me/workspaces')).body.personal;
    const erasedRow = erasedPersonal ? (await listUsers(erasedPersonal))[0] : undefined;
    if (!erasedRow) throw new Error('No durable row for the erased person');
    await deleteUser(erasedRow.userId);
    const gone = await caller(erased.bearer, false)('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: erased.ws }, 'application/x-ndjson', { [SEL]: erased.selectionToken });
    expect(gone.status).toBe(401);
    expect(await getOwned(erased.ws, tour)).toBeNull();

    const live = await boundSharedWorkspace('bound-direct-fault');
    registerPersonalTenantSessionAuthority(async () => { throw new Error('authority down'); });
    try {
      const fault = await caller(live.bearer, false)('/example-data/run', { steps: ['demo-walkthroughs'], expectedTenantId: live.ws }, 'application/x-ndjson', { [SEL]: live.selectionToken });
      expect(fault.status).toBe(503);
      expect(await getOwned(live.ws, tour)).toBeNull();
    } finally {
      registerPersonalTenantSessionAuthority(usersPersonalTenantSessionAuthority);
    }
  });
});

/** A caller that authenticates by the cookie one bearer request minted, then no bearer. */
async function cookieOnly(bearer: string, mintHeaders: Record<string, string> = {}) {
  let cookie = '';
  const mint = await fetch(`${base}${H}/me/workspaces`, { headers: { authorization: `Bearer ${bearer}`, ...mintHeaders } });
  for (const header of mint.headers.getSetCookie()) { const m = /(__session=[^;]+)/.exec(header); if (m) cookie = m[1]; }
  if (!cookie) throw new Error('The direct host minted no session cookie');
  return async (path: string, body?: Record<string, unknown>, accept?: string, extra: Record<string, string> = {}): Promise<Reply> => {
    const response = await fetch(`${base}${H}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, 'content-type': 'application/json', ...(accept ? { accept } : {}), ...extra },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    const parsed: unknown = JSON.parse(contentType.includes('application/x-ndjson') ? text.trim().split('\n')[0] : text);
    return { status: response.status, body: readBody(parsed), contentType };
  };
}
