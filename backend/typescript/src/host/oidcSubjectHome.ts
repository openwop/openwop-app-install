/**
 * Where an `oidc:<sub>` subject lives (ADR 0015 / ADR 0003), as pure derivations.
 *
 * The host has ONE configured OIDC issuer, so `oidc:<sub>` names one person: their
 * personal tenant and their durable user id are both hashes of it. No store is
 * read. `saml:` and `scim:` principals have no single issuer, so nothing here
 * accepts them.
 *
 * Shared by `middleware/auth.ts` (which mints the tenant), `usersService`
 * (which mints the id) and `host/approvalIdentity.ts`, so they cannot drift.
 */
import { createHash } from 'node:crypto';
import { readOidcConfigFromEnv } from '../middleware/oidcVerifier.js';

const OIDC_PREFIX = 'oidc:';

const hash32 = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 32);

/** The personal tenant of a verified `(issuer, sub)` pair. */
export function personalTenantOfClaims(issuer: string, sub: string): string {
  return `user:${hash32(`${issuer}:${sub}`)}`;
}

/** The personal tenant of an `oidc:<sub>` subject; undefined for any other scheme
 *  or when OIDC is not configured. */
export function personalTenantForSubject(subject: string | undefined): string | undefined {
  if (!subject || !subject.startsWith(OIDC_PREFIX)) return undefined;
  const cfg = readOidcConfigFromEnv();
  return cfg ? personalTenantOfClaims(cfg.issuer, subject.slice(OIDC_PREFIX.length)) : undefined;
}

/** The deterministic durable id of a `(tenantId, principalId)` pair. */
export function durableUserIdFor(tenantId: string, principalId: string): string {
  return `user:${hash32(`${tenantId}:${principalId}`)}`;
}

/** The durable user id an `oidc:<sub>` subject is created under. A row adopted from
 *  before that rule keeps its own id, which this cannot know. */
export function durableUserIdForOidcSubject(subject: string): string | undefined {
  const home = personalTenantForSubject(subject);
  return home ? durableUserIdFor(home, subject) : undefined;
}
