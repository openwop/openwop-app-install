/**
 * Production SAML 2.0 SSO routes — the real enterprise login (Okta / Azure AD…).
 * OFF until the `OPENWOP_SAML_*` env vars are set (see `host/auth/samlSso.ts`);
 * every route 404s when unconfigured.
 *
 *   GET  /v1/host/openwop-app/auth/saml/sso/login[?returnTo=/]  SP-initiated → redirect to IdP
 *   POST /v1/host/openwop-app/auth/saml/sso/acs                 IdP POSTs SAMLResponse → session
 *   GET  /v1/host/openwop-app/auth/saml/sso/metadata           SP metadata XML (upload to the IdP)
 *
 * These are PRE-AUTH (the user has no session yet), so the prefix is on the auth
 * middleware's PUBLIC_PATH_PREFIXES allowlist. On a validated assertion the ACS
 * provisions a durable `User` keyed `saml:<NameID>` and issues a session cookie —
 * SAML becomes a first-class login alongside OIDC + password (ADR 0002 / RFC 0050).
 *
 * ADR-1345 D2 — the same three handlers also serve a WORKSPACE's own provider:
 *
 *   GET  /host/openwop-app/auth/saml/c/:connectionId/login      a page with one button
 *   POST /host/openwop-app/auth/saml/c/:connectionId/login      → redirect to the provider
 *   POST /host/openwop-app/auth/saml/c/:connectionId/acs
 *   GET  /host/openwop-app/auth/saml/c/:connectionId/metadata
 *
 * One implementation: a handler is given a LANE, which resolves the settings of
 * the provider this request is for, and nothing after that reads the path again.
 * What differs for a workspace's provider is decided once, from
 * `settings.connection`: the principal is connection-qualified, its email is
 * never vouched, and the session cannot leave the workspace.
 *
 * LOGIN CSRF (workspace connections only). Whoever controls a workspace's provider
 * can sign a valid assertion for themselves and make someone else's browser post it,
 * leaving that person working inside the attacker's workspace. Two rules close it:
 *
 *  1. The answer must come back in the BROWSER that asked. The request id is stored
 *     with the browser's `__session` id. No new cookie: Firebase Hosting forwards only
 *     `__session`. The provider's answer is a cross-site POST, so the cookie must be
 *     `SameSite=None; Secure` (it is in production); a `Lax` cookie is not sent, and
 *     the sign-in is refused rather than accepted without it.
 *  2. The request must be started HERE by a click. Rule 1 alone is not enough: a
 *     hostile page could send a victim to a login address that redirects at once to the
 *     attacker's own provider, which then answers a request that browser really made.
 *     So GET only shows where you are going, and the POST that asks refuses another
 *     site's origin and a browser with no session.
 *
 * The environment's provider keeps its behaviour, provider-started sign-in included.
 */
import express, { type Express, type Request, type RequestHandler } from 'express';
import { OpenwopError } from '../types.js';
import { resolveActiveWorkspace } from '../host/activeWorkspacePref.js';
import { createMember, getWorkspace, isWorkspaceMember } from '../host/accessControlService.js';
import { memberAdded } from '../host/memberLifecycleEvents.js';
import { createLogger } from '../observability/logger.js';
import { issueUserSession, liveSessionSidOf } from '../middleware/auth.js';
import { mintAnonSession, setAnonSessionCookie } from '../middleware/cookieSession.js';
import { requireSameSiteForSession } from '../middleware/csrf.js';
import { getUserByPrincipal, upsertFromPrincipal, sessionEpochOf, userIdFor } from '../features/users/usersService.js';
import { configuredPublicBaseUrl } from '../features/featureRoute.js';
import { isLinkedSubjectDenied, combinedSubjectLinkingActive } from '../host/auth/subjectLinkService.js';
import { evaluateSubjectLinkTrustRoot } from '../host/auth/scimProvisioningService.js';
import { samlSettingsFor, samlAuthorizeUrl, samlValidate, samlMetadata, type SamlIdentity, type SamlSettings } from '../host/auth/samlSso.js';
import { describableWorkspaceSsoConnection, usableWorkspaceSsoConnection, type WorkspaceSsoConnection } from '../host/auth/workspaceSso.js';
import { workspaceSsoSubject } from '../host/auth/workspaceSsoPrincipal.js';
import { workspaceSsoUrls } from '../host/auth/workspaceSsoUrls.js';
import type { Storage } from '../storage/storage.js';
import { safeInAppPathOr } from '../host/safeRedirect.js';

const log = createLogger('routes.authSamlSso');

/** Only same-site relative paths — block open-redirect via RelayState.
 *  ADR 0833 D5: the shared predicate; this copy accepted `/\evil.com` (S5). */
function safeReturnTo(v: unknown): string {
  return safeInAppPathOr(v, '/');
}

const START_PAGE_HEADERS = {
  // No `form-action`: browsers apply it to every redirect after the submit, and a
  // provider may hop through addresses of its own. The page has one fixed form.
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY', // the click must be the person's, not a framed one
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin', // `no-referrer` would make the form's Origin `null`
  'Cache-Control': 'no-store',
};

const escapeHtml = (v: string): string =>
  v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The form posts to its own address, so the page needs no script and no link. */
function startPage(workspace: string, providerHost: string, returnTo: string): string {
  const name = escapeHtml(workspace);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Sign in to ${name}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:15vh auto;padding:0 1.25rem}h1{font-size:1.375rem}button{font:inherit;font-weight:600;padding:.625rem 1.25rem;min-height:44px}</style></head>
<body><main>
<h1>Sign in to ${name}</h1>
<p>You will sign in at <strong>${escapeHtml(providerHost)}</strong>. Continue only if you meant to join this workspace.</p>
<form method="post"><input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}"><button type="submit">Continue</button></form>
</main></body></html>`;
}

/** Which provider this request is for; throws the canonical 404 when there is none. */
type Lane = (req: Request) => Promise<SamlSettings>;

const envLane: Lane = async () => {
  const s = samlSettingsFor('env');
  if (!s) throw new OpenwopError('not_found', 'SAML SSO is not configured on this host.', 404, {});
  return s;
};

/** ADR-1345 D2 — a workspace's connection, named by the path alone. An unknown
 *  id, a connection that is off and a switched-off feature answer the same 404. */
const connectionLane = (find: (connectionId: string) => Promise<WorkspaceSsoConnection | null>): Lane => async (req) => {
  const c = await find(String(req.params.connectionId));
  const base = configuredPublicBaseUrl(); // never the request's Host: it would name the audience
  if (!c || !base) throw new OpenwopError('not_found', 'This sign-on connection does not exist or is not on.', 404, {});
  return samlSettingsFor(c, workspaceSsoUrls(base, c.connectionId));
};

/**
 * ADR-1345 D3 — a workspace's provider may bring NEW people in, as viewers. A
 * person who already has an account there and is no longer a member was removed:
 * their provider cannot put them back. The membership is written before the
 * account, so a crash between the two is retried instead of stranding them.
 */
async function admitToWorkspace(s: SamlSettings, principalId: string, identity: SamlIdentity): Promise<boolean> {
  const existing = await getUserByPrincipal(s.tenantId, principalId);
  if (existing) return existing.status !== 'active' || isWorkspaceMember(existing.userId, s.tenantId); // a disabled account gets its own refusal below
  const subject = userIdFor(s.tenantId, principalId);
  if (await isWorkspaceMember(subject, s.tenantId)) return true;
  // No address on the member row: it would read as one the workspace verified.
  const member = await createMember({ orgId: s.tenantId, tenantId: s.tenantId, subject, displayName: identity.displayName ?? 'Workspace member', roles: ['viewer'] });
  memberAdded(member, subject);
  return true;
}

export function registerSamlSsoRoutes(app: Express, deps: { storage?: Storage } = {}): void {
  const storage = deps.storage;
  // SP-initiated: bounce the browser to the IdP with a relay-stated AuthnRequest.
  app.get('/host/openwop-app/auth/saml/sso/login', async (req, res, next) => {
    try {
      const s = await envLane(req);
      const url = await samlAuthorizeUrl(s, safeReturnTo(req.query.returnTo), storage);
      res.redirect(url);
    } catch (err) { next(err); }
  });

  // A workspace's provider: say where the person is going, and wait for the click.
  const form = express.urlencoded({ extended: false, limit: '256kb' });
  const workspaceLane = connectionLane(usableWorkspaceSsoConnection);
  app.get('/host/openwop-app/auth/saml/c/:connectionId/login', async (req, res, next) => {
    try {
      const s = await workspaceLane(req);
      // The browser needs a session for the answer to be tied to; keep the one it has.
      if (!(await liveSessionSidOf(req))) setAnonSessionCookie(res, mintAnonSession());
      const name = (await getWorkspace(s.tenantId))?.name ?? 'this workspace';
      res.set(START_PAGE_HEADERS).type('html').send(startPage(name, new URL(s.entryPoint).host, safeReturnTo(req.query.returnTo)));
    } catch (err) { next(err); }
  });
  app.post('/host/openwop-app/auth/saml/c/:connectionId/login', requireSameSiteForSession(), form, async (req, res, next) => {
    try {
      const s = await workspaceLane(req);
      const browser = await liveSessionSidOf(req);
      if (!browser) throw new OpenwopError('forbidden', 'Open the sign-in page in this browser and try again.', 403, { code: 'sign_in_not_started_here' });
      const url = await samlAuthorizeUrl(s, safeReturnTo((req.body as { returnTo?: unknown } | undefined)?.returnTo), storage, browser);
      res.set('Cache-Control', 'no-store').redirect(303, url);
    } catch (err) { next(err); }
  });

  // Assertion Consumer Service — the IdP's browser-driven form POST lands here.
  const acs = (lane: Lane): RequestHandler =>
    async (req, res, next) => {
      try {
        const s = await lane(req);
        const connectionId = s.connection?.connectionId;
        const body = (req.body ?? {}) as { SAMLResponse?: string; RelayState?: string };
        if (!body.SAMLResponse) throw new OpenwopError('validation_error', 'Missing SAMLResponse.', 400, {});

        let identity;
        try {
          identity = await samlValidate(s, body.SAMLResponse, body.RelayState, storage, connectionId ? await liveSessionSidOf(req) : undefined);
        } catch (e) {
          // Rejected assertion (bad signature / expired / wrong audience / forged).
          log.warn('saml_sso_rejected', { reason: e instanceof Error ? e.message : 'invalid', ...(connectionId ? { connectionId } : {}) });
          res.redirect('/?ssoError=1');
          return;
        }

        // RFC 0159 §A.3 (ADR 0613) — the combined leaver contract, enforced in
        // PRODUCTION (not just the conformance seam), so the advertised
        // `capabilities.auth.subjectLinking` is behaviorally honest. A valid
        // assertion for a subject whose LINKED SCIM identity was deactivated MUST
        // NOT mint a session. The deny is keyed on the SCIM `externalId` ==
        // persistent SAML `NameID`; consult it under this SP's deployment tenant.
        // For the link to fire the operator MUST align OPENWOP_SAML_TENANT ==
        // OPENWOP_SCIM_TENANT (the RFC 0159 "same-tenant link" requirement).
        // Fail CLOSED (§A.4): a store read error refuses the login rather than
        // letting a leaver in during a storage outage.
        // RFC 0163 §B.1 (ADR 0620) — trust-root scoping, applied in PRODUCTION,
        // not only the test seam. Before honouring the cross-lane link, verify
        // the assertion's SIGNED issuer matches the IdP entityID the SCIM
        // connection was bound to (OPENWOP_SCIM_IDP_ENTITY_ID for the real
        // /scim/v2 lane, or the per-record entityID). A cross-IdP identifier
        // collision MUST NOT authenticate as the SCIM-linked principal, and a
        // BOUND link we cannot trust-root-verify fails closed (§B.2). `no-link`
        // falls through to the RFC 0159 deny contract; `unbound` fails closed in a
        // both-profiles deployment (RFC 0164 §A.2, below) but otherwise falls
        // through — a SAML-only or pre-RFC-0163 deployment is unaffected.
        // ADR-1345 D3 — for a workspace's own provider the NameID is only
        // meaningful together with the connection that asserted it, so the deny,
        // the link and the principal all use the qualified name.
        const subject = connectionId ? workspaceSsoSubject(connectionId, identity.nameId) : identity.nameId;
        let trustRoot;
        try {
          trustRoot = await evaluateSubjectLinkTrustRoot(
            s.tenantId,
            subject,
            identity.issuer,
            connectionId ? undefined : process.env.OPENWOP_SCIM_IDP_ENTITY_ID,
          );
        } catch (e) {
          log.warn('saml_sso_trust_root_check_failed_closed', { reason: e instanceof Error ? e.message : 'error' });
          trustRoot = 'mismatch' as const;
        }
        // RFC 0164 §A.2 (ADR 0623) — in a deployment that advertises BOTH
        // profiles, a subject the host cannot bind to a shared trust root
        // (`unbound`) MUST fail closed: 0163's `unbound` deny-only carve-out is
        // REMOVED for the combined contract. Gated on the SAME
        // `combinedSubjectLinkingActive()` predicate the advert uses, so a
        // single-profile / pre-0164 deployment keeps the carve-out unchanged.
        if (trustRoot === 'unbound' && combinedSubjectLinkingActive()) {
          log.warn('saml_sso_unbound_refused', { tenantId: s.tenantId });
          res.redirect('/?ssoError=1');
          return;
        }
        if (trustRoot === 'mismatch') {
          log.warn('saml_sso_trust_root_mismatch_refused', { tenantId: s.tenantId });
          res.redirect('/?ssoError=1');
          return;
        }

        let linkedDenied: boolean;
        try {
          linkedDenied = await isLinkedSubjectDenied(s.tenantId, subject);
        } catch (e) {
          log.warn('saml_sso_link_check_failed_closed', { reason: e instanceof Error ? e.message : 'error' });
          linkedDenied = true;
        }
        if (linkedDenied) {
          log.warn('saml_sso_linked_deactivated_refused', { tenantId: s.tenantId });
          res.redirect('/?ssoError=1');
          return;
        }

        // Provision-or-resolve the durable User for this IdP subject, then bind a
        // session — SAML is now a real login. `saml:<NameID>` is the stable,
        // opaque RBAC subject (ADR 0003); groups captured verbatim (RFC 0049/ADR 0006).
        const principalId = `saml:${subject}`;
        if (connectionId && !(await admitToWorkspace(s, principalId, identity))) {
          log.warn('saml_sso_removed_member_refused', { tenantId: s.tenantId, connectionId });
          res.redirect('/?ssoError=1');
          return;
        }
        const user = await upsertFromPrincipal({
          tenantId: s.tenantId,
          principalId,
          source: 'saml',
          emailProvenance: connectionId ? 'workspace-idp' : 'idp',
          ...(identity.email ? { email: identity.email } : {}),
          ...(identity.displayName ? { displayName: identity.displayName } : {}),
          groups: identity.groups,
        });
        // USERS-1 (fail-closed, finding H5): a valid IdP assertion is
        // authentication, not authorization to hold a session. The host's
        // disable lifecycle is the fail-closed lockout — `upsertFromPrincipal`
        // deliberately never re-activates a disabled record, so consult the
        // resolved status and refuse BEFORE minting the session cookie.
        if (user.status !== 'active') {
          log.warn('saml_sso_disabled_user_refused', { userId: user.userId });
          throw new OpenwopError('forbidden', 'This account is disabled.', 403, { userId: user.userId });
        }
        // ADR 0389 P4: an IdP-provisioned sign-in satisfies tenant MFA policy BY
        // DELEGATION — the org's IdP owns the factor requirement; double-gating
        // would dead-end SSO users with no Firebase factor to enroll. Grade-pass
        // SEC-G2 honesty valve: OPENWOP_SAML_ASSUME_MFA=false switches from
        // assume-by-delegation to judging the assertion's AuthnContextClassRef
        // (multifactor/timesync/smartcard classes count; absent/password ⇒ no
        // mark, and the user hits the requireMfa gate honestly).
        // ADR-1345 D3: a workspace's provider is assumed to ask for a second factor
        // only when the workspace says so (default no).
        const assumeMfa = s.connection ? s.connection.assumeMfa : process.env.OPENWOP_SAML_ASSUME_MFA !== 'false';
        const acr = identity.authnContextClassRef ?? '';
        const mfaByContext = /multifactor|mfa|timesynctoken|smartcard/i.test(acr);
        // ADR 0434 P4 (grade fix IDN-2) — honor the subject's last active
        // workspace here too. Wiring only the OIDC-bind mint left the app
        // INCONSISTENT: the same human landed in their shared workspace after a
        // Google sign-in but in their personal tenant after SAML. Same
        // fail-closed resolution — a stale preference cannot resurrect access
        // that was revoked.
        // (A workspace's own sign-on has one workspace; there is nothing to restore.)
        const samlActive = connectionId ? s.tenantId : await resolveActiveWorkspace(user.userId, s.tenantId, isWorkspaceMember);
        issueUserSession(res, { userId: user.userId, tenantId: samlActive, personalTenant: s.tenantId, mfa: assumeMfa || mfaByContext, epoch: sessionEpochOf(user), freshAuth: true, ...(s.connection ? { workspaceSso: { connectionId: s.connection.connectionId, trust: s.connection.trust } } : {}) });
        log.info('saml_sso_login', { userId: user.userId, groups: identity.groups.length, ...(connectionId ? { connectionId } : {}) });
        res.redirect(safeReturnTo(body.RelayState));
      } catch (err) { next(err); }
    };
  app.post('/host/openwop-app/auth/saml/sso/acs', form, acs(envLane));
  app.post('/host/openwop-app/auth/saml/c/:connectionId/acs', form, acs(workspaceLane));

  // SP metadata — the company uploads this (or its URL) when creating the IdP app.
  const metadata = (lane: Lane): RequestHandler => async (req, res, next) => {
    try {
      const s = await lane(req);
      res.type('application/xml').send(samlMetadata(s));
    } catch (err) { next(err); }
  };
  app.get('/host/openwop-app/auth/saml/sso/metadata', metadata(envLane));
  // Served before the connection is on: the admin gives this to the provider first.
  app.get('/host/openwop-app/auth/saml/c/:connectionId/metadata', metadata(connectionLane(describableWorkspaceSsoConnection)));
}
