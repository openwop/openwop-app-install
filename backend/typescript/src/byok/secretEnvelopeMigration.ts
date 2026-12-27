/**
 * ADR 1190 (Data A+ plan WS15 SEC-2) — retire the LEGACY FLAT local secret
 * record by re-wrapping every one into the ADR 1183 envelope, on the ADR 1164
 * backfill runner. This is the EXPAND + MIGRATE step only: the v1 read path in
 * `encryption.ts` stays, and is removed by a later release behind the
 * completion marker this job writes ({@link assertLegacySecretsRetired}).
 *
 * WHAT "LEGACY FLAT" IS. A local-key ciphertext in the pre-ADR 1183 shape
 * `{ v: 1, iv, ct, tag }`:
 *   - no key id, so a read has to TRIAL-decrypt it under every configured key;
 *   - no AAD, so the ciphertext is not bound to the row it sits in. A v1 record
 *     copied from tenant A's flat key (`A::ref`) onto tenant B's (`B::ref`), or
 *     from one host ref onto another, decrypts there as B's secret.
 * The envelope is the ADR 1183 v2 record `{ v: 2, kid, kcv, iv, ct, tag }`,
 * whose AAD binds the key id AND the row's storage identity.
 *
 * Every writer has produced v2 since ADR 1183 (`encrypt` can only return v2;
 * `test/adr1190-secret-envelope-migration.test.ts` pins that no source file
 * builds a v1 record). So v1 rows are exactly the rows written before ADR 1183,
 * plus any a still-running pre-ADR 1183 instance writes.
 *
 * WHERE THEY LIVE. Every local-ciphertext store ADR 1183 registered: the flat
 * `byok_secrets` partition (host-global refs, managed-provider env keys, and
 * `<tenant>::<ref>` rows of tenants that are not `user:`/`ws:`) and the host
 * OAuth client store. KMS-enveloped tenant rows are never touched.
 *
 * SAFETY.
 *   - Each row is re-sealed with ITS OWN binding (`store.binding(key)`): its own
 *     store, its own storage key, so its own tenant. Nothing moves between rows
 *     or tenants, and no row is read on behalf of another.
 *   - Compare-and-swap against the exact value read. A concurrent write wins;
 *     the job re-reads. A concurrent delete stays deleted (the swap never inserts).
 *   - Verified: before the write, the new record is opened in memory and
 *     compared with the plaintext, and the original ciphertext is kept in a
 *     quarantine row; after the write, the row is READ BACK from storage.
 *     Our own bytes that open to the same secret: converted. Bytes that are
 *     not ours: another writer replaced the row, and it wins (`superseded`, no
 *     further write). Our own bytes that do not open, or a row that is no
 *     longer a sealed record: the original is compare-and-swapped back and the
 *     batch fails. A failed restore leaves the quarantine row, which blocks
 *     done and the removal gate. Plaintext exists only in local variables for
 *     the comparison. It is never logged, persisted, returned or put in an error.
 *   - v1 rows that share `iv` and `ct` are a cross-row copy: they block the job
 *     by name and are never sealed.
 *   - A v1 row (or a quarantined original) that appears after done reopens the job.
 *   - A v1 row no configured key can open BLOCKS the job (it would be lost when
 *     the v1 path is removed). It is recorded in the cursor by store, key and
 *     code, the walk goes on, and at the end the job fails naming every blocked
 *     row. Done is written only when a live count finds no v1 row left.
 *   - Idempotent: a v2 row is skipped, so a second run, a duplicate batch on a
 *     peer, or a restart from an old cursor changes nothing.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import {
  assertShapeRetired,
  BackfillIncompleteError,
  isBackfillDone,
  listRegisteredBackfills,
  registerBackfill,
  type BackfillJob,
} from '../host/backfill/backfillRunner.js';
import { decrypt, encrypt, LocalKeyDecryptError, type EncryptedRecord, type LocalKeyBinding, type LocalKeyring } from './encryption.js';
import {
  isSecretEnvelopeMigrationHeld,
  localCiphertextStores,
  SECRET_ENVELOPE_MIGRATION_ENV,
  type BlockedRow,
  type InspectedRow,
  type LocalCiphertextStore,
} from './localKeyRewrap.js';
import { getLocalKeyring } from './secretResolver.js';
import { findLegacyDuplicateCopiesIn, isLegacyFlatRecord, legacyRowId as rowId, type RowName } from './legacyCopyDetect.js';
import {
  parseSecretEnvelopeQuarantine,
  putSecretEnvelopeQuarantine,
  releaseSecretEnvelopeQuarantine,
  settleSecretEnvelopeQuarantine,
  SecretEnvelopeQuarantineLostError,
  SECRET_ENVELOPE_QUARANTINE_PREFIX,
  secretEnvelopeQuarantineKey as quarantineKey,
  splitSecretEnvelopeQuarantineKey,
  type QuarantineClaim,
} from './secretEnvelopeQuarantine.js';

const log = createLogger('byok.secretEnvelopeMigration');

/** NEVER rename: the removal gate (WL-5) checks the done marker under this id. */
export const SECRET_ENVELOPE_JOB_ID = 'secret-envelope';

/**
 * ADR 1215 D4 — the required-stop release this conversion finishes on, which
 * {@link LegacySecretsNotRetiredError} names as the release to go back to.
 * `null` while the manifest has no required stop at or after the release that
 * starts the job (0.24.0): the refusal then says "the previous release".
 * The binary cannot read `releases.json`, so this is a literal, and
 * `test/adr1215-release-manifest.test.ts` pins it to `finishOnFor(...)` for the
 * next release: cutting a required stop reddens that test until this names it.
 */
export const SECRET_ENVELOPE_FINISH_ON: string | null = null;

/**
 * `hold` keeps the job from registering, and keeps the ADR 1183 rotation job
 * from converting v1 rows (ADR 1190 §D6): an operator who may still roll back
 * below the ADR 1183 release holds the conversion, because that code cannot
 * read a v2 record. Any other value, or unset, runs it. Per process: set it on
 * every running revision.
 */
export { SECRET_ENVELOPE_MIGRATION_ENV };

/** At most this many blocked rows ride in the cursor; the rest are only counted. */
export const MAX_TRACKED_BLOCKED_LEGACY_ROWS = 200;

/**
 * ADR 1190 review (fix 3) — before a row is swapped, its ORIGINAL record (the
 * ciphertext as stored, never a plaintext) is kept in a host-global kv row
 * `secret-envelope-quarantine:<store>:<key>`. It is deleted once the read-back
 * verifies, the original is restored, or the swap is lost (nothing was
 * written). A row that survives is a secret whose restore failed: it holds the
 * only copy of the original, so it is counted as left to do and blocks done.
 *
 * Grade ENV-2/ENV-3: the row holds the sealed record only (no names, no raw
 * store row), each row carries the attempt id that wrote it, and only that
 * attempt deletes it (compare-and-delete). See `secretEnvelopeQuarantine.ts`.
 */
export { SECRET_ENVELOPE_QUARANTINE_PREFIX };

/**
 * Rows younger than this may belong to a conversion still in flight on a peer
 * (the backfill lease is 120 s), so the end-of-walk sweep leaves them alone and
 * walks again instead (grade ENV-3).
 */
export const QUARANTINE_IN_FLIGHT_MS = 120_000;

/** Quarantined originals left (ADR 1190 review, fix 3). Counted by Data Health, `remaining()` and the removal gate. */
export async function countQuarantinedSecrets(storage: Storage): Promise<number> {
  return storage.kvCount ? storage.kvCount(SECRET_ENVELOPE_QUARANTINE_PREFIX) : (await storage.kvList(SECRET_ENVELOPE_QUARANTINE_PREFIX)).length;
}

export { isLegacyFlatRecord, type RowName };

/** Legacy flat rows left, across every local-ciphertext store. Malformed rows are not legacy. */
export async function countLegacyFlatSecrets(storage: Storage): Promise<number> {
  let n = 0;
  for (const store of localCiphertextStores()) {
    for (const key of await store.listKeys(storage)) {
      const row = await store.inspect(storage, key);
      if (row.state === 'record' && isLegacyFlatRecord(row.record)) n++;
    }
  }
  return n;
}

/**
 * ADR 1190 review (fix 6) — v1 rows that share the same `iv` and `ct` are one
 * ciphertext copied onto more than one row. v1 carries no row binding, so the
 * job cannot tell which row it belongs to, and sealing each copy to the row it
 * sits in would launder the copy into a genuine secret of the wrong row. Every
 * row of such a group is returned (names only), sorted. The detection is shared
 * with the ADR 1183 rotation job (`legacyCopyDetect.ts`).
 */
export async function findLegacyDuplicateCopies(storage: Storage): Promise<RowName[]> {
  return findLegacyDuplicateCopiesIn(storage, localCiphertextStores());
}

/** True as soon as one legacy row is found; stops there. For `reopen` (grade ENV-4). */
export async function hasLegacyFlatSecrets(storage: Storage): Promise<boolean> {
  for (const store of localCiphertextStores()) {
    for (const key of await store.listKeys(storage)) {
      const row = await store.inspect(storage, key);
      if (row.state === 'record' && isLegacyFlatRecord(row.record)) return true;
    }
  }
  return false;
}

/** Done must not be written, and v1 may not be removed, while any of these is non-zero. */
export interface SecretEnvelopeCounts { legacy: number; quarantined: number; duplicateCopies: number }

/** Live counts: two walks of every local-ciphertext store. The removal gate and `remaining()` use these. */
export async function countSecretEnvelopeWork(storage: Storage): Promise<SecretEnvelopeCounts> {
  return {
    legacy: await countLegacyFlatSecrets(storage),
    quarantined: await countQuarantinedSecrets(storage),
    duplicateCopies: (await findLegacyDuplicateCopies(storage)).length,
  };
}

/**
 * Grade ENV-4 — Data Health calls `details()` on every load, and the live counts
 * walk every secret twice. The display reads counts at most this old. The cache
 * is per storage handle and is dropped whenever the job runs a batch or writes
 * or clears a quarantine row, so a conversion shows at once. `remaining()`, the
 * done decision and the removal gate never read it.
 */
export const SECRET_ENVELOPE_COUNTS_TTL_MS = 60_000;
const countsCache = new WeakMap<Storage, { at: number; counts: SecretEnvelopeCounts }>();

export async function cachedSecretEnvelopeCounts(storage: Storage, now: number = Date.now()): Promise<SecretEnvelopeCounts> {
  const hit = countsCache.get(storage);
  if (hit && now - hit.at < SECRET_ENVELOPE_COUNTS_TTL_MS) return hit.counts;
  const counts = await countSecretEnvelopeWork(storage);
  countsCache.set(storage, { at: now, counts });
  return counts;
}

const dropCountsCache = (storage: Storage): void => { countsCache.delete(storage); };

/**
 * Grade ENV-4 — the duplicate-copy set used to be recomputed by every batch (a
 * full walk per batch, O(N²/batch) for a whole run). It is now computed once
 * per walk (the cursor carries a walk id) and refreshed when older than the
 * counts TTL, so a copy written during a long walk is still seen. The
 * end-of-walk check stays live.
 */
const walkCopies = new WeakMap<Storage, { walk: string; at: number; ids: ReadonlySet<string> }>();

async function duplicatesForWalk(storage: Storage, walk: string, now: number = Date.now()): Promise<ReadonlySet<string>> {
  const hit = walkCopies.get(storage);
  if (hit && hit.walk === walk && now - hit.at < SECRET_ENVELOPE_COUNTS_TTL_MS) return hit.ids;
  const ids = new Set((await findLegacyDuplicateCopies(storage)).map(rowId));
  walkCopies.set(storage, { walk, at: now, ids });
  return ids;
}

/** The post-write check failed. Names only. */
export class SecretEnvelopeVerifyError extends Error {
  constructor(public readonly store: string, public readonly key: string, public readonly restored: boolean) {
    super(
      `secret_envelope_verify_failed: ${store}:${key} did not read back as the same secret after re-wrapping; ` +
        (restored
          ? 'the original record is in place.'
          : `the original could not be put back; it is kept in ${quarantineKey(store, key)} and the job will not finish until that row is resolved.`),
    );
    this.name = 'SecretEnvelopeVerifyError';
  }
}

/** One or more legacy rows cannot be opened with any configured key. Names only. */
export class SecretEnvelopeBlockedError extends Error {
  constructor(public readonly blocked: readonly BlockedRow[], public readonly untracked = 0) {
    const total = blocked.length + untracked;
    const shown = blocked.slice(0, 5).map((b) => `${b.store}:${b.key} (${b.code})`);
    super(
      `secret_envelope_blocked: ${total} legacy secret(s) cannot be opened with any configured local key: ` +
        `${shown.join('; ')}${total > shown.length ? `; … ${total - shown.length} more` : ''}. ` +
        'Restore the key that wrote them in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS, or re-enter or delete these secrets.',
    );
    this.name = 'SecretEnvelopeBlockedError';
  }
}

/** ADR 1190 review (fix 6) — legacy rows that are copies of one ciphertext. Names only, never values. */
export class SecretEnvelopeDuplicateCopyError extends Error {
  constructor(public readonly rows: readonly RowName[]) {
    const shown = rows.slice(0, 10).map((r) => `${r.store}:${r.key}`);
    super(
      `secret_envelope_duplicate_copy: ${rows.length} legacy secret row(s) hold the same ciphertext as another row, ` +
        `so the secret was copied from one row to another and the job cannot tell which row owns it: ` +
        `${shown.join('; ')}${rows.length > shown.length ? `; … ${rows.length - shown.length} more` : ''}. ` +
        'None of them was converted. Re-enter the secret on each row that should have it and delete the rest; the job then continues.',
    );
    this.name = 'SecretEnvelopeDuplicateCopyError';
  }
}

/** ADR 1190 review (fix 3) — originals whose restore failed are still quarantined. Names only. */
export class SecretEnvelopeQuarantinedError extends Error {
  constructor(public readonly rows: readonly RowName[]) {
    const shown = rows.slice(0, 10).map((r) => `${r.store}:${r.key}`);
    super(
      `secret_envelope_quarantined: ${rows.length} secret(s) did not verify after re-wrapping and the original could not be put back: ` +
        `${shown.join('; ')}${rows.length > shown.length ? `; … ${rows.length - shown.length} more` : ''}. ` +
        `Each original ciphertext is kept in ${SECRET_ENVELOPE_QUARANTINE_PREFIX}<store>:<key>. Re-enter or delete each secret ` +
        '(the job then clears the row), or copy the kept record back onto its row.',
    );
    this.name = 'SecretEnvelopeQuarantinedError';
  }
}

/** Constant-time equality of two in-memory plaintexts. Nothing is logged. */
function samePlaintext(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf-8');
  const y = Buffer.from(b, 'utf-8');
  return x.length === y.length && timingSafeEqual(x, y);
}

const sameRecord = (a: EncryptedRecord, b: EncryptedRecord): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Open a record, or `null` when no configured key does. The plaintext stays in the caller. */
function tryOpen(record: EncryptedRecord, ring: LocalKeyring, binding: LocalKeyBinding): string | null {
  try {
    return decrypt(record, ring, binding);
  } catch {
    return null;
  }
}

/**
 * `converted`: re-wrapped and verified. `already`: not legacy. `gone`: no row.
 * `unreadable`: the row is not a sealed record (not legacy; the ADR 1183 census
 * reports it). `superseded`: another writer replaced the row after our swap; we
 * wrote nothing more. `duplicate`: a cross-row copy, left alone (fix 6).
 */
/** `quarantine-held` (ENV-N1): a quarantine row for this secret already exists
 *  (a peer's attempt in flight, or an original kept after a failed restore), so
 *  this attempt backs off; the row stays legacy and the walk does not finish. */
export type RowOutcome = 'converted' | 'already' | 'gone' | 'unreadable' | 'superseded' | 'duplicate' | 'quarantine-held' | BlockedRow;

/**
 * Re-wrap one legacy row in place, with read-back verification. Exported for tests.
 * `duplicates` holds the rows {@link findLegacyDuplicateCopies} named; they are never sealed.
 */
export async function convertLegacyRow(
  storage: Storage,
  store: LocalCiphertextStore,
  key: string,
  ring: LocalKeyring,
  duplicates: ReadonlySet<string> = new Set(),
): Promise<RowOutcome> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const read: InspectedRow = await store.inspect(storage, key);
    if (read.state === 'absent') return 'gone';
    if (read.state === 'malformed') return 'unreadable';
    if (!isLegacyFlatRecord(read.record)) return 'already';
    if (duplicates.has(rowId({ store: store.name, key }))) return 'duplicate';
    // The row's OWN binding: same store, same storage key, so same tenant.
    const binding = store.binding(key);
    let plaintext: string;
    try {
      plaintext = decrypt(read.record, ring, binding);
    } catch (err) {
      if (err instanceof LocalKeyDecryptError) return { store: store.name, key, code: err.code };
      throw err;
    }
    const next = encrypt(plaintext, ring, binding);
    // In-memory check before anything is written.
    if (!samePlaintext(decrypt(next, ring, binding), plaintext)) throw new SecretEnvelopeVerifyError(store.name, key, true);

    // Keep the original ciphertext before the swap, so a failed restore loses nothing.
    // Only the sealed record is kept, under this attempt's id (grade ENV-2/ENV-3).
    dropCountsCache(storage);
    const claim: QuarantineClaim | null = await putSecretEnvelopeQuarantine(storage, store.name, key, read.record);
    if (claim === null) return 'quarantine-held';
    const release = async (): Promise<void> => {
      // Only this attempt's own row: a peer that re-quarantined the row keeps it.
      await releaseSecretEnvelopeQuarantine(storage, claim);
      dropCountsCache(storage);
    };
    // The original is kept on purpose: mark it settled so the sweep counts it now.
    // ENV-N1 — a CAS that misses means the row is no longer ours: never say "kept".
    const keep = async (): Promise<void> => {
      if (!(await settleSecretEnvelopeQuarantine(storage, claim))) throw new SecretEnvelopeQuarantineLostError(store.name, key);
    };
    if (!(await store.swap(storage, key, read.token, next))) {
      // Lost a race: nothing of ours was written. Re-read and decide again.
      await release();
      continue;
    }

    // Read-back check: what storage now returns must be our bytes, opening to the same secret.
    const after: InspectedRow = await store.inspect(storage, key);
    if (after.state === 'absent') {
      // Our swap never deletes, so this is a delete made after it: the secret was removed on purpose.
      await release();
      return 'gone';
    }
    if (after.state === 'record') {
      const opened = tryOpen(after.record, ring, binding);
      if (!sameRecord(after.record, next)) {
        // Another writer replaced the row after our swap. Its bytes win: never
        // write over them. If they open, the original is obsolete; if they do not,
        // the original stays quarantined so the job cannot report done.
        if (opened !== null) {
          await release();
        } else {
          await keep();
          log.warn('secret_envelope_superseded_unreadable', { store: store.name, key, note: `the original is kept in ${quarantineKey(store.name, key)}` });
        }
        return 'superseded';
      }
      if (opened !== null && samePlaintext(opened, plaintext)) {
        await release();
        return 'converted';
      }
    }
    // Our own bytes that do not open to the secret, or a row that is no longer a
    // sealed record: damage. Put the original back, compare-and-swap against
    // exactly what we just read, so a newer write in between is never overwritten.
    const restored = await store.restore(storage, key, after.token, read.token);
    if (restored) {
      await release();
    } else {
      await keep();
      log.error('secret_envelope_restore_failed', { store: store.name, key, note: `the original is kept in ${quarantineKey(store.name, key)}` });
    }
    throw new SecretEnvelopeVerifyError(store.name, key, restored);
  }
  throw new Error(`secret-envelope conversion of ${store.name}:${key} lost its compare-and-swap 5 times in a row`);
}

/**
 * Clear quarantine rows whose live row is fine again: deleted (the secret was
 * removed on purpose) or a record that opens under its own binding (the original
 * restored, the conversion landed, or the secret was re-entered). Returns the
 * rows still quarantined (names only) and how many were left alone because they
 * are younger than {@link QUARANTINE_IN_FLIGHT_MS}.
 *
 * Grade ENV-3: a row is deleted only by compare-and-delete on the exact bytes
 * read here, so a row a peer rewrote in between survives; and a young row may
 * be a peer's conversion in flight, so it is never touched.
 */
async function resolveQuarantine(
  storage: Storage,
  stores: readonly LocalCiphertextStore[],
  ring: LocalKeyring,
  now: number = Date.now(),
): Promise<{ stuck: RowName[]; inFlight: number }> {
  const stuck: RowName[] = [];
  let inFlight = 0;
  const names = stores.map((s) => s.name);
  for (const { key: kvKey, value } of await storage.kvList(SECRET_ENVELOPE_QUARANTINE_PREFIX)) {
    const q = parseSecretEnvelopeQuarantine(value);
    const at = q ? Date.parse(q.at) : NaN;
    if (q !== null && q.settled !== true && Number.isFinite(at) && now - at < QUARANTINE_IN_FLIGHT_MS) { inFlight++; continue; }
    const where = splitSecretEnvelopeQuarantineKey(kvKey, names);
    if (q === null || where === null) { stuck.push({ store: 'quarantine (unresolvable)', key: kvKey }); continue; }
    const store = stores.find((s) => s.name === where.store);
    if (!store) { stuck.push(where); continue; }
    const live = await store.inspect(storage, where.key);
    const fine = live.state === 'absent' || (live.state === 'record' && tryOpen(live.record, ring, store.binding(where.key)) !== null);
    if (fine) {
      await storage.kvCompareAndDelete(kvKey, value);
      dropCountsCache(storage);
    } else {
      stuck.push(where);
    }
  }
  return { stuck, inFlight };
}

/** `walk` names one walk from the top, for the per-walk duplicate set (grade ENV-4). */
interface Cursor { store: string; after: string | null; blocked: BlockedRow[]; untracked: number; walk: string }

const freshCursor = (stores: readonly LocalCiphertextStore[]): Cursor | null =>
  stores.length > 0 ? { store: stores[0].name, after: null, blocked: [], untracked: 0, walk: randomUUID() } : null;

function isBlockedRow(x: unknown): x is BlockedRow {
  if (!x || typeof x !== 'object') return false;
  const b = x as Record<string, unknown>;
  return typeof b.store === 'string' && typeof b.key === 'string' && typeof b.code === 'string';
}

function decodeCursor(raw: string | null, stores: readonly LocalCiphertextStore[]): Cursor | null {
  if (raw === null) return freshCursor(stores);
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    if (typeof c.store === 'string' && (c.after === null || typeof c.after === 'string')) {
      return {
        store: c.store,
        after: c.after,
        blocked: Array.isArray(c.blocked) ? c.blocked.filter(isBlockedRow) : [],
        untracked: typeof c.untracked === 'number' && c.untracked > 0 ? c.untracked : 0,
        // A cursor from before the walk id gets a new one: its first batch recomputes the set.
        walk: typeof c.walk === 'string' && c.walk.length > 0 ? c.walk : randomUUID(),
      };
    }
  } catch {
    /* fall through */
  }
  // An unreadable cursor restarts the walk; converted rows are skipped.
  return freshCursor(stores);
}

/** Build the job. `ringOf` is a test seam. */
export function createSecretEnvelopeJob(ringOf: () => LocalKeyring = getLocalKeyring): BackfillJob {
  return {
    id: SECRET_ENVELOPE_JOB_ID,
    // Leftover v1 rows become unreadable once the v1 path is removed, so done is
    // never written while one is counted (ADR 1164 BF-3).
    strictRemaining: true,
    description:
      'Re-encrypt legacy secrets (no key id, not bound to their row) into the current envelope format. ' +
      'Remaining = legacy secrets left plus originals kept in quarantine after a failed restore (ADR 1190).',
    async runBatch(storage, rawCursor, ctx) {
      // Grade ENV-4: whatever this batch does, Data Health's cached counts are stale after it.
      dropCountsCache(storage);
      try {
        return await runSecretEnvelopeBatch(storage, rawCursor, ctx);
      } finally {
        dropCountsCache(storage);
      }
    },
    async remaining(storage) {
      const c = await countSecretEnvelopeWork(storage);
      return c.legacy + c.quarantined;
    },
    // Grade ENV-4: the display reads counts at most 60 s old (see `cachedSecretEnvelopeCounts`).
    async details(storage) {
      try {
        const c = await cachedSecretEnvelopeCounts(storage);
        return { legacySecrets: c.legacy, quarantined: c.quarantined, duplicateCopies: c.duplicateCopies };
      } catch (err) {
        // The report swallows a failing `details()`; say why here. Names only.
        log.warn('secret_envelope_details_failed', { error: err instanceof Error ? err.name : 'unknown' });
        throw err;
      }
    },
    // Fix 5: a v1 row written after done (a pre-ADR 1183 revision still running),
    // or a quarantined original, reopens the job instead of leaving it stranded.
    // Grade ENV-4: asked on every runner pass, so it stops at the first legacy row
    // and never runs the duplicate scan.
    async reopen(storage) {
      const quarantined = await countQuarantinedSecrets(storage);
      const legacy = quarantined > 0 ? false : await hasLegacyFlatSecrets(storage);
      if (quarantined === 0 && !legacy) return false;
      log.warn('secret_envelope_reopened', { quarantined, legacySecretsFound: legacy, note: 'work appeared after the job finished; converting it' });
      return true;
    },
  };

  async function runSecretEnvelopeBatch(storage: Storage, rawCursor: string | null, { batchSize }: { batchSize: number }): Promise<{ cursor: string | null; processed: number }> {
      const ring = ringOf();
      const stores = localCiphertextStores();
      const cursor = decodeCursor(rawCursor, stores);
      if (cursor === null) return { cursor: null, processed: 0 };
      // Fix 6: cross-row copies are found before any row of this batch is sealed,
      // once per walk (grade ENV-4).
      const duplicates = await duplicatesForWalk(storage, cursor.walk);
      const carried = cursor.blocked;
      const found: BlockedRow[] = [];
      let untracked = cursor.untracked;
      let pos: { store: string; after: string | null } | null = { store: cursor.store, after: cursor.after };
      let processed = 0;
      let converted = 0;
      const block = (row: BlockedRow): void => {
        log.warn('secret_envelope_row_blocked', { store: row.store, key: row.key, code: row.code });
        if (carried.length + found.length < MAX_TRACKED_BLOCKED_LEGACY_ROWS) found.push(row);
        else untracked++;
      };

      while (pos !== null && processed < batchSize) {
        const at: { store: string; after: string | null } = pos;
        const idx = stores.findIndex((s) => s.name === at.store);
        if (idx < 0) { pos = stores.length > 0 ? { store: stores[0].name, after: null } : null; continue; }
        const store = stores[idx];
        const keys = (await store.listKeys(storage))
          .filter((k) => at.after === null || k > at.after)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          .slice(0, batchSize - processed);
        for (const key of keys) {
          const outcome = await convertLegacyRow(storage, store, key, ring, duplicates);
          processed++;
          if (outcome === 'converted') converted++;
          else if (typeof outcome === 'object') block(outcome);
        }
        if (keys.length > 0 && processed >= batchSize) {
          pos = { store: store.name, after: keys[keys.length - 1] };
          break;
        }
        pos = idx + 1 < stores.length ? { store: stores[idx + 1].name, after: null } : null;
      }
      if (converted > 0) log.info('secret_envelope_batch', { processed, converted, keyId: ring.currentId });

      if (pos !== null) {
        return { cursor: JSON.stringify({ ...pos, blocked: [...carried, ...found], untracked, walk: cursor.walk } satisfies Cursor), processed };
      }

      // End of the walk. Re-check rows earlier batches could not open: a key may
      // have been restored, or the secret re-entered or deleted, since.
      const stillBlocked: BlockedRow[] = [...found];
      for (const row of carried) {
        const store = stores.find((s) => s.name === row.store);
        if (!store) continue;
        const outcome = await convertLegacyRow(storage, store, row.key, ring, duplicates);
        processed++;
        if (typeof outcome === 'object') stillBlocked.push(outcome);
      }
      const stillCopies = await findLegacyDuplicateCopies(storage);
      const { stuck: stillQuarantined, inFlight } = await resolveQuarantine(storage, stores, ring);
      if (stillCopies.length > 0) log.warn('secret_envelope_duplicate_copies', { count: stillCopies.length, rows: stillCopies.slice(0, 20) });
      if (stillBlocked.length > 0) throw new SecretEnvelopeBlockedError(stillBlocked, untracked);
      if (stillCopies.length > 0) throw new SecretEnvelopeDuplicateCopyError(stillCopies);
      if (stillQuarantined.length > 0) throw new SecretEnvelopeQuarantinedError(stillQuarantined);
      if (inFlight > 0) {
        // Grade ENV-3: a quarantine row younger than the lease may be a peer's
        // conversion in flight. It is neither deleted nor read as done: walk again.
        log.info('secret_envelope_quarantine_in_flight', { count: inFlight, note: 'walking again; not done' });
        const restart = freshCursor(stores);
        return { cursor: restart === null ? null : JSON.stringify(restart), processed: Math.max(processed, 1) };
      }
      if (untracked > 0) {
        // Only counted (untracked) rows were blocked and all tracked ones cleared:
        // walk again so each is re-checked rather than assumed fixed.
        const restart = freshCursor(stores);
        return { cursor: restart === null ? null : JSON.stringify(restart), processed: Math.max(processed, 1) };
      }
      // A v1 row can appear BEHIND the cursor during the pass (a pre-ADR 1183
      // instance still writing). Done only on a clean live count.
      const left = await countLegacyFlatSecrets(storage);
      if (left > 0) {
        log.warn('secret_envelope_rows_left_after_pass', { remaining: left, note: 'walking again from the top; not done' });
        const restart = freshCursor(stores);
        if (restart === null) throw new BackfillIncompleteError([`${SECRET_ENVELOPE_JOB_ID} (${left} legacy secret(s) left)`]);
        return { cursor: JSON.stringify(restart), processed: Math.max(processed, 1) };
      }
      return { cursor: null, processed };
  }
}

/**
 * Register the job. Call once at boot, after `configureSecretResolver` and after
 * every local-ciphertext store is registered, before `startBackfills`.
 * Idempotent. Returns whether it registered (false while held).
 */
export function registerSecretEnvelopeBackfill(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isSecretEnvelopeMigrationHeld(env)) {
    log.info('secret_envelope_migration_held', {
      env: SECRET_ENVELOPE_MIGRATION_ENV,
      note: 'legacy secrets stay in the old format; the v1 read path stays. The hold applies to this process only: set it on every running revision.',
    });
    return false;
  }
  if (!listRegisteredBackfills().some((j) => j.id === SECRET_ENVELOPE_JOB_ID)) registerBackfill(createSecretEnvelopeJob());
  return true;
}

/** The phase-2 gate refused. The message is the operator's exact next step. */
export class LegacySecretsNotRetiredError extends BackfillIncompleteError {
  /** @param finishOn ADR 1215 D4 — the required-stop release to go back to;
   *  omitted, step (1) says "the previous release". */
  constructor(public readonly counts: SecretEnvelopeCounts & { done: boolean }, finishOn?: string) {
    super(
      [`${SECRET_ENVELOPE_JOB_ID} (done: ${counts.done}, legacy: ${counts.legacy}, quarantined: ${counts.quarantined}, duplicate copies: ${counts.duplicateCopies})`],
      finishOn,
    );
    this.name = 'LegacySecretsNotRetiredError';
    this.message =
      `secret_envelope_not_retired: this release has no reader for legacy (v1) secrets, and the store is not ready for it ` +
      `(${SECRET_ENVELOPE_JOB_ID} done: ${counts.done}; legacy secrets: ${counts.legacy}; quarantined originals: ${counts.quarantined}; ` +
      `duplicate copies: ${counts.duplicateCopies}). Nothing was changed. To upgrade: ` +
      (finishOn
        ? `(1) go back to release ${finishOn}, the required stop this conversion finishes on; `
        : '(1) go back to the previous release; ') +
      '(2) stop every revision older than ADR 1183, because they still write legacy secrets; ' +
      `(3) remove ${SECRET_ENVELOPE_MIGRATION_ENV}=hold from every revision; ` +
      `(4) wait until Data Health shows "${SECRET_ENVELOPE_JOB_ID}" done with 0 remaining, 0 quarantined and 0 duplicate copies; ` +
      'if it reports blocked, duplicate or quarantined secrets, re-enter or delete the secrets it names; ' +
      '(5) upgrade to this release again.';
  }
}

/**
 * THE REMOVAL GATE for the v1 read path (WL-5). The release that deletes the v1
 * branch of `decrypt` calls this first. It requires the durable done marker AND
 * a live count of zero legacy rows AND zero quarantined originals AND zero
 * duplicate copies, because a pre-ADR 1183 instance can still write a v1 row
 * after the job finished (ADR 1190 §Phases). Throws
 * {@link LegacySecretsNotRetiredError} (a {@link BackfillIncompleteError}) otherwise.
 */
export async function assertLegacySecretsRetired(storage: Storage): Promise<void> {
  // ADR 1216 D2 / P3 — the shared gate: the live count is the authority, and an
  // install where the conversion was never registered passes on a zero count.
  const counts = await countSecretEnvelopeWork(storage);
  try {
    await assertShapeRetired(storage, {
      ids: [SECRET_ENVELOPE_JOB_ID],
      countOldShape: async () => counts.legacy + counts.quarantined + counts.duplicateCopies,
      // No finishOn here: the refusal below names it (one literal, MAN-W4-3).
    });
  } catch (err) {
    if (!(err instanceof BackfillIncompleteError)) throw err;
    const done = await isBackfillDone(storage, SECRET_ENVELOPE_JOB_ID);
    throw new LegacySecretsNotRetiredError({ ...counts, done }, SECRET_ENVELOPE_FINISH_ON ?? undefined);
  }
}
