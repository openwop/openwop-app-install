/**
 * ADR 0833 S5 / S6 — SAML hardening, against REAL node-saml validation of a
 * REALLY signed assertion (xml-crypto, RSA-SHA256, enveloped), not a mock.
 *
 * RED on `97baad74b`:
 *  - S6: the same signed IdP-initiated response was accepted twice (no
 *    assertion-ID one-time cache; `validateInResponseTo: ifPresent` skips the
 *    request-id cache when the UNSIGNED outer `InResponseTo` is absent);
 *  - S5: the RelayState / returnTo predicate accepted `/\evil.com`, which
 *    Express emits unchanged in `Location` and a browser resolves off-site.
 *
 * Each refusal is pinned to the HOST's own error message, so a throw from
 * somewhere else (node-saml, a TypeError) cannot stand in for the claim.
 * Sabotage that turns it red: `samlSso.ts` `if (!swapped) throw` → `if (false) throw`
 * (replay case); `if (!id) throw` → `if (false) throw` (no-ID case);
 * `safeRedirect.ts` drop `url.includes('\\') ||` (backslash cases + the login relay).
 * The KV fixture is a REAL in-memory sqlite `Storage`, not a cast stub.
 *
 * ADR-1345 P1 (last describe) — a workspace's OWN provider, over the real app with
 * really signed assertions. Sabotage, one per claim:
 *  - `samlSso.ts` `idpCert: source.saml.certs` → any other connection's certificates
 *    (the "signed by the other workspace's provider" case);
 *  - `samlSso.ts` `recipients.some((r) => r !== s.callbackUrl)` → `false` (shared provider);
 *  - `usersService.ts` `VOUCHING_PROVENANCE.has(…)` → `!== 'self'`, or the clamp removed
 *    (the invitation case);
 *  - `authSamlSso.ts` `connectionId ? 'workspace-idp' : 'idp'` swapped, or the env
 *    principal qualified (the environment case);
 *  - `cookieSession.ts` drop the re-mint inheritance; `auth.ts` drop the live check;
 *  - login CSRF: `samlSso.ts` `item.browser !== browserHash` → `false` (another browser
 *    posts it), `s.connection || process.env…` → env only (the outer request id is
 *    stripped), the signed-`InResponseTo` rule → off (an unsolicited assertion is
 *    wrapped in a request id), the `request|` claim → off (two answers to one
 *    request); `authSamlSso.ts` drop `requireSameSiteForSession()` (another site asks);
 *  - `workspace-sso/routes.ts` drop any `requireTrustOwner` (an admin becomes the owner);
 *    `workspaceSso.ts` drop the `trust` comparison, or either place that raises it, or
 *    the org-deleted hook's delete;
 *  - `recentAuth.ts` drop any one `refuseLastingAccess` / `refuseLastingGrant` call (an
 *    admin from the connection makes access that outlives it).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { SignedXml } from 'xml-crypto';
import { samlAuthorizeUrl, samlSettings, samlValidate, type SamlSettings } from '../src/host/auth/samlSso.js';
import { registerSamlSsoRoutes } from '../src/routes/authSamlSso.js';
import { errorEnvelopeMiddleware } from '../src/middleware/errorEnvelope.js';
import { isSafeInAppPath } from '../src/host/safeRedirect.js';
import type { Storage } from '../src/storage/storage.js';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { protocolVersionMiddleware } from '../src/middleware/protocolVersion.js';
import { createApp } from '../src/index.js';
import { _resetOidcVerifier } from '../src/middleware/auth.js';
import { buildSessionPayload, verifySession, type SessionPayload } from '../src/middleware/cookieSession.js';
import { createMember, deleteMember, listWorkspaceRootMembers } from '../src/host/accessControlService.js';
import { getWorkspaceSsoConnection } from '../src/host/auth/workspaceSso.js';
import { listChain } from '../src/host/auditChainService.js';
import { denyLinkedSubject } from '../src/host/auth/subjectLinkService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { configureKmsClient, createLocalAesKmsClient, _resetKmsForTesting } from '../src/byok/kmsEncryption.js';
import { createSecretConnection } from '../src/features/connections/connectionsService.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getUser, getUserByPrincipal, isEmailVouched, updateUser } from '../src/features/users/usersService.js';
import { getSetCookies } from './headerCookies.js';
import { selfSignedCert } from './helpers/selfSignedCert.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SP = 'https://sp.adr0833.test/saml';
const ACS = 'https://sp.adr0833.test/acs';
const IDP = 'urn:idp:adr0833';

const settings: SamlSettings = {
  entryPoint: 'https://idp.adr0833.test/sso',
  issuer: SP,
  callbackUrl: ACS,
  idpCert: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  tenantId: 'adr0833-saml',
};

/** A fresh, real (in-memory sqlite) Storage — the production kv + CAS code path. */
function kvStore(): Storage {
  return openSqliteStorage(':memory:');
}

/** A signed IdP-initiated Response (no InResponseTo anywhere). */
interface ResponseOpts {
  assertionId?: string | null;
  key?: KeyObject; issuer?: string; audience?: string; recipient?: string; nameId?: string; nameIdFormat?: string; email?: string; acr?: string;
  /** The request this answers: in the signed assertion, and on the unsigned outer Response. */
  inResponseTo?: string; outerInResponseTo?: string | null;
}
function signedResponse(opts: ResponseOpts = {}): string {
  const { key = privateKey, issuer: idp = IDP, audience: sp = SP, recipient: acs = ACS, nameId = 'adr0833-user' } = opts;
  const nameIdFormat = opts.nameIdFormat ?? 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified';
  const acr = opts.acr ?? 'urn:oasis:names:tc:SAML:2.0:ac:classes:Password';
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const before = new Date(now.getTime() - 60_000).toISOString();
  const aid = opts.assertionId === undefined ? `_a${randomUUID().replace(/-/g, '')}` : opts.assertionId;
  const signedAnswer = opts.inResponseTo ? ` InResponseTo="${opts.inResponseTo}"` : '';
  const outer = opts.outerInResponseTo === undefined ? opts.inResponseTo : opts.outerInResponseTo;
  const outerAnswer = outer ? ` InResponseTo="${outer}"` : '';
  const idAttr = aid === null ? '' : ` ID="${aid}"`;
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"${idAttr} Version="2.0" IssueInstant="${now.toISOString()}">` +
    `<saml:Issuer>${idp}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="${nameIdFormat}">${nameId}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${later}" Recipient="${acs}"${signedAnswer}/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${before}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${sp}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${now.toISOString()}"><saml:AuthnContext><saml:AuthnContextClassRef>${acr}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    (opts.email ? `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${opts.email}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` : '') +
    `</saml:Assertion>`;
  const xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${randomUUID().replace(/-/g, '')}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${acs}"${outerAnswer}>` +
    `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${idp}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    assertion +
    `</samlp:Response>`;
  const sig = new SignedXml({
    privateKey: key.export({ type: 'pkcs8', format: 'pem' }).toString(),
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Issuer' and parent::*[local-name(.)='Assertion']]", action: 'after' } });
  return Buffer.from(sig.getSignedXml()).toString('base64');
}

describe('S6 / D5 — every accepted assertion is single-use', () => {
  it('precondition: a fresh signed assertion validates (the fixture is real)', async () => {
    const id = await samlValidate(settings, signedResponse(), undefined, kvStore());
    expect(id.nameId).toBe('adr0833-user');
    expect(id.issuer).toBe(IDP);
  });

  it('the SAME response a second time is refused (IdP-initiated lane — no InResponseTo)', async () => {
    const storage = kvStore();
    const resp = signedResponse();
    await samlValidate(settings, resp, undefined, storage);
    await expect(samlValidate(settings, resp, undefined, storage)).rejects.toThrow(/already used/);
  });

  it('an assertion with no ID is refused (nothing to make single-use)', async () => {
    // xml-crypto stamps an `Id` for its reference when none exists; the
    // validator must refuse a missing SAML `ID` regardless of what signed.
    await expect(samlValidate(settings, signedResponse({ assertionId: null }), undefined, kvStore())).rejects.toThrow(/carries no ID/);
  });

  it('with no storage the ACS refuses rather than skipping the check', async () => {
    await expect(samlValidate(settings, signedResponse(), undefined, undefined)).rejects.toThrow(/needs durable storage/);
  });
});

describe('S5 / D5 — one safe-redirect predicate', () => {
  it.each(['/\\evil.com', '//evil.com', '/\\/evil.com', 'https://evil.com', 'javascript:alert(1)', '/ok\nLocation: x', ' /x'])(
    'rejects %j', (v) => { expect(isSafeInAppPath(v)).toBe(false); },
  );
  it.each(['/', '/dashboard', '/a/b?c=1#d'])('accepts %j', (v) => { expect(isSafeInAppPath(v)).toBe(true); });

  let server: http.Server;
  let BASE = '';
  beforeAll(async () => {
    process.env.OPENWOP_SAML_IDP_SSO_URL = settings.entryPoint;
    process.env.OPENWOP_SAML_IDP_CERT = 'MIIBdummybase64certbodywithoutpemheaders0000000000';
    process.env.OPENWOP_SAML_SP_ENTITY_ID = SP;
    process.env.OPENWOP_SAML_ACS_URL = ACS;
    const app = express();
    // The canonical `/host/…` root, through the SAME rewrite `createApp` uses (ADR 0671).
    app.use(protocolVersionMiddleware());
    registerSamlSsoRoutes(app);
    app.use(errorEnvelopeMiddleware());
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    for (const k of ['OPENWOP_SAML_IDP_SSO_URL', 'OPENWOP_SAML_IDP_CERT', 'OPENWOP_SAML_SP_ENTITY_ID', 'OPENWOP_SAML_ACS_URL']) delete process.env[k];
  });

  it('the SP-initiated login never relays a backslash path to the IdP', async () => {
    const res = await fetch(`${BASE}/host/openwop-app/auth/saml/sso/login?returnTo=${encodeURIComponent('/\\evil.com')}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const relay = new URL(res.headers.get('location')!).searchParams.get('RelayState');
    expect(relay).toBe('/');
  });
});

describe('ADR-1345 P1 — a workspace signs its people in through its own provider', () => {
  const PUBLIC = 'https://app.adr1345.test';
  const AUD = 'openwop-test-aud-adr1345';
  const SSO = '/host/openwop-app/workspace-sso';
  const SAML_KEYS = ['OPENWOP_SAML_IDP_SSO_URL', 'OPENWOP_SAML_IDP_CERT', 'OPENWOP_SAML_SP_ENTITY_ID', 'OPENWOP_SAML_ACS_URL', 'OPENWOP_SAML_TENANT', 'OPENWOP_SAML_ASSUME_MFA'];
  const ENV_KEYS = [...SAML_KEYS, 'OPENWOP_OIDC_ISSUER', 'OPENWOP_OIDC_AUDIENCE', 'OPENWOP_OIDC_JWKS_URL', 'OPENWOP_PUBLIC_BASE_URL', 'OPENWOP_SESSION_SECRET', 'OPENWOP_SUPERADMIN_TENANTS', 'OPENWOP_FEATURE_TOGGLES_DEV_OPEN', 'OPENWOP_RATELIMIT_DISABLED', 'OPENWOP_CLAUDE_CODE_AT_OWN_RISK'];
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const oidc = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keysA = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keysB = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const IDP_A = 'https://idp-a.adr1345.test/entity';
  const IDP_B = 'https://idp-b.adr1345.test/entity';
  let BASE = '';
  let server: http.Server;
  let issuerServer: http.Server;
  let issuer = '';

  interface Conn { connectionId: string; status: string; assumeMfa: boolean; saml: { certs: Array<{ sha256: string; validTo: string }> }; service: { entityId: string; acsUrl: string; loginUrl: string }; warnings: Array<{ code: string; message: string }> }
  interface Body {
    error?: string; message?: string; details?: { code?: string; reason?: string; field?: string }; connection?: Conn | null; workspaceId?: string; userId?: string;
    personal?: string; active?: string; workspaces?: Array<{ workspaceId: string; kind: string; roles: string[] }>; orgId?: string; token?: string; email?: string;
    workspaceOnly?: boolean; memberId?: string; groupId?: string; roleId?: string; relayId?: string; activationCode?: string; connectorId?: string; dmPolicy?: string; enabled?: boolean; review?: Array<{ code: string; message: string; url?: string }>;
  }
  interface Hit { status: number; body: Body; location: string | null }
  class Client {
    cookie = '';
    constructor(private readonly tokenOf: () => string | undefined = () => undefined) {}
    async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Hit> {
      const token = this.tokenOf();
      const form = body instanceof URLSearchParams;
      const res = await fetch(`${BASE}${path}`, {
        method, redirect: 'manual',
        headers: {
          'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}), ...(this.cookie ? { cookie: this.cookie } : {}), ...headers,
        },
        ...(body !== undefined ? { body: form ? body.toString() : JSON.stringify(body) } : {}),
      });
      for (const sc of getSetCookies(res.headers)) {
        const m = /^__session=([^;]*)/.exec(sc);
        if (m) this.cookie = m[1] ? `__session=${m[1]}` : '';
      }
      const text = await res.text();
      let parsed: Body = {};
      try { parsed = text ? (JSON.parse(text) as Body) : {}; } catch { /* html or xml */ }
      return { status: res.status, body: parsed, location: res.headers.get('location') };
    }
    session(): SessionPayload | null { return this.cookie ? verifySession(this.cookie.slice('__session='.length)) : null; }
  }
  const b64 = (v: Buffer | string): string => Buffer.from(v).toString('base64url');
  function idToken(sub: string, opts: { email?: string; signedInAgoS?: number } = {}): string {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64(JSON.stringify({ alg: 'RS256', kid: 'k1345', typ: 'JWT' }))}.${b64(JSON.stringify({
      iss: issuer, aud: AUD, sub, iat: now, exp: now + 300, auth_time: now - (opts.signedInAgoS ?? 5),
      ...(opts.email ? { email: opts.email, email_verified: true } : {}),
    }))}`;
    return `${input}.${b64(createSign('sha256').update(input).sign(oidc.privateKey))}`;
  }
  let n = 0;
  /** A person of the HOST's own provider who owns a fresh shared workspace and is in it. */
  async function owner(): Promise<{ c: Client; ws: string; age: { s: number } }> {
    const sub = `owner-${n++}`;
    const age = { s: 5 };
    const c = new Client(() => idToken(sub, { signedInAgoS: age.s }));
    expect((await c.send('POST', '/host/openwop-app/users/auth/oidc/bind')).status).toBe(200);
    const made = await c.send('POST', '/host/openwop-app/workspaces', { name: `W ${sub}` });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const ws = made.body.workspaceId!;
    expect((await c.send('POST', `/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
    return { c, ws, age };
  }
  const draft = (idpEntityId: string, keys: typeof keysA): Record<string, unknown> => ({
    displayName: 'Company sign-on', saml: { ssoUrl: 'https://idp.adr1345.test/sso', idpEntityId, certs: [selfSignedCert(keys)] },
  });
  async function connected(idpEntityId: string, keys: typeof keysA, extra: Record<string, unknown> = {}): Promise<{ c: Client; ws: string; conn: Conn; age: { s: number } }> {
    const o = await owner();
    const made = await o.c.send('POST', SSO, { ...draft(idpEntityId, keys), ...extra });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const on = await o.c.send('POST', `${SSO}/status`, { status: 'on' });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    return { ...o, conn: on.body.connection! };
  }
  const acsPath = (id: string): string => `/host/openwop-app/auth/saml/c/${id}/acs`;
  const loginPath = (id: string): string => `/host/openwop-app/auth/saml/c/${id}/login`;
  /** What the provider answers, once it knows which request it is answering. */
  type Answer = (requestId: string) => string;
  const forConn = (conn: Conn, idp: string, keys: typeof keysA, opts: ResponseOpts = {}): Answer => (requestId) =>
    signedResponse({ key: keys.privateKey, issuer: idp, audience: conn.service.entityId, recipient: conn.service.acsUrl, inResponseTo: requestId, ...opts });
  /** Open the page, press the button: the request id this browser is sent to the provider with. */
  async function start(c: Client, conn: Conn): Promise<string> {
    if ((await c.send('GET', loginPath(conn.connectionId))).status !== 200) return '_not_started';
    const go = await c.send('POST', loginPath(conn.connectionId), new URLSearchParams({ returnTo: '/dash' }));
    expect(go.status, JSON.stringify(go.body)).toBe(303);
    const xml = inflateRawSync(Buffer.from(new URL(go.location!).searchParams.get('SAMLRequest')!, 'base64')).toString();
    return /\sID="([^"]+)"/.exec(xml)![1]!;
  }
  const post = (c: Client, conn: Conn, response: string): Promise<Hit> =>
    c.send('POST', acsPath(conn.connectionId), new URLSearchParams({ SAMLResponse: response, RelayState: '/dash' }));
  async function signIn(conn: Conn, answer: Answer): Promise<{ c: Client; hit: Hit }> {
    const c = new Client();
    return { c, hit: await post(c, conn, answer(await start(c, conn))) };
  }
  async function refused(conn: Conn, answer: Answer): Promise<void> {
    const { c, hit } = await signIn(conn, answer);
    expect(hit.status).toBe(302);
    expect(hit.location).toBe('/?ssoError=1');
    expect(c.session()?.userId).toBeUndefined();
  }
  const toggle = async (id: string, status: 'on' | 'off'): Promise<void> => { await saveConfig({ ...getToggleDefault(id)!, status }, 'test'); };

  beforeAll(async () => {
    for (const k of ENV_KEYS) delete process.env[k];
    const jwks = { keys: [{ ...oidc.publicKey.export({ format: 'jwk' }), kid: 'k1345', alg: 'RS256', use: 'sig' }] };
    const issuerApp = express();
    issuerApp.get('/.well-known/jwks.json', (_req, res) => { res.json(jwks); });
    issuerServer = await new Promise<http.Server>((r) => { const s = issuerApp.listen(0, '127.0.0.1', () => r(s)); });
    issuer = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}`;
    Object.assign(process.env, {
      OPENWOP_OIDC_ISSUER: issuer, OPENWOP_OIDC_AUDIENCE: AUD, OPENWOP_OIDC_JWKS_URL: `${issuer}/.well-known/jwks.json`,
      OPENWOP_RATELIMIT_DISABLED: 'true', OPENWOP_PUBLIC_BASE_URL: PUBLIC, OPENWOP_SESSION_SECRET: 'test-session-secret-at-least-32-characters-long',
    });
    _resetOidcVerifier();
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await toggle('orgs', 'on');
    await toggle('workspace-sso', 'on');
  }, 120_000);
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => issuerServer.close(() => r()));
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    _resetOidcVerifier();
    _resetKmsForTesting();
  });

  it('two workspaces, two providers: each signs in its own people, and the same NameID is two people', async () => {
    const a = await connected(IDP_A, keysA);
    const b = await connected(IDP_B, keysB);
    const inA = await signIn(a.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'sam' }));
    const inB = await signIn(b.conn, forConn(b.conn, IDP_B, keysB, { nameId: 'sam' }));
    expect(inA.hit.location).toBe('/dash');
    expect(inB.hit.location).toBe('/dash');
    const [sa, sb] = [inA.c.session()!, inB.c.session()!];
    expect(sa).toMatchObject({ tenantId: a.ws, workspaceSso: { connectionId: a.conn.connectionId } });
    expect(sb).toMatchObject({ tenantId: b.ws, workspaceSso: { connectionId: b.conn.connectionId } });
    expect(sa.userId).not.toBe(sb.userId);
    expect(sa.mfa, 'a second factor is not assumed').toBeUndefined();
    expect((await getUser(sa.userId!))?.principalId).toBe(`saml:${a.conn.connectionId}:sam`);
    const member = (await listWorkspaceRootMembers(a.ws)).find((m) => m.subject === sa.userId);
    expect(member?.roles).toEqual(['viewer']);
    // The person sees this workspace and no personal one.
    const mine = await inA.c.send('GET', '/host/openwop-app/me/workspaces');
    expect(mine.body.workspaces?.map((w) => [w.workspaceId, w.kind, w.roles])).toEqual([[a.ws, 'shared', ['viewer']]]);
    expect(mine.body.personal).toBeUndefined();
  });

  it('an assertion for one connection is refused by another: other certificate, other issuer, other address', async () => {
    const a = await connected(IDP_A, keysA);
    const b = await connected(IDP_B, keysB);
    // Everything names B, but A's provider signed it.
    await refused(b.conn, forConn(b.conn, IDP_B, keysA));
    // B's certificate, another issuer.
    await refused(b.conn, forConn(b.conn, IDP_A, keysB));
    // A's genuine assertion, replayed at B.
    await refused(b.conn, forConn(a.conn, IDP_A, keysA));
    // Precondition: B's own passes, so the refusals above are about the one difference.
    expect((await signIn(b.conn, forConn(b.conn, IDP_B, keysB))).hit.location).toBe('/dash');
  });

  it('two workspaces that share ONE provider still cannot use each other\'s assertions', async () => {
    const a = await connected(IDP_A, keysA);
    const b = await connected(IDP_A, keysA);
    // Made for A, in the very browser that started a sign-in at B.
    await refused(b.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'shared' }));
    // The right audience but the other ACS address (what the signature and the audience alone miss).
    await refused(b.conn, forConn(b.conn, IDP_A, keysA, { recipient: a.conn.service.acsUrl }));
    // One assertion: refused at B, still good at A, and used up there.
    const c = new Client();
    const response = forConn(a.conn, IDP_A, keysA, { nameId: 'shared' })(await start(c, a.conn));
    expect((await post(c, b.conn, response)).location).toBe('/?ssoError=1');
    expect((await post(c, a.conn, response)).location).toBe('/dash');
    expect((await post(c, a.conn, response)).location).toBe('/?ssoError=1');
    // A name that changes every time is not a person.
    await refused(a.conn, forConn(a.conn, IDP_A, keysA, { nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' }));
  });

  it('an answer is accepted only in the browser that asked, once, for a request made here', async () => {
    const a = await connected(IDP_A, keysA);
    const make = forConn(a.conn, IDP_A, keysA, { nameId: 'attacker' });
    const no = async (c: Client, response: string, why: string): Promise<void> => {
      const before = c.session()?.userId;
      expect((await post(c, a.conn, response)).location, why).toBe('/?ssoError=1');
      expect(c.session()?.userId, why).toBe(before);
    };
    const attacker = new Client();
    const requestId = await start(attacker, a.conn);
    const response = make(requestId);

    // The attack: someone else's browser posts the attacker's own valid assertion.
    await no(new Client(), response, 'a browser with no session');
    const victim = new Client();
    await start(victim, a.conn); // even one that is itself half way through a sign-in
    await no(victim, response, 'a second browser');
    const signedIn = await signIn(a.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'victim' }));
    await no(signedIn.c, response, 'a browser signed in as someone else keeps its own session');
    // Hiding the request id from the unsigned wrapper does not skip the check.
    await no(victim, signedResponse({ key: keysA.privateKey, issuer: IDP_A, audience: a.conn.service.entityId, recipient: a.conn.service.acsUrl, inResponseTo: requestId, outerInResponseTo: null }), 'outer id removed');

    // Started at the provider: refused, bare or wrapped in a request this browser did make.
    const mine = await start(victim, a.conn);
    const unsolicited = { key: keysA.privateKey, issuer: IDP_A, audience: a.conn.service.entityId, recipient: a.conn.service.acsUrl };
    await no(victim, signedResponse(unsolicited), 'provider-started');
    await no(victim, signedResponse({ ...unsolicited, outerInResponseTo: await start(victim, a.conn) }), 'provider-started, wrapped');

    // Too late: the request is older than its ten minutes.
    const key = (await hostExtStorage().kvList('saml:reqid:')).map((r) => r.key).find((k) => k.endsWith(mine))!;
    const row = JSON.parse((await hostExtStorage().kvGet(key))!) as { createdAt: number };
    expect(JSON.stringify(row)).not.toContain(victim.session()!.sid);
    await hostExtStorage().kvSet(key, JSON.stringify({ ...row, createdAt: Date.now() - 11 * 60_000 }));
    await no(victim, make(mine), 'expired request');

    // None of that cancelled the real sign-in, which works once.
    expect((await post(attacker, a.conn, response)).location).toBe('/dash');
    await no(attacker, response, 'a second use');
  });

  it('two different assertions for one request sign in once, even when both read the request before either removes it', async () => {
    const conn: SamlSettings = { ...settings, connection: { connectionId: 'wsc-race', idpEntityId: IDP, assumeMfa: false, trust: 1 } };
    const storage = kvStore();
    // The interleaving, made certain: the removal has not landed when the second one reads.
    storage.kvDelete = async () => false;
    const to = new URL(await samlAuthorizeUrl(conn, '/', storage, 'browser-1')).searchParams.get('SAMLRequest')!;
    const inResponseTo = /\sID="([^"]+)"/.exec(inflateRawSync(Buffer.from(to, 'base64')).toString())![1]!;
    expect((await samlValidate(conn, signedResponse({ inResponseTo, nameId: 'one' }), undefined, storage, 'browser-1')).nameId).toBe('one');
    await expect(samlValidate(conn, signedResponse({ inResponseTo, nameId: 'two' }), undefined, storage, 'browser-1')).rejects.toThrow(/already answered/);
    await expect(samlValidate(conn, signedResponse({ inResponseTo }), undefined, storage), 'no browser at all').rejects.toThrow(/browser session that started it/);
  });

  it('another site cannot start a sign-in: opening the address only shows a page, and its form is refused from elsewhere', async () => {
    const a = await connected(IDP_A, keysA);
    const url = `${BASE}${loginPath(a.conn.connectionId)}`;
    const page = await fetch(url, { redirect: 'manual' });
    expect([page.status, page.headers.get('location'), page.headers.get('x-frame-options'), page.headers.get('cache-control')]).toEqual([200, null, 'DENY', 'no-store']);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).toContain('idp.adr1345.test');
    expect(html).not.toContain('<script');

    const form = new URLSearchParams({ returnTo: '/dash' });
    const bare = await new Client().send('POST', loginPath(a.conn.connectionId), form);
    expect([bare.status, bare.body.details?.code]).toEqual([403, 'sign_in_not_started_here']);
    process.env.OPENWOP_COOKIE_SECURE = 'true'; // the production cookie: sent cross-site, so the origin must decide
    try {
      const c = new Client();
      await c.send('GET', loginPath(a.conn.connectionId));
      const foreign = await c.send('POST', loginPath(a.conn.connectionId), form, { origin: 'https://evil.test' });
      expect([foreign.status, foreign.body.details?.code]).toEqual([403, 'csrf_origin_rejected']);
      expect((await c.send('POST', loginPath(a.conn.connectionId), form, { origin: new URL(BASE).origin })).status).toBe(303);
    } finally { delete process.env.OPENWOP_COOKIE_SECURE; }
    const kept = new Client();
    await kept.send('GET', loginPath(a.conn.connectionId));
    const first = kept.cookie;
    await kept.send('GET', loginPath(a.conn.connectionId));
    expect(kept.cookie, 'a browser that has a session keeps it').toBe(first);
  });

  it('a hostile provider that asserts a victim\'s email gains nothing outside its workspace, even with its admin vouching', async () => {
    const hostile = await connected(IDP_A, keysA);
    const other = await owner();
    const org = await other.c.send('POST', '/host/openwop-app/orgs', { name: 'Other' });
    const victim = `victim-${n++}@company.test`;
    const invite = await other.c.send('POST', `/host/openwop-app/orgs/${encodeURIComponent(org.body.orgId!)}/invites`, { email: victim, role: 'viewer' });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    const { c } = await signIn(hostile.conn, forConn(hostile.conn, IDP_A, keysA, { nameId: 'fake', email: victim }));
    const userId = c.session()!.userId!;
    expect(await getUser(userId)).toMatchObject({ email: victim, emailProvenance: 'workspace-idp' });
    const accept = (): Promise<Hit> => c.send('POST', '/host/openwop-app/orgs/invitations/accept', { token: invite.body.token });
    expect((await accept()).body.details).toMatchObject({ reason: 'email_unverified' });
    // The workspace's own admin types the same address in: still that workspace's word.
    await updateUser(userId, { email: victim, emailProvenance: 'admin' });
    expect(isEmailVouched((await getUser(userId))!)).toBe(false);
    expect((await accept()).body.details).toMatchObject({ reason: 'email_unverified' });
    // Existing source, unchanged: the real person, vouched for by the host's provider, can accept.
    const real = new Client(() => idToken('the-victim', { email: victim }));
    expect((await real.send('GET', '/host/openwop-app/users/me')).body.email).toBe(victim);
    expect((await real.send('POST', '/host/openwop-app/orgs/invitations/accept', { token: invite.body.token })).status).toBe(201);
  });

  it('the session cannot leave its workspace: no new workspace, no switch, no superadmin, and a re-mint keeps the mark', async () => {
    const a = await connected(IDP_A, keysA);
    const b = await owner();
    const { c } = await signIn(a.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'locked' }));
    for (const [path, body] of [
      ['/host/openwop-app/workspaces', { name: 'Escape' }],
      [`/host/openwop-app/workspaces/${encodeURIComponent(a.ws)}/switch`, {}],
      [`/host/openwop-app/workspaces/${encodeURIComponent(b.ws)}/switch`, {}],
    ] as const) {
      const r = await c.send('POST', path, body);
      expect(r.status, path).toBe(403);
      expect(r.body.details?.code, path).toBe('workspace_only_session');
    }
    process.env.OPENWOP_FEATURE_TOGGLES_DEV_OPEN = 'true';
    try {
      expect((await c.send('GET', '/host/openwop-app/feature-toggles/admin/configs')).status, 'dev-open does not make them an administrator').toBe(403);
      expect((await b.c.send('GET', '/host/openwop-app/feature-toggles/admin/configs')).status, 'positive control').toBe(200);
    } finally { delete process.env.OPENWOP_FEATURE_TOGGLES_DEV_OPEN; }
    const source = c.session()!;
    expect(buildSessionPayload({ tenantId: b.ws, tier: 'user', userId: source.userId! }, { source }).workspaceSso).toEqual({ connectionId: a.conn.connectionId, trust: 1 });
  });

  it('the session gets no key that would outlive it: not created, rotated, or issued to a CLI or a device', async () => {
    const a = await connected(IDP_A, keysA);
    const { c } = await signIn(a.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'keyless' }));
    process.env.OPENWOP_CLAUDE_CODE_AT_OWN_RISK = 'true';
    await toggle('claude-code', 'on');
    const KEYS = '/host/openwop-app/developer-keys';
    const issue = { name: 'k', scopes: ['runs:read'] };
    // The owner signed in with their own account: the same calls reach the route's own answer.
    expect((await a.c.send('POST', KEYS, issue)).status, 'positive control').toBe(201);
    for (const [path, body] of [
      [KEYS, issue],
      [`${KEYS}/no-such-key/rotate`, {}],
      ['/host/openwop-app/cli-login/requests/ZZZZ-ZZZZ/approve', {}],
      ['/host/openwop-app/claude-code/pair/requests/ZZZZ-ZZZZ/approve', {}],
    ] as const) {
      const r = await c.send('POST', path, body);
      expect(r.status, path).toBe(403);
      expect(r.body.details?.code, path).toBe('workspace_only_session');
      if (path !== KEYS) expect((await a.c.send('POST', path, body)).status, `positive control ${path}`).not.toBe(403);
    }
  });

  /** Somebody with an account of this host's own, seated in the workspace and working in it. */
  async function seated(ws: string, roles: string[]): Promise<{ c: Client; userId: string; memberId: string }> {
    const { c } = await owner();
    const userId = c.session()!.userId!;
    const m = await createMember({ orgId: ws, tenantId: ws, displayName: 'Seated', subject: userId, roles });
    expect((await c.send('POST', `/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
    return { c, userId, memberId: m.memberId };
  }
  /** Somebody who came through the connection, given `roles` by the owner (they arrive as a viewer). */
  async function arrived(a: { c: Client; ws: string; conn: Conn }, nameId: string, roles: string[]): Promise<{ c: Client; userId: string; memberId: string }> {
    const { c } = await signIn(a.conn, forConn(a.conn, IDP_A, keysA, { nameId }));
    const userId = c.session()!.userId!;
    const memberId = (await listWorkspaceRootMembers(a.ws)).find((m) => m.subject === userId)!.memberId;
    const r = await a.c.send('PATCH', `/host/openwop-app/orgs/${encodeURIComponent(a.ws)}/members/${encodeURIComponent(memberId)}`, { roles });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { c, userId, memberId };
  }
  const V2 = { 'OpenWOP-Version': '2' };

  it('an admin from the connection cannot invite, or create a webhook, a trigger, a relay or a shop client; a normal admin can', async () => {
    const a = await connected(IDP_A, keysA);
    const boss = await arrived(a, 'boss', ['admin']);
    const admin = await seated(a.ws, ['admin']);
    for (const id of ['commerce', 'commerce-ucp', 'email']) await toggle(id, 'on');
    const org = encodeURIComponent(a.ws);
    const whsec = (): string => `whsec_${randomBytes(32).toString('base64')}`;
    const subscriptionId = randomUUID();
    await hostExtStorage().insertWebhook({
      subscriptionId, tenantId: a.ws, url: 'https://example.com/hook', events: ['run.completed'], secret: whsec(),
      createdAt: new Date().toISOString(), protocolMajor: 2, signatureAlgorithms: ['v1', 'standard-webhooks-1'],
    });
    configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes')); // a workspace stores secrets only with one
    const { connectionId } = await createSecretConnection({ tenantId: a.ws, provider: 'zoom-webinar', kind: 'bearer', secret: 'zoom-token', scope: 'workspace' });
    const relay = await admin.c.send('POST', '/host/openwop-app/messaging/relay/register', { channel: 'signal' });
    expect(relay.status, JSON.stringify(relay.body)).toBe(201);
    const calls: Array<[what: string, path: string, body: unknown, ok: number, method?: string]> = [
      ['invite', `/host/openwop-app/orgs/${org}/invites`, { email: 'new@adr1345.test', role: 'viewer' }, 201],
      ['webhook', '/webhooks', { url: 'https://example.com/hook', events: ['run.completed'] }, 201],
      ['webhook secret', `/webhooks/${encodeURIComponent(toWireRunId(subscriptionId, a.ws))}/rotate-secret`, { secret: whsec() }, 200],
      ['trigger', '/trigger-subscriptions', { source: 'form', workflowId: 'openwop-app.uppercase', verification: { mode: 'none' } }, 201],
      ['shop client', `/host/openwop-app/commerce/orgs/${org}/ucp/clients`, { name: 'Agent' }, 201],
      ['inbound address', `/host/openwop-app/connections/${encodeURIComponent(connectionId)}/inbound`, { signingSecret: 'a-signing-secret-of-32-characters' }, 201, 'PUT'],
      ['bounce webhook', `/host/openwop-app/email/orgs/${org}/webhook-configs`, { provider: 'postmark', verificationSecret: 'a-verification-secret' }, 201],
      ['relay', '/host/openwop-app/messaging/relay/activate', { relayId: relay.body.relayId, activationCode: relay.body.activationCode }, 200],
    ];
    for (const [what, path, body, ok, method = 'POST'] of calls) {
      const no = await boss.c.send(method, path, body, V2);
      expect([no.status, no.body.details?.code], `${what} ${JSON.stringify(no.body)}`).toEqual([403, 'workspace_only_session']);
      expect(no.body.message, what).toContain('Ask an owner or admin who signs in directly.');
      const yes = await admin.c.send(method, path, body, V2);
      expect(yes.status, `${what} ${JSON.stringify(yes.body)}`).toBe(ok);
    }
    // The screens can know it beforehand, and only for such a session.
    expect((await boss.c.send('GET', '/host/openwop-app/me/workspaces')).body.workspaceOnly).toBe(true);
    expect((await admin.c.send('GET', '/host/openwop-app/me/workspaces')).body.workspaceOnly).toBeUndefined();
  });

  it('an admin from the connection cannot let an outside sender in; letting fewer in is allowed, and a normal admin can do both', async () => {
    const a = await connected(IDP_A, keysA);
    const boss = await arrived(a, 'boss', ['admin']);
    const admin = await seated(a.ws, ['admin']);
    await toggle('channel-ingress', 'on');
    const M = '/host/openwop-app/messaging';
    const store = hostExtStorage();
    const connectorId = (await admin.c.send('POST', `${M}/connectors`, { channel: 'signal', enabled: true })).body.connectorId!;
    const one = `${M}/connectors/${encodeURIComponent(connectorId)}`;
    // An older connector that is off: enabling it would replace the limits of the one above.
    const older = 'adr1345-older-connector';
    await store.upsertMessagingConnector({ connectorId: older, tenantId: a.ws, channel: 'signal', displayName: 'Older', enabled: false, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z' });
    await store.appendMessagingPairing({
      pairingId: 'pair_adr1345', connectorId, tenantId: a.ws, channel: 'signal', peerId: '+15550001111', code: 'ABC234',
      expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: new Date().toISOString(),
    });
    configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
    const { connectionId } = await createSecretConnection({ tenantId: a.ws, provider: 'telegram', kind: 'bearer', secret: 'bot-token', scope: 'workspace' });
    const senders = `/host/openwop-app/connections/${encodeURIComponent(connectionId)}/senders`;
    const state = async (): Promise<string> => JSON.stringify([
      await store.listMessagingAllowlist(connectorId), await store.listMessagingPairings(connectorId), await store.getMessagingPolicy(connectorId),
      await store.listMessagingConnectors(a.ws), (await admin.c.send('GET', senders)).body,
      await store.listMessagingRoutingRules(a.ws), await store.listMessagingIdentities(a.ws), (await admin.c.send('GET', `${M}/relay/channels`)).body,
    ]);

    const refuse = async (what: string, method: string, path: string, body: unknown): Promise<void> => {
      const before = await state();
      const no = await boss.c.send(method, path, body);
      expect([no.status, no.body.details?.code], `${what} ${JSON.stringify(no.body)}`).toEqual([403, 'workspace_only_session']);
      expect(no.body.message, what).toContain('Ask an owner or admin who signs in directly.');
      expect(await state(), `${what}: nothing is stored`).toBe(before);
    };

    // With no stored policy, the default (pairing, allowlist, mention) is what counts: more is refused, fewer is allowed.
    await refuse('more than the default', 'PUT', `${one}/policy`, { dmPolicy: 'open' });
    expect(await store.getMessagingPolicy(connectorId)).toBeNull();
    const fewer = await boss.c.send('PUT', `${one}/policy`, { dmPolicy: 'allowlist', groupPolicy: 'disabled' });
    expect([fewer.status, fewer.body.dmPolicy], JSON.stringify(fewer.body)).toEqual([200, 'allowlist']);

    const calls: Array<[what: string, method: string, path: string, body: unknown, ok: number]> = [
      ['a pairing code', 'POST', `${M}/pairing/approve`, { connectorId, code: 'ABC234' }, 200],
      ['an address', 'POST', `${M}/allowlist`, { connectorId, channel: 'signal', peerId: '+15550002222' }, 201],
      ['a channel sender', 'POST', senders, { senderId: '12345' }, 201],
      ['direct messages that may ask', 'PUT', `${one}/policy`, { dmPolicy: 'pairing' }, 200],
      ['groups', 'PUT', `${one}/policy`, { groupPolicy: 'allowlist' }, 200],
      ['no mention needed', 'PUT', `${one}/policy`, { requireMention: false }, 200],
      ['a routing rule', 'POST', `${M}/routing`, { pattern: '*', workflowId: 'openwop-app.uppercase' }, 201],
      ['linked senders', 'POST', `${M}/identities`, { peers: [{ channel: 'signal', peerId: '+15550001111' }, { channel: 'signal', peerId: '+15550002222' }] }, 201],
      ['an older connector without limits', 'POST', `${M}/connectors/${older}/enable`, {}, 200],
    ];
    for (const [what, method, path, body, ok] of calls) {
      await refuse(what, method, path, body);
      const yes = await admin.c.send(method, path, body);
      expect(yes.status, `${what} ${JSON.stringify(yes.body)}`).toBe(ok);
    }
    const [identity] = await store.listMessagingIdentities(a.ws);
    await refuse('a further linked sender', 'POST', `${M}/identities`, { identityId: identity!.identityId, peers: [{ channel: 'signal', peerId: '+15550003333' }] });
    expect((await boss.c.send('DELETE', `${M}/identities/${identity!.identityId}`)).status, 'unlinking is allowed').toBe(200);
    const [rule] = await store.listMessagingRoutingRules(a.ws);
    expect((await boss.c.send('DELETE', `${M}/routing/${rule!.ruleId}`)).status, 'removing a rule is allowed').toBe(200);
    // Turning a channel off is allowed, and saying "on" when it is on changes nothing; turning it back on is not.
    for (const enabled of [true, false]) expect((await boss.c.send('PUT', `${M}/relay/channels/signal`, { enabled })).status, `channel ${enabled}`).toBe(200);
    await refuse('a channel back on', 'PUT', `${M}/relay/channels/signal`, { enabled: true });
    expect((await admin.c.send('PUT', `${M}/relay/channels/signal`, { enabled: true })).status).toBe(200);
    // Without an enabled connector nothing limits the channel, so these two lift the limits as well.
    expect((await admin.c.send('POST', `${M}/connectors/${older}/disable`, {})).status).toBe(200);
    await refuse('connector off', 'POST', `${one}/disable`, {});
    await refuse('connector replaced', 'POST', `${M}/connectors`, { channel: 'signal', enabled: false });
    const off = await admin.c.send('POST', `${one}/disable`, {});
    expect([off.status, off.body.enabled]).toEqual([200, false]);
    expect((await boss.c.send('POST', `${one}/enable`, {})).status, 'putting the limits back is allowed').toBe(200);
  });

  it('an admin from the connection gives nobody lasting access: no seat, no link, no further role; taking away, and people of the connection, are allowed', async () => {
    const a = await connected(IDP_A, keysA);
    const boss = await arrived(a, 'boss', ['admin']);
    const peer = await arrived(a, 'peer', ['viewer']);
    const admin = await seated(a.ws, ['admin']);
    const direct = await seated(a.ws, ['viewer']);
    const other = await seated(a.ws, ['viewer']);
    const team = (await a.c.send('POST', '/host/openwop-app/orgs', { name: 'A client' })).body.orgId!;
    for (const p of [boss, admin]) await createMember({ orgId: team, tenantId: a.ws, displayName: 'Admin', subject: p.userId, roles: ['admin'] });
    const root = `/host/openwop-app/orgs/${encodeURIComponent(a.ws)}`;
    const sub = `/host/openwop-app/orgs/${encodeURIComponent(team)}`;
    const member = (id: string): string => `${root}/members/${encodeURIComponent(id)}`;
    const both = async (what: string, method: string, path: string, body: unknown, ok: number, normal = admin.c): Promise<Body> => {
      const no = await boss.c.send(method, path, body);
      expect([no.status, no.body.details?.code], `${what} ${JSON.stringify(no.body)}`).toEqual([403, 'workspace_only_session']);
      const yes = await normal.send(method, path, body);
      expect(yes.status, `${what} ${JSON.stringify(yes.body)}`).toBe(ok);
      return yes.body;
    };
    const allowed = async (what: string, method: string, path: string, body: unknown, ok: number): Promise<Body> => {
      const r = await boss.c.send(method, path, body);
      expect(r.status, `${what} ${JSON.stringify(r.body)}`).toBe(ok);
      return r.body;
    };

    await both('more roles', 'PATCH', member(direct.memberId), { roles: ['viewer', 'editor'] }, 200);
    await allowed('fewer roles', 'PATCH', member(direct.memberId), { roles: ['viewer'] }, 200);
    await allowed('more roles for a person of the connection', 'PATCH', member(peer.memberId), { roles: ['editor'] }, 200);

    await both('add by subject', 'POST', `${root}/members`, { displayName: 'Service', subject: 'oidc:adr1345-service', roles: ['viewer'] }, 201);
    const placeholder = await allowed('a row that belongs to nobody', 'POST', `${sub}/members`, { displayName: 'Later', roles: ['editor'] }, 201);
    await both('link', 'POST', `${sub}/members/${placeholder.memberId}/link`, { candidateId: `m:${direct.memberId}` }, 200);
    const second = await allowed('another such row', 'POST', `${sub}/members`, { displayName: 'Later too', roles: ['editor'] }, 201);
    await both('bind', 'PATCH', `${sub}/members/${second.memberId}`, { subject: 'oidc:adr1345-other-service' }, 200);
    await both('add existing', 'POST', `${sub}/members/add-existing`, { candidateId: `m:${other.memberId}`, roles: ['viewer'] }, 201);

    await both('group with a role', 'POST', `${root}/groups`, { name: 'Editors', roles: ['editor'], memberIds: [direct.memberId] }, 201);
    const group = await allowed('group of people of the connection', 'POST', `${root}/groups`, { name: 'Peers', roles: ['editor'], memberIds: [peer.memberId] }, 201);
    await both('join a group', 'PATCH', `${root}/groups/${group.groupId}`, { memberIds: [peer.memberId, direct.memberId] }, 200);
    await both('widen a group', 'PATCH', `${root}/groups/${group.groupId}`, { roles: ['editor', 'admin'] }, 200);
    const role = await allowed('a new role', 'POST', `${root}/roles`, { name: 'Reader', scopes: ['workspace:read'] }, 201);
    await both('widen a role', 'PATCH', `${root}/roles/${role.roleId}`, { scopes: ['workspace:read', 'workspace:write'] }, 200);

    expect((await a.c.send('PATCH', member(boss.memberId), { roles: ['owner'] })).status).toBe(200);
    await both('make an owner', 'POST', `${member(direct.memberId)}/transfer-ownership`, {}, 200, a.c);
  });

  it('turning it off, removing the person, the switch, and deleting it each end the session', async () => {
    const a = await connected(IDP_A, keysA);
    const enter = async (nameId: string): Promise<Client> => {
      const { c } = await signIn(a.conn, forConn(a.conn, IDP_A, keysA, { nameId }));
      expect((await c.send('GET', '/host/openwop-app/users/me')).status).toBe(200);
      return c;
    };
    const ended = async (c: Client): Promise<void> => {
      const r = await c.send('GET', '/host/openwop-app/users/me');
      expect(r.status).toBe(401);
      expect(r.body.error).toBe('session_revoked');
    };
    // What its people made does not end with it, so the admin is told what to look at, and where.
    const toReview = [['members', `${PUBLIC}/orgs`], ['webhooks', `${PUBLIC}/operations/webhooks`], ['shared_links', `${PUBLIC}/sharing`], ['message_senders', `${PUBLIC}/access/channels`], ['other', undefined]];
    const one = await enter('one');
    const off = await a.c.send('POST', `${SSO}/status`, { status: 'off' });
    expect(off.body.review?.map((r) => [r.code, r.url])).toEqual(toReview);
    await ended(one);
    expect((await signIn(a.conn, forConn(a.conn, IDP_A, keysA))).hit.status, 'nobody signs in while it is off').toBe(404);
    expect((await a.c.send('POST', `${SSO}/status`, { status: 'on' })).body.review).toBeUndefined();

    const two = await enter('two');
    const twoId = two.session()!.userId;
    await deleteMember((await listWorkspaceRootMembers(a.ws)).find((m) => m.subject === twoId)!.memberId);
    await ended(two);
    await refused(a.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'two' })); // the provider cannot put them back

    const three = await enter('three');
    await toggle('workspace-sso', 'off');
    try { await ended(three); } finally { await toggle('workspace-sso', 'on'); }

    await denyLinkedSubject(a.ws, `${a.conn.connectionId}:leaver`);
    await refused(a.conn, forConn(a.conn, IDP_A, keysA, { nameId: 'leaver' }));

    const four = await enter('four');
    const gone = await a.c.send('DELETE', SSO);
    expect(gone.status).toBe(200);
    expect(gone.body.review?.map((r) => [r.code, r.url])).toEqual(toReview);
    await ended(four);
    expect((await a.c.send('GET', SSO)).body.connection).toBeNull();
  });

  it('an admin cannot decide what the workspace trusts, so cannot sign in as its owner', async () => {
    const a = await connected(IDP_A, keysA);
    const { c: admin } = await owner(); // somebody else, with a workspace of their own
    await createMember({ orgId: a.ws, tenantId: a.ws, displayName: 'Admin', subject: admin.session()!.userId!, roles: ['admin'] });
    expect((await admin.send('POST', `/host/openwop-app/workspaces/${encodeURIComponent(a.ws)}/switch`)).status).toBe(200);
    const before = await getWorkspaceSsoConnection(a.conn.connectionId);
    const refuses = async (method: string, path: string, body: unknown): Promise<void> => {
      const r = await admin.send(method, path, body);
      expect([r.status, r.body.details?.code], `${method} ${JSON.stringify(body).slice(0, 60)}`).toEqual([403, 'owner_required']);
    };
    await refuses('PATCH', SSO, { saml: { certs: [selfSignedCert(keysB)] } });
    await refuses('PATCH', SSO, { saml: { ssoUrl: 'https://admin.adr1345.test/sso' } });
    await refuses('PATCH', SSO, { assumeMfa: true });
    await refuses('PATCH', SSO, { displayName: 'Both', saml: { certs: [selfSignedCert(keysB)] } });
    expect(await getWorkspaceSsoConnection(a.conn.connectionId)).toEqual(before);
    await refused(a.conn, forConn(a.conn, IDP_A, keysB)); // the admin's own key signs nobody in

    // What an admin keeps: reading, renaming, and taking the sign-on away.
    expect((await admin.send('GET', SSO)).body.connection?.connectionId).toBe(a.conn.connectionId);
    expect((await admin.send('PATCH', SSO, { displayName: 'Renamed' })).status).toBe(200);
    expect((await admin.send('POST', `${SSO}/status`, { status: 'off' })).status).toBe(200);
    await refuses('POST', `${SSO}/status`, { status: 'on' });
    expect((await admin.send('DELETE', SSO)).status).toBe(200);
    await refuses('POST', SSO, draft(IDP_B, keysB));
    expect((await a.c.send('POST', SSO, draft(IDP_B, keysB))).status, 'positive control: the owner').toBe(201);
  });

  it('a session ends when what it rested on is withdrawn: its certificate, the second-factor word, or an off and on again', async () => {
    const a = await connected(IDP_A, keysA);
    const [certA, certB] = [selfSignedCert(keysA), selfSignedCert(keysB)];
    const patch = async (body: unknown): Promise<void> => { const r = await a.c.send('PATCH', SSO, body); expect(r.status, JSON.stringify(r.body)).toBe(200); };
    const me = async (c: Client): Promise<number> => (await c.send('GET', '/host/openwop-app/users/me')).status;
    const enter = async (keys: typeof keysA, nameId: string): Promise<Client> => {
      const { c } = await signIn(a.conn, forConn(a.conn, IDP_A, keys, { nameId }));
      expect(await me(c), nameId).toBe(200);
      return c;
    };
    await patch({ saml: { certs: [certA] } });
    const one = await enter(keysA, 'one');
    await patch({ saml: { certs: [certA, certB] } });
    await patch({ saml: { ssoUrl: 'https://idp.adr1345.test/sso2' }, assumeMfa: true, displayName: 'Rotating' });
    expect(await me(one), 'adding the next certificate signs nobody out').toBe(200);
    await patch({ saml: { certs: [certB] } });
    expect(await me(one), 'its certificate is gone').toBe(401);

    const two = await enter(keysB, 'two');
    expect(two.session()?.mfa).toBe(true);
    await patch({ assumeMfa: false });
    expect(await me(two), 'its second factor rested on that word').toBe(401);

    const three = await enter(keysB, 'three');
    for (const status of ['off', 'on']) expect((await a.c.send('POST', `${SSO}/status`, { status })).status).toBe(200);
    expect(await me(three), 'off and on again does not bring it back').toBe(401);
    await enter(keysB, 'three');
  });

  it('deleting the workspace deletes its connection and ends its sessions; deleting one of its organizations does not', async () => {
    const a = await connected(IDP_A, keysA);
    const { c } = await signIn(a.conn, forConn(a.conn, IDP_A, keysA));
    const id = a.conn.connectionId;
    const org = await a.c.send('POST', '/host/openwop-app/orgs', { name: 'A client' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const del = async (orgId: string): Promise<void> => {
      const r = await a.c.send('DELETE', `/host/openwop-app/orgs/${encodeURIComponent(orgId)}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    await del(org.body.orgId!);
    expect((await getWorkspaceSsoConnection(id))?.status).toBe('on');
    expect((await c.send('GET', '/host/openwop-app/users/me')).status).toBe(200);
    await del(a.ws);
    expect(await getWorkspaceSsoConnection(id)).toBeNull();
    expect((await c.send('GET', '/host/openwop-app/users/me')).status).toBe(401);
    expect((await new Client().send('GET', loginPath(id))).status).toBe(404);
  });

  it('only a member manager who just signed in, as a person of this host, may read or change it; every change is audited', async () => {
    const o = await owner();
    expect((await o.c.send('GET', SSO)).body.connection).toBeNull();
    o.age.s = 3600;
    for (const [method, path, body] of [['GET', SSO], ['POST', SSO, draft(IDP_A, keysA)], ['PATCH', SSO, {}], ['POST', `${SSO}/status`, { status: 'on' }], ['DELETE', SSO]] as const) {
      const r = await o.c.send(method, path, body);
      expect([r.status, r.body.details?.code], `${method} ${path}`).toEqual([403, 'reauth_required']);
      // A SAML session has no `auth_time`, so "sign in again" alone would send those people round in a circle.
      expect(r.body.message).toContain('SAML provider does not count');
    }
    o.age.s = 5;
    const made = await o.c.send('POST', SSO, draft(IDP_A, keysA));
    expect(made.body.connection).toMatchObject({ status: 'draft', assumeMfa: false });
    expect(JSON.stringify(made.body)).not.toContain('BEGIN CERTIFICATE');
    const conn = made.body.connection!;
    expect(conn.service).toEqual({
      entityId: `${PUBLIC}/host/openwop-app/auth/saml/c/${conn.connectionId}/metadata`,
      acsUrl: `${PUBLIC}/host/openwop-app/auth/saml/c/${conn.connectionId}/acs`,
      loginUrl: `${PUBLIC}/host/openwop-app/auth/saml/c/${conn.connectionId}/login`,
    });
    // Over plain HTTP every sign-in would be refused, so the admin is told while setting it up.
    expect(conn.warnings).toEqual([{ code: 'secure_cookie_required', message: expect.stringContaining('OPENWOP_COOKIE_SECURE=true') }]);
    process.env.OPENWOP_COOKIE_SECURE = 'true';
    try { expect((await o.c.send('GET', SSO)).body.connection?.warnings).toEqual([]); } finally { delete process.env.OPENWOP_COOKIE_SECURE; }
    // A draft can be described to the provider, but nobody signs in through it.
    const anon = new Client();
    expect((await anon.send('GET', new URL(conn.service.entityId).pathname)).status).toBe(200);
    expect((await anon.send('GET', new URL(conn.service.loginUrl).pathname)).status).toBe(404);
    expect((await signIn(conn, forConn(conn, IDP_A, keysA))).hit.status).toBe(404);
    expect((await o.c.send('POST', SSO, draft(IDP_B, keysB))).body.details?.code).toBe('connection_exists');
    expect((await o.c.send('PATCH', SSO, { saml: { idpEntityId: IDP_B } })).body.details?.code).toBe('provider_fixed');
    expect((await o.c.send('PATCH', SSO, { saml: { certs: [selfSignedCert(keysA), selfSignedCert(keysB)] } })).body.connection?.saml.certs).toHaveLength(2);
    expect((await o.c.send('POST', `${SSO}/status`, { status: 'on' })).status).toBe(200);
    const loginUrl = `${new URL(conn.service.loginUrl).pathname}?returnTo=${encodeURIComponent('/\\evil.com')}`;
    expect((await anon.send('GET', loginUrl)).status).toBe(200);
    const login = await anon.send('POST', loginUrl, new URLSearchParams({ returnTo: '/\\evil.com' }));
    expect(new URL(login.location!).searchParams.get('RelayState')).toBe('/');
    // A person of the provider may not touch the settings that say who they are.
    const inside = await signIn(conn, forConn(conn, IDP_A, keysA));
    expect((await inside.c.send('GET', SSO)).status).toBe(403);
    const chain = (await listChain(o.ws)).filter((e) => e.kind === 'security.workspace_sso');
    expect(chain.map((e) => e.payload.action)).toEqual(['created', 'updated', 'turned_on']);
    expect(chain.every((e) => typeof e.payload.actor === 'string')).toBe(true);

    process.env.OPENWOP_SUPERADMIN_TENANTS = o.ws;
    try {
      expect((await signIn(conn, forConn(conn, IDP_A, keysA))).hit.status, 'a workspace that became an operator\'s').toBe(404);
      await o.c.send('POST', `${SSO}/status`, { status: 'off' });
      expect((await o.c.send('POST', `${SSO}/status`, { status: 'on' })).body.details?.code).toBe('superadmin_workspace');
    } finally { delete process.env.OPENWOP_SUPERADMIN_TENANTS; }
  });

  it.each([
    ['an http address', { ssoUrl: 'http://idp.test/sso' }, 'saml.ssoUrl'],
    ['credentials in the address', { ssoUrl: 'https://u:p@idp.test/sso' }, 'saml.ssoUrl'],
    ['no entity id', { idpEntityId: '' }, 'saml.idpEntityId'],
    ['no certificate', { certs: [] }, 'saml.certs'],
    ['three certificates', { certs: ['a', 'b', 'c'] }, 'saml.certs'],
    ['text that is not a certificate', { certs: ['hello'] }, 'saml.certs'],
    ['an expired certificate', { certs: [selfSignedCert(keysA, { notAfter: new Date(Date.now() - 86_400_000) })] }, 'saml.certs'],
  ])('refuses %s', async (_name, patch, field) => {
    const o = await owner();
    const d = draft(IDP_A, keysA);
    const r = await o.c.send('POST', SSO, { ...d, saml: { ...(d.saml as Record<string, unknown>), ...patch } });
    expect([r.status, r.body.details?.field]).toEqual([400, field]);
  });

  it('the environment-configured provider behaves as before: plain principal, vouched email, second factor assumed, same storage keys', async () => {
    Object.assign(process.env, {
      OPENWOP_SAML_IDP_SSO_URL: settings.entryPoint, OPENWOP_SAML_IDP_CERT: selfSignedCert({ publicKey, privateKey }),
      OPENWOP_SAML_SP_ENTITY_ID: SP, OPENWOP_SAML_ACS_URL: ACS, OPENWOP_SAML_TENANT: 'adr1345-env',
    });
    try {
      const assertionId = `_a${randomUUID().replace(/-/g, '')}`;
      // Another service's Recipient: the env lane has never read it, and still does not.
      const response = signedResponse({ assertionId, nameId: 'env-person', email: 'env@company.test', recipient: 'https://elsewhere.test/acs' });
      const c = new Client();
      const hit = await c.send('POST', '/host/openwop-app/auth/saml/sso/acs', new URLSearchParams({ SAMLResponse: response, RelayState: '/dash' }));
      expect([hit.status, hit.location]).toEqual([302, '/dash']);
      const user = await getUserByPrincipal('adr1345-env', 'saml:env-person');
      expect(user).toMatchObject({ email: 'env@company.test', emailProvenance: 'idp', source: 'saml' });
      expect(isEmailVouched(user!)).toBe(true);
      const s = c.session()!;
      expect(s).toMatchObject({ userId: user!.userId, tenantId: 'adr1345-env', personalTenant: 'adr1345-env', mfa: true });
      expect(s).not.toHaveProperty('workspaceSso');
      const claim = createHash('sha256').update(`${IDP}|${assertionId}`).digest('hex');
      expect(await hostExtStorage().kvGet(`saml:assertion:${claim}`)).not.toBeNull();
      const login = await c.send('GET', '/host/openwop-app/auth/saml/sso/login');
      expect(login.location).toContain(settings.entryPoint);
      const minted = (await hostExtStorage().kvList('saml:reqid:')).map((r) => r.key);
      expect(minted.some((k) => /^saml:reqid:_[0-9a-f]+$/.test(k)), minted.join()).toBe(true);
      process.env.OPENWOP_SAML_TENANT = ' ';
      expect(samlSettings()?.tenantId, 'blank means not set, never a tenant with no name').toBe('default');
    } finally { for (const k of SAML_KEYS) delete process.env[k]; }
  });
});
