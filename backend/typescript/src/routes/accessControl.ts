/**
 * Organizations / teams / members + roles — host-extension routes
 * (NON-NORMATIVE). Surface under /v1/host/openwop-app/*:
 *
 *   GET    /roles                         built-in role catalog (role → scopes)
 *   GET    /access/effective[?memberId|?subject]  resolve effective access
 *   GET    /orgs                          list the caller's orgs (tenant-scoped)
 *   POST   /orgs                          create an org              [host:org:manage]
 *   GET    /orgs/:orgId                   one org
 *   PATCH  /orgs/:orgId                   rename / edit              [host:org:manage]
 *   DELETE /orgs/:orgId                   delete (cascades teams+members) [host:org:manage]
 *   GET    /orgs/:orgId/teams             list teams
 *   POST   /orgs/:orgId/teams             create a team              [host:teams:manage]
 *   PATCH  /orgs/:orgId/teams/:teamId     edit                       [host:teams:manage]
 *   DELETE /orgs/:orgId/teams/:teamId     delete                     [host:teams:manage]
 *   GET    /orgs/:orgId/members           list members
 *   POST   /orgs/:orgId/members           add a member               [host:members:manage]
 *   PATCH  /orgs/:orgId/members/:memberId edit roles/teams/identity  [host:members:manage]
 *   DELETE /orgs/:orgId/members/:memberId remove (≥1-owner guarded)  [host:members:manage]
 *   GET    /orgs/:orgId/members/deactivated  list the deactivated ones (ADR 0815 D7)
 *   POST   /orgs/:orgId/members/:memberId/deactivate  end access, keep the record [host:members:manage]
 *   POST   /orgs/:orgId/members/:memberId/reactivate  bring them back             [host:members:manage]
 *   POST   /orgs/:orgId/members/:memberId/transfer-ownership  grant owner (+stepDown) [host:org:manage]
 *   GET    /orgs/:orgId/groups            list groups
 *   POST   /orgs/:orgId/groups            create a group (roles+members) [host:groups:manage]
 *   PATCH  /orgs/:orgId/groups/:groupId   edit roles/members          [host:groups:manage]
 *   DELETE /orgs/:orgId/groups/:groupId   delete                      [host:groups:manage]
 *
 * Tenant-scoped per entity: every by-id read/write verifies the stored row's
 * tenantId matches the caller's tenant (404 otherwise) — the IDOR guard
 * (architect finding 2). Nested team/member routes additionally verify the
 * row's orgId matches the path :orgId so a valid-but-foreign id can't be
 * addressed through another org.
 *
 * Every GET under /orgs/:orgId also answers 404 for an org that GET /orgs does
 * not list for the caller (issue 7849, `loadOrgReadable`).
 *
 * Enforcement: `requireScope` gates the management mutations here (always on).
 * The PROTOCOL runs/artifacts paths + the RFC 0049 §C decision seam below are
 * gated on `OPENWOP_AUTHORIZATION_ENFORCEMENT` (ADR 0006 Phase 3): the host
 * advertises capabilities.authorization ONLY when that enforcement is real, so
 * the advertisement is never a false authorization-oracle (architect finding 1).
 * When enforcement is off, the decision seam 404s and the conformance probe
 * (`authorization-fail-closed.test.ts`) soft-skips.
 *
 * @see src/host/protocolAuthorization.ts (the Phase 3 gate + decision)
 * @see src/host/accessControlService.ts
 * @see RFCS/0049 (RBAC scopes), RFCS/0087 §B (org position confers no authority)
 */

import type { Express, Request, RequestHandler } from 'express';
import { OpenwopError } from '../types.js';
import {
  type Organization,
  BUILT_IN_ROLES,
  BUILT_IN_ROLE_IDS,
  accessRowsOf,
  resolveEffectiveAccess,
  createOrg,
  listOrgs,
  listWorkspaceRootMembers,
  getOrg,
  updateOrg,
  deleteOrg,
  createTeam,
  listTeams,
  getTeam,
  updateTeam,
  deleteTeam,
  createMember,
  listMembers,
  getMember,
  updateMember,
  deleteMember,
  assertNotDeactivated,
  deactivateMember,
  listDeactivatedMembers,
  reactivateMember,
  removeDeactivatedMember,
  rolesOnReactivation,
  createGroup,
  listGroups,
  getGroup,
  updateGroup,
  deleteGroup,
  createCustomRole,
  listCustomRoles,
  getCustomRole,
  updateCustomRole,
  deleteCustomRole,
  isCustomRoleScope,
  DELEGABLE_HOST_SCOPES,
  PROTOCOL_SCOPES,
  type Scope,
  type EffectiveAccess,
  holdsOwnerRoleInTenant,
  isMembershipRootedWorkspace,
  isSinglePrincipalTenant,
  isWorkspaceRootMembership,
  relationshipRoles,
  runMemberAuthorityLostHooks,
} from '../host/accessControlService.js';
import {
  isAuthorizationEnforced,
  decideProtocolAuthorization,
} from '../host/protocolAuthorization.js';
import { callerSubject, isOwnPersonalWorkspace, tenantOf } from '../host/requestSubject.js';
import { isSuperadmin, superadminNeedsMfa } from '../host/superadmin.js';
import { samlSettings } from '../host/auth/samlSso.js';
import { recordLegacySubjectBind, refuseLastingGrant, type AddExistingGuards } from './orgAddExisting.js';
import { refuseLastingAccess } from '../host/recentAuth.js';
import { appendAudit } from '../host/auditChainService.js';
import { createLogger } from '../observability/logger.js';
import { isDelegatedSubject } from '../host/delegatedSubject.js';
import { actingAccess, actingMemberId, callerOrgAccess, callerTenantAccess, requireOwner } from '../host/actingAccess.js';
import { memberAdded, memberReactivated, memberRolesChanged, registerMemberLifecycleEvents } from '../host/memberLifecycleEvents.js';

/**
 * Reference-host DEMO SEAM: `x-openwop-act-as: <memberId>` lets the tenant
 * owner exercise the role-derived scopes of one of its members, so role-based
 * enforcement is demonstrable (a `viewer` is actually denied a management
 * mutation) without a production multi-principal auth stack.
 *
 * This is NOT an authentication mechanism — a production host derives the
 * acting principal from real auth (OIDC/mTLS), never a client header. It is
 * tenant-scoped: `resolveEffectiveAccess` only matches members in the caller's
 * own tenant, so acting-as a foreign member resolves to zero scopes
 * (fail-closed). Absent ⇒ authority is resolved from the CALLER'S OWN explicit
 * membership in the org being acted on (ADR 0006 Phase 2 — no implicit
 * tenant-owner for an authenticated non-member).
 */

/** Org creation (and other tenant-level bootstrap) requires only an authenticated
 *  caller — they become the org's explicit owner (ADR 0006 Phase 1). Membership
 *  can't gate the FIRST org (chicken-and-egg), so authority on existing orgs is
 *  membership-derived while creation is open to any signed-in principal. */
function requireAuthenticated(req: Request): void {
  if (!callerSubject(req)) {
    throw new OpenwopError('unauthenticated', 'Authentication is required.', 401, {});
  }
}

/**
 * Gate a management mutation on a scope (ADR 0006 Phase 2 — membership-derived).
 * Resolves the caller's effective access from their EXPLICIT membership in the
 * org being acted on (`req.params.orgId`), or the acted-as member when
 * `x-openwop-act-as` is present. A non-member of a SHARED workspace resolves to
 * ZERO scopes (the multi-principal hazard stays closed). FAIL-CLOSED.
 *
 * ADR 0015: the caller is the implicit OWNER of their OWN personal workspace (a
 * single-principal scope by construction), so a solo user manages their own
 * workspace without first seeding a member. This short-circuit is suppressed
 * under `x-openwop-act-as`, so "view as <viewer>" still narrows correctly, and
 * it NEVER applies to a shared `ws:` workspace (those are membership-derived).
 */
async function requireScope(req: Request, scope: Scope): Promise<EffectiveAccess> {
  const memberId = actingMemberId(req);
  const orgId = typeof req.params.orgId === 'string' ? req.params.orgId : undefined;
  // ADR 0797 (CE-8) — act-as NARROWS: the named member's access intersected
  // with the caller's own. It used to be the named member's access alone, so a
  // Viewer naming the Owner held the Owner's scopes.
  const access = await actingAccess(req, await callerOrgAccess(req, orgId), orgId);
  if (!access.scopes.includes(scope)) {
    throw new OpenwopError('forbidden_scope', `Missing required scope: ${scope}`, 403, {
      requiredScope: scope,
      ...(memberId ? { actingAs: memberId } : {}),
    });
  }
  return access;
}

const namesOwner = (roles: readonly string[] | undefined): boolean => roles?.includes('owner') === true;

/** ADR 0815 D2 — is this member an owner as a PERSON: directly, through an
 *  owner-carrying group, or through a legacy twin of the same relationship? */
async function isEffectiveOwner(memberId: string): Promise<boolean> {
  return namesOwner(await relationshipRoles(memberId));
}

/**
 * ADR 0815 D4 — the demotion half of the invite cascade, for every lane that can
 * take `host:members:manage` away (a member PATCH, a group edit, a group delete).
 * `snapshot` is taken BEFORE the write: the subjects of `memberIds` that held the
 * scope in this org. After the write, each one that no longer does runs the
 * `demoted` hooks with every row id of its relationship.
 */
async function managersAmong(tenantId: string, orgId: string, memberIds: readonly string[]): Promise<Set<string>> {
  const rows = (await listMembers(tenantId, orgId)).filter((m) => memberIds.includes(m.memberId) && m.subject);
  const out = new Set<string>();
  for (const m of rows) {
    if ((await resolveEffectiveAccess(tenantId, { subject: m.subject!, orgId })).scopes.includes('host:members:manage')) out.add(m.subject!);
  }
  return out;
}
async function cascadeLostManagement(req: Request, orgId: string, before: ReadonlySet<string>): Promise<void> {
  const tenantId = tenantOf(req);
  const actor = callerSubject(req);
  for (const subject of before) {
    if ((await resolveEffectiveAccess(tenantId, { subject, orgId })).scopes.includes('host:members:manage')) continue;
    const rows = (await listMembers(tenantId, orgId)).filter((m) => m.subject === subject);
    if (rows.length === 0) continue; // removed outright — `deleteMember` already ran the hooks
    await runMemberAuthorityLostHooks({
      tenantId, orgId, subject, memberIds: rows.map((m) => m.memberId),
      roles: [...new Set(rows.flatMap((m) => m.roles))], reason: 'demoted', ...(actor ? { actor } : {}),
    });
  }
}

/**
 * ADR 0815 D1a — creating an org inside a MULTI-member tenant is owner-tier.
 * The creator becomes the new org's `owner`; before this any signed-in member
 * of a shared workspace could mint a sub-org, own it, and (through the
 * tenant-wide union) hold workspace management — a Viewer went `POST
 * /environments` 403 → `POST /orgs` 201 → `POST /environments` 201. D1b closes
 * the union; this closes the door, so no new sub-org owner row is minted by a
 * non-owner at all.
 *
 * Exits: the caller's OWN personal workspace (the `isPersonalTenantId` shape —
 * never `default`); the wildcard operator or an operator env key; and the
 * bootstrap of a NON-workspace tenant with no org at all (nobody to escalate
 * over) — except the SAML tenant, which every SAML user shares: there the first
 * visitor would become its owner, so an operator seats the first owner instead
 * (`routes/ssoTenantOwners.ts`). Otherwise the acting access (act-as only narrows) must hold the
 * `owner` ROLE — ADR 0797's rule, so a key (roles `[]`) never qualifies: from the
 * ROOT membership in a shared workspace, and from any org in a root-less shared
 * tenant (the SAML `default` tenant — never its single-principal exit, which
 * would make every SAML user its owner).
 *
 * Exported for campaign-ops: adding a client creates an org its creator owns.
 */
export async function requireOrgCreate(req: Request, what = 'create an organization here'): Promise<void> {
  if (isOwnPersonalWorkspace(req)) return;
  if (req.principal?.tenants?.includes('*') === true || req.principal?.auth?.kind === 'env-key') return;
  const tenantId = tenantOf(req);
  // A strict read: a store error surfaces, it never reads as "no orgs yet".
  // ADR 0910 D0 — a declared default workspace (`host-kicktodo`) is membership-rooted
  // like a `ws:` one: creating an org there needs the owner role on the ROOT row.
  if (!isMembershipRootedWorkspace(tenantId) && samlSettings()?.tenantId !== tenantId && (await listOrgs(tenantId)).length === 0) return;
  const subject = callerSubject(req);
  let own: EffectiveAccess = { roles: [], scopes: [], basis: 'none' };
  if (subject && isMembershipRootedWorkspace(tenantId)) own = await callerTenantAccess(req);
  else if (subject && (await holdsOwnerRoleInTenant(tenantId, subject))) own = { roles: ['owner'], scopes: [], basis: 'member' };
  requireOwner(req, await actingAccess(req, own), what);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OpenwopError('validation_error', `Field \`${field}\` is required and MUST be a non-empty string.`, 400, { field });
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new OpenwopError('validation_error', `Field \`${field}\` MUST be a string.`, 400, { field });
  }
  return value;
}

/** `string` → set, `null`/'' → clear, `undefined` → leave. */
function patchString(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new OpenwopError('validation_error', `Field \`${field}\` MUST be a string, null, or omitted.`, 400, { field });
  }
  return value;
}

/** The role ids assignable in an org: the built-in catalog ∪ the org's custom
 *  roles. Used to validate role assignments fail-closed at the boundary. */
async function validRoleIds(tenantId: string, orgId: string): Promise<ReadonlySet<string>> {
  const custom = await listCustomRoles(tenantId, orgId);
  return new Set<string>([...BUILT_IN_ROLE_IDS, ...custom.map((r) => r.roleId)]);
}

/** Validate a `roles` array against the set of valid role ids (fail-closed:
 *  unknown ids are rejected so a member/group only ever carries valid roles). */
function parseRoleIds(value: unknown, validIds: ReadonlySet<string>): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new OpenwopError('validation_error', 'Field `roles` MUST be an array of role ids.', 400, { field: 'roles' });
  }
  const out: string[] = [];
  for (const r of value) {
    if (typeof r !== 'string' || !validIds.has(r)) {
      throw new OpenwopError('validation_error', `Unknown role id \`${String(r)}\`.`, 400, { field: 'roles', valid: [...validIds] });
    }
    out.push(r);
  }
  return out;
}

/** Validate a custom role's `scopes` array fail-closed. A custom role may carry
 *  ONLY RFC 0049 protocol scopes — `host:` management scopes are reserved to
 *  the built-in admin/owner roles (so a custom role can't administer the
 *  access-control surface or mint roles). */
function parseScopes(value: unknown): Scope[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new OpenwopError('validation_error', 'Field `scopes` MUST be an array of scope strings.', 400, { field: 'scopes' });
  }
  const out: Scope[] = [];
  for (const s of value) {
    if (!isCustomRoleScope(s)) {
      throw new OpenwopError(
        'validation_error',
        `Scope \`${String(s)}\` is not assignable to a custom role. Custom roles may carry the RFC 0049 protocol scopes and the delegable host scopes (${DELEGABLE_HOST_SCOPES.join(', ')}); \`host:\` management scopes are reserved to the built-in admin/owner roles.`,
        400,
        { field: 'scopes', valid: [...PROTOCOL_SCOPES, ...DELEGABLE_HOST_SCOPES] },
      );
    }
    out.push(s);
  }
  return out;
}

function parseTeamIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((t) => typeof t === 'string')) {
    throw new OpenwopError('validation_error', 'Field `teamIds` MUST be an array of team ids.', 400, { field: 'teamIds' });
  }
  return value as string[];
}

function parseMemberIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((m) => typeof m === 'string')) {
    throw new OpenwopError('validation_error', 'Field `memberIds` MUST be an array of member ids.', 400, { field: 'memberIds' });
  }
  return value as string[];
}

/** Load an org owned by the caller's tenant, or throw 404 (IDOR guard). This is the
 *  TENANT check only: a write adds `requireScope`, a read uses `loadOrgReadable`. */
async function loadOrgOwned(req: Request, orgId: string) {
  const org = await getOrg(orgId);
  if (!org || org.tenantId !== tenantOf(req)) {
    throw new OpenwopError('not_found', 'Organization not found.', 404, { orgId });
  }
  return org;
}

/** The caller's organizations as `GET /orgs` lists them — the ONE reader that route
 *  and the Access hub summary share (ADR 0864 D2).
 *
 *  Issue 5929 item 2 — it returned every org in the tenant, so in a workspace that
 *  holds several clients every member saw every client's name in each org picker.
 *  It now lists the orgs the caller can act in: those where `callerOrgAccess`
 *  (narrowed by act-as) holds any scope. That resolver already carries the right
 *  exits (the personal owner, the demo single-principal sandbox), so nothing here
 *  is keyed on the RFC 0049 enforcement switch, which the org routes never read.
 *  Everything is listed for an operator (superadmin, wildcard bearer, env key) and
 *  for a workspace admin: `host:members:manage` on the ROOT of a membership-rooted
 *  workspace. Elsewhere (the shared SSO `default` tenant) the tenant-level union
 *  spans sub-orgs, so an admin of one client would see the others. There it is
 *  per org.
 *  `holding`: only those where the caller holds that one scope, as that organization's own
 *  routes ask it (ADR 1377 item 8). A workspace admin or superadmin with no role in a client's
 *  organization is refused there, so it is not listed. */
export async function listCallerOrgs(req: Request, holding?: Scope): Promise<Organization[]> {
  if (holding ? operatesHost(req) : await seesEveryOrg(req)) return listOrgs(tenantOf(req));
  return (await callerOrgRights(req)).filter((r) => !holding || r.scopes.includes(holding)).map((r) => r.org);
}

/** The organizations where the caller holds any scope, and which, oldest first. One resolver, the
 *  one every route asks, over rows read once: `/access/effective` runs this on each page load, so
 *  its reads must not grow with the workspace's organizations. A person holds nothing where they
 *  have no member row, so only those are asked about; a key, or the one principal of a tenant that
 *  is theirs, has none, and is asked about each. */
async function callerOrgRights(req: Request): Promise<Array<{ org: Organization; scopes: Scope[] }>> {
  const tenantId = tenantOf(req);
  const subject = callerSubject(req);
  const rows = accessRowsOf(tenantId, { many: true });
  const byRow = subject !== undefined && !isDelegatedSubject(subject) && !isSinglePrincipalTenant(tenantId);
  const orgIds = byRow ? new Set((await rows.scanned()).filter((m) => m.subject === subject).map((m) => m.orgId)) : (await listOrgs(tenantId)).map((o) => o.orgId);
  const held: Array<{ org: Organization; scopes: Scope[] }> = [];
  for (const orgId of orgIds) {
    const { scopes } = await actingAccess(req, await callerOrgAccess(req, orgId, rows), orgId, rows);
    const org = scopes.length > 0 ? await getOrg(orgId) : null;
    if (org?.tenantId === tenantId) held.push({ org, scopes });
  }
  return held.sort((a, b) => a.org.createdAt.localeCompare(b.org.createdAt));
}

/** An operator's own credential (a wildcard bearer or an env key): no person, no membership. */
const operatesHost = (req: Request): boolean => req.principal?.tenants?.includes('*') === true || req.principal?.auth?.kind === 'env-key';

/** The callers `GET /orgs` lists everything for (see `listCallerOrgs`). */
async function seesEveryOrg(req: Request): Promise<boolean> {
  if (isSuperadmin(req) || operatesHost(req)) return true;
  if (!isMembershipRootedWorkspace(tenantOf(req)) || !callerSubject(req)) return false;
  const admin = await actingAccess(req, await callerTenantAccess(req));
  return admin.scopes.includes('host:members:manage');
}

async function holdsAnythingInOrg(req: Request, orgId: string): Promise<boolean> {
  return (await actingAccess(req, await callerOrgAccess(req, orgId), orgId)).scopes.length > 0;
}

/** What the caller may do in each organization `GET /orgs` lists for them (ADR 1377 item 8).
 *  Someone with a role in one client's organization and none in the workspace holds nothing
 *  workspace-wide, so without this their own menu could not know they have work there.
 *  Undefined for whoever sees every organization anyway. */
async function callerRightsByOrg(req: Request): Promise<Array<{ orgId: string; scopes: Scope[] }> | undefined> {
  if (await seesEveryOrg(req)) return undefined;
  return (await callerOrgRights(req)).map(({ org, scopes }) => ({ orgId: org.orgId, scopes }));
}

/** Load an org the caller may READ: one `GET /orgs` lists for them. Issue 7849: the
 *  by-id reads checked the tenant alone, so a member of one client's org who had
 *  another's id read its people's names and emails. A hidden org answers the same
 *  404 as a missing one, so the read does not confirm that the id exists. */
async function loadOrgReadable(req: Request, orgId: string): Promise<Organization> {
  const org = await loadOrgOwned(req, orgId);
  if (!(await seesEveryOrg(req)) && !(await holdsAnythingInOrg(req, orgId))) {
    throw new OpenwopError('not_found', 'Organization not found.', 404, { orgId });
  }
  return org;
}

/** Organization and workspace-member counts for the Access hub summary (ADR 0864).
 *  Same authority as `GET /orgs` and, for the root, `GET /orgs/:orgId/members`:
 *  the session tenant's own rows. Both reads are tenant-indexed. */
export async function readOrgCounts(req: Request): Promise<{ orgs: number; members: number }> {
  const [orgs, members] = await Promise.all([listCallerOrgs(req), listWorkspaceRootMembers(tenantOf(req))]);
  return { orgs: orgs.length, members: members.length };
}

/** ADR 1123 — the guards `POST …/members` uses, handed to `orgAddExisting.ts`
 *  (mounted next in `registerAllRoutes`) so the role and owner rules have one copy. */
export const ACCESS_CONTROL_MEMBER_GUARDS: AddExistingGuards = { loadOrgOwned, requireScope, requireOwner, namesOwner, validRoleIds, parseRoleIds, listCallerOrgs };

/**
 * ADR 1123 follow-up (#5945) — the member POST and PATCH handlers, as factories so
 * the auth test seam (`authTestSeam.ts`) can mount the SAME code at
 * `/host/openwop-app/test/orgs/:orgId/members`. `allowLegacySubject` is that
 * seam's only difference; the scope check, role validation, owner rule, events
 * and audit run identically on both.
 */
export interface MemberRouteOptions { allowLegacySubject?: boolean }

/**
 * ADR 1123 follow-up (#5945, PR-2) — a person (`user:`) is added through
 * add-existing (D3) or linked through link (D4), never by typing their userId.
 * A raw `user:` subject is refused even when that person is in the caller's D1
 * pool: one add lane, through opaque candidates. Service and IdP subjects
 * (`oidc:`, `saml:`, `scim:`, …) are not people and keep this lane, per ADR
 * 0833's `requireIdpPrincipal`. Exempt: a superadmin or the wildcard bearer
 * (`isSuperadmin` covers both), whose binds are still audited
 * (`recordLegacySubjectBind`), and the auth test seam (`allowLegacySubject`).
 */
function refuseLegacyPersonSubject(req: Request, subject: string | null | undefined, opts: MemberRouteOptions, via: 'add-existing' | 'link', field: Record<string, unknown> = {}): void {
  if (!subject?.startsWith('user:') || opts.allowLegacySubject || isSuperadmin(req)) return;
  const use = via === 'add-existing' ? 'POST …/members/add-existing' : 'POST …/members/:memberId/link';
  throw new OpenwopError('conflict', `Add a person through ${via === 'add-existing' ? 'Add existing person' : 'Link'}, not by their user id.`, 409, { field: 'subject', ...field, reason: via === 'add-existing' ? 'use_add_existing' : 'use_link', use });
}

/** The member ids a group may hold: rows of its own organization. An id that names nobody
 *  and one that names a row elsewhere get the same answer. An id the group already held is
 *  dropped instead, so an older group can still be edited. */
async function orgMemberIds(tenantId: string, orgId: string, memberIds: string[] | undefined, held: readonly string[] = []): Promise<string[] | undefined> {
  if (memberIds === undefined) return undefined;
  const ids = [...new Set(memberIds)];
  const rows = await Promise.all(ids.map((id) => getMember(id)));
  const kept = ids.filter((_id, i) => rows[i]?.tenantId === tenantId && rows[i]?.orgId === orgId);
  if (ids.some((id) => !kept.includes(id) && !held.includes(id))) {
    throw new OpenwopError('validation_error', 'Every id in `memberIds` MUST be a member of this organization.', 400, { field: 'memberIds', reason: 'not_a_member' });
  }
  return kept;
}

/** The people behind a group's member rows; a row that is gone names nobody. */
const subjectsOf = async (memberIds: readonly string[] | undefined): Promise<Array<string | undefined>> =>
  (await Promise.all((memberIds ?? []).map((id) => getMember(id)))).map((m) => m?.subject);

/** Does `after` hold something `before` does not? (`undefined` = not being changed.) */
const gains = (before: readonly string[], after: readonly string[] | undefined): boolean => (after ?? []).some((x) => !before.includes(x));

const log = createLogger('routes.accessControl');

type Deactivated = Awaited<ReturnType<typeof listDeactivatedMembers>>[number];

/** The org's deactivated membership this request names, else 404. */
async function deactivatedMember(req: Request): Promise<Deactivated> {
  const kept = (await listDeactivatedMembers(tenantOf(req), req.params.orgId!)).find((d) => d.memberId === req.params.memberId);
  if (!kept) throw new OpenwopError('not_found', 'Member not found.', 404, { memberId: req.params.memberId });
  return kept;
}

/** The same fields a member listing shows, and when it ended. */
/** `owner`: they would come back as one, by role or through a group (only an owner may do that). */
const deactivatedView = async (kept: Deactivated): Promise<Omit<Deactivated, 'key' | 'groupIds'> & { owner: boolean }> => {
  const { key: _key, groupIds: _groupIds, ...d } = kept;
  return { ...d, owner: namesOwner(await rolesOnReactivation(kept)) };
};

/** One line in the workspace's audit chain about a deactivated member. */
async function auditMember(req: Request, kind: string, m: { memberId: string; subject?: string; roles: readonly string[] }): Promise<void> {
  const actor = callerSubject(req);
  await appendAudit(tenantOf(req), kind, { orgId: req.params.orgId, memberId: m.memberId, ...(m.subject ? { subject: m.subject } : {}), roles: [...m.roles], ...(actor ? { actor } : {}) });
}

export function memberCreateHandler(opts: MemberRouteOptions = {}): RequestHandler {
  return async (req, res, next) => {
  try {
    const org = await loadOrgOwned(req, req.params.orgId);
    const access = await requireScope(req, 'host:members:manage');
    const body = (req.body ?? {}) as {
      displayName?: unknown;
      subject?: unknown;
      email?: unknown;
      roles?: unknown;
      teamIds?: unknown;
    };
    const roles = parseRoleIds(body.roles, await validRoleIds(tenantOf(req), req.params.orgId));
    if (namesOwner(roles)) requireOwner(req, access, 'add an owner');
    const subject = optionalString(body.subject, 'subject');
    refuseLegacyPersonSubject(req, subject, opts, 'add-existing');
    await refuseLastingGrant(req, [subject], 'add this person');
    // ADR 0815 D3 — a sub-org row has a random id, so adding an identity that
    // already holds a row there mints the twin ADR 0697 D1 forbids. (A root row
    // converges on its derived id instead.)
    if (subject && req.params.orgId !== tenantOf(req)
        && (await listMembers(tenantOf(req), req.params.orgId)).some((m) => m.subject === subject)) {
      throw new OpenwopError('conflict', 'That identity is already a member of this organization.', 409, { field: 'subject', reason: 'identity_taken' });
    }
    const startedAt = new Date().toISOString();
    const member = await createMember({
      orgId: req.params.orgId,
      tenantId: tenantOf(req),
      displayName: requireString(body.displayName, 'displayName'),
      subject,
      email: optionalString(body.email, 'email'),
      roles,
      teamIds: parseTeamIds(body.teamIds),
    });
    // ADR 0815 D5 — only a NEW row is a transition (`createMember` converges on
    // an existing root row, ADR 0697 D1).
    if (member.createdAt >= startedAt) {
      memberAdded(member, callerSubject(req));
      await recordLegacySubjectBind(req, org, member); // ADR 1123 interim (#5945)
    }
    res.status(201).json(member);
  } catch (err) {
    next(err);
  }
  };
}

export function memberPatchHandler(opts: MemberRouteOptions = {}): RequestHandler {
  return async (req, res, next) => {
  try {
    const org = await loadOrgOwned(req, req.params.orgId);
    const access = await requireScope(req, 'host:members:manage');
    const member = await getMember(req.params.memberId);
    if (!member || member.tenantId !== tenantOf(req) || member.orgId !== req.params.orgId) {
      throw new OpenwopError('not_found', 'Member not found.', 404, { memberId: req.params.memberId });
    }
    const body = (req.body ?? {}) as {
      displayName?: unknown;
      email?: unknown;
      subject?: unknown;
      roles?: unknown;
      teamIds?: unknown;
    };
    // ≥1-owner invariant is enforced inside `updateMember` (the single mutator
    // chokepoint): a role change that strips `owner` from the last owner is
    // rejected atomically with `conflict` (409). ADR 0015.
    const roles = parseRoleIds(body.roles, await validRoleIds(tenantOf(req), req.params.orgId));
    // Changing an owner (any field: re-pointing its `subject` hands the role
    // to someone else) or making someone one. ADR 0815 D2 — "an owner" is the
    // PERSON: a group-derived owner, or an owner reached through a non-owner
    // twin row, counts.
    if (namesOwner(roles) || (await isEffectiveOwner(member.memberId))) requireOwner(req, access, 'change an owner or grant ownership');
    const subject = patchString(body.subject, 'subject');
    if (subject !== undefined && subject !== (member.subject ?? null)) {
      // ADR 0815 D3 — an identity is not edited in place. Re-pointing a row
      // moves a membership to another person without removing it from the
      // first: none of the removal cascade runs for them, and a ROOT row's id
      // and point-read index stay keyed on the old subject, so the old person
      // kept reading the workspace (MEASURED). Only a subject-LESS placeholder
      // in a sub-org may be bound, and only to an identity not already there.
      if (member.subject || isWorkspaceRootMembership(member)) {
        throw new OpenwopError('conflict', "A member's identity cannot be changed. Remove them and add or invite the new person.", 409, { field: 'subject', memberId: member.memberId, reason: 'identity_locked' });
      }
      refuseLegacyPersonSubject(req, subject, opts, 'link', { memberId: member.memberId });
      if (subject && (await listMembers(tenantOf(req), req.params.orgId)).some((m) => m.subject === subject)) {
        throw new OpenwopError('conflict', 'That identity is already a member of this organization.', 409, { field: 'subject', memberId: member.memberId, reason: 'identity_taken' });
      }
      if (subject) await assertNotDeactivated(tenantOf(req), req.params.orgId, subject); // ADR 0815 D7
    }
    // Binding a placeholder hands its person every role on the row; otherwise only a role they lack counts.
    if (subject && subject !== member.subject) await refuseLastingGrant(req, [subject], 'link this person');
    if (gains(member.roles, roles)) await refuseLastingGrant(req, [member.subject], 'give this person another role');
    const managersBefore = roles !== undefined ? await managersAmong(tenantOf(req), req.params.orgId, [member.memberId]) : new Set<string>();
    const updated = await updateMember(req.params.memberId, {
      displayName: optionalString(body.displayName, 'displayName'),
      email: patchString(body.email, 'email'),
      subject,
      roles,
      teamIds: parseTeamIds(body.teamIds),
    });
    if (updated) {
      memberRolesChanged(updated, member.roles, updated.roles, callerSubject(req)); // ADR 0815 D5
      // ADR 1123 interim (#5945) — a placeholder bound to a person through the old lane.
      if (!member.subject && updated.subject) await recordLegacySubjectBind(req, org, updated, { placeholderMemberId: member.memberId });
      // ADR 0815 D4 — an invite is a delegation of `host:members:manage`; a
      // demotion that takes it away takes down what it delegated, as removal does.
      await cascadeLostManagement(req, req.params.orgId, managersBefore);
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
  };
}

export function registerAccessControlRoutes(app: Express): void {
  registerMemberLifecycleEvents(); // ADR 0815 D5
  // ── Role catalog (read-only) ──
  app.get('/host/openwop-app/roles', (_req, res) => {
    res.json({ roles: BUILT_IN_ROLE_IDS.map((id) => BUILT_IN_ROLES[id]) });
  });

  // ── Effective access ──
  app.get('/host/openwop-app/access/effective', async (req, res, next) => {
    try {
      // Explicit ?memberId / act-as wins (the UI's per-member preview); else an
      // explicit ?subject; else default to the CALLER's own subject (ADR 0006
      // Phase 2 — membership-derived, not the implicit tenant owner). ?orgId
      // scopes the resolution to one org.
      const memberId =
        typeof req.query.memberId === 'string' ? req.query.memberId : actingMemberId(req);
      const explicitSubject = typeof req.query.subject === 'string' ? req.query.subject : undefined;
      const subject = explicitSubject ?? (memberId ? undefined : callerSubject(req));
      const orgId = typeof req.query.orgId === 'string' ? req.query.orgId : undefined;
      const access = await resolveEffectiveAccess(tenantOf(req), { memberId, subject, orgId });
      // The env-bound superadmin (OPENWOP_SUPERADMIN_TENANTS / wildcard bearer /
      // the dev-open switch — `host/superadmin.ts`, the SAME predicate every
      // admin route gates on) is a different authority from membership, and it
      // was never projected here. So a pure superadmin with no org role resolved
      // `basis:'none'` and the SPA hid the Admin entry while every admin route
      // would have answered 200 — MEASURED 2026-09-06 on a white-label first
      // bring-up: the binding was live, and the only way to learn that from the
      // UI was to type /admin by hand. Projected ONLY for the caller's OWN
      // resolution: a ?memberId / ?subject / act-as preview describes someone
      // else, and superadmin is the caller's property, not theirs.
      const ownResolution = memberId === undefined && explicitSubject === undefined;
      // ADR 0969 — say WHY superadmin is false when only the second factor is
      // missing, so the SPA can point at Settings → Security instead of silently
      // hiding every admin surface. Present only when true (additive).
      const orgs = ownResolution && orgId === undefined && access.basis !== 'tenant-owner' ? await callerRightsByOrg(req) : undefined;
      res.json(ownResolution
        ? { ...access, ...(orgs ? { orgs } : {}), superadmin: isSuperadmin(req), ...(superadminNeedsMfa(req) ? { superadminNeedsMfa: true } : {}) }
        : access);
    } catch (err) {
      next(err);
    }
  });

  // ── RFC 0049 §C — fail-closed authorization-decision seam (ADR 0006 Phase 3) ──
  // `POST /v1/host/openwop-app/authorization/decide` per spec/v1/host-sample-test-seams.md.
  // Gated on capabilities.authorization.supported: when enforcement is OFF the
  // capability is unadvertised and the seam 404s (the conformance probe
  // soft-skips). When ON, resolves the principal's membership-derived scopes and
  // returns `{ allowed }` — fail-closed: an absent/unseeded principal (basis
  // 'none', zero scopes) MUST resolve `allowed: false` (SECURITY invariant
  // `authorization-fail-closed`); the host MUST NOT default-allow.
  app.post('/host/openwop-app/authorization/decide', async (req, res, next) => {
    try {
      if (!isAuthorizationEnforced()) {
        res.status(404).json({
          error: 'not_found',
          message: 'authorization decision seam not enabled (capabilities.authorization.supported is false)',
        });
        return;
      }
      const body = (req.body ?? {}) as { principal?: unknown; action?: unknown; resource?: unknown };
      const principal = typeof body.principal === 'string' ? body.principal : undefined;
      const action = typeof body.action === 'string' ? body.action : '';
      const decision = await decideProtocolAuthorization(tenantOf(req), principal, action);
      // Return ONLY `{ allowed }` — the seam's documented contract
      // (host-sample-test-seams.md). The resolved scope list / membership basis
      // are deliberately NOT echoed: this is a decision oracle, and leaking a
      // principal's full scope set + membership status to the caller is an
      // enumeration surface (code-review follow-up).
      res.json({ allowed: decision.allowed });
    } catch (err) {
      next(err);
    }
  });

  // ── Organizations ──
  app.get('/host/openwop-app/orgs', async (req, res, next) => {
    try {
      const { holding } = req.query;
      if (holding !== undefined && !isCustomRoleScope(holding)) throw new OpenwopError('validation_error', '`holding` must name a known scope.', 400, { field: 'holding' });
      res.json({ orgs: await listCallerOrgs(req, holding) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs', async (req, res, next) => {
    try {
      requireAuthenticated(req);
      await requireOrgCreate(req); // ADR 0815 D1a — owner-tier outside a bootstrap
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown };
      const name = requireString(body.name, 'name');
      // ADR 0006: bind ownership to the stable User.userId (ADR 0003) when the
      // session is bound, falling back to the principal, then the tenant
      // (back-compat for the single-principal demo). Seed an EXPLICIT owner
      // member so authority is membership-derived, not tenant==principal.
      const ownerSubject = req.userId ?? req.principal?.principalId;
      const org = await createOrg({
        tenantId: tenantOf(req),
        createdBy: ownerSubject ?? tenantOf(req),
        name,
        description: optionalString(body.description, 'description'),
        ...(ownerSubject ? { ownerSubject } : {}),
      });
      res.status(201).json(org);
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/orgs/:orgId', async (req, res, next) => {
    try {
      res.json(await loadOrgReadable(req, req.params.orgId));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/orgs/:orgId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:org:manage');
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown };
      const updated = await updateOrg(req.params.orgId, {
        name: optionalString(body.name, 'name'),
        description: patchString(body.description, 'description'),
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/orgs/:orgId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:org:manage');
      const counts = await deleteOrg(req.params.orgId);
      if (counts.blocked) {
        // RI-7 — refuse-while-populated: deleting an org that still holds
        // business rows would orphan them all. Clean up (or delete the tenant)
        // first; the count makes the 409 actionable.
        throw new OpenwopError('conflict', 'This workspace still holds business data. Delete or move its content first.', 409, { rows: counts.blocked.rows });
      }
      res.status(200).json({ deleted: counts });
    } catch (err) {
      next(err);
    }
  });

  // ── Teams (nested under an org) ──
  app.get('/host/openwop-app/orgs/:orgId/teams', async (req, res, next) => {
    try {
      await loadOrgReadable(req, req.params.orgId);
      res.json({ teams: await listTeams(tenantOf(req), req.params.orgId) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs/:orgId/teams', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:teams:manage');
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown; color?: unknown };
      const team = await createTeam({
        orgId: req.params.orgId,
        tenantId: tenantOf(req),
        name: requireString(body.name, 'name'),
        description: optionalString(body.description, 'description'),
        color: optionalString(body.color, 'color'),
      });
      res.status(201).json(team);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/orgs/:orgId/teams/:teamId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:teams:manage');
      const team = await getTeam(req.params.teamId);
      if (!team || team.tenantId !== tenantOf(req) || team.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Team not found.', 404, { teamId: req.params.teamId });
      }
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown; color?: unknown };
      const updated = await updateTeam(req.params.teamId, {
        name: optionalString(body.name, 'name'),
        description: patchString(body.description, 'description'),
        color: patchString(body.color, 'color'),
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/orgs/:orgId/teams/:teamId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:teams:manage');
      const team = await getTeam(req.params.teamId);
      if (!team || team.tenantId !== tenantOf(req) || team.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Team not found.', 404, { teamId: req.params.teamId });
      }
      await deleteTeam(req.params.teamId);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ── Members (nested under an org) ──
  app.get('/host/openwop-app/orgs/:orgId/members', async (req, res, next) => {
    try {
      await loadOrgReadable(req, req.params.orgId);
      res.json({ members: await listMembers(tenantOf(req), req.params.orgId) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs/:orgId/members', memberCreateHandler());

  app.patch('/host/openwop-app/orgs/:orgId/members/:memberId', memberPatchHandler());

  app.delete('/host/openwop-app/orgs/:orgId/members/:memberId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      const access = await requireScope(req, 'host:members:manage');
      const member = await getMember(req.params.memberId);
      if (!member || member.tenantId !== tenantOf(req) || member.orgId !== req.params.orgId) {
        const kept = await deactivatedMember(req); // ADR 0815 D7 — or 404
        if (namesOwner(await rolesOnReactivation(kept))) requireOwner(req, access, 'remove an owner');
        await auditMember(req, 'security.org.deactivated-member-removed', kept);
        await removeDeactivatedMember(kept);
        res.status(204).end();
        return;
      }
      // ≥1-owner invariant is enforced inside `deleteMember` (atomic post-write
      // re-check): removing a workspace's last owner is rejected with `conflict`
      // (409) — it would orphan the workspace. ADR 0015.
      // ADR 0815 D2 — the PERSON: removal sweeps every twin, so deleting an
      // owner's non-owner twin removed the owner; a group-derived owner counts.
      if (await isEffectiveOwner(member.memberId)) requireOwner(req, access, 'remove an owner');
      const actor = callerSubject(req);
      await deleteMember(req.params.memberId, actor ? { actor } : {});
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ── Deactivated members (ADR 0815 D7): no access, kept on the list, can come back ──
  app.get('/host/openwop-app/orgs/:orgId/members/deactivated', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      res.json({ members: await Promise.all((await listDeactivatedMembers(tenantOf(req), req.params.orgId)).map(deactivatedView)) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs/:orgId/members/:memberId/deactivate', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      const access = await requireScope(req, 'host:members:manage');
      const member = await getMember(req.params.memberId);
      if (!member || member.tenantId !== tenantOf(req) || member.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Member not found.', 404, { memberId: req.params.memberId });
      }
      if (await isEffectiveOwner(member.memberId)) requireOwner(req, access, 'deactivate an owner');
      const actor = callerSubject(req);
      const kept = await deactivateMember(member.memberId, actor ? { actor } : {});
      if (!kept) throw new OpenwopError('not_found', 'Member not found.', 404, { memberId: req.params.memberId });
      // After, unlike the other two: the last-owner rule can still refuse this one, and
      // the trail must not say it happened. The access is gone; a failed line is logged.
      await auditMember(req, 'security.org.member-deactivated', kept).catch((err: unknown) => {
        log.error('member_deactivated_audit_failed', { tenantId: kept.tenantId, orgId: kept.orgId, memberId: kept.memberId, error: err instanceof Error ? err.message : String(err) });
      });
      res.json(await deactivatedView(kept));
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs/:orgId/members/:memberId/reactivate', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      const access = await requireScope(req, 'host:members:manage');
      const kept = await deactivatedMember(req);
      if (namesOwner(await rolesOnReactivation(kept))) requireOwner(req, access, 'bring back an owner');
      await refuseLastingGrant(req, [kept.subject], 'bring this person back');
      await auditMember(req, 'security.org.member-reactivated', kept);
      const member = await reactivateMember(kept);
      memberReactivated(member, callerSubject(req));
      res.json(member);
    } catch (err) {
      next(err);
    }
  });

  // Transfer / grant ownership — the escape hatch for the last-owner guard
  // (ADR 0015). Grants the built-in `owner` role to another member of the
  // workspace (idempotent); with `{ stepDown: true }` the caller ALSO relinquishes
  // their own `owner` role in the same operation — now safe, because the target is
  // already an owner, so the ≥1-owner invariant still holds. Owner-level
  // (`host:org:manage`). This is the in-app path to demote/remove a sole owner:
  // hand ownership over first, then the guard no longer blocks stepping down.
  app.post('/host/openwop-app/orgs/:orgId/members/:memberId/transfer-ownership', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      requireOwner(req, await requireScope(req, 'host:org:manage'), 'transfer ownership');
      const target = await getMember(req.params.memberId);
      if (!target || target.tenantId !== tenantOf(req) || target.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Member not found.', 404, { memberId: req.params.memberId });
      }
      const body = (req.body ?? {}) as { stepDown?: unknown };
      const stepDown = body.stepDown === true;
      // ADR 0815 D3 — role edits apply to the whole relationship, so stepping
      // down "to" one of your own twin rows would strip the grant just made.
      if (stepDown && target.subject !== undefined && target.subject === callerSubject(req)) {
        throw new OpenwopError('conflict', 'Choose another member to hand ownership to.', 409, { memberId: target.memberId, reason: 'transfer_to_self' });
      }

      // Grant owner to the target (idempotent — a no-op if already an owner).
      if (!target.roles.includes('owner')) {
        await refuseLastingGrant(req, [target.subject], 'make this person an owner');
        const granted = await updateMember(target.memberId, { roles: [...target.roles, 'owner'] });
        if (granted) memberRolesChanged(granted, target.roles, granted.roles, callerSubject(req)); // ADR 0815 D5
      }

      // Optionally step the caller down from owner in this workspace. Find the
      // caller's OWN member record (by subject) — never the target — and strip
      // `owner`. The target is now an owner, so the invariant is preserved.
      let steppedDown: string | undefined;
      if (stepDown) {
        const subject = callerSubject(req);
        const self = (await listMembers(tenantOf(req), req.params.orgId)).find(
          (m) => m.subject === subject && m.memberId !== target.memberId && m.roles.includes('owner'),
        );
        if (self) {
          const down = await updateMember(self.memberId, { roles: self.roles.filter((r) => r !== 'owner') });
          if (down) memberRolesChanged(down, self.roles, down.roles, callerSubject(req)); // ADR 0815 D5
          steppedDown = self.memberId;
        }
      }
      res.json({ transferredTo: target.memberId, ...(steppedDown ? { steppedDown } : {}) });
    } catch (err) {
      next(err);
    }
  });

  // ── Groups (cross-cutting RBAC units carrying roles) ──
  app.get('/host/openwop-app/orgs/:orgId/groups', async (req, res, next) => {
    try {
      await loadOrgReadable(req, req.params.orgId);
      res.json({ groups: await listGroups(tenantOf(req), req.params.orgId) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs/:orgId/groups', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      const access = await requireScope(req, 'host:groups:manage');
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown; roles?: unknown; memberIds?: unknown };
      const roles = parseRoleIds(body.roles, await validRoleIds(tenantOf(req), req.params.orgId));
      // A group's roles are inherited by its members: an owner group is an owner grant.
      if (namesOwner(roles)) requireOwner(req, access, 'create a group that grants ownership');
      const memberIds = await orgMemberIds(tenantOf(req), req.params.orgId, parseMemberIds(body.memberIds));
      if (gains([], roles)) await refuseLastingGrant(req, await subjectsOf(memberIds), 'give these people a role');
      const group = await createGroup({
        orgId: req.params.orgId,
        tenantId: tenantOf(req),
        name: requireString(body.name, 'name'),
        description: optionalString(body.description, 'description'),
        roles,
        memberIds,
      });
      res.status(201).json(group);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/orgs/:orgId/groups/:groupId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      const access = await requireScope(req, 'host:groups:manage');
      const group = await getGroup(req.params.groupId);
      if (!group || group.tenantId !== tenantOf(req) || group.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Group not found.', 404, { groupId: req.params.groupId });
      }
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown; roles?: unknown; memberIds?: unknown };
      const roles = parseRoleIds(body.roles, await validRoleIds(tenantOf(req), req.params.orgId));
      // Any change to an owner group (its members ARE owners), or making one.
      if (namesOwner(group.roles) || namesOwner(roles)) requireOwner(req, access, 'change a group that grants ownership');
      const memberIds = await orgMemberIds(tenantOf(req), req.params.orgId, parseMemberIds(body.memberIds), group.memberIds);
      // A new role reaches everyone in the group; otherwise only the people being added gain anything.
      const gaining = gains(group.roles, roles) ? memberIds ?? group.memberIds : (memberIds ?? []).filter((id) => !group.memberIds.includes(id));
      if ((roles ?? group.roles).length > 0) await refuseLastingGrant(req, await subjectsOf(gaining), 'give these people a role');
      const managersBefore = await managersAmong(tenantOf(req), req.params.orgId, group.memberIds);
      const updated = await updateGroup(req.params.groupId, {
        name: optionalString(body.name, 'name'),
        description: patchString(body.description, 'description'),
        roles,
        memberIds,
      });
      await cascadeLostManagement(req, req.params.orgId, managersBefore); // ADR 0815 D4
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/orgs/:orgId/groups/:groupId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      const access = await requireScope(req, 'host:groups:manage');
      const group = await getGroup(req.params.groupId);
      if (!group || group.tenantId !== tenantOf(req) || group.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Group not found.', 404, { groupId: req.params.groupId });
      }
      if (namesOwner(group.roles)) requireOwner(req, access, 'delete a group that grants ownership');
      const managersBefore = await managersAmong(tenantOf(req), req.params.orgId, group.memberIds);
      await deleteGroup(req.params.groupId);
      await cascadeLostManagement(req, req.params.orgId, managersBefore); // ADR 0815 D4
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ── Custom roles (org-defined, beyond the built-in catalog) ──
  app.get('/host/openwop-app/orgs/:orgId/roles', async (req, res, next) => {
    try {
      await loadOrgReadable(req, req.params.orgId);
      res.json({
        roles: BUILT_IN_ROLE_IDS.map((id) => BUILT_IN_ROLES[id]),
        customRoles: await listCustomRoles(tenantOf(req), req.params.orgId),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/orgs/:orgId/roles', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:roles:manage');
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown; scopes?: unknown };
      const role = await createCustomRole({
        orgId: req.params.orgId,
        tenantId: tenantOf(req),
        name: requireString(body.name, 'name'),
        description: optionalString(body.description, 'description'),
        scopes: parseScopes(body.scopes) ?? [],
      });
      res.status(201).json(role);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/orgs/:orgId/roles/:roleId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:roles:manage');
      const role = await getCustomRole(req.params.roleId);
      if (!role || role.tenantId !== tenantOf(req) || role.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Custom role not found.', 404, { roleId: req.params.roleId });
      }
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown; scopes?: unknown };
      const scopes = parseScopes(body.scopes);
      // Widening a role widens everyone who holds it.
      if (gains(role.scopes, scopes)) refuseLastingAccess(req, 'add permissions to a role');
      const updated = await updateCustomRole(req.params.roleId, {
        name: optionalString(body.name, 'name'),
        description: patchString(body.description, 'description'),
        scopes,
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/orgs/:orgId/roles/:roleId', async (req, res, next) => {
    try {
      await loadOrgOwned(req, req.params.orgId);
      await requireScope(req, 'host:roles:manage');
      const role = await getCustomRole(req.params.roleId);
      if (!role || role.tenantId !== tenantOf(req) || role.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Custom role not found.', 404, { roleId: req.params.roleId });
      }
      await deleteCustomRole(req.params.roleId);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });
}
