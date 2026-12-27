/**
 * Who owns the tenant every SAML user shares (`OPENWOP_SAML_TENANT`). Host-local
 * (`/host/openwop-app/*`), never on the wire.
 *
 *   GET  /host/openwop-app/sso-tenant/owners                     → 200 { samlTenant, owners }
 *   POST /host/openwop-app/sso-tenant/owners { nameId, orgId? }  → 201 { owner }
 *
 * The workspace list used to write an `owner` row there for each visitor. It no
 * longer does, so the first owner is seated here, by the operator, on purpose.
 * With `orgId` they are also seated in that organization of the tenant: its creator is
 * its only owner, so nobody else could manage it and its last-owner rule keeps them.
 * The GET is the read-only review of rows already written, in every organization of
 * the tenant and through groups; nothing is demoted, because a real owner looks the same.
 *
 * NOT under `/host/openwop-app/admin`: the auth middleware skips that whole prefix
 * (its routes check `OPENWOP_ADMIN_TOKEN` themselves), so no key or session is ever
 * read there and `requireOperator` would refuse everyone, the operator included.
 */
import type { Express, Request } from 'express';
import { OpenwopError } from '../types.js';
import { samlSettings } from '../host/auth/samlSso.js';
import { isListedSuperadminTenant, isSuperadmin } from '../host/superadmin.js';
import { callerSubject, isPersonalTenantId, personalTenantOf } from '../host/requestSubject.js';
import { createMember, ensureWorkspaceRootWithOwner, getOrg, isWorkspaceOrg, listMembers, listSharedTenantOwners, listWorkspaceRootMembers, updateMember } from '../host/accessControlService.js';
import { appendAudit } from '../host/auditChainService.js';
import { getUserByPrincipal } from '../features/users/usersService.js';

/** The wildcard operator key, or a person whose OWN tenant is on the allowlist.
 *  Not `isSuperadmin` alone: listing the SAML tenant itself makes every member of it
 *  a superadmin while it is active, and the first visitor could then seat themselves. */
function requireOperator(req: Request): void {
  const personal = personalTenantOf(req);
  const wildcard = req.principal?.tenants?.includes('*') === true;
  if (!isSuperadmin(req) || !(wildcard || (isPersonalTenantId(personal) && isListedSuperadminTenant(personal)))) {
    throw new OpenwopError('forbidden', 'Only the operator of this host can manage the owners of the shared sign-on tenant.', 403, { reason: 'operator_required' });
  }
}

/**
 * The line logged at server start while the shared SAML tenant has no owner, or
 * `null`. Nobody there can manage members or settings until the operator seats one.
 * An operator key that created the root is its owner (`…/ensure-root`), but it is not a
 * person who can sign in, so it does not count.
 */
export async function samlTenantOwnerWarning(): Promise<string | null> {
  const tenantId = samlSettings()?.tenantId;
  if (!tenantId || isPersonalTenantId(tenantId)) return null;
  if ((await listWorkspaceRootMembers(tenantId)).some((m) => m.subject && !m.subject.startsWith('bearer:') && m.roles.includes('owner'))) return null;
  return `Nobody owns "${tenantId}", the tenant every SAML user shares, so nobody can manage it. Seat an owner with `
    + 'POST /host/openwop-app/sso-tenant/owners { "nameId": "<the NameID your provider sends>" } and the operator key.'
    + (tenantId === 'default'
      ? ' OPENWOP_SAML_TENANT is not set to a tenant of its own, so SAML users share `default`. Up to version 0.26.1 each of them had owner rights there without a role; they now have only the roles they are given.'
      : '');
}

export function registerSsoTenantOwnerRoutes(app: Express): void {
  app.get('/host/openwop-app/sso-tenant/owners', async (req, res, next) => {
    try {
      requireOperator(req);
      res.json({ samlTenant: samlSettings()?.tenantId ?? null, owners: await listSharedTenantOwners() });
    } catch (err) { next(err); }
  });

  app.post('/host/openwop-app/sso-tenant/owners', async (req, res, next) => {
    try {
      requireOperator(req);
      const tenantId = samlSettings()?.tenantId;
      if (!tenantId) throw new OpenwopError('not_found', 'SAML sign-on is not configured on this host.', 404, {});
      // Every SAML user of a personal-shaped tenant would be its implied owner already.
      if (isPersonalTenantId(tenantId)) throw new OpenwopError('conflict', 'OPENWOP_SAML_TENANT names a personal workspace. Point it at a shared one.', 409, {});
      const { nameId, orgId } = (req.body ?? {}) as { nameId?: unknown; orgId?: unknown };
      if (typeof nameId !== 'string' || !nameId.trim()) {
        throw new OpenwopError('validation_error', 'Field `nameId` is required: the NameID your provider sends for this person.', 400, { field: 'nameId' });
      }
      if (orgId !== undefined && (typeof orgId !== 'string' || !orgId)) {
        throw new OpenwopError('validation_error', 'Field `orgId` must be the id of an organization in the shared sign-on tenant.', 400, { field: 'orgId' });
      }
      // One answer for an unknown organization and for another tenant's.
      if (orgId !== undefined && (await getOrg(orgId))?.tenantId !== tenantId) {
        throw new OpenwopError('not_found', 'No organization with that id in the shared sign-on tenant.', 404, { orgId });
      }
      const user = await getUserByPrincipal(tenantId, `saml:${nameId.trim()}`);
      if (!user || user.status !== 'active') {
        throw new OpenwopError('not_found', 'No active person with that NameID. They must sign in through SAML once first.', 404, {});
      }
      // An organization under this id that is not this tenant's root belongs to another
      // tenant, and seating would write over its record. Never repaired here (ADR 1360 D10).
      const root = await getOrg(tenantId);
      if (root && !isWorkspaceOrg(root)) {
        throw new OpenwopError('conflict', 'An organization with the id of the shared sign-on tenant belongs to another tenant. Nothing was changed.', 409, { reason: 'non_root_org' });
      }
      const actor = callerSubject(req);
      const ownerDisplayName = user.displayName ?? user.email ?? 'Owner';
      const existing = (await listWorkspaceRootMembers(tenantId)).find((m) => m.subject === user.userId);
      const inOrg = orgId && orgId !== tenantId ? (await listMembers(tenantId, orgId)).find((m) => m.subject === user.userId) : undefined;
      // Audit first: if it cannot be recorded, nobody becomes an owner. With the roles
      // they held before, so the grant can be told from what was there and undone.
      await appendAudit(tenantId, 'security.sso_tenant.owner_seated', {
        subject: user.userId, previousRoles: existing?.roles ?? [],
        ...(orgId ? { orgId } : {}), ...(orgId && orgId !== tenantId ? { previousOrgRoles: inOrg?.roles ?? [] } : {}),
        ...(actor ? { actor } : {}),
      });
      if (existing && !existing.roles.includes('owner')) await updateMember(existing.memberId, { roles: [...existing.roles, 'owner'] });
      await ensureWorkspaceRootWithOwner({ tenantId, ownerSubject: user.userId, name: 'Shared workspace', ownerDisplayName });
      if (orgId && orgId !== tenantId) {
        if (!inOrg) await createMember({ tenantId, orgId, subject: user.userId, displayName: ownerDisplayName, roles: ['owner'] });
        else if (!inOrg.roles.includes('owner')) await updateMember(inOrg.memberId, { roles: [...inOrg.roles, 'owner'] });
      }
      const seated = (orgId ? await listMembers(tenantId, orgId) : await listWorkspaceRootMembers(tenantId)).find((m) => m.subject === user.userId && m.roles.includes('owner'));
      if (!seated) throw new OpenwopError('internal_error', 'The owner could not be recorded. Try again.', 500, {});
      res.status(201).json({ owner: { tenantId, orgId: seated.orgId, memberId: seated.memberId, subject: seated.subject, roles: seated.roles } });
    } catch (err) { next(err); }
  });
}
