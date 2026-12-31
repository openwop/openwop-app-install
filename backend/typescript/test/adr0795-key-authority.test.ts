/**
 * ADR 0795 D1 — a key's authority is its ISSUER's, filtered by what the key
 * DECLARED, in every resolver. Before this, the three resolvers were handed
 * `apikey:<keyId>` and answered as for an unknown stranger: nothing — or, in
 * demo mode on a single-principal tenant, OWNER (and `resolveTenantLevelScopes`
 * answered owner for a single-principal tenant in ANY mode).
 *
 * Service-level on purpose: these three functions are what the 100+ vendor
 * route checks call. The route-level witness is `adr0795-key-policy.test.ts`.
 *
 * TST-BKA-1. Red when: a delegation from another tenant is honoured; a
 * declaration does not narrow; a declaration can exceed its issuer; a shared
 * workspace's issuer is not resolved (the personal-tenant owner shortcut taken
 * everywhere); a rotated-out operator key still mints owners; a key issued by a
 * key, a revoked key, or an expired/unparseable-expiry key resolves; `report`
 * returns the new answer; the tenant-level or scopes-union resolver skips the
 * delegation path; the issuer's removal does not revoke the key. In a personal
 * workspace: red when anyone but its owner gets the owner's answer without a row, when a
 * key holds more than its maker, or when the owner is missed under either spelling.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import {
  assertOrgScope,
  createGroup,
  createMember,
  createOrg,
  delegationIssuerIsLive,
  deleteMember,
  resolveEffectiveAccess,
  resolveSubjectScopesUnion,
  resolveTenantLevelScopes,
} from '../src/host/accessControlService.js';
import { __issueUndeclaredLegacyKeyForTest, issueApiKey, rotateApiKey, revokeApiKey, verifyApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { isListedSuperadmin, isSuperadmin } from '../src/host/superadmin.js';
import { credentialScopesIn } from '../src/host/protocolAuthorization.js';
import { mayViewApproval } from '../src/host/approvalAudience.js';
import { durableUserIdForOidcSubject, personalTenantForSubject } from '../src/host/oidcSubjectHome.js';
import { createUser, resolveCanonicalUserForTenant, setUserStatus } from '../src/features/users/usersService.js';
import { envKeyPrincipalId } from '../src/middleware/envKeyPrincipal.js';

const PERSONAL = 'user:adr0795personal';
const SHARED = 'ws:adr0795-shared';
const ADMIN = { callerSubject: 'x', isAdmin: true } as const;
let server: http.Server;
let BASE = '';
const saved: Record<string, string | undefined> = {};
const ENV = ['OPENWOP_DEMO_MODE', 'OPENWOP_KEY_AUTHORITY', 'OPENWOP_API_KEYS', 'OPENWOP_OIDC_ISSUER', 'OPENWOP_OIDC_AUDIENCE'] as const;

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'adr0795', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await createMember({ orgId: PERSONAL, tenantId: PERSONAL, displayName: 'Owner', subject: 'user:owner', roles: ['owner'] });
}, 120_000);
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

async function mint(tenantId: string, createdBy: string, scopes?: string[], expiresAt?: string): Promise<{ subject: string; keyId: string; token: string }> {
  // #6053 — no scopes means a LEGACY undeclared key, which `issueApiKey` no longer mints.
  const base = { tenantId, name: 'k', createdBy, ...(expiresAt ? { expiresAt } : {}) };
  const { key, token } = scopes ? await issueApiKey({ ...base, scopes }) : await __issueUndeclaredLegacyKeyForTest(base);
  return { subject: `apikey:${key.keyId}`, keyId: key.keyId, token };
}

describe('ADR 0795 D1 — demo mode, a personal workspace (the production posture)', () => {
  it('a key that declares workspace:read holds exactly that — not OWNER', async () => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    const k = await mint(PERSONAL, 'user:owner', ['workspace:read']);
    const access = await resolveEffectiveAccess(PERSONAL, { subject: k.subject });
    expect(access.scopes).toEqual(['workspace:read']);
    expect(access.roles, 'a delegation holds scopes, not roles').toEqual([]);
    expect((await resolveTenantLevelScopes(PERSONAL, k.subject)).scopes).toEqual(['workspace:read']);
    expect((await resolveSubjectScopesUnion(PERSONAL, k.subject)).scopes).toEqual(['workspace:read']);
  });

  it('a key that declares only protocol scopes holds no workspace scope at all', async () => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    const k = await mint(PERSONAL, 'user:owner', ['runs:create', 'runs:read']);
    const access = await resolveEffectiveAccess(PERSONAL, { subject: k.subject });
    // Exactly the declared protocol scopes the owner holds — and nothing else.
    expect([...access.scopes].sort()).toEqual(['runs:create', 'runs:read']);
    expect(access.scopes).not.toContain('workspace:read');
  });

  it('an undeclared key holds what its issuer holds (the owner of a personal workspace)', async () => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    const k = await mint(PERSONAL, 'user:owner');
    const access = await resolveEffectiveAccess(PERSONAL, { subject: k.subject });
    expect(access.scopes).toContain('workspace:write');
    expect(access.roles).toEqual(['owner']);
  });

  it.each([
    ['revoked', async () => { const k = await mint(PERSONAL, 'user:owner'); await revokeApiKey(PERSONAL, k.keyId, ADMIN); return k.subject; }],
    ['expired', async () => (await mint(PERSONAL, 'user:owner', undefined, '2020-01-01T00:00:00Z')).subject],
    ['with an unparseable expiry', async () => (await mint(PERSONAL, 'user:owner', undefined, 'tomorrow')).subject],
    ['unknown', async () => 'apikey:dk:does-not-exist'],
    ['issued by another key', async () => (await mint(PERSONAL, 'apikey:dk:parent')).subject],
  ])('a key that is %s holds nothing, in every resolver, even in demo mode', async (_l, make) => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    const subject = await make();
    expect((await resolveEffectiveAccess(PERSONAL, { subject })).scopes).toEqual([]);
    expect((await resolveTenantLevelScopes(PERSONAL, subject)).scopes).toEqual([]);
    expect((await resolveSubjectScopesUnion(PERSONAL, subject)).scopes).toEqual([]);
  });

  it('a key is worth nothing in a tenant other than its own', async () => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    const k = await mint(PERSONAL, 'user:owner');
    expect((await resolveEffectiveAccess('user:someone-else', { subject: k.subject })).scopes).toEqual([]);
    expect((await resolveTenantLevelScopes('default', k.subject)).scopes).toEqual([]);
  });
});

// ADR 0815 D1b — a `ws:` workspace's tenant-wide authority is its ROOT membership,
// so these orgs are the workspace roots (`orgId === tenantId`), the shape
// `createWorkspace` makes; a root-less `ws:` tenant has no one in it.
describe('ADR 0795 D1 / D6 — a shared workspace: the key follows its issuer', () => {
  it('holds the issuer’s member scopes, narrowed; and loses them when the issuer is removed', async () => {
    const org = await createOrg({ tenantId: SHARED, orgId: SHARED, createdBy: 'user:founder', name: 'Shared' });
    const m = await createMember({ orgId: org.orgId, tenantId: SHARED, displayName: 'Ed', subject: 'user:ed', roles: ['editor'] });
    const wide = await mint(SHARED, 'user:ed');
    const narrow = await mint(SHARED, 'user:ed', ['workspace:read']);

    const edsOwn = (await resolveEffectiveAccess(SHARED, { subject: 'user:ed' })).scopes;
    expect(edsOwn).toContain('workspace:write');
    expect((await resolveEffectiveAccess(SHARED, { subject: wide.subject })).scopes.sort()).toEqual([...edsOwn].sort());
    expect((await resolveEffectiveAccess(SHARED, { subject: narrow.subject })).scopes).toEqual(['workspace:read']);
    expect((await resolveSubjectScopesUnion(SHARED, narrow.subject)).scopes).toEqual(['workspace:read']);

    // Double guard: the removal REVOKES the key (D6 — `revokeKeysIssuedBy`,
    // `features/developer-keys/apiKeyService.ts`, via `notifyIssuerRemoved`) AND
    // every resolver re-reads the issuer's membership (D1 — `viaDelegation` →
    // `direct(d.issuer)`, `host/accessControlService.ts`). They live in two files,
    // so no single edit breaks both. Each is witnessed on its own: D6 by the
    // revocation asserted here, D1 by the non-member case below.
    await deleteMember(m.memberId);
    expect(await verifyApiKey(wide.token), 'the issuer’s removal revoked the key itself').toBeNull();
    expect((await resolveEffectiveAccess(SHARED, { subject: wide.subject })).scopes).toEqual([]);
    expect((await resolveSubjectScopesUnion(SHARED, wide.subject)).scopes).toEqual([]);
    expect((await resolveTenantLevelScopes(SHARED, wide.subject)).scopes).toEqual([]);
  });

  it('a key cannot hold a scope its issuer does not, whatever it declares', async () => {
    const org = await createOrg({ tenantId: 'ws:adr0795-viewer', orgId: 'ws:adr0795-viewer', createdBy: 'user:founder', name: 'V' });
    await createMember({ orgId: org.orgId, tenantId: 'ws:adr0795-viewer', displayName: 'Vi', subject: 'user:vi', roles: ['viewer'] });
    const k = await mint('ws:adr0795-viewer', 'user:vi', ['workspace:read', 'workspace:write', 'host:members:manage']);
    const scopes = (await resolveEffectiveAccess('ws:adr0795-viewer', { subject: k.subject })).scopes;
    expect(scopes).toContain('workspace:read');
    expect(scopes).not.toContain('workspace:write');
    expect(scopes).not.toContain('host:members:manage');
  });

  it('an operator-issued key resolves as the tenant’s own principal, narrowed — while that env key is still configured', async () => {
    const OP_KEY = 'abcd1234-rest-of-the-operator-key';
    const k = await mint('ws:adr0795-op', envKeyPrincipalId(OP_KEY), ['workspace:read']);
    // ADR 1045 (CHAN-F14): a key minted under the LEGACY id (`bearer:` + the
    // env key's first 8 characters) is nobody, even while that env key is
    // configured. The legacy match was deleted; prod's stored ids were rewritten.
    const legacy = await mint('ws:adr0795-op', `bearer:${OP_KEY.slice(0, 8)}`, ['workspace:read']);
    // `<key>:ws:<id>` splits on the LAST colon (key `…:ws`, tenant `adr0795-op`),
    // so an env key cannot be configured for a `ws:` tenant at all; only the
    // wildcard reaches one. ADR 1045 (TST-FUD-GC-1 follow-up) binds this reader
    // to the delegation's tenant, which the mis-parsed config no longer passed.
    process.env.OPENWOP_API_KEYS = `${OP_KEY}:*`;
    expect((await resolveEffectiveAccess('ws:adr0795-op', { subject: k.subject })).scopes).toEqual(['workspace:read']);
    expect((await resolveEffectiveAccess('ws:adr0795-op', { subject: legacy.subject })).scopes, 'a legacy bearer:<8> issuer matches nothing').toEqual([]);
    // Rotated out: what it minted must not stay the tenant's own principal.
    process.env.OPENWOP_API_KEYS = 'some-other-key:*';
    expect((await resolveEffectiveAccess('ws:adr0795-op', { subject: k.subject })).scopes).toEqual([]);
  });

  it('in a SHARED workspace the issuer is actually resolved: a non-member’s key holds nothing', async () => {
    // The personal-workspace cases above pass through the single-principal
    // shortcut and never read the issuer. This one has no shortcut to hide in.
    const org = await createOrg({ tenantId: 'ws:adr0795-resolve', orgId: 'ws:adr0795-resolve', createdBy: 'user:founder', name: 'R' });
    await createMember({ orgId: org.orgId, tenantId: 'ws:adr0795-resolve', displayName: 'In', subject: 'user:in', roles: ['viewer'] });
    const stranger = await mint('ws:adr0795-resolve', 'user:not-in');
    const member = await mint('ws:adr0795-resolve', 'user:in');
    expect((await resolveEffectiveAccess('ws:adr0795-resolve', { subject: stranger.subject })).scopes).toEqual([]);
    expect((await resolveEffectiveAccess('ws:adr0795-resolve', { subject: member.subject })).scopes).toContain('workspace:read');
  });
});

describe('ADR 0795 — the switch', () => {
  it('report and off read the key id itself, which is nobody', async () => {
    const k = await mint(PERSONAL, 'user:owner', ['workspace:read']);
    process.env.OPENWOP_DEMO_MODE = 'true';
    for (const mode of ['report', 'off']) {
      process.env.OPENWOP_KEY_AUTHORITY = mode;
      const access = await resolveEffectiveAccess(PERSONAL, { subject: k.subject });
      expect(access, mode).toMatchObject({ roles: [], scopes: [] });
    }
    process.env.OPENWOP_KEY_AUTHORITY = 'enforce';
    expect((await resolveEffectiveAccess(PERSONAL, { subject: k.subject })).scopes).toEqual(['workspace:read']);
  });

  it('a person is resolved by the same rule with or without keys (CONTROL)', async () => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    expect((await resolveEffectiveAccess(PERSONAL, { subject: 'user:owner' })).roles).toEqual(['owner']);
    delete process.env.OPENWOP_DEMO_MODE;
    expect((await resolveEffectiveAccess(SHARED, { subject: 'user:stranger' })).scopes).toEqual([]);
  });
});

describe('ADR 0508 correction — a personal workspace answers by membership', () => {
  let n = 0;
  const NONE = { roles: [], scopes: [] };
  /** The production posture: demo mode on, one identity provider. */
  function posture(): void {
    process.env.OPENWOP_DEMO_MODE = 'true';
    process.env.OPENWOP_OIDC_ISSUER = 'https://idp.personal.test';
    process.env.OPENWOP_OIDC_AUDIENCE = 'personal';
  }
  /** A person's own workspace with two clients and no member row for them. */
  async function workspace(): Promise<{ T: string; oidc: string; user: string; a: string; b: string }> {
    posture();
    const oidc = `oidc:pw-${n++}`;
    const T = personalTenantForSubject(oidc)!;
    const user = (await resolveCanonicalUserForTenant({ homeTenant: T, principalId: oidc, source: 'oidc' })).userId;
    const a = (await createOrg({ tenantId: T, createdBy: T, name: 'A' })).orgId;
    const b = (await createOrg({ tenantId: T, createdBy: T, name: 'B' })).orgId;
    return { T, oidc, user, a, b };
  }
  const member = (T: string, orgId: string, subject: string, role: string) =>
    createMember({ orgId, tenantId: T, displayName: subject, subject, roles: [role] });

  it('its own person is the owner in every client, with and without rows, under both ids', async () => {
    const w = await workspace();
    const everywhere = async (): Promise<void> => {
      for (const subject of [w.user, w.oidc]) {
        expect((await resolveEffectiveAccess(w.T, { subject, orgId: w.b })).roles, subject).toEqual(['owner']);
        expect((await resolveTenantLevelScopes(w.T, subject)).scopes, subject).toContain('host:org:manage');
      }
    };
    await everywhere();
    await member(w.T, w.a, w.user, 'owner');
    await everywhere();
  });

  it('an account that is not the derived id, and one whose workspace has no pointer yet, are still its person', async () => {
    posture();
    const adoptedHome = personalTenantForSubject(`oidc:pw-adopted-${n}`)!;
    const adopted = await createUser({ tenantId: adoptedHome, principalId: `legacy:${n}` });
    await resolveCanonicalUserForTenant({ homeTenant: adoptedHome, principalId: `oidc:pw-adopted-${n}`, source: 'oidc' });
    expect((await resolveTenantLevelScopes(adoptedHome, adopted.userId)).basis).toBe('tenant-owner');

    const oidc = `oidc:pw-unpointed-${n++}`;
    const T = personalTenantForSubject(oidc)!;
    const bound = await createUser({ tenantId: T, principalId: oidc, source: 'oidc' });
    expect(bound.userId).toBe(durableUserIdForOidcSubject(oidc));
    expect((await resolveTenantLevelScopes(T, bound.userId)).basis).toBe('tenant-owner');
    // Another account filed in the same workspace is not its person.
    const other = await createUser({ tenantId: T, principalId: 'demo:coworker' });
    expect((await resolveTenantLevelScopes(T, other.userId)).basis).toBe('none');
  });

  it('a disabled account is nobody there', async () => {
    const w = await workspace();
    // The usual shape: the person holds an owner row on their own root. A second owner stays one.
    await member(w.T, w.T, w.user, 'owner');
    await member(w.T, w.T, 'user:co-owner', 'owner');
    expect((await resolveEffectiveAccess(w.T, { subject: w.user, orgId: w.a })).roles, 'CONTROL').toEqual(['owner']);
    await setUserStatus(w.user, 'disabled', { reason: 'admin' });
    for (const subject of [w.user, w.oidc]) expect(await resolveEffectiveAccess(w.T, { subject, orgId: w.a }), subject).toMatchObject(NONE);
    expect((await resolveEffectiveAccess(w.T, { subject: 'user:co-owner', orgId: w.a })).roles).toEqual(['owner']);

    // Disabled before the account's first visit: its workspace has no pointer to it yet.
    const early = `oidc:pw-early-${n++}`;
    const T = personalTenantForSubject(early)!;
    const { userId } = await createUser({ tenantId: T, principalId: early, source: 'oidc' });
    const { orgId } = await createOrg({ tenantId: T, createdBy: T, name: 'A' });
    const roles = async (subject: string) => (await resolveEffectiveAccess(T, { subject, orgId })).roles;
    expect([await roles(userId), await roles(early)], 'CONTROL').toEqual([['owner'], ['owner']]);
    await setUserStatus(userId, 'disabled', { reason: 'admin' });
    expect([await roles(userId), await roles(early)]).toEqual([[], []]);
  });

  it('an operator key owns `default` while it is configured for it, in any mode; a role given to it decides instead', async () => {
    const [forDefault, forAll, elsewhere] = ['op-default-key', 'op-all-key', 'op-other-key'];
    const roles = async (key: string, orgId?: string): Promise<string[]> =>
      (await resolveEffectiveAccess('default', { subject: envKeyPrincipalId(key), ...(orgId ? { orgId } : {}) })).roles;
    const org = await createOrg({ tenantId: 'default', createdBy: 'system', name: 'Default client' });
    process.env.OPENWOP_API_KEYS = `${forDefault}:default,${forAll}:*,${elsewhere}:acme`;
    for (const demo of ['true', 'false']) {
      process.env.OPENWOP_DEMO_MODE = demo;
      for (const key of [forDefault, forAll]) expect([await roles(key), await roles(key, org.orgId)], `${key} demo=${demo}`).toEqual([['owner'], ['owner']]);
      expect(await roles(elsewhere), 'a key for another tenant').toEqual([]);
      expect((await resolveEffectiveAccess('default', { subject: 'user:stranger' })).roles, 'a person there needs a role').toEqual([]);
    }
    const row = await member('default', 'default', envKeyPrincipalId(forDefault), 'viewer');
    expect(await roles(forDefault)).toEqual(['viewer']);
    await deleteMember(row.memberId);
    process.env.OPENWOP_API_KEYS = `${forAll}:*`;
    expect(await roles(forDefault), 'no longer configured').toEqual([]);
  });

  it('the owner role on the root counts everywhere, directly or through a group; a lesser root role does not', async () => {
    const w = await workspace();
    await member(w.T, w.T, 'user:co-owner', 'owner');
    const viaGroup = await member(w.T, w.T, 'user:group-owner', 'viewer');
    await createGroup({ orgId: w.T, tenantId: w.T, name: 'Owners', roles: ['owner'], memberIds: [viaGroup.memberId] });
    await member(w.T, w.T, 'user:root-admin', 'admin');
    await member(w.T, w.a, 'user:client-owner', 'owner');
    const inB = async (subject: string): Promise<string[]> => (await resolveEffectiveAccess(w.T, { subject, orgId: w.b })).roles;
    expect(await inB('user:co-owner')).toEqual(['owner']);
    expect(await inB('user:group-owner')).toEqual(['owner']);
    expect(await inB('user:root-admin')).toEqual([]);
    expect(await inB('user:client-owner'), 'an owner of one client is not the workspace owner').toEqual([]);
  });

  it.each(['viewer', 'admin'])('a client’s %s has that role there and nothing in another client', async (role) => {
    const w = await workspace();
    await member(w.T, w.a, 'user:pw-member', role);
    expect((await resolveEffectiveAccess(w.T, { subject: 'user:pw-member', orgId: w.a })).roles).toEqual([role]);
    expect(await resolveEffectiveAccess(w.T, { subject: 'user:pw-member', orgId: w.b })).toMatchObject(NONE);
    await expect(assertOrgScope(w.T, 'user:pw-member', w.b, 'workspace:read')).rejects.toMatchObject({ code: 'forbidden_scope' });
  });

  it('a key holds what its maker holds, in every resolver; the owner’s key holds the owner’s', async () => {
    const w = await workspace();
    await member(w.T, w.a, 'user:pw-viewer', 'viewer');
    const theirs = await mint(w.T, 'user:pw-viewer', ['*']);
    expect((await resolveEffectiveAccess(w.T, { subject: theirs.subject, orgId: w.a })).roles).toEqual(['viewer']);
    expect(await resolveEffectiveAccess(w.T, { subject: theirs.subject, orgId: w.b })).toMatchObject(NONE);
    for (const level of [await resolveTenantLevelScopes(w.T, theirs.subject), await resolveSubjectScopesUnion(w.T, theirs.subject)]) {
      expect(level.scopes).toContain('workspace:read');
      expect(level.scopes).not.toContain('workspace:write');
    }
    for (const maker of [w.user, w.oidc]) {
      const own = await mint(w.T, maker, ['*']);
      expect((await resolveEffectiveAccess(w.T, { subject: own.subject, orgId: w.b })).scopes, maker).toContain('host:org:manage');
      expect((await resolveSubjectScopesUnion(w.T, own.subject)).scopes, maker).toContain('host:org:manage');
      const narrow = await mint(w.T, maker, ['workspace:read']);
      expect((await resolveEffectiveAccess(w.T, { subject: narrow.subject, orgId: w.b })).scopes, maker).toEqual(['workspace:read']);
    }
  });

  it('saving a workflow with a key asks for its maker’s role', async () => {
    const w = await workspace();
    await member(w.T, w.a, 'user:pw-reader', 'viewer');
    const save = async (createdBy: string): Promise<number> => {
      const { token } = await mint(w.T, createdBy, ['*']);
      const workflowId = `wf.personal.${n++}`;
      const res = await fetch(`${BASE}/host/openwop-app/workflows`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ workflowId, nodes: [{ nodeId: 'a', typeId: 'core.noop' }], edges: [] }),
      });
      await res.arrayBuffer();
      return res.status;
    };
    expect(await save('user:pw-reader')).toBe(403);
    expect(await save(w.user)).toBe(201);
  });

  it('a removed member is nobody: not by name on a stored row, and not through a key', async () => {
    const w = await workspace();
    const row = { kind: 'funnel-publish', orgId: w.a } as const;
    const m = await member(w.T, w.a, 'user:pw-leaver', 'editor');
    const live = await mint(w.T, 'user:pw-leaver', ['*']);
    expect(await mayViewApproval(w.T, 'user:pw-leaver', row)).toBe(true);
    expect(await delegationIssuerIsLive(w.T, live.subject)).toBe(true);
    await deleteMember(m.memberId);
    expect(await mayViewApproval(w.T, 'user:pw-leaver', row)).toBe(false);
    expect(await mayViewApproval(w.T, w.user, row), 'the owner still sees it').toBe(true);
    expect((await resolveTenantLevelScopes(w.T, 'user:pw-leaver')).basis).toBe('none');
    // The removal revoked `live`. A key record that outlived it is dead by the same rule.
    const outlived = await mint(w.T, 'user:pw-leaver', ['*']);
    expect(await delegationIssuerIsLive(w.T, outlived.subject)).toBe(false);
    expect((await resolveSubjectScopesUnion(w.T, outlived.subject)).scopes).toEqual([]);
    expect(await delegationIssuerIsLive(w.T, (await mint(w.T, w.user, ['*'])).subject)).toBe(true);
  });

  it('an anonymous visitor still owns their own sandbox (CONTROL)', async () => {
    posture();
    const T = `anon:pw-${n++}`;
    expect((await resolveEffectiveAccess(T, { subject: 'session:pw' })).roles).toEqual(['owner']);
    expect((await resolveTenantLevelScopes(T, 'session:pw')).basis).toBe('tenant-owner');
  });
});

// ADR 0270 (issue 7227) — a key limited to some orgs.
describe('a key limited to organizations', () => {
  const H = '/host/openwop-app';
  const call = async (token: string, path: string, method = 'GET', body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as { code?: string; details?: { code?: string }; key?: { orgIds?: string[] }; previous?: unknown } };
  };
  const codeOf = (b: { code?: string; details?: { code?: string } }) => b.details?.code ?? b.code;

  it('works in its own org and holds nothing anywhere else, in every resolver', async () => {
    const T = 'ws:adr0270-orgs';
    const [a, b] = [await createOrg({ tenantId: T, name: 'A', createdBy: 'user:iss' }), await createOrg({ tenantId: T, name: 'B', createdBy: 'user:iss' })];
    for (const orgId of [T, a.orgId, b.orgId]) await createMember({ tenantId: T, orgId, subject: 'user:iss', displayName: 'I', roles: ['owner'] });
    const { key, token } = await issueApiKey({ tenantId: T, name: 'k', createdBy: 'user:iss', scopes: ['workspace:read', 'workspace:write'], orgIds: [a.orgId] });
    const subject = `apikey:${key.keyId}`;
    expect((await resolveEffectiveAccess(T, { subject, orgId: a.orgId })).scopes).toContain('workspace:write');
    expect((await resolveEffectiveAccess(T, { subject, orgId: b.orgId })).scopes).toEqual([]);
    expect((await resolveEffectiveAccess(T, { subject })).scopes).toEqual([]);
    expect((await resolveTenantLevelScopes(T, subject)).scopes).toEqual([]);
    expect((await resolveSubjectScopesUnion(T, subject)).scopes).toEqual([]);

    const own = await call(token, `${H}/orgs/${a.orgId}/members`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    // Another org, no org, the protocol, MCP, and spellings of a path that only look like its own.
    for (const [method, path] of [
      ['GET', `${H}/orgs/${b.orgId}/members`], ['GET', `${H}/orgs`], ['GET', `${H}/agents`], ['GET', '/runs'], ['POST', `${H}/mcp`],
      ['GET', `${H}/orgs/${a.orgId}x/members`], ['GET', `${H}/orgs/${b.orgId}/orgs/${a.orgId}`], ['GET', `${H}/orgs/${a.orgId}%2F..%2F${b.orgId}/members`],
      ['GET', `${H}/agents?orgId=${a.orgId}`],
    ] as const) {
      const r = await call(token, path, method, method === 'POST' ? { orgId: a.orgId } : undefined);
      expect([r.status, codeOf(r.body)], `${method} ${path}`).toEqual([403, 'key_org_bound']);
    }
    // CONTROL: the same key without the limit reaches the other org.
    const free = await issueApiKey({ tenantId: T, name: 'k2', createdBy: 'user:iss', scopes: ['workspace:read'] });
    expect((await call(free.token, `${H}/orgs/${b.orgId}/members`)).status).toBe(200);
    // Declaring everything widens nothing: not host administration, not the workspace-wide scopes.
    const star = await issueApiKey({ tenantId: T, name: 'k4', createdBy: 'user:iss', scopes: ['*'], orgIds: [a.orgId] });
    await createMember({ tenantId: T, orgId: b.orgId, subject: 'user:only-b', displayName: 'Only B', roles: ['viewer'] });
    process.env.OPENWOP_SUPERADMIN_TENANTS = T;
    try {
      const as = (auth: Record<string, unknown>) => ({ tenantId: T, principal: { principalId: `apikey:${star.key.keyId}`, tenants: [T], token: '', auth: { kind: 'api-key', issuer: 'user:iss', scopes: ['*'], ...auth } } }) as unknown as Parameters<typeof isSuperadmin>[0];
      expect([isSuperadmin(as({})), isListedSuperadmin(as({}))], 'control: without the limit').toEqual([true, true]);
      expect([isSuperadmin(as({ orgIds: [a.orgId] })), isListedSuperadmin(as({ orgIds: [a.orgId] }))]).toEqual([false, false]);
      expect(await credentialScopesIn(as({ orgIds: [a.orgId] }).principal!, T, undefined)).toEqual([]);
      const people = await call(star.token, `${H}/orgs/${a.orgId}/member-candidates`);
      expect(JSON.stringify(people.body), 'a person who is only in the other org').not.toContain('only-b');
      expect((await call(star.token, `${H}/orgs/${a.orgId}/members/add-existing`, 'POST', { subject: 'user:only-b', roles: ['owner'] })).status).toBeGreaterThanOrEqual(400);
    } finally { delete process.env.OPENWOP_SUPERADMIN_TENANTS; }
    // Rotation keeps the limit, and an empty list is never "no limit".
    expect((await rotateApiKey(T, key.keyId, ADMIN, { rotatedBy: 'user:iss' }))!.key.orgIds).toEqual([a.orgId]);
    await expect(issueApiKey({ tenantId: T, name: 'k3', createdBy: 'user:iss', scopes: ['*'], orgIds: [] })).rejects.toMatchObject({ code: 'validation_error' });
  });
});
