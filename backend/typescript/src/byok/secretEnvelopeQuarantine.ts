/**
 * ADR 1190 — the quarantine rows of the `secret-envelope` migration, and the
 * paths that erase them.
 *
 * Before the migration swaps a legacy row, it keeps the row's ORIGINAL sealed
 * record in a host-global kv row `secret-envelope-quarantine:<store>:<key>`, so
 * a failed restore loses nothing (ADR 1190 §D2, review fix 3).
 *
 * WHAT A ROW HOLDS (grade ENV-2). Only the sealed record (`record`), the
 * attempt that wrote it (`attemptId`) and when (`at`). It used to hold the
 * store's raw row bytes as well, which for the OAuth client store included the
 * operator's `updatedBy`. No name, label or metadata is copied now. The store
 * and key are read back from the kv key itself.
 *
 * WHO DELETES A ROW (grade ENV-3). Only the attempt that wrote it, by
 * compare-and-delete on the exact bytes it wrote, so one runner can never delete
 * another runner's row. The end-of-walk sweep deletes a row by compare-and-delete
 * on the bytes it read, and leaves rows younger than the backfill lease alone,
 * because they may belong to a conversion still in flight on a peer.
 *
 * ERASURE (grade ENV-2). A quarantine row is a copy of a secret, so it goes when
 * the secret goes: `removeSecret` on the local path, `deleteHostOAuthClient`, and
 * tenant teardown (the `byok-secret-envelope-quarantine` tenant purge hook,
 * registered in `secretResolver.ts`). Subject erasure needs no hook of its own:
 * the flat store never holds a signed-in subject's secret (those are KMS rows),
 * and the row now carries no personal data.
 *
 * This module imports types and one constant only, so the resolver, the OAuth
 * client store and the migration can all import it without a cycle.
 */
import { randomUUID } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import { BYOK_SECRETS_STORE, type EncryptedRecord } from './encryption.js';

export const SECRET_ENVELOPE_QUARANTINE_PREFIX = 'secret-envelope-quarantine:';

export const secretEnvelopeQuarantineKey = (store: string, key: string): string =>
  `${SECRET_ENVELOPE_QUARANTINE_PREFIX}${store}:${key}`;

/**
 * One quarantined original: the sealed record and who wrote it. Nothing else.
 * `settled` is set by the attempt that wrote the row when it gives the row up
 * as kept (a failed restore, an unreadable newer write). An unsettled row is a
 * conversion in flight until it is older than the lease.
 */
export interface SecretEnvelopeQuarantineRow {
  attemptId: string;
  record: unknown;
  at: string;
  settled?: true;
}

/** What {@link putSecretEnvelopeQuarantine} wrote: the exact bytes, for the owned delete. */
export interface QuarantineClaim { kvKey: string; written: string }

/**
 * Keep `record` (a sealed ciphertext, never a plaintext) for one row, under a
 * fresh attempt id.
 *
 * ENV-N1 — INSERT-IF-ABSENT, never a blind overwrite. A runner whose lease
 * expired and a peer could both convert one row: the peer's put replaced the
 * first attempt's row, then lost its swap and compare-and-deleted its own row,
 * and the first attempt's failed restore found nothing to keep. Now a second
 * put while a row exists (a peer's attempt in flight, or an original kept
 * after a failed restore) returns `null`: the caller backs off as for a peer.
 */
export async function putSecretEnvelopeQuarantine(storage: Storage, store: string, key: string, record: EncryptedRecord, now: Date = new Date()): Promise<QuarantineClaim | null> {
  const row: SecretEnvelopeQuarantineRow = { attemptId: randomUUID(), record, at: now.toISOString() };
  const kvKey = secretEnvelopeQuarantineKey(store, key);
  const written = JSON.stringify(row);
  const { swapped } = await storage.kvCompareAndSwap(kvKey, null, written);
  return swapped ? { kvKey, written } : null;
}

/** ENV-N1 — the attempt meant to keep its quarantined original, and the row is
 *  no longer the one it wrote: nothing may claim the original is kept. */
export class SecretEnvelopeQuarantineLostError extends Error {
  constructor(public readonly store: string, public readonly key: string) {
    super(`secret_envelope_quarantine_lost: the quarantined original of ${store}:${key} is no longer the row this attempt wrote; it was NOT kept by this attempt.`);
    this.name = 'SecretEnvelopeQuarantineLostError';
  }
}

/** Delete the row only if it still holds the exact bytes this attempt wrote (ENV-3). */
export async function releaseSecretEnvelopeQuarantine(storage: Storage, claim: QuarantineClaim): Promise<boolean> {
  return storage.kvCompareAndDelete(claim.kvKey, claim.written);
}

/**
 * The attempt keeps its row on purpose (the original is the only good copy).
 * Compare-and-swap on the bytes it wrote, so a peer's row is never touched.
 */
export async function settleSecretEnvelopeQuarantine(storage: Storage, claim: QuarantineClaim): Promise<boolean> {
  const row = parseSecretEnvelopeQuarantine(claim.written);
  if (row === null) return false;
  const { swapped } = await storage.kvCompareAndSwap(claim.kvKey, claim.written, JSON.stringify({ ...row, settled: true } satisfies SecretEnvelopeQuarantineRow));
  return swapped;
}

/** Parse a stored row. Older rows (with `store`, `key`, `token`) parse too; only `record` and `at` are read. */
export function parseSecretEnvelopeQuarantine(raw: string): SecretEnvelopeQuarantineRow | null {
  try {
    const q = JSON.parse(raw) as Partial<SecretEnvelopeQuarantineRow> | null;
    if (!q || typeof q !== 'object') return null;
    const attemptId = typeof q.attemptId === 'string' ? q.attemptId : '';
    return {
      attemptId,
      record: q.record ?? null,
      at: typeof q.at === 'string' ? q.at : '',
      // A row from before attempt ids had no in-flight state: it is settled.
      ...(q.settled === true || attemptId === '' ? { settled: true as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The store and key a quarantine kv key names. Store names may contain `:`
 * (`connections:oauth-client`), so the longest known store name that prefixes
 * the rest wins. `null` when no known store matches.
 */
export function splitSecretEnvelopeQuarantineKey(kvKey: string, storeNames: readonly string[]): { store: string; key: string } | null {
  if (!kvKey.startsWith(SECRET_ENVELOPE_QUARANTINE_PREFIX)) return null;
  const rest = kvKey.slice(SECRET_ENVELOPE_QUARANTINE_PREFIX.length);
  let best: string | null = null;
  for (const name of storeNames) {
    if (rest.startsWith(`${name}:`) && (best === null || name.length > best.length)) best = name;
  }
  if (best === null) return null;
  const key = rest.slice(best.length + 1);
  return key.length > 0 ? { store: best, key } : null;
}

/** The secret behind this row was deleted: its quarantine copy goes with it. */
export async function eraseSecretEnvelopeQuarantine(storage: Storage, store: string, key: string): Promise<boolean> {
  return storage.kvDelete(secretEnvelopeQuarantineKey(store, key));
}

/**
 * Every quarantine row of one tenant's flat `<tenant>::<ref>` secrets. Exact
 * prefix with the `::` delimiter, so tenant `a` never reaches tenant `ab`.
 * The caller checks the tenant id is keyable.
 */
export async function eraseTenantSecretEnvelopeQuarantine(storage: Storage, tenantId: string): Promise<number> {
  let deleted = 0;
  for (const { key } of await storage.kvList(secretEnvelopeQuarantineKey(BYOK_SECRETS_STORE, `${tenantId}::`))) {
    if (await storage.kvDelete(key)) deleted += 1;
  }
  return deleted;
}
