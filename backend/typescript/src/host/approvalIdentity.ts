/**
 * ADR 1355 — who is deciding an approval, as ONE value every lane shares.
 *
 * A person can be known by several ids at once: the id their session presents, the
 * canonical `user:<id>`, and the keys they issued. There are two questions, and
 * they need different answers when an id is in doubt:
 *
 *  - REFUSE (`isSamePerson`, `refuseIds`, `person`): may this person be turned away
 *    as the submitter, or do two votes come from one person? Uses every id the
 *    decider is known by, in any workspace. If it is ever too wide, someone is
 *    refused; nobody gains anything.
 *  - GRANT (`grantIds`, `ref`): eligibility, scopes, the sole-approver exemption.
 *    Uses only the ids on the caller's own request.
 *
 * One reader outside approvals grants from a pairing made here: `isPersonalWorkspaceOwner`
 * (`accessControlService.ts`) asks `ownOidcIdFor` whether an account is the person a personal
 * workspace belongs to. That is safe because the lookup is a point read of that account's OWN
 * row and answers only when the row is filed in the home its `oidc:` id derives, so nobody can
 * file one that names another person's workspace. It must never read `refuseIds` or `personOf`.
 *
 * Never use `refuseIds` to admit someone, or to leave someone out of "is there
 * another approver?": that exemption is a grant.
 *
 * A stored id is compared, never looked up in another tenant. Only `oidc:` is
 * paired with a canonical id (one configured issuer); `saml:` and `scim:` are not.
 * A stored key id resolves to its issuer, and one that cannot be resolved counts
 * as the same person.
 */
import { isDelegatedSubject, issuerOfStoredKey } from './delegatedSubject.js';
import { durableUserIdForOidcSubject } from './oidcSubjectHome.js';

declare const minted: unique symbol;

export interface DeciderIdentity {
  readonly [minted]: true;
  /** The id the request presents: what is recorded as `decidedBy`. */
  readonly ref: string;
  /** GRANT — ids that may be matched to give something. */
  readonly grantIds: readonly string[];
  /** REFUSE — every id this person is known by. A superset of `grantIds`. */
  readonly refuseIds: readonly string[];
  /** The one key this person's vote is counted under. */
  readonly person: string;
}

export interface DeciderIdentityParts {
  ref: string;
  grantIds: readonly string[];
  /** Ids beyond `grantIds`, for the refuse direction only. */
  alsoKnownAs?: readonly string[];
  /** The canonical id, when the caller resolved one. */
  person?: string;
}

/**
 * Build an identity. Called by `features/featureRoute.ts` from an authenticated
 * request, and by the two functions below; `approval-self-check.test.ts` holds that
 * list, so a lane cannot assemble one from a string it was given.
 */
export function mintDeciderIdentity(parts: DeciderIdentityParts): DeciderIdentity {
  const grantIds = [...new Set([parts.ref, ...parts.grantIds])];
  const refuseIds = new Set([...grantIds, ...(parts.alsoKnownAs ?? []), ...(parts.person ? [parts.person] : [])]);
  // The id derived from their `oidc:` id comes first: a user row older than that
  // derivation has an id of its own, and a vote may arrive under either.
  const derived = [...refuseIds].map((id) => durableUserIdForOidcSubject(id)).find((id) => id !== undefined);
  const person = derived ?? parts.person ?? parts.ref;
  refuseIds.add(person);
  for (const id of [...refuseIds]) refuseIds.add(personKeyOf(id));
  const identity: Omit<DeciderIdentity, typeof minted> = { ref: parts.ref, grantIds, refuseIds: [...refuseIds], person };
  return identity as DeciderIdentity;
}

/** A decider that is not a person: an operator policy, or a client approver's link.
 *  Throws for a person's or a key's id, which only a request may present. */
export function hostActorIdentity(ref: string): DeciderIdentity {
  if (/^(user|oidc|saml|scim|apikey|password):/.test(ref)) {
    throw new Error('hostActorIdentity: a person or key must come from an authenticated request');
  }
  return mintDeciderIdentity({ ref, grantIds: [ref] });
}

/** Someone named on a stored row (an earlier voter, the sender of a link), for
 *  re-checking what they already did. Knows only what the row says. */
export async function recordedIdentity(tenantId: string, ref: string): Promise<DeciderIdentity> {
  const issuer = isDelegatedSubject(ref) ? await issuerOfStoredKey(tenantId, ref) : null;
  return mintDeciderIdentity({ ref, grantIds: [ref], person: await personOf(issuer ?? ref), alsoKnownAs: issuer ? [issuer] : [] });
}

/** The `oidc:` id on the user row whose primary key is `userId`. Registered by the
 *  users feature; a point read of that one row, never a search by a stored string. */
export type OwnOidcIdLookup = (userId: string) => Promise<string | undefined>;
let ownOidcId: OwnOidcIdLookup | undefined;
export function registerOwnOidcIdLookup(fn: OwnOidcIdLookup): void { ownOidcId = fn; }

/** The `oidc:` id on the row of the account `userId`; undefined for any other id. The
 *  lookup answers only for a row filed in that id's own home, so the pair is one person. */
export async function ownOidcIdFor(userId: string): Promise<string | undefined> {
  return userId.startsWith('user:') ? ownOidcId?.(userId) : undefined;
}

/** COUNT and REFUSE only: the one key every id of a person leads to. An `oidc:` id
 *  gives its derived user id; a `user:` id gives the same through its own row, so a
 *  row older than the derivation is still one person. Anything else is itself. */
export async function personOf(ref: string): Promise<string> {
  return personKeyOf((await ownOidcIdFor(ref)) ?? ref);
}

/** The key a stored id is counted under: an `oidc:` id's durable user id, else the
 *  id itself. Pure. */
export function personKeyOf(ref: string): string {
  return durableUserIdForOidcSubject(ref) ?? ref;
}

/**
 * REFUSE direction: is `storedSubject` (a submitter, a requester, an earlier voter)
 * the person deciding? `true` when it cannot be told.
 */
export async function isSamePerson(tenantId: string, decider: DeciderIdentity, storedSubject: string): Promise<boolean> {
  const mine = new Set(decider.refuseIds);
  const matches = async (id: string): Promise<boolean> => mine.has(id) || mine.has(await personOf(id));
  if (await matches(storedSubject)) return true;
  // The decider is a key whose issuer nobody could read: it could be anyone.
  if (isDelegatedSubject(decider.ref) && decider.refuseIds.length === 1) return true;
  if (!isDelegatedSubject(storedSubject)) return false;
  const issuer = await issuerOfStoredKey(tenantId, storedSubject);
  return issuer === null || matches(issuer);
}

export interface VoteOwner { person: string; knownAs: readonly string[] }

/**
 * Who a vote counts for: the decider, or the principal they act for as a delegate.
 * `knownAs` is that person's other ids, so an earlier vote under one is replaced.
 */
export async function voteOwner(decider: DeciderIdentity | undefined, countAs: string): Promise<VoteOwner> {
  return decider && decider.refuseIds.includes(countAs)
    ? { person: decider.person, knownAs: decider.refuseIds }
    : { person: await personOf(countAs), knownAs: [countAs] };
}

/** REFUSE direction, over a list. */
export async function isAnyOfThem(tenantId: string, decider: DeciderIdentity, storedSubjects: readonly string[]): Promise<boolean> {
  for (const s of storedSubjects) if (await isSamePerson(tenantId, decider, s)) return true;
  return false;
}

/**
 * REFUSE direction for a delegate: is everyone this decider acts for one of
 * `storedSubjects`? Acting under a submitter's authority is not a second opinion.
 */
export async function actsOnlyForThem(tenantId: string, principals: readonly string[], storedSubjects: readonly string[]): Promise<boolean> {
  if (principals.length === 0) return false;
  for (const p of principals) {
    if (!(await isAnyOfThem(tenantId, await recordedIdentity(tenantId, p), storedSubjects))) return false;
  }
  return true;
}
