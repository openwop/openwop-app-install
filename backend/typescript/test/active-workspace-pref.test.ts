/**
 * Server-side last-active-workspace (ADR 0434 Phase 4).
 *
 * The defect: switching workspaces produced exactly ONE side effect — a
 * `Set-Cookie`. Nothing was persisted server-side, and every session-mint path
 * hard-coded `tenantId = personalTenant`. So the active workspace was
 * device-local: switch on your laptop, open the app on your desktop, and you
 * silently landed in your personal tenant looking at different data. That
 * reproduces the "same account, different data on different machines" report
 * with NO failure condition required.
 *
 * The security-critical half is the resolution rule: a stored preference is
 * honored only while the subject is STILL a member. Otherwise a preference set
 * before a revocation would resurrect access at mint time, ahead of the
 * per-request revalidation in the auth middleware.
 *
 * Tracker TST-BG1-25. Red when (probe-witnessed, wave 58): the membership check
 * is skipped, or a throwing check is read as "member"; the personal tenant is
 * sent through the membership check; the read is not keyed on the subject;
 * `clearActiveWorkspaceIfPointingAt` clears unconditionally.
 *
 * ADR 1360 (the second describe, route-level through `createApp`, cookies OFF):
 * a cookieless OIDC bearer lands in the workspace it DELIBERATELY switched to,
 * and the operator-only ensure-root route makes the env key's own tenant
 * enterable. Red when (sabotage-witnessed): the bearer lane skips the
 * membership check for a preference (a removed member still resolves in); an
 * auto-join row is honoured; the preference outranks a selection token; the
 * kill switch is ignored; ensure-root admits a non-operator or another tenant.
 */
import http from 'node:http';
import { isEligibleApprover } from '../src/host/approverResolution.js';
import type { AddressInfo } from 'node:net';
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import {
  clearActiveWorkspace,
  clearActiveWorkspaceIfPointingAt,
  resolveActiveWorkspace,
  invalidateActiveWorkspacePrefCache,
  setActiveWorkspace,
} from '../src/host/activeWorkspacePref.js';
import { createApp } from '../src/index.js';
import { _resetOidcVerifier } from '../src/middleware/auth.js';
import { createOrg } from '../src/host/accessControlService.js';
import { listChain } from '../src/host/auditChainService.js';
import { setGovernancePolicy, __resetMfaCache } from '../src/host/governanceService.js';
import { mintWorkspaceSelection } from '../src/host/workspaceSelectionToken.js';

const SUBJECT = 'oidc:user-1';
const PERSONAL = 'user:abc123';
const SHARED = 'ws:acme';

const isMember = async (): Promise<boolean> => true;
const notMember = async (): Promise<boolean> => false;

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
});
afterEach(async () => {
  await clearActiveWorkspace(SUBJECT);
});

describe('resolveActiveWorkspace', () => {
  it('returns the personal tenant when no preference was ever stored', async () => {
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe(PERSONAL);
  });

  it('restores the stored workspace on a NEW device — the whole point', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    // A fresh mint carries no cookie; resolution is purely server-side.
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe(SHARED);
  });

  it('FAILS CLOSED to the personal tenant when membership was revoked', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    // The user was removed from ws:acme after setting the preference.
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, notMember)).resolves.toBe(PERSONAL);
  });

  it('does not consult membership for the personal tenant itself', async () => {
    await setActiveWorkspace(SUBJECT, PERSONAL, 'switch');
    // A caller is always the implicit owner of their own personal tenant, so the
    // check must not even be ASKED. The result alone cannot show that: a refused
    // check falls back to the personal tenant too (wave 58 `aw-personal` was
    // vacuous on the result-only form), so count the calls.
    let calls = 0;
    const counted = async (): Promise<boolean> => { calls += 1; return false; };
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, counted)).resolves.toBe(PERSONAL);
    expect(calls).toBe(0);
  });

  it('is keyed on SUBJECT — one subject\'s preference never leaks to another', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    await expect(resolveActiveWorkspace('oidc:other-user', PERSONAL, isMember)).resolves.toBe(PERSONAL);
  });

  it('last write wins', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    await setActiveWorkspace(SUBJECT, 'ws:other', 'switch');
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe('ws:other');
  });

  it('clearing returns the subject to their personal tenant', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    await clearActiveWorkspace(SUBJECT);
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe(PERSONAL);
  });

  it('a throwing membership check resolves to the personal tenant, never the stored one', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    const boom = async (): Promise<boolean> => { throw new Error('store down'); };
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, boom)).resolves.toBe(PERSONAL);
  });
});

describe('clearActiveWorkspaceIfPointingAt (IDN-9 — membership removal)', () => {
  it('clears the preference when it points at the workspace they left', async () => {
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    await clearActiveWorkspaceIfPointingAt(SUBJECT, SHARED);
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe(PERSONAL);
  });

  it('PRESERVES a preference pointing at a DIFFERENT workspace', async () => {
    // Losing membership in ws:other must not reset where they work in ws:acme —
    // an unconditional clear would be wrong.
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    await clearActiveWorkspaceIfPointingAt(SUBJECT, 'ws:other');
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe(SHARED);
  });

  it('is a no-op when no preference exists', async () => {
    // Another subject's preference must survive a clear aimed at a subject with none.
    await setActiveWorkspace(SUBJECT, SHARED, 'switch');
    await clearActiveWorkspaceIfPointingAt('oidc:nobody', SHARED);
    await expect(resolveActiveWorkspace('oidc:nobody', PERSONAL, isMember)).resolves.toBe(PERSONAL);
    await expect(resolveActiveWorkspace(SUBJECT, PERSONAL, isMember)).resolves.toBe(SHARED);
  });
});

// ── ADR 1360 — route level: a cookieless OIDC bearer and its deliberate switch ──

describe('ADR 1360 — a cookieless OIDC bearer lands in the workspace it switched to', () => {
  const AUD = 'adr1360-aud';
  const OP = 'adr1360-op-key';          // the env key, scoped to `default`
  const OP_ACME = 'adr1360-acme-key';   // a second env key, scoped to `acme`
  const OP_STAR = 'adr1360-star-key';   // a wildcard env key: no tenant of its own
  const H = '/host/openwop-app';
  const ENV_KEYS = ['OPENWOP_OIDC_ISSUER', 'OPENWOP_OIDC_AUDIENCE', 'OPENWOP_OIDC_JWKS_URL', 'OPENWOP_AUTH_DISABLE_COOKIES',
    'OPENWOP_API_KEYS', 'OPENWOP_API_KEY', 'OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_BEARER_ACTIVE_WORKSPACE_PREF'] as const;
  const saved: Record<string, string | undefined> = {};
  let server: http.Server;
  let issuerServer: http.Server;
  let BASE = '';
  let iss = '';
  let priv: KeyObject;
  const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const mint = (sub: string): string => {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss, aud: AUD, sub, iat: now, exp: now + 300, auth_time: now }))}`;
    return `${input}.${b64url(createSign('sha256').update(input).sign(priv))}`;
  };
  const call = async (token: string, method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: Record<string, any> }> => {
    const r = await fetch(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    // The client keeps no cookie jar: every request is cookieless, whatever a
    // route sets (the switch route still issues one; this host does not read it
    // with OPENWOP_AUTH_DISABLE_COOKIES=true).
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> };
  };
  const active = async (token: string, extra: Record<string, string> = {}): Promise<string> => {
    const r = await call(token, 'GET', `${H}/me/workspaces`, undefined, extra);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return String(r.body.active);
  };
  const addMember = async (sub: string): Promise<string> => {
    const r = await call(OP, 'POST', `${H}/orgs/default/members`, { displayName: sub, subject: `oidc:${sub}`, roles: ['editor'] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return String(r.body.memberId ?? r.body.member?.memberId);
  };

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    priv = privateKey;
    const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] };
    const ia = express();
    ia.get('/.well-known/jwks.json', (_q, r) => r.json(jwks));
    issuerServer = await new Promise<http.Server>((r) => { const x = ia.listen(0, '127.0.0.1', () => r(x)); });
    iss = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}`;
    Object.assign(process.env, {
      OPENWOP_OIDC_ISSUER: iss, OPENWOP_OIDC_AUDIENCE: AUD, OPENWOP_OIDC_JWKS_URL: `${iss}/.well-known/jwks.json`,
      OPENWOP_AUTH_DISABLE_COOKIES: 'true', OPENWOP_API_KEYS: `${OP},${OP_ACME}:acme,${OP_STAR}:*`,
      OPENWOP_STORAGE_DSN: 'memory://', OPENWOP_SESSION_SECRET: 'adr1360-session-secret-at-least-32-characters',
    });
    delete process.env.OPENWOP_API_KEY;
    delete process.env.OPENWOP_BEARER_ACTIVE_WORKSPACE_PREF;
    _resetOidcVerifier();
    invalidateActiveWorkspacePrefCache();
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => issuerServer.close(() => r()));
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    _resetOidcVerifier();
    invalidateActiveWorkspacePrefCache();
  });

  it('ensure-root is operator-only, own-tenant-only, idempotent and audited once', async () => {
    // A signed-in person is refused, even before any root exists.
    const person = await call(mint('adr1360-nobody'), 'POST', `${H}/workspaces/default/ensure-root`, {});
    expect(person.status).toBe(403);
    expect(person.body.details?.reason ?? person.body.reason).toBe('operator_only');
    // The operator key may not name another tenant, and a wildcard key has none.
    const other = await call(OP, 'POST', `${H}/workspaces/acme/ensure-root`, {});
    expect(other.status).toBe(403);
    expect(other.body.details?.reason ?? other.body.reason).toBe('not_own_tenant');
    const star = await call(OP_STAR, 'POST', `${H}/workspaces/default/ensure-root`, {});
    expect(star.status).toBe(403);
    expect(star.body.details?.reason ?? star.body.reason).toBe('not_own_tenant');
    // Before: the member route 404s on `default` (the prototype's blocker).
    expect((await call(OP, 'POST', `${H}/orgs/default/members`, { displayName: 'x', subject: 'oidc:adr1360-early', roles: ['editor'] })).status).toBe(404);
    const first = await call(OP, 'POST', `${H}/workspaces/default/ensure-root`, { name: 'Default' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ workspaceId: 'default', created: true });
    const again = await call(OP, 'POST', `${H}/workspaces/default/ensure-root`, { name: 'Renamed' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ workspaceId: 'default', name: 'Default', created: false });
    const audits = (await listChain('default')).filter((e) => e.kind === 'security.workspace.root-ensured');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.payload).toMatchObject({ workspaceId: 'default', lane: 'env-key' });
  });

  it('ensure-root never repairs: an org row under the id that is not a root answers 409, unchanged', async () => {
    await createOrg({ tenantId: 'elsewhere', orgId: 'acme', createdBy: 'test', name: 'not a root' });
    const r = await call(OP_ACME, 'POST', `${H}/workspaces/acme/ensure-root`, {});
    expect(r.status).toBe(409);
    expect(r.body.details?.reason ?? r.body.reason).toBe('non_root_org');
  });

  it('a deliberate switch moves the cookieless bearer, and its self-issued key lands in the workspace', async () => {
    const sub = 'adr1360-bound';
    const t = mint(sub);
    const personal = await active(t);
    expect(personal).toMatch(/^user:/);
    await addMember(sub);
    expect(await active(t), 'membership alone does not move anyone').toBe(personal);
    const sw = await call(t, 'POST', `${H}/workspaces/default/switch`, {});
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    // A NEW token (a new request with no cookie and no selection header).
    const ws = await call(mint(sub), 'GET', `${H}/me/workspaces`);
    expect(ws.body.active).toBe('default');
    expect(typeof ws.body.selectionToken).toBe('string');
    const key = await call(mint(sub), 'POST', `${H}/developer-keys`, { name: 'adr1360', scopes: ['*'] });
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    expect(key.body.key?.tenantId).toBe('default');
    expect(key.body.key?.createdBy).toBe(`oidc:${sub}`);
    // The key lane never reads a preference: switching the PERSON back leaves
    // the key in the tenant it was issued in.
    expect((await call(mint(sub), 'POST', `${H}/workspaces/${encodeURIComponent(personal)}/switch`, {})).status).toBe(200);
    expect(await active(mint(sub))).toBe(personal);
    expect(await active(String(key.body.token))).toBe('default');
  });

  it('RFC 0256 §C: the person behind an oidc:-issued key is the approver their own bearer reviews as (and no one else is)', async () => {
    // A key minted while unbound keeps the raw `oidc:<sub>` issuer (asserted in the
    // case above), and the untrusted-write hold names that issuer. The same person's
    // bearer reviews as `user:<id>`; the trust-approver bound leg measured 403 here.
    const sub = 'adr1360-approver';
    const other = 'adr1360-not-the-approver';
    await addMember(sub);
    expect((await call(mint(sub), 'POST', `${H}/workspaces/default/switch`, {})).status).toBe(200);
    const key = await call(mint(sub), 'POST', `${H}/developer-keys`, { name: 'approver', scopes: ['*'] });
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    const issuer = String(key.body.key?.createdBy);
    expect(issuer).toBe(`oidc:${sub}`);
    const me = await call(mint(sub), 'GET', `${H}/users/me`);
    const them = await call(mint(other), 'GET', `${H}/users/me`);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(them.status, JSON.stringify(them.body)).toBe(200);
    const mine = String(me.body.userId);
    expect(mine).toMatch(/^user:/);
    expect(mine).not.toBe(issuer);
    expect((await isEligibleApprover(mine, { approverRefs: [issuer] }, { tenantId: 'default' })).eligible).toBe(true);
    expect((await isEligibleApprover(String(them.body.userId), { approverRefs: [issuer] }, { tenantId: 'default' })).eligible).toBe(false);
  });

  it('a removed member falls back to personal on the next request, and the stale preference is dropped', async () => {
    const sub = 'adr1360-removed';
    const memberId = await addMember(sub);
    const personal = await active(mint(sub));
    expect((await call(mint(sub), 'POST', `${H}/workspaces/default/switch`, {})).status).toBe(200);
    expect(await active(mint(sub))).toBe('default');
    expect((await call(OP, 'DELETE', `${H}/orgs/default/members/${encodeURIComponent(memberId)}`)).status).toBeLessThan(300);
    // Removal already clears a preference on THIS instance. Another instance's
    // switch (or a write that raced the removal) can leave one behind, so put
    // it back: the lane must still refuse it, on membership, every request.
    await setActiveWorkspace(`oidc:${sub}`, 'default', 'switch');
    expect(await active(mint(sub))).toBe(personal);
    // D2 — a definite non-member's row is dropped (the next read finds none).
    invalidateActiveWorkspacePrefCache();
    expect(await resolveActiveWorkspace(`oidc:${sub}`, personal, isMember)).toBe(personal);
  });

  it('an auto-join preference never moves a bearer, even for a real member (user decision, ADR 1360 D9)', async () => {
    const sub = 'adr1360-autojoined';
    await addMember(sub);
    const personal = await active(mint(sub));
    await setActiveWorkspace(`oidc:${sub}`, 'default', 'auto-join');
    expect(await active(mint(sub))).toBe(personal);
    // …and the same row, once deliberate, does.
    await setActiveWorkspace(`oidc:${sub}`, 'default', 'switch');
    expect(await active(mint(sub))).toBe('default');
  });

  it('a selection token outranks the preference', async () => {
    const sub = 'adr1360-precedence';
    await addMember(sub);
    const personal = await active(mint(sub));
    const own = await call(mint(sub), 'POST', `${H}/workspaces`, { name: 'Second' });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const second = String(own.body.workspaceId);
    expect((await call(mint(sub), 'POST', `${H}/workspaces/default/switch`, {})).status).toBe(200);
    expect(await active(mint(sub))).toBe('default');
    const token = mintWorkspaceSelection(personal, second);
    expect(await active(mint(sub), { 'x-openwop-workspace-selection': token })).toBe(second);
  });

  it('the kill switch restores the old lane, read per request', async () => {
    const sub = 'adr1360-killswitch';
    await addMember(sub);
    const personal = await active(mint(sub));
    expect((await call(mint(sub), 'POST', `${H}/workspaces/default/switch`, {})).status).toBe(200);
    process.env.OPENWOP_BEARER_ACTIVE_WORKSPACE_PREF = 'off';
    try {
      expect(await active(mint(sub))).toBe(personal);
    } finally {
      delete process.env.OPENWOP_BEARER_ACTIVE_WORKSPACE_PREF;
    }
    expect(await active(mint(sub))).toBe('default');
  });

  it('a preference into an MFA workspace refuses a non-MFA bearer, and the way back stays open (R6)', async () => {
    const sub = 'adr1360-mfa';
    const personal = await active(mint(sub));
    const own = await call(mint(sub), 'POST', `${H}/workspaces`, { name: 'Strict' });
    const strict = String(own.body.workspaceId);
    expect((await call(mint(sub), 'POST', `${H}/workspaces/${encodeURIComponent(strict)}/switch`, {})).status).toBe(200);
    await setGovernancePolicy(strict, { requireMfa: true }, 'test');
    __resetMfaCache();
    try {
      const refused = await call(mint(sub), 'GET', `${H}/developer-keys`);
      expect(refused.status).toBe(401);
      expect(refused.body.details?.reason).toBe('mfa_required');
      // The exempt list, and switching back, still work.
      expect(await active(mint(sub))).toBe(strict);
      expect((await call(mint(sub), 'POST', `${H}/workspaces/${encodeURIComponent(personal)}/switch`, {})).status).toBe(200);
      expect((await call(mint(sub), 'GET', `${H}/developer-keys`)).status).toBe(200);
    } finally {
      await setGovernancePolicy(strict, { requireMfa: false }, 'test');
      __resetMfaCache();
    }
  });
});
