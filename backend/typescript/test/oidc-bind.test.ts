/**
 * ADR 0003 Phase 4a — OIDC bind route + middleware honoring of the bound userId.
 *
 * Proves over HTTP against the real app (createApp + the real auth middleware +
 * a synthetic OIDC issuer):
 *   - POST /host/openwop-app/users/auth/oidc/bind find-or-creates a durable User for
 *     the verified oidc:<sub> and is idempotent;
 *   - the FIRST unbound touch already provisions the personal-owner member under
 *     the CANONICAL user:<userId> (ADR 0003 canonical-identity fix), so bind is a
 *     no-op re-key (rekeyed=0) — no duplicate owner/board accrues per auth channel;
 *     the re-key path stays as a safety net for legacy oidc:<sub> memberships;
 *   - after bind, the bound user-tier cookie makes the OIDC bearer resolve the
 *     stable user:<userId> subject (membership keys on it);
 *   - bind without an OIDC bearer is refused (`401 unauthenticated`, the route's
 *     own verified-bearer guard);
 *   - a bound OIDC user stays in a switched shared workspace on bearer requests;
 *   - re-enabling a disabled user restores bind / switch (the REFUSAL half —
 *     the middleware's `401 account_disabled` — is `auth-session-epoch.test.ts`
 *     (ii)/(iii), which goes red under the same break, so it is not repeated);
 *   - the same human across unbound bearer + bound cookie gets ONE personal board;
 *   - ADR 0684: bind auto-joins the CANONICAL subject into a declared default
 *     workspace (no `user:user:` double prefix).
 *
 * Sabotage that turns it red: `auth.ts`
 * `if (await isWorkspaceMember(effectiveSubject, requested)) active = requested;`
 * → `isWorkspaceMember(subject, requested)` reds the switched-workspace case.
 *
 * @see docs/adr/0003-canonical-user-identity-session-binding.md (Phase 4a)
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSign, generateKeyPairSync, createHash, type KeyObject } from 'node:crypto';
import express from 'express';
import { createApp } from '../src/index.js';
import { _resetOidcVerifier } from '../src/middleware/auth.js';
import { createMember, deactivateMember, listDeactivatedMembers, listMembers, isWorkspaceMember } from '../src/host/accessControlService.js';
import { createCampaignSpendApproval, getApproval, listApprovals } from '../src/host/approvalService.js';
import { appendDecision, eraseReviewDecisionsForSubject, listGateDecisions, tallyDecisions } from '../src/host/reviewDecisionLedger.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createEnvironment, movePointer, setEnvironmentSettings, snapshotLiveConfig } from '../src/features/environments/environmentsService.js';
import { ensureFeatureDefaultOrgs, type FeatureDefaultOrg } from '../src/host/featureDefaultOrgs.js';
import { setDefaultWorkspaceTargets } from '../src/host/workspaceJoinLedger.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { getBoard, personalBoardId } from '../src/host/kanbanService.js';
import { setUserStatus, type User } from '../src/features/users/usersService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { createDelegation } from '../src/host/approvalDelegations.js';
import { signVoterBinding } from '../src/host/interruptVoterBinding.js';
import { registerWorkflow as registerHostWorkflow } from '../src/host/workflowsRegistry.js';
import { executeRun } from '../src/executor/executor.js';
import { approveStatement, persistStatement, getStatementRaw, type CommissionStatement } from '../src/features/sales-commissions/entities/statement.js';
import { submitStatementForReview } from '../src/features/sales-commissions/pin.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

let BASE: string;
const AUD = 'openwop-test-aud';
let server: http.Server;
let issuerServer: http.Server;
let issuer: string;
let privateKey: KeyObject;
let storage: Storage;
let hostSuite: HostAdapterSuite;

function mint(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' };
  const payload = { iss: issuer, aud: AUD, sub, iat: now, exp: now + 300 };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = createSign('sha256').update(signingInput).sign(privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

/** Reproduce middleware/auth.ts `tenantIdFromOidc`. */
function personalTenantOfSub(sub: string): string {
  return `user:${createHash('sha256').update(`${issuer}:${sub}`).digest('hex').slice(0, 32)}`;
}

beforeAll(async () => {
  const { publicKey, privateKey: priv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKey = priv;
  const pubJwk = publicKey.export({ format: 'jwk' });
  const jwks = { keys: [{ ...pubJwk, kid: 'test-kid-1', alg: 'RS256', use: 'sig' }] };
  const issuerApp = express();
  issuerApp.get('/.well-known/jwks.json', (_req, res) => res.json(jwks));
  issuerServer = await new Promise<http.Server>((r) => { const s = issuerApp.listen(0, '127.0.0.1', () => r(s)); });
  issuer = `http://127.0.0.1:${(issuerServer.address() as { port: number }).port}`;

  process.env.OPENWOP_OIDC_ISSUER = issuer;
  process.env.OPENWOP_OIDC_AUDIENCE = AUD;
  process.env.OPENWOP_OIDC_JWKS_URL = `${issuer}/.well-known/jwks.json`;
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  _resetOidcVerifier();

  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  hostSuite = app.locals.hostSuite as HostAdapterSuite;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  await new Promise<void>((res) => issuerServer.close(() => res()));
  _resetOidcVerifier();
  for (const k of ['OPENWOP_OIDC_ISSUER', 'OPENWOP_OIDC_AUDIENCE', 'OPENWOP_OIDC_JWKS_URL']) delete process.env[k];
});

/** The union of the response bodies this file reads (bind, me/workspaces,
 *  workspace create/switch, personal board, error envelope). */
interface Body {
  error?: string;
  bound?: boolean;
  rekeyed?: number;
  user?: { userId: string };
  workspaceId?: string;
  active?: string;
  workspaces?: Array<{ workspaceId: string; roles: string[] }>;
  board?: { id: string };
}
interface Res { status: number; body: Body }
/** A bearer-carrying client with a cookie jar (the SPA shape: bearer + __session). */
function client(token: string): { get: (p: string) => Promise<Res>; post: (p: string, b?: unknown) => Promise<Res> } {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as Headers & { getSetCookie?: () => string[] };
    const single = res.headers.get('set-cookie');
    const setCookies: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : single ? [single] : [];
    for (const sc of setCookies) {
      // ADR 0621 — honour a cookie CLEAR (`__session=; …Max-Age=0`) the way a
      // browser does: the jar drops the session instead of replaying it.
      if (/^__session=;/.test(sc)) { cookie = ''; continue; }
      const m = /(__session=[^;]+)/.exec(sc);
      if (m) cookie = m[1];
    }
    const out = res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Body);
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
}

describe('ADR 0003 Phase 4a — OIDC bind', () => {
  it('refuses bind without an OIDC bearer', async () => {
    const res = await fetch(`${BASE}/host/openwop-app/users/auth/oidc/bind`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const body = (await res.json()) as Body & { message?: string };
    expect(body.error).toBe('unauthenticated');
    expect(body.message).toBe('OIDC bind requires a verified OIDC bearer.');
  });

  it('first unbound touch provisions the owner member under the CANONICAL user:<userId>; bind is then a no-op re-key', async () => {
    const sub = 'firebase-uid-bind-1';
    const oidcSubject = `oidc:${sub}`;
    const personalTenant = personalTenantOfSub(sub);
    const c = client(mint(sub));

    // First touch (unbound OIDC bearer) provisions the personal workspace. With
    // the canonical-identity fix (ADR 0003), the personal-owner member + board are
    // keyed on the caller's ONE durable user:<userId> from the START — never the
    // volatile oidc:<sub> — so no duplicate owner / "My Board" accrues per auth
    // channel (the bug: two "My Board"s + a stray principal on /users).
    expect((await c.get('/host/openwop-app/me/workspaces')).status).toBe(200);
    expect(await isWorkspaceMember(oidcSubject, personalTenant)).toBe(false);
    const owners0 = (await listMembers(personalTenant, personalTenant)).filter((m) => m.roles.includes('owner'));
    expect(owners0.length).toBe(1);
    expect(owners0[0]!.subject).toMatch(/^user:/);

    // Bind: resolves the SAME canonical durable user; the owner member is already
    // canonical, so there is NOTHING to re-key (the re-key path stays as a safety
    // net for legacy memberships seeded under oidc:<sub> before this fix).
    const bind = await c.post('/host/openwop-app/users/auth/oidc/bind');
    expect(bind.status, JSON.stringify(bind.body)).toBe(200);
    expect(bind.body.bound).toBe(true);
    const userId = bind.body.user!.userId;
    expect(userId).toMatch(/^user:/);
    expect(owners0[0]!.subject).toBe(userId); // first-touch owner WAS the canonical id
    expect(bind.body.rekeyed).toBe(0);

    // The owner member keys on the canonical user:<userId>, never oidc:<sub>.
    expect(await isWorkspaceMember(userId, personalTenant)).toBe(true);
    expect(await isWorkspaceMember(oidcSubject, personalTenant)).toBe(false);

    // Idempotent: a second bind resolves the SAME userId, still nothing to re-key.
    const bind2 = await c.post('/host/openwop-app/users/auth/oidc/bind');
    expect(bind2.body.user!.userId).toBe(userId);
    expect(bind2.body.rekeyed).toBe(0);
  });

  it('after bind, the bound cookie makes the bearer resolve the durable user:<userId>', async () => {
    const sub = 'firebase-uid-bind-2';
    const personalTenant = personalTenantOfSub(sub);
    const c = client(mint(sub));

    const bind = await c.post('/host/openwop-app/users/auth/oidc/bind');
    const userId = bind.body.user!.userId;

    // A subsequent request (bearer + bound cookie) resolves user:<userId>: the
    // personal-workspace owner membership (keyed user:<userId>) is honored.
    const me = await c.get('/host/openwop-app/me/workspaces');
    expect(me.status).toBe(200);
    const personal = me.body.workspaces?.find((w) => w.workspaceId === personalTenant);
    expect(personal).toBeTruthy();
    expect(personal!.roles).toContain('owner');
    expect(await isWorkspaceMember(userId, personalTenant)).toBe(true);
  });

  // Regression: a bound OIDC user who switches into a SHARED workspace must STAY
  // there on subsequent BEARER requests. The switch's issueUserSession drops the
  // cookie `subject`; matching the bound cookie on `subject` (the old code) would
  // un-bind the caller → bounce them to personal as oidc:<sub> → lose access to
  // their re-keyed shared memberships. The fix matches on `personalTenant`.
  it('a bound OIDC user STAYS in a switched shared workspace on bearer requests', async () => {
    const sub = 'firebase-uid-switch';
    const c = client(mint(sub));

    const userId = (await c.post('/host/openwop-app/users/auth/oidc/bind')).body.user!.userId;

    // Create a shared workspace (caller becomes owner) and switch into it.
    const ws = (await c.post('/host/openwop-app/workspaces', { name: 'SwitchCo' })).body.workspaceId!;
    expect(ws).toMatch(/^ws:/);
    const sw = await c.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`);
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    expect(sw.body.active).toBe(ws);

    // The next BEARER request must keep active === ws (not revert to personal)
    // and resolve the caller as user:<userId> (shared membership keyed on it).
    const me = await c.get('/host/openwop-app/me/workspaces');
    expect(me.body.active).toBe(ws);
    const shared = me.body.workspaces?.find((w) => w.workspaceId === ws);
    expect(shared?.roles).toContain('owner');
    expect(await isWorkspaceMember(userId, ws)).toBe(true);
  });

  // USERS-1 (fail-closed, finding H5) / ADR 0621 D1. The REFUSAL half of the
  // disable lifecycle — bearer-only bind and bearer + stale bound cookie both
  // `401 account_disabled`, no bound cookie minted — is witnessed by
  // `auth-session-epoch.test.ts` (ii)/(iii) under the same break (the
  // middleware's liveness check), so this case keeps only what is unique to the
  // bind lane: the explicit lifecycle call restores sign-in onto the SAME row.
  it('a DISABLED user re-enabled by the lifecycle call binds again onto the SAME userId', async () => {
    const boundCookies = (res: Response): Array<Record<string, unknown>> => {
      const h = res.headers as Headers & { getSetCookie?: () => string[] };
      const all = typeof h.getSetCookie === 'function' ? h.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
      return all
        .map((sc) => /__session=([^;]+)/.exec(sc)?.[1])
        .filter((v): v is string => Boolean(v))
        .map((v) => JSON.parse(Buffer.from(v.split('.')[0]!, 'base64url').toString()) as Record<string, unknown>)
        .filter((p) => typeof p.userId === 'string');
    };
    const sub = 'firebase-uid-disabled-1';
    const c = client(mint(sub));
    const bind = await c.post('/host/openwop-app/users/auth/oidc/bind');
    expect(bind.status, JSON.stringify(bind.body)).toBe(200);
    const userId = bind.body.user!.userId;

    await setUserStatus(userId, 'disabled', { reason: 'admin' });
    const refused = await fetch(`${BASE}/host/openwop-app/users/auth/oidc/bind`, {
      method: 'POST',
      headers: { authorization: `Bearer ${mint(sub)}`, 'content-type': 'application/json' },
    });
    expect(refused.status, 'precondition: disabled ⇒ bind refused').toBe(401);

    await setUserStatus(userId, 'active', { reason: 'admin' });
    const restored = await fetch(`${BASE}/host/openwop-app/users/auth/oidc/bind`, {
      method: 'POST',
      headers: { authorization: `Bearer ${mint(sub)}`, 'content-type': 'application/json' },
    });
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as Body).user?.userId).toBe(userId);
    const bound = boundCookies(restored);
    expect(bound.length).toBeGreaterThan(0);
    expect(bound[0]!.userId).toBe(userId);
  });

  // USERS-1 family (review F1a): the workspace SWITCH also re-mints the bound
  // session. The refused switch below is a PRECONDITION (it makes the client
  // drop the cookie, as a browser does on the cleared 401) — its refusal is
  // `auth-session-epoch.test.ts` (ii). What this case owns is ADR 0621 D2: the
  // pre-disable cookie stays dead, and only a re-bind (new epoch) lets the
  // switch work again.
  it('after re-enable, a re-bind (new epoch) — not the old cookie — makes the workspace switch work again', async () => {
    const sub = 'firebase-uid-disabled-switch';
    const c = client(mint(sub));
    const userId = (await c.post('/host/openwop-app/users/auth/oidc/bind')).body.user!.userId;
    const ws = (await c.post('/host/openwop-app/workspaces', { name: 'DisabledCo' })).body.workspaceId!;
    expect(ws).toMatch(/^ws:/);

    await setUserStatus(userId, 'disabled', { reason: 'admin' });
    // ADR 0621 D1 (b): the middleware refuses the bearer + stale-bound-cookie
    // request (`401 account_disabled`, cookie cleared) before the switch route's
    // own USERS-1 403 — the LIVE session ends, not just the re-mint.
    const refused = await c.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(401);
    expect(refused.body.error).toBe('account_disabled');

    await setUserStatus(userId, 'active', { reason: 'admin' });
    // ADR 0621 D2: the disable bumped the session epoch, so the pre-disable
    // cookie stays dead by construction (re-enable does not reset it). The
    // browser dropped it on the 401 above; the SPA re-binds from its IdP token
    // — the bind stamps the NEW epoch — and only then does the switch work.
    const rebound = await c.post('/host/openwop-app/users/auth/oidc/bind');
    expect(rebound.status, JSON.stringify(rebound.body)).toBe(200);
    const ok = await c.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.active).toBe(ws);
  });

  // Regression for the duplicate "My Board" bug: the SAME human reaching the host
  // first over an UNBOUND bearer then over a BOUND cookie must get exactly ONE
  // personal board. Pre-fix, the provisioning choke point keyed the board on the
  // raw callerSubject (oidc:<sub> when unbound), so a second board accrued; the fix
  // keys it on the canonical user:<userId> at both touches.
  it('the same human across unbound bearer + bound cookie gets exactly ONE personal board', async () => {
    const sub = 'firebase-uid-board-dedupe';
    const personalTenant = personalTenantOfSub(sub);
    const c = client(mint(sub));

    // Unbound first touch provisions the personal board (durable via personalTenant).
    const b1 = await c.get('/host/openwop-app/kanban/boards/personal');
    expect(b1.status, JSON.stringify(b1.body)).toBe(200);

    // Bind, then touch again on the bound channel.
    const userId = (await c.post('/host/openwop-app/users/auth/oidc/bind')).body.user!.userId;
    const b2 = await c.get('/host/openwop-app/kanban/boards/personal');
    expect(b2.status).toBe(200);

    // Both touches resolve the SAME canonical-owner board…
    const canonicalBoardId = personalBoardId(personalTenant, userId);
    expect(b1.body.board?.id).toBe(canonicalBoardId);
    expect(b2.body.board?.id).toBe(canonicalBoardId);
    // …and the oidc:<sub>-keyed duplicate board was NEVER created.
    expect(await getBoard(canonicalBoardId)).not.toBeNull();
    expect(await getBoard(personalBoardId(personalTenant, `oidc:${sub}`))).toBeNull();
  });
});

// ADR 0684 correction (second defect) — auto-join must key on the CANONICAL
// subject the rest of the request path resolves. `bind` prefixed an already-
// prefixed `userId`, so every row landed under `user:user:<hash>`; the
// service-level enterable test could not see it because it hands auto-join a
// consistent subject directly. This one goes through the real route.
describe('ADR 0684 — bind auto-joins the CANONICAL subject into a declared default workspace', () => {
  const DECL: FeatureDefaultOrg = {
    featureId: 'bind-default-feature', orgId: 'host-bindtest', tenantId: 'host-bindtest', name: 'Bind Test',
  };

  beforeAll(async () => {
    registerToggleDefault({ id: DECL.featureId, label: DECL.name, status: 'on', bucketUnit: 'user', salt: DECL.featureId });
    await ensureFeatureDefaultOrgs([DECL]);
    setDefaultWorkspaceTargets([DECL]);
  });

  it('the joined subject is the one the session resolves — listable, switchable, sticky', async () => {
    const sub = 'firebase-uid-bind-default-1';
    const c = client(mint(sub));
    const bind = await c.post('/host/openwop-app/users/auth/oidc/bind');
    expect(bind.status, JSON.stringify(bind.body)).toBe(200);
    const userId = bind.body.user!.userId;
    expect(userId).toMatch(/^user:/);

    // The regression, stated as the row that must NOT exist: nothing may be
    // keyed under a double-prefixed subject.
    expect(await isWorkspaceMember(`user:${userId}`, DECL.tenantId), 'double-prefixed subject must own nothing').toBe(false);
    expect(await isWorkspaceMember(userId, DECL.tenantId), 'canonical subject is a member').toBe(true);

    // 1. LISTABLE through the route the switcher uses.
    const me = await c.get('/host/openwop-app/me/workspaces');
    expect(me.status).toBe(200);
    expect(me.body.workspaces?.map((w) => w.workspaceId)).toContain(DECL.tenantId);

    // 2. SWITCHABLE — the 403 seen in production.
    const sw = await c.post(`/host/openwop-app/workspaces/${DECL.tenantId}/switch`);
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);

    // 3. STICKY — a fresh bind re-resolves the active workspace fail-closed and
    //    must keep it rather than bounce the caller to personal.
    const c2 = client(mint(sub));
    const bind2 = await c2.post('/host/openwop-app/users/auth/oidc/bind');
    expect(bind2.status).toBe(200);
    const me2 = await c2.get('/host/openwop-app/me/workspaces');
    expect(me2.body.active).toBe(DECL.tenantId);
  });

  it('does not bring back someone the workspace deactivated under their provider id (ADR 0815 D7)', async () => {
    const sub = 'firebase-uid-bind-deactivated';
    const m = await createMember({ tenantId: DECL.tenantId, orgId: DECL.orgId, subject: `oidc:${sub}`, displayName: 'Gone', roles: ['editor'] });
    expect(await deactivateMember(m.memberId)).not.toBeNull();
    const bind = await client(mint(sub)).post('/host/openwop-app/users/auth/oidc/bind');
    expect(bind.status, JSON.stringify(bind.body)).toBe(200);
    expect(await isWorkspaceMember(bind.body.user!.userId, DECL.tenantId)).toBe(false);
    expect((await listDeactivatedMembers(DECL.tenantId, DECL.orgId)).map((d) => d.subject)).toEqual([bind.body.user!.userId]);
  });
});

// ADR 1355 - one person is one person in an approval decision, however their
// session or key names them. Each case has a control: a second person CAN decide.
describe('ADR 1355 - one identity for approval decisions', () => {
  const H = '/host/openwop-app';
  const enc = encodeURIComponent;
  let n = 0;
  type Client = ReturnType<typeof client>;

  beforeAll(async () => {
    for (const id of ['environments', 'cms-approval-gate', 'sales-commissions']) {
      const def = getToggleDefault(id);
      expect(def, `toggle ${id}`).toBeTruthy();
      if (def) await saveConfig({ ...def, status: 'on' }, 'test');
    }
  });

  /** A person who has touched the host but not bound: their two ids. `legacyId` gives
   *  them a user row from before ids were derived from the principal. */
  async function person(label: string, legacyId?: string): Promise<{ c: Client; sub: string; raw: string; userId: string }> {
    const sub = `adr1355-${label}-${Date.now()}-${n++}`;
    if (legacyId) {
      const at = '2026-01-01T00:00:00.000Z';
      await new DurableCollection<User>('users:user', (u) => u.userId).put({ userId: legacyId, tenantId: personalTenantOfSub(sub), principalId: `oidc:${sub}`, groups: [], source: 'oidc', status: 'active', createdAt: at, updatedAt: at });
    }
    const c = client(mint(sub));
    expect((await c.get(`${H}/me/workspaces`)).status).toBe(200);
    const home = personalTenantOfSub(sub);
    const owner = (await listMembers(home, home)).find((m) => m.roles.includes('owner'));
    expect(owner?.subject).toMatch(/^user:/);
    return { c, sub, raw: `oidc:${sub}`, userId: owner!.subject! };
  }
  async function bind(c: Client, userId: string): Promise<void> {
    const r = await c.post(`${H}/users/auth/oidc/bind`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.user!.userId).toBe(userId);
  }
  async function enter(c: Client, ws: string): Promise<void> {
    const r = await c.post(`${H}/workspaces/${enc(ws)}/switch`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  /** A shared workspace whose owner created it unbound, plus a second, bound owner. */
  async function workspace(label: string, legacyId?: string): Promise<{ ws: string; a: Awaited<ReturnType<typeof person>>; b: Awaited<ReturnType<typeof person>> }> {
    const a = await person(`${label}-a`, legacyId);
    const ws = (await a.c.post(`${H}/workspaces`, { name: `Decide ${label}` })).body.workspaceId!;
    expect(ws).toMatch(/^ws:/);
    expect(await isWorkspaceMember(a.raw, ws), 'premise: the unbound owner row').toBe(true);
    const b = await person(`${label}-b`);
    await bind(b.c, b.userId);
    await createMember({ orgId: ws, tenantId: ws, subject: b.userId, displayName: 'B', roles: ['owner'] });
    await enter(a.c, ws);
    await enter(b.c, ws);
    return { ws, a, b };
  }
  /** Another bound owner of the workspace. */
  async function owner(ws: string, label: string): Promise<Awaited<ReturnType<typeof person>>> {
    const p = await person(label);
    await bind(p.c, p.userId);
    await createMember({ orgId: ws, tenantId: ws, subject: p.userId, displayName: label, roles: ['owner'] });
    await enter(p.c, ws);
    return p;
  }
  const windowNow = (): { startsAt: string; endsAt: string } => ({ startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() });
  async function keyOf(c: Client, scopes: string[]): Promise<Client> {
    const r = await c.post(`${H}/developer-keys`, { name: 'decide', scopes });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return client((r.body as Body & { token: string }).token);
  }
  /** A run `requester` started, waiting on an autonomy gate that takes one approval. */
  async function autonomyGate(ws: string, requester: string, approverRefs: string[]): Promise<{ runId: string; interruptId: string; token: string }> {
    const workflowId = `wf.adr1355.${n++}`;
    registerHostWorkflow({
      workflowId,
      nodes: [
        { nodeId: 'gate', typeId: 'core.interrupt', config: { kind: 'approval', data: { prompt: 'Go?', actions: ['accept', 'reject'], approverRefs, autonomy: { actionClass: 'plan.approve' } } } },
        { nodeId: 'after', typeId: 'core.noop', config: {} },
      ],
      edges: [{ edgeId: 'e1', sourceNodeId: 'gate', targetNodeId: 'after', triggerRule: 'all_success' }],
    });
    const at = new Date().toISOString();
    const run: RunRecord = { runId: `run-adr1355-${Date.now()}-${n++}`, workflowId, tenantId: ws, status: 'pending', inputs: {}, metadata: { actingUserId: requester }, configurable: {}, createdAt: at, updatedAt: at };
    await storage.insertRun(run);
    const def = (await hostSuite.workflowCatalog.getWorkflow(workflowId))!.definition;
    expect((await executeRun(storage, run, def)).status).toBe('waiting-approval');
    const [open] = await storage.listOpenInterrupts(run.runId);
    return { runId: run.runId, interruptId: open!.interruptId, token: open!.token };
  }
  const linkVote = async (gate: { token: string }, voter: string): Promise<{ status: number; text: string }> => {
    const r = await fetch(`${BASE}/interrupts/${enc(gate.token)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resumeValue: { action: 'accept', voter, voterSig: signVoterBinding(gate.token, voter) } }),
    });
    return { status: r.status, text: await r.text() };
  };
  const isOpen = async (interruptId: string): Promise<boolean> => !(await storage.getInterrupt(interruptId))?.resolvedAt;
  const claim = (c: Client, id: string): Promise<Res> => c.post(`${H}/approvals/${enc(id)}/claim`);

  async function gatedEnvironments(ws: string): Promise<void> {
    await createEnvironment({ tenantId: ws, name: 'staging', order: 1 });
    await createEnvironment({ tenantId: ws, name: 'prod', order: 2 });
    const snap = await snapshotLiveConfig({ tenantId: ws, sourceEnv: 'staging', createdBy: 'user:seed' });
    await movePointer({ tenantId: ws, fromEnvName: null, toEnvName: 'staging', snapshotHash: snap.hash, actor: 'user:seed' });
    await setEnvironmentSettings(ws, { requireApprovalForPromotion: true });
  }
  async function propose(c: Client, ws: string): Promise<string> {
    const r = await c.post(`${H}/environments/promote`, { fromEnv: 'staging', toEnv: 'prod' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const row = (await listApprovals(ws, 'pending')).find((x) => x.kind === 'environment-promotion');
    expect(row).toBeTruthy();
    return row!.approvalId;
  }

  it('a page review: one unbound session is one person at submit and at decide', async () => {
    const { ws, a, b } = await workspace('page');
    await createMember({ orgId: ws, tenantId: ws, subject: a.userId, displayName: 'A', roles: ['owner'] });
    const page = await a.c.post(`${H}/cms/orgs/${enc(ws)}/pages`, { title: 'Home', sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const pageId = (page.body as Body & { pageId: string }).pageId;
    const sub = await a.c.post(`${H}/cms/orgs/${enc(ws)}/pages/${enc(pageId)}/submit`);
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    const row = (await listApprovals(ws, 'pending')).find((x) => x.pageId === pageId)!;
    expect(row.submitters).toEqual([a.userId]);

    const own = await claim(a.c, row.approvalId);
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect((await getApproval(row.approvalId))?.status).toBe('pending');
    const other = await claim(b.c, row.approvalId);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
  });

  it('a promotion: the proposer is the same person after they bind', async () => {
    const { ws, a, b } = await workspace('bind');
    await gatedEnvironments(ws);
    const id = await propose(a.c, ws);
    expect((await getApproval(id))?.envPromotion?.requestedBy).toBe(a.raw);
    await bind(a.c, a.userId);
    await enter(a.c, ws);

    const own = await claim(a.c, id);
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect((await getApproval(id))?.status).toBe('pending');
    const other = await claim(b.c, id);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
  });

  it('a promotion: a key decides as the person who issued it', async () => {
    const { ws, a, b } = await workspace('key');
    await gatedEnvironments(ws);
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const id = await propose(a.c, ws);
    const scopes = ['host:members:manage', 'approvals:respond', 'workspace:write', 'workspace:read'];

    const own = await claim(await keyOf(a.c, scopes), id);
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect((await getApproval(id))?.status).toBe('pending');
    const other = await claim(await keyOf(b.c, scopes), id);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
  });

  it('a two-person approval: votes cast before and after the bind are one vote', async () => {
    const { ws, a, b } = await workspace('votes');
    const row = await createCampaignSpendApproval({
      tenantId: ws, spendKind: 'budget', platform: 'google', adAccountId: 'acct-1', dailyBudgetMinor: 1000,
      spendIdemKey: `adr1355-${n++}`, proposal: 'Raise the budget', policy: { requiredApprovals: 2 },
    });
    const first = await claim(a.c, row.approvalId);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const again = await claim(a.c, row.approvalId);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await getApproval(row.approvalId))?.status, 'one person, one vote').toBe('pending');
    expect(await listGateDecisions(row.approvalId), 'the second vote replaced the first').toHaveLength(1);
    const other = await claim(b.c, row.approvalId);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect((await getApproval(row.approvalId))?.status).toBe('approved');
  });

  it('two votes recorded for one person under two ids count once; two people count twice', async () => {
    const a = await person('fold-a');
    const b = await person('fold-b');
    const gateId = `appr:adr1355-fold-${n++}`;
    const vote = (reviewerRef: string, at: number): Promise<void> => appendDecision({ gateId, reviewerRef, tenantId: 't-fold', outcome: 'approved', decidedAt: new Date(at).toISOString() });
    await vote(a.raw, 1000);
    await vote(a.userId, 2000);
    expect((await tallyDecisions(gateId)).accepts).toEqual([a.userId]);
    await vote(b.raw, 3000);
    expect((await tallyDecisions(gateId)).accepts).toHaveLength(2);
  });

  it('handing your approvals to another id of your own is refused; to someone else is not', async () => {
    const { a, b } = await workspace('delegate');
    const window = windowNow();
    const own = await a.c.post(`${H}/approval-delegations`, { toSubject: a.userId, ...window });
    expect(own.status, JSON.stringify(own.body)).toBe(400);
    const other = await a.c.post(`${H}/approval-delegations`, { toSubject: b.userId, ...window });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
  });

  it('a commission statement: the person being paid is the same person through a key they issued', async () => {
    const { ws, a, b } = await workspace('commission');
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const planId = `plan-adr1355-${n++}`;
    const at = new Date().toISOString();
    const statement: CommissionStatement = {
      statementId: `${planId}:${a.userId}:2026-01`, tenantId: ws, orgId: ws, subjectId: a.userId, period: '2026-01', planId, currency: 'USD',
      lines: [{ dealId: `deal-${planId}`, dealAmount: 100, rate: 5, commission: 5, dealAmountMinor: 10000, commissionMinor: 500 }],
      total: 5, totalMinor: 500, status: 'draft', computedAt: at, updatedAt: at,
    };
    await persistStatement(statement);
    const { approvalId } = await submitStatementForReview(ws, ws, statement, b.userId);
    const scopes = ['host:commissions:manage', 'approvals:respond', 'workspace:write', 'workspace:read'];

    const own = await claim(await keyOf(a.c, scopes), approvalId);
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect(own.body, 'refused as the payee, not for a missing scope').toMatchObject({ message: 'You cannot approve your own commission statement.' });
    expect((await getStatementRaw(ws, ws, statement.statementId))?.status).toBe('draft');
    const other = await claim(await keyOf(b.c, scopes), approvalId);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect((await getStatementRaw(ws, ws, statement.statementId))?.status).toBe('approved');
  });

  /** A statement that pays `a` under the id they had before they bound. */
  async function owedTo(ws: string, a: { raw: string }, status: 'draft' | 'approved'): Promise<CommissionStatement> {
    const planId = `plan-adr1355-pay-${n++}`;
    const at = new Date().toISOString();
    const statement: CommissionStatement = {
      statementId: `${planId}:${a.raw}:2026-01`, tenantId: ws, orgId: ws, subjectId: a.raw, period: '2026-01', planId, currency: 'USD',
      lines: [{ dealId: `deal-${planId}`, dealAmount: 100, rate: 5, commission: 5, dealAmountMinor: 10000, commissionMinor: 500 }],
      total: 5, totalMinor: 500, status, ...(status === 'approved' ? { approvedBy: 'user:someone-else', approvedAt: at } : {}), computedAt: at, updatedAt: at,
    };
    await persistStatement(statement);
    return statement;
  }
  const pay = (c: Client, s: CommissionStatement): Promise<Res> => c.post(`${H}/commissions/orgs/${enc(s.orgId)}/statements/${enc(s.statementId)}/pay`);

  it('marking a commission statement paid: the person being paid is refused under an earlier id of theirs', async () => {
    const { ws, a, b } = await workspace('pay');
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const statement = await owedTo(ws, a, 'approved');

    const own = await pay(a.c, statement);
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect(own.body, 'refused as the payee, not for a missing scope').toMatchObject({ message: 'You cannot mark your own commission statement paid.' });
    expect((await getStatementRaw(ws, ws, statement.statementId))?.status).toBe('approved');
    const other = await pay(b.c, statement);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(await getStatementRaw(ws, ws, statement.statementId)).toMatchObject({ status: 'paid', paidBy: b.userId });
  });

  it('marking a commission statement paid: an approval that lands during the request does not skip the payee check', async () => {
    const { ws, a, b } = await workspace('pay-race');
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const statement = await owedTo(ws, a, 'draft');
    // The first read of the row sees the draft; the approval lands right after it.
    const realGet = DurableCollection.prototype.get;
    let armed = true;
    const spy = vi.spyOn(DurableCollection.prototype, 'get').mockImplementation(async function (this: DurableCollection<unknown>, id: string) {
      const row = await realGet.call(this, id);
      if (armed && id === statement.statementId) {
        armed = false;
        await approveStatement(ws, ws, statement.statementId, b.userId);
      }
      return row;
    });
    let own: Res;
    try { own = await pay(a.c, statement); } finally { spy.mockRestore(); }
    expect(armed, 'premise: the approval landed during the request').toBe(false);
    expect(own.status, JSON.stringify(own.body)).toBe(409);
    expect((await getStatementRaw(ws, ws, statement.statementId))?.status, 'approved, and not paid by the payee').toBe('approved');
    expect((await pay(a.c, statement)).status).toBe(403);
  });

  it('a one-approval gate: covering only the person who started the run is refused; covering someone else is not', async () => {
    const { ws, a, b } = await workspace('single');
    const c = await owner(ws, 'single-c');
    const gate = await autonomyGate(ws, a.userId, [a.userId, c.userId]);
    const vote = (): Promise<Res> => b.c.post(`/runs/${enc(toWireRunId(gate.runId, ws))}/interrupts/gate`, { resumeValue: { action: 'accept' } });
    await createDelegation({ tenantId: ws, fromSubject: a.userId, toSubject: b.userId, createdBy: a.userId, ...windowNow() });

    const covering = await vote();
    expect(covering.status, JSON.stringify(covering.body)).toBe(403);
    expect(covering.body).toMatchObject({ message: expect.stringContaining('The person you are covering requested this step'), details: { reason: 'autonomy_self_approval_refused' } });
    expect(await isOpen(gate.interruptId)).toBe(true);
    await createDelegation({ tenantId: ws, fromSubject: c.userId, toSubject: b.userId, createdBy: c.userId, ...windowNow() });
    const other = await vote();
    expect(other.status, JSON.stringify(other.body)).toBeLessThan(300);
    expect(await isOpen(gate.interruptId)).toBe(false);
  });

  it('a one-approval gate: an emailed link signed for the person who started the run is refused; another approver\'s is not', async () => {
    const { ws, a, b } = await workspace('link');
    const gate = await autonomyGate(ws, a.userId, [a.userId, b.userId]);

    const own = await linkVote(gate, a.userId);
    expect(own.status, own.text).toBe(403);
    expect(own.text, 'the one way a sole approver has').toContain('approve it in the app');
    // The page behind the emailed button says the same, not a raw error.
    const page = await fetch(`${BASE}${H}/interrupt-action`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: gate.token, action: 'approve', voter: a.userId, sig: signVoterBinding(gate.token, a.userId) }).toString(),
    });
    expect(page.status).toBe(403);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('approve it in the app');
    expect(await isOpen(gate.interruptId)).toBe(true);
    const other = await linkVote(gate, b.userId);
    expect(other.status, other.text).toBeLessThan(300);
    expect(await isOpen(gate.interruptId)).toBe(false);
  });

  it('a one-approval gate: covering another approver does not let the person who started the run approve by link', async () => {
    const { ws, a, b } = await workspace('link-cover');
    const c = await owner(ws, 'link-cover-c');
    const gate = await autonomyGate(ws, a.userId, [c.userId]);
    for (const to of [a, b]) await createDelegation({ tenantId: ws, fromSubject: c.userId, toSubject: to.userId, createdBy: c.userId, ...windowNow() });

    const own = await linkVote(gate, a.userId);
    expect(own.status, own.text).toBe(403);
    expect(await isOpen(gate.interruptId)).toBe(true);
    const other = await linkVote(gate, b.userId);
    expect(other.status, other.text).toBeLessThan(300);
    expect(await isOpen(gate.interruptId)).toBe(false);
  });

  it('a vote already stored under a key and its issuer\'s own vote are one vote', async () => {
    const { ws, a, b } = await workspace('old-key');
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const { key } = await issueApiKey({ scopes: ['approvals:respond'], tenantId: ws, name: 'old vote', createdBy: a.userId });
    const { approvalId } = await createCampaignSpendApproval({
      tenantId: ws, spendKind: 'budget', platform: 'google', adAccountId: 'acct-1', dailyBudgetMinor: 1000,
      spendIdemKey: `adr1355-${n++}`, proposal: 'Raise the budget', policy: { requiredApprovals: 2 },
    });
    const stored = (gateId: string, reviewerRef: string, at: number): Promise<void> => appendDecision({ gateId, reviewerRef, tenantId: ws, outcome: 'approved', decidedAt: new Date(at).toISOString() });
    await stored(approvalId, `apikey:${key.keyId}`, 1000);
    const own = await claim(a.c, approvalId);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect((await getApproval(approvalId))?.status, 'one person, one vote').toBe('pending');
    expect(await listGateDecisions(approvalId)).toHaveLength(1);
    const other = await claim(b.c, approvalId);
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect((await getApproval(approvalId))?.status).toBe('approved');
    const gateId = `appr:adr1355-old-key-${n++}`;
    await stored(gateId, `apikey:${key.keyId}`, 1000);
    await stored(gateId, a.userId, 2000);
    expect((await tallyDecisions(gateId)).accepts).toEqual([a.userId]);
  });

  it('erasure: one person\'s votes under several ids are still one vote, the newest, and name nobody', async () => {
    const { ws, a, b } = await workspace('erase', `user:legacy-${Date.now()}-${n++}`);
    const { key } = await issueApiKey({ scopes: ['approvals:respond'], tenantId: ws, name: 'old vote', createdBy: a.userId });
    const ids = [a.raw, a.userId, `apikey:${key.keyId}`];
    for (const order of [[a.userId, a.raw], [a.raw, a.userId]]) {
      for (const newest of ids) {
        const gateId = `appr:adr1355-erase-${n++}`;
        for (const reviewerRef of ids) await appendDecision({ gateId, reviewerRef, tenantId: ws, outcome: reviewerRef === newest ? 'approved' : 'rejected', decidedAt: new Date(reviewerRef === newest ? 2000 : 1000).toISOString() });
        await appendDecision({ gateId, reviewerRef: b.userId, tenantId: ws, outcome: 'approved', decidedAt: new Date(1500).toISOString() });
        const before = await tallyDecisions(gateId);
        expect([before.accepts.length, before.rejects.length], 'premise: two people').toEqual([2, 0]);
        for (const id of order) await eraseReviewDecisionsForSubject(ws, id);
        const after = await tallyDecisions(gateId);
        expect(after.accepts, `newest ${newest}`).toHaveLength(2);
        expect(after.accepts).toContain(b.userId);
        expect(after.rejects).toEqual([]);
        const rows = JSON.stringify(await listGateDecisions(gateId));
        for (const id of ids) expect(rows).not.toContain(id);
      }
    }
  });

  it('a user row older than derived ids: that person and a delegate for their provider id are one vote, in either order', async () => {
    const { ws, a, b } = await workspace('legacy', `user:legacy-${Date.now()}-${n++}`);
    expect(a.userId, 'premise: the old row was adopted').toMatch(/^user:legacy-/);
    await bind(a.c, a.userId);
    await enter(a.c, ws);
    const c = await owner(ws, 'legacy-c');
    await createDelegation({ tenantId: ws, fromSubject: a.raw, toSubject: b.userId, createdBy: a.userId, ...windowNow() });
    for (const [first, second] of [[a, b], [b, a]] as const) {
      const { approvalId } = await createCampaignSpendApproval({
        tenantId: ws, spendKind: 'budget', platform: 'google', adAccountId: 'acct-1', dailyBudgetMinor: 1000,
        spendIdemKey: `adr1355-${n++}`, proposal: 'Raise the budget', policy: { requiredApprovals: 2, approverRefs: [a.userId, a.raw, c.userId] },
      });
      for (const voter of [first, second]) {
        const r = await claim(voter.c, approvalId);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      expect((await getApproval(approvalId))?.status, 'one person, one vote').toBe('pending');
      expect(await listGateDecisions(approvalId)).toHaveLength(1);
      const other = await claim(c.c, approvalId);
      expect(other.status, JSON.stringify(other.body)).toBe(200);
      expect((await getApproval(approvalId))?.status).toBe('approved');
    }
    // Two rows already recorded under both ids fold when they are read.
    const gateId = `appr:adr1355-legacy-${n++}`;
    for (const [i, reviewerRef] of [a.userId, a.raw].entries()) await appendDecision({ gateId, reviewerRef, tenantId: ws, outcome: 'approved', decidedAt: new Date(1000 * (i + 1)).toISOString() });
    expect((await tallyDecisions(gateId)).accepts).toEqual([a.raw]);
  });
});
