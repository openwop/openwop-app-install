/**
 * ADR 1190 review (fix 6) — cross-row copies of a legacy (v1) local ciphertext.
 *
 * Shared by the two jobs that seal v1 rows into the ADR 1183 envelope: the
 * ADR 1190 `secret-envelope` migration and the ADR 1183 key-rotation re-wrap.
 * It lives in its own module so both can import it: the migration already
 * imports the rotation module, so the rotation module cannot import the
 * migration back. This module imports types only and nothing from either job.
 *
 * WHY. A v1 record carries no row binding (no AAD). AES-GCM never reuses an
 * `iv` by design, so two v1 rows with the same `iv` and `ct` are one ciphertext
 * copied onto more than one row. Neither job can tell which row owns it, and
 * sealing each copy to the row it sits in would launder the wrong row's copy
 * into a genuine secret of that row. So every row of such a group is left alone
 * and named (store and key only, never a value).
 */
import { createHash } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import type { EncryptedRecord } from './encryption.js';

/** Blocked-row code the rotation job uses for a cross-row v1 copy. */
export const DUPLICATE_LEGACY_COPY = 'duplicate_legacy_copy';

/** A row named by store and key. Never a value. */
export interface RowName { store: string; key: string }

/** Stable identity of a row, for set membership. */
export const legacyRowId = (r: RowName): string => `${r.store}\u0000${r.key}`;

/**
 * The part of a local-ciphertext store this check reads. Structural, so the
 * stores the rotation module defines satisfy it without an import from there.
 */
export interface LegacyCopySource {
  readonly name: string;
  listKeys(storage: Storage): Promise<string[]>;
  inspect(storage: Storage, key: string): Promise<{ state: 'absent' } | { state: 'malformed' } | { state: 'record'; record: EncryptedRecord }>;
}

/** True for the legacy flat record shape. Reads only `v`; never decrypts. */
export function isLegacyFlatRecord(record: EncryptedRecord): boolean {
  return (record as { v?: unknown }).v === 1;
}

/**
 * Every v1 row, across `stores`, whose `iv` and `ct` another v1 row shares.
 * Names only, sorted. The fingerprint is a hash held in memory for this call;
 * it is never logged, stored or returned.
 */
export async function findLegacyDuplicateCopiesIn(storage: Storage, stores: readonly LegacyCopySource[]): Promise<RowName[]> {
  const groups = new Map<string, RowName[]>();
  for (const store of stores) {
    for (const key of await store.listKeys(storage)) {
      const row = await store.inspect(storage, key);
      if (row.state !== 'record' || !isLegacyFlatRecord(row.record)) continue;
      const fp = createHash('sha256').update(row.record.iv).update('\u0000').update(row.record.ct).digest('hex');
      const g = groups.get(fp);
      if (g) g.push({ store: store.name, key });
      else groups.set(fp, [{ store: store.name, key }]);
    }
  }
  const out: RowName[] = [];
  for (const g of groups.values()) if (g.length > 1) out.push(...g);
  return out.sort((a, b) => (legacyRowId(a) < legacyRowId(b) ? -1 : legacyRowId(a) > legacyRowId(b) ? 1 : 0));
}
