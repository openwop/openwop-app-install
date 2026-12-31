/**
 * Users & Authentication — the identity foundation of the MyndHyve->openwop-app
 * port (ADR 0002). Backend half: durable user CRUD + lifecycle routes, the four
 * ids-only lifecycle host events (`emit.ts`, ADR 0617 D1) and the
 * `ctx.features.users` workflow surface (`surface.ts`, ADR 0617 D2) behind the
 * `feature.users.nodes` pack — this header used to say "no packs yet".
 *
 * § Correction (2026-06-11): graduated OFF the feature toggle to a permanent,
 * always-on admin surface (the Connections/Notifications graduation pattern —
 * ADR 0024/0010 § Correction). Identity is platform plumbing, not an optional
 * product surface to A/B: the SignInButton's `/me` signed-in check, OIDC
 * binding, and every feature that keys on durable `User.userId` need it
 * unconditionally — a toggle-OFF deploy made `/users/me` 404 under every
 * sign-in. No `toggleDefault`; routes serve unconditionally.
 *
 * Phase 1 (this commit) is durable accounts on the EXISTING auth paths — no new
 * advertised capability. The enterprise-SSO phases (SAML `openwop-auth-saml`,
 * SCIM `openwop-auth-scim`) ship `feature.users.*` packs and flip
 * `capabilities.auth.profiles[]` ONLY once their gated conformance legs pass
 * non-vacuously (finding C1) — so this descriptor declares no `requiredPacks`
 * and no auth-profile advertisement yet.
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportUsersData } from './usersService.js';
import { registerUsersRoutes } from './routes.js';
import { registerUsersAuthRoutes } from './authRoutes.js';
import { bumpSessionEpoch, getUser, getUserByPrincipal, listUsers, liveRevokedFamilies, ownOidcIdOf, resolveCanonicalUserReadOnly, sessionEpochOf } from './usersService.js';
import { setOperatorDisplayResolver, setUserDisplayResolver } from '../../host/subjectDisplay.js';
import { listedSuperadminTenants } from '../../host/superadmin.js';
import { isPersonalTenantId } from '../../host/requestSubject.js';
import { registerOwnOidcIdLookup } from '../../host/approvalIdentity.js';
import { registerSubjectToUserIdResolver } from '../../host/approverResolution.js';
import { registerPersonalTenantSessionAuthority, registerSessionAuthority, type PersonalTenantSessionAuthority, type SessionAuthority } from '../../host/sessionAuthority.js';
import { registerTenantAccounts, type TenantAccounts } from '../../host/tenantRemoval.js';
import { buildUsersSurface } from './surface.js';
import { personalTenantForSubject } from '../../host/oidcSubjectHome.js';

/**
 * ADR 0621 § Boundaries — the users feature IS the session authority: a keyed
 * point read of the durable row (`getUser` = one `kvGet`, uncached — D3),
 * projected to exactly what the middleware decides on. `null` ⇒ no row (erased).
 * Exported so a test can restore it after injecting a throwing authority (D6).
 */
export const usersSessionAuthority: SessionAuthority = async (userId) => {
  const user = await getUser(userId);
  if (!user) return null;
  return {
    status: user.status === 'active' ? 'active' : 'disabled',
    sessionEpoch: sessionEpochOf(user),
    // ADR 0833 D3 — signed-out families ride the read the request already pays for.
    revokedFamilies: liveRevokedFamilies(user),
    homeTenantId: user.tenantId,
  };
};

/**
 * ADR 0621 D1 rev. 2 (review BLOCKER-1) — the UNBOUND-lane authority: an
 * `oidc:<sub>` session / bearer in a `user:`-shaped personal tenant resolves
 * its canonical row READ-ONLY (`resolveCanonicalUserReadOnly` — never the
 * creating fold). A dangling canonical pointer is the erase tombstone.
 */
export const usersPersonalTenantSessionAuthority: PersonalTenantSessionAuthority = async (personalTenant, subject) => {
  const hit = await resolveCanonicalUserReadOnly(personalTenant, subject);
  if (!hit) return null;
  if ('erased' in hit) return { status: 'erased', userId: hit.userId, sessionEpoch: 0 };
  return {
    status: hit.user.status === 'active' ? 'active' : 'disabled',
    sessionEpoch: sessionEpochOf(hit.user),
    revokedFamilies: liveRevokedFamilies(hit.user),
    userId: hit.user.userId,
  };
};

/** Issue 7539 — the accounts a tenant owns, for its removal. */
export const usersTenantAccounts: TenantAccounts = {
  list: listUsers,
  disable: async (userId) => { await bumpSessionEpoch(userId, (row) => ({ ...row, status: 'disabled' })); },
};

export const usersFeature: BackendFeature = {
  id: 'users',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('users', exportUsersData); // ADR 1227 P5
    registerUsersRoutes(deps);
    registerUsersAuthRoutes(deps);
    // ADR 0621 P1 — the per-request live-session read core cannot import
    // (feature→core only). NO permissive default exists on the seam: until this
    // line runs, a `userId`-bearing cookie is refused 503, and `createApp`
    // asserts the registration at boot.
    registerSessionAuthority(usersSessionAuthority);
    registerPersonalTenantSessionAuthority(usersPersonalTenantSessionAuthority);
    // ADR 0075 §D6 — map an approver's principal subject (e.g. `oidc:<sub>` from a
    // group/role expansion) to its durable `userId` for addressed HITL delivery.
    // Core declares the seam; the users feature owns the identity store, so it
    // registers the mapping here (feature→core; core never imports the feature).
    registerSubjectToUserIdResolver(async (tenantId, subject) => {
      // A bound session/member already names the global canonical userId.
      // Its home tenant may differ from this workspace; role expansion above
      // this seam owns workspace/org membership. Return only the same id,
      // never role authority or profile data, and keep principal resolution
      // scoped to the requesting tenant below.
      if (subject.startsWith('user:')) {
        const canonical = await getUser(subject);
        if (canonical) return canonical.userId;
      }
      const user = await getUserByPrincipal(tenantId, subject);
      if (user) return user.userId;
      // ADR 1009 P2b / RFC 0256 §C (2026-12-24) — an unbound OIDC person's row
      // lives in their PERSONAL tenant, not in the workspace asking. The one
      // configured issuer makes `oidc:<sub>` one person everywhere (the bind's
      // own rekey reads it the same way), so read that person's canonical user
      // through the same read-only resolution the middleware uses. An erased
      // person (dangling pointer) and an unknown one map to nobody.
      if (subject.startsWith('oidc:')) {
        const home = personalTenantForSubject(subject);
        if (!home) return null;
        const found = await resolveCanonicalUserReadOnly(home, subject);
        return found && 'user' in found && found.user.status === 'active' ? found.user.userId : null;
      }
      return null;
    });
    // Issue 7539 — removing a whole tenant ends the accounts it owns.
    registerTenantAccounts(usersTenantAccounts);
    // ADR 1355 — one key per person when votes are counted or a submitter is refused.
    registerOwnOidcIdLookup(async (userId) => ownOidcIdOf(await getUser(userId)));
    // ADR 0192 D2 — the users feature is the `user:*` display-identity owner
    // (User.displayName, ADR 0002/0003). POINT lookups by the durable userId
    // (the id `user:<id>` refs carry), tenant-guarded; ids that don't resolve
    // (e.g. an api-key principal tail) fall back at the seam, never here.
    setUserDisplayResolver(async (tenantId, userIds) => {
      const out = new Map<string, string>();
      await Promise.all(userIds.map(async (id) => {
        const user = await getUser(id);
        if (user && user.tenantId === tenantId && user.displayName) out.set(id, user.displayName);
      }));
      return out;
    });
    // The system site's public byline (David's ruling, 2026-10-26): a post
    // there names its author only when that author is the host operator, i.e.
    // a user whose PERSONAL tenant is on the allowlist (the same "follows the
    // person" arm as `isSuperadmin`, without the wildcard key or dev-open).
    // Anyone else stays unnamed, so no other user's profile is exposed.
    setOperatorDisplayResolver(async (userIds) => {
      const allow = listedSuperadminTenants();
      const out = new Map<string, string>();
      if (!allow.length) return out;
      await Promise.all(userIds.map(async (id) => {
        const user = await getUser(id);
        if (user && isPersonalTenantId(user.tenantId) && allow.includes(user.tenantId) && user.displayName) out.set(id, user.displayName);
      }));
      return out;
    });
  },
  // ADR 0617 D2 — `ctx.features.users.{deactivate,reactivate}` for the
  // `feature.users.nodes` pack. Always-on feature ⇒ the surface seam applies no
  // toggle gate; the surface's OWN gate is `assertTenantScope(host:members:manage)`
  // on the run's acting user (fail-closed without one).
  surface: { id: 'users', build: buildUsersSurface },
  requiredPacks: ['feature.users.nodes'],
};
