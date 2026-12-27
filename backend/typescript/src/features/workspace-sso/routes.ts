/**
 * ADR-1345 D1/D2 — the routes for a workspace's own sign-on.
 * Host extension (`/host/openwop-app/workspace-sso`), never on the wire, and no
 * agent tool reaches them.
 *
 *   GET    /host/openwop-app/workspace-sso          → 200 { connection | null }
 *   POST   /host/openwop-app/workspace-sso          → 201 { connection }  (status `draft`)
 *   PATCH  /host/openwop-app/workspace-sso          → 200 { connection }
 *   POST   /host/openwop-app/workspace-sso/status   → 200 { connection, review? }  { status: 'on' | 'off' }
 *   DELETE /host/openwop-app/workspace-sso          → 200 { review }
 *
 * Every one, the read included, asks the same questions in the same order
 * ({@link adminOf}). Adding a connection, turning it on, and changing its
 * certificates, sign-on address or second-factor setting also need an OWNER
 * ({@link requireTrustOwner}). The workspace is always the caller's active one.
 */
import type { Express, Request } from 'express';
import { OpenwopError } from '../../types.js';
import { isSharedWorkspaceTenant } from '../../host/accessControlService.js';
import { actingAccess, callerTenantAccess, requireOwner } from '../../host/actingAccess.js';
import { refuseWorkspaceSsoSession, requireRecentAuth, requireSignedInPerson } from '../../host/recentAuth.js';
import {
  certSummary, createWorkspaceSsoConnection, deleteWorkspaceSsoConnection, setWorkspaceSsoStatus,
  updateWorkspaceSsoConnection, workspaceSsoConnectionOf, WORKSPACE_SSO_TOGGLE, type WorkspaceSsoConnection, type WorkspaceSsoInput,
} from '../../host/auth/workspaceSso.js';
import { configuredPublicBaseUrl, requireFeatureEnabled, requireTenantScope, tenantOf } from '../featureRoute.js';
import { workspaceSsoUrls } from '../../host/auth/workspaceSsoUrls.js';
import { sessionCookieIsCrossSite } from '../../middleware/cookieSession.js';

const PATH = '/host/openwop-app/workspace-sso';

/**
 * Who may read, rename, turn off or delete the connection: a signed-in person who manages this
 * shared workspace's members and signed in within the last 15 minutes. Not a
 * key, and not a person of the workspace's own provider — they could otherwise
 * replace the certificates that decide who they are. The recent sign-in is read
 * from an OIDC token's `auth_time`, which a SAML session has not got: someone who
 * signs in only through the host-wide SAML provider is refused every time.
 */
async function adminOf(req: Request): Promise<{ tenantId: string; actor: string; publicBase: string }> {
  await requireFeatureEnabled(req, WORKSPACE_SSO_TOGGLE, 'Workspace sign-on');
  await requireTenantScope(req, 'host:members:manage');
  const actor = requireSignedInPerson(req, "A workspace's sign-on can be managed only by a signed-in person.");
  refuseWorkspaceSsoSession(req, "Sign in with your own account to manage this workspace's sign-on.");
  requireRecentAuth(req, Date.now(), "Sign in again to manage this workspace's sign-on. A sign-in through this host's SAML provider does not count; use another sign-in method.");
  const tenantId = tenantOf(req);
  if (!isSharedWorkspaceTenant(tenantId)) {
    throw new OpenwopError('conflict', 'Only a shared workspace can have its own sign-on.', 409, { code: 'shared_workspace_required' });
  }
  const publicBase = configuredPublicBaseUrl();
  if (!publicBase) {
    throw new OpenwopError('conflict', 'This host has no public address set (OPENWOP_PUBLIC_BASE_URL), so a provider could not send people back to it.', 409, { code: 'public_address_missing' });
  }
  return { tenantId, actor, publicBase };
}

/**
 * Whoever decides what this workspace believes about its people can sign in as
 * any of them, its owners included: install a certificate, sign an assertion
 * that names the owner. So those decisions need the owner role, not only
 * `host:members:manage`, which an admin has too (ADR 0797's rule for ownership).
 * Turning a connection off and deleting it only take access away.
 */
async function requireTrustOwner(req: Request, what: string): Promise<void> {
  requireOwner(req, await actingAccess(req, await callerTenantAccess(req)), what);
}

/** Why nobody could sign in even with a correct connection, said where the admin
 *  sets it up rather than as a failed sign-in later. The provider's answer is a
 *  cross-site POST, and a browser sends only a `SameSite=None; Secure` cookie with it. */
function warnings(): Array<{ code: string; message: string }> {
  return sessionCookieIsCrossSite() ? [] : [{
    code: 'secure_cookie_required',
    message: 'Sign-in through this connection will be refused, because this host does not use secure cookies. Serve it over HTTPS with NODE_ENV=production or OPENWOP_COOKIE_SECURE=true.',
  }];
}

/** What an admin sees: the addresses to give the provider, and which
 *  certificates are stored (not their text). */
function view(c: WorkspaceSsoConnection, publicBase: string): Record<string, unknown> {
  return {
    connectionId: c.connectionId, displayName: c.displayName, status: c.status, assumeMfa: c.assumeMfa,
    saml: { ssoUrl: c.saml.ssoUrl, idpEntityId: c.saml.idpEntityId, certs: c.saml.certs.map(certSummary) },
    service: workspaceSsoUrls(publicBase, c.connectionId),
    createdAt: c.createdAt, updatedAt: c.updatedAt,
    warnings: warnings(),
  };
}

/**
 * Turning the sign-on off ends its sessions, not what its people made while it
 * was on (`host/recentAuth.ts` lists what they could never make). So `off` and
 * delete answer with what an admin should look at, and where.
 */
const reviewList = (publicBase: string): Array<{ code: string; message: string; url?: string }> => [
  { code: 'members', message: 'Members, their roles and pending invitations.', url: `${publicBase}/orgs` },
  { code: 'webhooks', message: 'Outgoing webhooks.', url: `${publicBase}/operations/webhooks` },
  { code: 'shared_links', message: 'Shared links.', url: `${publicBase}/sharing` },
  { code: 'message_senders', message: 'Message channels and relays, and the senders approved for them. Senders approved for a whole relay channel are listed at /host/openwop-app/messaging/allowlist.', url: `${publicBase}/access/channels` },
  { code: 'other', message: 'If you use them: outside collaborators, dealer portal links, chat widgets and app connections.' },
];

/** Only the fields a request may set; anything else is refused, not ignored. */
function inputOf(req: Request): WorkspaceSsoInput {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new OpenwopError('validation_error', 'A JSON object is required.', 400, {});
  const unknown = Object.keys(body).filter((k) => !['displayName', 'saml', 'assumeMfa'].includes(k));
  if (unknown.length > 0) throw new OpenwopError('validation_error', `Unknown field: ${unknown[0]}.`, 400, { field: unknown[0] });
  return body;
}

export function registerWorkspaceSsoRoutes(app: Express): void {
  app.get(PATH, async (req, res, next) => {
    try {
      const { tenantId, publicBase } = await adminOf(req);
      const c = await workspaceSsoConnectionOf(tenantId);
      res.setHeader('cache-control', 'no-store');
      res.json({ connection: c ? view(c, publicBase) : null });
    } catch (err) { next(err); }
  });

  app.post(PATH, async (req, res, next) => {
    try {
      const { tenantId, actor, publicBase } = await adminOf(req);
      await requireTrustOwner(req, "add this workspace's sign-on");
      res.status(201).json({ connection: view(await createWorkspaceSsoConnection(tenantId, actor, inputOf(req)), publicBase) });
    } catch (err) { next(err); }
  });

  app.patch(PATH, async (req, res, next) => {
    try {
      const { tenantId, actor, publicBase } = await adminOf(req);
      const input = inputOf(req);
      if (input.saml !== undefined || input.assumeMfa !== undefined) await requireTrustOwner(req, "change what this workspace's sign-on trusts");
      res.json({ connection: view(await updateWorkspaceSsoConnection(tenantId, actor, input), publicBase) });
    } catch (err) { next(err); }
  });

  app.post(`${PATH}/status`, async (req, res, next) => {
    try {
      const { tenantId, actor, publicBase } = await adminOf(req);
      const status = (req.body as { status?: unknown } | undefined)?.status;
      if (status !== 'off') await requireTrustOwner(req, "turn on this workspace's sign-on");
      const connection = view(await setWorkspaceSsoStatus(tenantId, actor, status), publicBase);
      res.json({ connection, ...(status === 'off' ? { review: reviewList(publicBase) } : {}) });
    } catch (err) { next(err); }
  });

  app.delete(PATH, async (req, res, next) => {
    try {
      const { tenantId, actor, publicBase } = await adminOf(req);
      await deleteWorkspaceSsoConnection(tenantId, actor);
      res.json({ review: reviewList(publicBase) });
    } catch (err) { next(err); }
  });
}
