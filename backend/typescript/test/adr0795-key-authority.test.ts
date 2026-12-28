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
 * delegation path; the issuer's removal does not revoke the key.
 */
import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import {
  createMember,
  createOrg,
  deleteMember,
  resolveEffectiveAccess,
  resolveSubjectScopesUnion,
  resolveTenantLevelScopes,
} from '../src/host/accessControlService.js';
import { __issueUndeclaredLegacyKeyForTest, issueApiKey, rotateApiKey, revokeApiKey, verifyApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { isListedSuperadmin, isSuperadmin } from '../src/host/superadmin.js';
import { credentialScopesIn } from '../src/host/protocolAuthorization.js';
import { envKeyPrincipalId } from '../src/middleware/envKeyPrincipal.js';

const PERSONAL = 'user:adr0795personal';
const SHARED = 'ws:adr0795-shared';
const ADMIN = { callerSubject: 'x', isAdmin: true } as const;
let server: http.Server;
const saved: Record<string, string | undefined> = {};
const ENV = ['OPENWOP_DEMO_MODE', 'OPENWOP_KEY_AUTHORITY', 'OPENWOP_API_KEYS'] as const;

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'adr0795', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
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
  it('report returns the pre-ADR answer (and changes nothing); off does too', async () => {
    const k = await mint(PERSONAL, 'user:owner', ['workspace:read']);
    process.env.OPENWOP_DEMO_MODE = 'true';
    for (const mode of ['report', 'off']) {
      process.env.OPENWOP_KEY_AUTHORITY = mode;
      const access = await resolveEffectiveAccess(PERSONAL, { subject: k.subject });
      expect(access.roles, mode).toEqual(['owner']); // the hole, as it was
    }
    process.env.OPENWOP_KEY_AUTHORITY = 'enforce';
    expect((await resolveEffectiveAccess(PERSONAL, { subject: k.subject })).roles).toEqual([]);
  });

  it('a person is resolved exactly as before (CONTROL)', async () => {
    process.env.OPENWOP_DEMO_MODE = 'true';
    expect((await resolveEffectiveAccess(PERSONAL, { subject: 'user:anyone' })).roles).toEqual(['owner']);
    delete process.env.OPENWOP_DEMO_MODE;
    expect((await resolveEffectiveAccess(SHARED, { subject: 'user:stranger' })).scopes).toEqual([]);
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
