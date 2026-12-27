/**
 * ADR 1375 — an org's own keys (per-firm BYOK).
 *
 * The secret store is tenant-wide (ADR 0711), so in a tenant with several orgs a key one org saved could pay for
 * another org's calls. An org key lives in the same tenant store under the owned namespace `org-key:` (ADR 0779 D2),
 * keyed by a fixed-length hash of the org id, so:
 *  - only these routes write it (the Keys page refuses the namespace; `refNamespaces.ts`);
 *  - a run can never name it (`USER_NAMEABLE.orgKey` is false), so a workflow cannot read another org's key;
 *  - it never names a provider by itself (`refNamedProvider` reads `org-key:…` as no provider), so a tenant-wide
 *    lookup never picks it up;
 *  - an org id holding a colon (`ws:<uuid>`) cannot collide with another org's prefix.
 *
 * `resolveOrgCredential` is the one reader: the org's own key for the provider first, then the tenant-wide key (the
 * account owner's deliberate shared default), and it says which one it used.
 */
import { createHash } from 'node:crypto';
import { refNamesProvider } from '../aiProviders/credentialRefLadder.js';
import { OWNED_REF_PREFIXES } from './refNamespaces.js';
import { listSecretRefs, removeSecret, resolveSecret, setSecret } from './secretResolver.js';
import { resolveUserNamedSecret } from './userNamedSecret.js';

/** A key's name inside its org: the Keys page's own naming (`google`, `google:prod`, `openai-work`, …). */
export const ORG_KEY_NAME = /^[a-zA-Z0-9_.\-:]{1,80}$/;

/** The org's prefix inside the tenant store. */
export const orgKeyPrefix = (orgId: string): string =>
  `${OWNED_REF_PREFIXES.orgKey}${createHash('sha256').update(orgId).digest('hex').slice(0, 32)}:`;
const refOf = (orgId: string, name: string): string => `${orgKeyPrefix(orgId)}${name}`;

/** The names of the org's keys (never a value). */
export async function listOrgKeyNames(tenantId: string, orgId: string): Promise<string[]> {
  const prefix = orgKeyPrefix(orgId);
  return (await listSecretRefs({ tenantId })).filter((r) => r.startsWith(prefix)).map((r) => r.slice(prefix.length)).sort();
}

export async function setOrgKey(scope: { tenantId: string; orgId: string; actorId?: string }, name: string, value: string): Promise<void> {
  await setSecret(refOf(scope.orgId, name), value, { tenantId: scope.tenantId, ...(scope.actorId ? { actorId: scope.actorId } : {}) });
}

/** Removes one key; false when the org has no key by that name. */
export async function removeOrgKey(scope: { tenantId: string; orgId: string; actorId?: string }, name: string): Promise<boolean> {
  if (!(await listOrgKeyNames(scope.tenantId, scope.orgId)).includes(name)) return false;
  await removeSecret(refOf(scope.orgId, name), { tenantId: scope.tenantId, ...(scope.actorId ? { actorId: scope.actorId } : {}) });
  return true;
}

/** Every key of the org (org deletion). */
export async function removeAllOrgKeys(tenantId: string, orgId: string): Promise<number> {
  const names = await listOrgKeyNames(tenantId, orgId);
  for (const name of names) await removeSecret(refOf(orgId, name), { tenantId });
  return names.length;
}

export interface OrgCredential { provider: string; credentialRef: string; apiKey: string; from: 'org' | 'account' }

/**
 * The key an org's call to one of `providers` uses: the org's own key for the first provider it has one for, else the
 * tenant-wide key for the first provider the tenant has one for. Null when neither. Host-side only: the value never
 * leaves the process except to the provider.
 */
export async function resolveOrgCredential(scope: { tenantId: string; orgId: string }, providers: readonly string[]): Promise<OrgCredential | null> {
  const refs = await listSecretRefs({ tenantId: scope.tenantId });
  const prefix = orgKeyPrefix(scope.orgId);
  for (const provider of providers) {
    const own = refs.find((r) => r.startsWith(prefix) && refNamesProvider(r.slice(prefix.length), provider));
    if (!own) continue;
    const apiKey = await resolveSecret(own, { tenantId: scope.tenantId });
    if (apiKey) return { provider, credentialRef: own, apiKey, from: 'org' };
  }
  for (const provider of providers) {
    const shared = refs.find((r) => refNamesProvider(r, provider));
    if (!shared) continue;
    const apiKey = await resolveUserNamedSecret(shared, { tenantId: scope.tenantId });
    if (apiKey) return { provider, credentialRef: shared, apiKey, from: 'account' };
  }
  return null;
}

/** Which provider an org's call would use, by key NAMES only (no value is read). */
export async function orgCredentialProvider(scope: { tenantId: string; orgId: string }, providers: readonly string[]): Promise<{ provider: string; from: 'org' | 'account' } | null> {
  const refs = await listSecretRefs({ tenantId: scope.tenantId });
  const prefix = orgKeyPrefix(scope.orgId);
  for (const provider of providers) if (refs.some((r) => r.startsWith(prefix) && refNamesProvider(r.slice(prefix.length), provider))) return { provider, from: 'org' };
  for (const provider of providers) if (refs.some((r) => refNamesProvider(r, provider))) return { provider, from: 'account' };
  return null;
}
