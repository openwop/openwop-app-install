/**
 * ADR-1345 D1 — a workspace's OWN sign-on connection: the record, its rules and
 * the live check every session it issued must pass. The SAML validation itself
 * is `samlSso.ts` (one implementation, shared with the environment-configured
 * provider); this module only says WHICH provider and whether it may be used.
 *
 * The workspace chooses the provider, so this host never trusts what that
 * provider says about anyone outside the workspace:
 *  - principals are connection-qualified (`workspaceSsoPrincipal.ts`);
 *  - an email it asserts is stored as `workspace-idp`, never vouched;
 *  - a session it issued lives in this one workspace and ends with the
 *    connection, what it trusts, the switch, or the membership
 *    ({@link assertWorkspaceSsoSessionLive}).
 *
 * P1 holds what P1 uses. ADR-1345's `scim`, `groupMap`, `required` and the
 * `tested` status arrive with the phases that read them.
 */
import { createHash, X509Certificate } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { DurableCollection } from '../hostExtPersistence.js';
import { declareCollection } from '../dataCatalog.js';
import { appendAudit } from '../auditChainService.js';
import { getWorkspace, isSharedWorkspaceTenant, isWorkspaceMember, onOrgDeleted, type OrgDeleted } from '../accessControlService.js';
import { resolveOne } from '../featureToggles/service.js';
import { isListedSuperadminTenant } from '../superadmin.js';
import { rewriteRowsWithCas } from '../subjectActorReattribution.js';
import { ERASED } from '../subjectErasureRedaction.js';
import { isWorkspaceSsoConnectionId, newWorkspaceSsoConnectionId } from './workspaceSsoPrincipal.js';

/** The switch. Default off (`features/workspace-sso/feature.ts`). */
export const WORKSPACE_SSO_TOGGLE = 'workspace-sso';

export type WorkspaceSsoStatus = 'draft' | 'on' | 'off';

export interface WorkspaceSsoConnection {
  /** `wsc-<uuid>`. Part of every principal it asserts, so it is never reused. */
  connectionId: string;
  tenantId: string;
  displayName: string;
  status: WorkspaceSsoStatus;
  saml: {
    ssoUrl: string;
    /** The provider's entity id. Fixed at creation: another provider is another
     *  connection, or its people would inherit the first one's principals. */
    idpEntityId: string;
    /** One or two PEM signing certificates (two during a rotation). */
    certs: string[];
  };
  /** The workspace's word that its provider ALWAYS asks for a second factor. Default
   *  false, and false does not mean "never": a sign-in whose assertion states a
   *  multi-factor context is still marked as one. */
  assumeMfa: boolean;
  /** Goes up whenever something this connection vouched for stops being vouched
   *  for: a certificate is taken out, the second-factor word is withdrawn, or it
   *  is turned off. A session carries the value it was issued under and ends when
   *  they differ. Adding a second certificate for a rotation does not raise it. */
  trust: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

const NS = 'auth:workspace-sso';
const connections = new DurableCollection<WorkspaceSsoConnection>('auth:workspace-sso', (c) => c.connectionId, undefined, (c) => c.tenantId);
declareCollection('auth:workspace-sso', {
  owner: 'host', description: "A workspace's own SAML sign-on connection: the provider's address, entity id and public signing certificates, whether it is on, and who added it",
  tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseOperatorAttributionSubject',
  retention: { kind: 'permanent', reason: 'kept until the connection or its workspace is deleted' },
  // Mirrors `WorkspaceSsoConnection`; a new field needs a line here.
  schema: {
    type: 'object',
    required: ['connectionId', 'tenantId', 'displayName', 'status', 'saml', 'assumeMfa', 'trust', 'createdBy', 'createdAt', 'updatedAt'],
    additionalProperties: false,
    properties: {
      connectionId: { type: 'string', minLength: 1 }, tenantId: { type: 'string', minLength: 1 }, displayName: { type: 'string', minLength: 1 },
      status: { enum: ['draft', 'on', 'off'] },
      saml: {
        type: 'object',
        required: ['ssoUrl', 'idpEntityId', 'certs'],
        additionalProperties: false,
        properties: {
          ssoUrl: { type: 'string', minLength: 1 }, idpEntityId: { type: 'string', minLength: 1 },
          certs: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', minLength: 1 } },
        },
      },
      assumeMfa: { type: 'boolean' }, trust: { type: 'integer', minimum: 1 }, createdBy: { type: 'string', minLength: 1 },
      createdAt: { type: 'string', minLength: 1 }, updatedAt: { type: 'string', minLength: 1 },
    },
  },
});

// ── validation ──

const invalid = (field: string, message: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field });

function displayNameOf(v: unknown): string {
  if (typeof v !== 'string' || v.trim().length === 0 || v.trim().length > 120) throw invalid('displayName', 'Give the connection a name of 1 to 120 characters.');
  return v.trim();
}

function ssoUrlOf(v: unknown): string {
  let u: URL;
  try { u = new URL(typeof v === 'string' ? v.trim() : ''); } catch { throw invalid('saml.ssoUrl', 'The sign-on address must be a full https:// address.'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.href.length > 2048) {
    throw invalid('saml.ssoUrl', 'The sign-on address must be an https:// address with no user name or password in it.');
  }
  return u.href;
}

function entityIdOf(v: unknown): string {
  if (typeof v !== 'string' || v.trim().length === 0 || v.trim().length > 1024 || /[\s<>]/.test(v.trim())) {
    throw invalid('saml.idpEntityId', "Enter the provider's entity id (up to 1024 characters, no spaces).");
  }
  return v.trim();
}

/** PEM, or the bare base64 body providers show on screen. */
function pemOf(raw: string): string {
  const t = raw.trim();
  if (t.includes('BEGIN CERTIFICATE')) return `${t}\n`;
  return `-----BEGIN CERTIFICATE-----\n${t.replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----\n`;
}

function certsOf(v: unknown, nowMs: number): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 2) throw invalid('saml.certs', 'Give one signing certificate, or two while you rotate.');
  return v.map((raw: unknown) => {
    if (typeof raw !== 'string' || raw.length > 16_384) throw invalid('saml.certs', 'A signing certificate could not be read.');
    let cert: X509Certificate;
    try { cert = new X509Certificate(pemOf(raw)); } catch { throw invalid('saml.certs', 'A signing certificate could not be read. Paste the X.509 certificate from your provider.'); }
    if (Date.parse(cert.validTo) <= nowMs) throw invalid('saml.certs', 'A signing certificate has expired.');
    const key = cert.publicKey;
    if (key.asymmetricKeyType !== 'rsa' && key.asymmetricKeyType !== 'ec') throw invalid('saml.certs', 'A signing certificate must hold an RSA or EC key.');
    if (key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw invalid('saml.certs', 'An RSA signing certificate must be at least 2048 bits.');
    // Re-encoded from the parsed bytes: exactly one certificate, nothing around it.
    return cert.toString();
  });
}

export interface WorkspaceSsoInput { displayName?: unknown; saml?: unknown; assumeMfa?: unknown }

const samlPart = (v: unknown): { ssoUrl?: unknown; idpEntityId?: unknown; certs?: unknown } => {
  if (v === undefined) return {};
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid('saml', 'Field `saml` must be an object.');
  return v;
};

function assumeMfaOf(v: unknown): boolean {
  if (typeof v !== 'boolean') throw invalid('assumeMfa', 'Field `assumeMfa` must be true or false.');
  return v;
}

/** A certificate for a screen or an audit row: which one, and until when. */
export function certSummary(pem: string): { sha256: string; validTo: string } {
  const cert = new X509Certificate(pem);
  return { sha256: createHash('sha256').update(cert.raw).digest('hex'), validTo: new Date(cert.validTo).toISOString() };
}

// ── reads ──

export async function getWorkspaceSsoConnection(connectionId: string): Promise<WorkspaceSsoConnection | null> {
  return isWorkspaceSsoConnectionId(connectionId) ? connections.get(connectionId) : null;
}

/** The workspace's connection (at most one). */
export async function workspaceSsoConnectionOf(tenantId: string): Promise<WorkspaceSsoConnection | null> {
  return (await connections.listForTenantIndexed(tenantId)).find((c) => c.tenantId === tenantId) ?? null;
}

/** May this workspace use its own provider at all? A listed superadmin workspace
 *  may not: whoever its provider names would act in the operator's workspace. */
export function workspaceMayUseOwnSso(tenantId: string): boolean {
  return isSharedWorkspaceTenant(tenantId) && !isListedSuperadminTenant(tenantId);
}

async function switchedOn(tenantId: string): Promise<boolean> {
  return (await resolveOne(WORKSPACE_SSO_TOGGLE, { tenantId }))?.enabled === true;
}

/** The connection, when the switch is on for its workspace — the service
 *  metadata lane, which an admin needs BEFORE turning the connection on. */
export async function describableWorkspaceSsoConnection(connectionId: string): Promise<WorkspaceSsoConnection | null> {
  const c = await getWorkspaceSsoConnection(connectionId);
  return c && workspaceMayUseOwnSso(c.tenantId) && (await switchedOn(c.tenantId)) ? c : null;
}

/** The connection, when people may sign in through it now. */
export async function usableWorkspaceSsoConnection(connectionId: string): Promise<WorkspaceSsoConnection | null> {
  const c = await describableWorkspaceSsoConnection(connectionId);
  return c && c.status === 'on' && (await getWorkspace(c.tenantId)) ? c : null;
}

// ── the live check ──

/**
 * Is a session this connection issued still allowed to exist? Asked wherever a
 * cookie session is validated (`assertSessionSubjectLive`), so turning the
 * connection off, deleting it, taking out a certificate, switching the feature
 * off or removing the person ends the session on its next request. A storage fault throws through: the
 * caller answers 503 and keeps the cookie, it never grants.
 */
export async function assertWorkspaceSsoSessionLive(session: { workspaceSso: { connectionId: string; trust: number }; tenantId: string; userId: string }): Promise<void> {
  const c = await usableWorkspaceSsoConnection(session.workspaceSso.connectionId);
  if (!c || c.trust !== session.workspaceSso.trust || c.tenantId !== session.tenantId || !(await isWorkspaceMember(session.userId, c.tenantId))) {
    throw new OpenwopError('session_revoked', 'This session was signed out. Sign in again.', 401, {});
  }
}

// ── writes ──

type ChangeAction = 'created' | 'updated' | 'turned_on' | 'turned_off' | 'deleted';

/** Audit FIRST: a change that cannot be recorded is not made. */
async function audit(action: ChangeAction, c: WorkspaceSsoConnection, actor: string, fields?: string[]): Promise<void> {
  await appendAudit(c.tenantId, 'security.workspace_sso', {
    action, connectionId: c.connectionId, actor, status: c.status, idpEntityId: c.saml.idpEntityId,
    certs: c.saml.certs.map((p) => certSummary(p).sha256), assumeMfa: c.assumeMfa, ...(fields ? { fields } : {}),
  });
}

const alreadyExists = (): OpenwopError => new OpenwopError('conflict', 'This workspace already has a sign-on connection.', 409, { code: 'connection_exists' });

export async function createWorkspaceSsoConnection(tenantId: string, actor: string, input: WorkspaceSsoInput, nowMs = Date.now()): Promise<WorkspaceSsoConnection> {
  const saml = samlPart(input.saml);
  const now = new Date(nowMs).toISOString();
  const row: WorkspaceSsoConnection = {
    connectionId: newWorkspaceSsoConnectionId(), tenantId, displayName: displayNameOf(input.displayName), status: 'draft',
    saml: { ssoUrl: ssoUrlOf(saml.ssoUrl), idpEntityId: entityIdOf(saml.idpEntityId), certs: certsOf(saml.certs, nowMs) },
    assumeMfa: input.assumeMfa === undefined ? false : assumeMfaOf(input.assumeMfa),
    trust: 1, createdBy: actor, createdAt: now, updatedAt: now,
  };
  if (await workspaceSsoConnectionOf(tenantId)) throw alreadyExists();
  await audit('created', row, actor);
  await connections.put(row);
  // Two admins at once: whoever sees the other's row withdraws. Both may
  // withdraw (retry); never do two connections survive.
  if ((await connections.listForTenantIndexed(tenantId)).some((c) => c.connectionId !== row.connectionId)) {
    await connections.delete(row.connectionId);
    throw alreadyExists();
  }
  return row;
}

async function requireOf(tenantId: string): Promise<WorkspaceSsoConnection> {
  const c = await workspaceSsoConnectionOf(tenantId);
  if (!c) throw new OpenwopError('not_found', 'This workspace has no sign-on connection.', 404, {});
  return c;
}

async function swap(prev: WorkspaceSsoConnection, next: WorkspaceSsoConnection): Promise<WorkspaceSsoConnection> {
  if (!(await connections.compareAndSwap(prev, next))) {
    throw new OpenwopError('conflict', 'The connection changed meanwhile. Reload and try again.', 409, { code: 'connection_changed' });
  }
  return next;
}

export async function updateWorkspaceSsoConnection(tenantId: string, actor: string, input: WorkspaceSsoInput, nowMs = Date.now()): Promise<WorkspaceSsoConnection> {
  const prev = await requireOf(tenantId);
  const saml = samlPart(input.saml);
  if (saml.idpEntityId !== undefined && entityIdOf(saml.idpEntityId) !== prev.saml.idpEntityId) {
    throw new OpenwopError('conflict', 'The provider of a connection cannot change. Delete this connection and add the new provider.', 409, { code: 'provider_fixed', field: 'saml.idpEntityId' });
  }
  const next: WorkspaceSsoConnection = {
    ...prev,
    ...(input.displayName !== undefined ? { displayName: displayNameOf(input.displayName) } : {}),
    ...(input.assumeMfa !== undefined ? { assumeMfa: assumeMfaOf(input.assumeMfa) } : {}),
    saml: {
      ...prev.saml,
      ...(saml.ssoUrl !== undefined ? { ssoUrl: ssoUrlOf(saml.ssoUrl) } : {}),
      ...(saml.certs !== undefined ? { certs: certsOf(saml.certs, nowMs) } : {}),
    },
    updatedAt: new Date(nowMs).toISOString(),
  };
  const fields = [
    ...(next.displayName !== prev.displayName ? ['displayName'] : []),
    ...(next.assumeMfa !== prev.assumeMfa ? ['assumeMfa'] : []),
    ...(next.saml.ssoUrl !== prev.saml.ssoUrl ? ['saml.ssoUrl'] : []),
    ...(JSON.stringify(next.saml.certs) !== JSON.stringify(prev.saml.certs) ? ['saml.certs'] : []),
  ];
  if (fields.length === 0) return prev;
  const certGone = prev.saml.certs.some((c) => !next.saml.certs.includes(c));
  if (certGone || (prev.assumeMfa && !next.assumeMfa)) next.trust = prev.trust + 1;
  await audit('updated', next, actor, fields);
  return swap(prev, next);
}

export async function setWorkspaceSsoStatus(tenantId: string, actor: string, status: unknown, nowMs = Date.now()): Promise<WorkspaceSsoConnection> {
  if (status !== 'on' && status !== 'off') throw invalid('status', 'Field `status` must be "on" or "off".');
  const prev = await requireOf(tenantId);
  if (prev.status === status) return prev;
  if (status === 'on') {
    if (!workspaceMayUseOwnSso(tenantId)) {
      throw new OpenwopError('forbidden', "This workspace cannot use its own sign-on, because it administers this host.", 403, { code: 'superadmin_workspace' });
    }
    certsOf(prev.saml.certs, nowMs); // a certificate may have expired since it was saved
  }
  const next: WorkspaceSsoConnection = {
    ...prev, status, updatedAt: new Date(nowMs).toISOString(),
    // Or a session from before it was turned off would work again once it is back on.
    ...(status === 'off' ? { trust: prev.trust + 1 } : {}),
  };
  await audit(status === 'on' ? 'turned_on' : 'turned_off', next, actor);
  return swap(prev, next);
}

/** Deleting ends every session it issued (the live check finds no connection).
 *  Its people keep their membership; a new connection gives them new principals. */
export async function deleteWorkspaceSsoConnection(tenantId: string, actor: string): Promise<void> {
  const prev = await requireOf(tenantId);
  await audit('deleted', prev, actor);
  await connections.delete(prev.connectionId);
}

/**
 * A workspace that is deleted takes its connection with it. The workspace IS its
 * root organization (`orgId === tenantId`), so this runs on that delete and
 * leaves a client organization's delete alone. The sessions already end without
 * it (`getWorkspace` finds nothing); this removes the row.
 */
async function deleteForWorkspace(d: OrgDeleted): Promise<number> {
  if (d.orgId !== d.tenantId) return 0;
  const rows = (await connections.listForTenantIndexed(d.tenantId)).filter((c) => c.tenantId === d.tenantId);
  for (const c of rows) {
    await audit('deleted', c, 'system:workspace-deleted');
    await connections.delete(c.connectionId);
  }
  return rows.length;
}

/** Called by the feature's `registerRoutes`. The row has no `orgId` field: its
 *  link to the workspace is the tenant key. */
export function registerWorkspaceSsoOrgDeletedHook(): void {
  onOrgDeleted('workspace-sso.connection', deleteForWorkspace, { collections: ['auth:workspace-sso'], keyedByOrg: true });
}

// ── erasure and export of `createdBy` (registered by `operatorAttributionErasure.ts`) ──

export async function eraseWorkspaceSsoSubject(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  const rewrite = (c: WorkspaceSsoConnection): WorkspaceSsoConnection | null =>
    (c.tenantId === tenantId && forms.has(c.createdBy) ? { ...c, createdBy: ERASED } : null);
  const rows = (await connections.listForTenantIndexed(tenantId)).filter((c) => rewrite(c) !== null);
  return rewriteRowsWithCas(connections, (c) => c.connectionId, rows, rewrite, `${NS} erasure`);
}

export async function listWorkspaceSsoForSubjectExport(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await connections.listForTenantIndexed(tenantId))
    .filter((c) => c.tenantId === tenantId && forms.has(c.createdBy))
    .map((c) => ({ connectionId: c.connectionId, displayName: c.displayName, status: c.status, createdBy: c.createdBy, createdAt: c.createdAt }));
}
