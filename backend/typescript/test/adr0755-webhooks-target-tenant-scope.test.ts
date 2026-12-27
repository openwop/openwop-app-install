/**
 * ADR 0755 code-review M1 — `webhooks:manage` holds in the tenant the webhook
 * operation RUNS in, not only the caller's active tenant.
 *
 * `resolveWebhookTenant` honours an explicit `tenantId` for a shared workspace the
 * caller is a member of. Its scope gate resolved `webhooks:manage` in the ACTIVE
 * tenant, so under RFC 0049 enforcement an admin at home who is a mere viewer in
 * the shared workspace managed that workspace's webhooks. Enforcement ON here.
 *
 * The mirror holds too (correction 2026-12-23): an admin of the shared workspace who
 * is a viewer at home manages the shared one, because only the target is asked.
 *
 * Red when (wave 60 probes, tracker TST-BRA-5): `resolveWebhookTenant` checks the
 * scope in the ACTIVE tenant instead of the explicit one, drops the explicit-tenant
 * check, or stops admitting a member of the explicit workspace (the CONTROL).
 *
 * Fixture coupling, recorded: the members are keyed on the env key's principal id
 * (`envKeyPrincipalId`; `bearer:<first 8 chars>` until ADR 1045 TST-FUD-GC-1) because
 * this gate reads `callerSubject` (the env key's subject string), not
 * `credentialAuthority` as the content gate does. The split is a tracker row
 * (TST-BRA-5 product note); changing the keys here would hide it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { createMember, createOrg, registerMembershipRootedWorkspaces } from '../src/host/accessControlService.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { envKeyPrincipalId } from '../src/middleware/envKeyPrincipal.js';

const HOME = 'home-0755';
const WS = 'ws-0755-shared';
// Env keys present `envKeyPrincipalId(key)` (ADR 1045 TST-FUD-GC-1).
const MIXED = 'mixd0755-admin-home-viewer-ws';
const WSADMIN = 'wsad0755-admin-in-ws';
const WSONLY = 'wson0755-viewer-home-admin-ws';
const saved: Record<string, string | undefined> = {};
let BASE = '';
let server: http.Server;

beforeAll(async () => {
  for (const k of ['OPENWOP_API_KEYS', 'OPENWOP_AUTH_ENFORCE_BEARER', 'OPENWOP_DEPLOY_POSTURE', 'OPENWOP_AUTHORIZATION_ENFORCEMENT']) saved[k] = process.env[k];
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_API_KEYS = `${MIXED}:${HOME},${WSADMIN}:${HOME},${WSONLY}:${HOME}`;
  process.env.OPENWOP_AUTH_ENFORCE_BEARER = 'true';
  process.env.OPENWOP_DEPLOY_POSTURE = 'bearer-shared';
  process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await createOrg({ tenantId: HOME, orgId: HOME, name: 'Home', createdBy: 'test' });
  await createOrg({ tenantId: WS, orgId: WS, name: 'Shared', createdBy: 'test' });
  await createMember({ tenantId: HOME, orgId: HOME, subject: envKeyPrincipalId(MIXED), displayName: 'Mixed', roles: ['admin'] });
  await createMember({ tenantId: WS, orgId: WS, subject: envKeyPrincipalId(MIXED), displayName: 'Mixed', roles: ['viewer'] });
  await createMember({ tenantId: HOME, orgId: HOME, subject: envKeyPrincipalId(WSADMIN), displayName: 'WS admin', roles: ['admin'] });
  await createMember({ tenantId: WS, orgId: WS, subject: envKeyPrincipalId(WSADMIN), displayName: 'WS admin', roles: ['admin'] });
  await createMember({ tenantId: HOME, orgId: HOME, subject: envKeyPrincipalId(WSONLY), displayName: 'WS only', roles: ['viewer'] });
  await createMember({ tenantId: WS, orgId: WS, subject: envKeyPrincipalId(WSONLY), displayName: 'WS only', roles: ['admin'] });
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise<void>((res) => server.close(() => res()));
});

const list = (key: string, tenantId?: string) =>
  fetch(`${BASE}/webhooks${tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : ''}`, { headers: { authorization: `Bearer ${key}` } });

/** A served list, not an error envelope that happens to be 200. */
async function expectList(r: Response): Promise<void> {
  const body = (await r.json()) as { subscriptions?: unknown };
  expect(r.status, JSON.stringify(body)).toBe(200);
  expect(Array.isArray(body.subscriptions), JSON.stringify(body)).toBe(true);
}

describe('webhooks:manage in the target tenant (enforcement on)', () => {
  it('CONTROL: an admin manages webhooks in their own active tenant', async () => {
    await expectList(await list(MIXED));
  });

  it('an admin at home who is a viewer in the shared workspace is refused there, with the scope challenge', async () => {
    const r = await list(MIXED, WS);
    expect(r.status).toBe(403);
    const body = (await r.json()) as { details?: { requiredScope?: string } };
    expect(body.details?.requiredScope).toBe('webhooks:manage');
    expect(r.headers.get('www-authenticate') ?? '').toMatch(/error="insufficient_scope"/);
  });

  it('CONTROL: an admin of the shared workspace manages its webhooks', async () => {
    await expectList(await list(WSADMIN, WS));
  });

  it('a viewer at home who is an admin of the shared workspace manages it, and not home', async () => {
    await expectList(await list(WSONLY, WS));
    expect((await list(WSONLY)).status).toBe(403);
  });
});

describe('webhooks:manage in a shared workspace with enforcement OFF (the default posture)', () => {
  beforeAll(async () => {
    delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
    registerMembershipRootedWorkspaces([WS]);
    await createMember({ tenantId: WS, orgId: WS, subject: 'user:a0755-ws-editor', displayName: 'Editor', roles: ['editor'] });
    await createMember({ tenantId: WS, orgId: WS, subject: 'user:a0755-ws-admin', displayName: 'Admin', roles: ['admin'] });
  });
  afterAll(() => {
    process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = 'true';
    registerMembershipRootedWorkspaces([]);
  });
  const key = async (createdBy: string, scopes: string[]) => (await issueApiKey({ tenantId: WS, name: createdBy, createdBy, scopes })).token;

  it('a key an editor issued does not list webhooks, even when it declares the scope', async () => {
    const r = await list(await key('user:a0755-ws-editor', ['webhooks:manage']));
    expect(r.status).toBe(403);
    expect(((await r.json()) as { details?: { requiredScope?: string } }).details?.requiredScope).toBe('webhooks:manage');
  });

  it('CONTROL: a key an admin issued with the scope lists them', async () => {
    await expectList(await list(await key('user:a0755-ws-admin', ['webhooks:manage'])));
  });

  it('CONTROL: an operator key from the host environment keeps working', async () => {
    await expectList(await list(MIXED, WS));
  });

  it('in the SAML tenant a key a viewer issued is refused, and the operator key still works', async () => {
    const env: Record<string, string> = {
      OPENWOP_SAML_IDP_SSO_URL: 'https://idp.example.com/sso', OPENWOP_SAML_IDP_CERT: 'MIIBdummybase64certbodywithoutpemheaders0000000000',
      OPENWOP_SAML_SP_ENTITY_ID: 'https://app.example.com/saml', OPENWOP_SAML_ACS_URL: 'https://app.example.com/acs', OPENWOP_SAML_TENANT: HOME,
    };
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    await createMember({ tenantId: HOME, orgId: HOME, subject: 'user:a0755-saml-viewer', displayName: 'Viewer', roles: ['viewer'] });
    const { token } = await issueApiKey({ tenantId: HOME, name: 'saml', createdBy: 'user:a0755-saml-viewer', scopes: ['webhooks:manage'] });
    Object.assign(process.env, env);
    try {
      expect((await list(token)).status).toBe(403);
      await expectList(await list(MIXED));
    } finally {
      for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});
