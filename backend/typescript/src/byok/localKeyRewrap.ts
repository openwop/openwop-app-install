/**
 * ADR 1183 — re-wrap every LOCAL-key ciphertext under the current key id, so an
 * operator can retire a previous key without losing a secret.
 *
 * Runs on the ADR 1164 backfill runner (batched, leased, resumable, pausable).
 * The job id embeds the CURRENT key id (`byok-local-key-rewrap-to-<id>`), because
 * a backfill's done-marker is permanent: one id per target key means the next
 * rotation gets a fresh job instead of finding the last one already "done". It
 * is registered only while a previous key is configured (a rotation); legacy v1
 * rows are converted by the first rotation's job, unless the ADR 1190 hold
 * (`OPENWOP_BYOK_SECRET_ENVELOPE_MIGRATION=hold`) is set: then v1 rows stay v1,
 * and one that only an older key opens blocks the rotation instead.
 *
 * WHAT IT WALKS. Every store that holds local-key ciphertexts, in a fixed order:
 *   - `byok_secrets` — the flat-path secrets, host-global refs, and the
 *     managed-provider env keys (all in the `__global__` partition);
 *   - `connections:oauth-client` — host OAuth client secrets (`sealHostSecret`),
 *     registered by its owner via {@link registerLocalCiphertextStore}.
 * KMS-enveloped records are not local-key ciphertexts and are never touched.
 *
 * SAFETY.
 *   - Plaintext is preserved by construction: a row is decrypted and
 *     re-encrypted in one step; nothing else about it changes.
 *   - Every write is a compare-and-swap against the exact bytes read. A
 *     concurrent `setSecret` (which already writes under the current key) wins;
 *     the job re-reads and finds nothing to do. A row deleted meanwhile stays
 *     deleted (the swap never inserts).
 *   - Each row is re-encrypted with its OWN storage binding (the row identity in
 *     the v2 AAD, ADR 1183 review), the same binding its writer used.
 *   - A row that cannot be opened with any configured key BLOCKS the job, but
 *     does not stop the walk (ADR 1183 review): the row is recorded in the cursor
 *     (store, key, code, key id — never material), skipped, and the walk goes on,
 *     so every later row is still converted and every unreadable row is found in
 *     the SAME pass. At the end of the walk the recorded rows are re-checked; if
 *     any is still unreadable the batch throws one typed error naming ALL of
 *     them, the job never reports done, and the done-marker can never claim
 *     "nothing left under the old key" while a secret still needs it. The runner
 *     keeps the previous cursor, so every retry (and every later slice) re-checks
 *     the recorded rows. Restoring the key, re-entering the secret or deleting
 *     the row unblocks it.
 *   - A cross-row legacy copy is never sealed (ADR 1190 review): v1 rows that
 *     share `iv` and `ct` are one ciphertext copied onto several rows, and v1
 *     carries no binding to say which row owns it. Re-wrapping would seal each
 *     copy to the row it sits in, turning the wrong row's copy into a genuine
 *     secret of that row. Before each batch (when the ADR 1190 hold is not set)
 *     the job finds every such group with the detection it shares with the
 *     envelope migration (`legacyCopyDetect.ts`), and every row of a group is
 *     blocked with `duplicate_legacy_copy`, by store and key only.
 *   - Logs and errors name stores, refs and key ids, never key material or
 *     plaintext.
 */
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { registerBackfill, listRegisteredBackfills, type BackfillJob } from '../host/backfill/backfillRunner.js';
import {
  byokSecretsBinding,
  BYOK_SECRETS_STORE,
  decrypt,
  encrypt,
  needsRewrap,
  recordKeyId,
  LocalKeyDecryptError,
  type EncryptedRecord,
  type LocalKeyBinding,
  type LocalKeyring,
} from './encryption.js';
import { getLocalKeyring, invalidateFlatSecretCache } from './secretResolver.js';
import { DUPLICATE_LEGACY_COPY, findLegacyDuplicateCopiesIn, legacyRowId } from './legacyCopyDetect.js';

const log = createLogger('byok.localKeyRewrap');

export const LOCAL_KEY_REWRAP_JOB_PREFIX = 'byok-local-key-rewrap-to-';
export const localKeyRewrapJobId = (currentKeyId: string): string => `${LOCAL_KEY_REWRAP_JOB_PREFIX}${currentKeyId}`;

/**
 * ADR 1190 review — what a row holds, in three cases a caller must not confuse:
 * nothing (`absent`), something that is not a sealed record (`malformed`: not
 * JSON, not an object, or missing the sealed fields), or a sealed record. A
 * malformed row still carries its `token`, so a caller can compare-and-swap
 * against it (put an original back over damage).
 */
export type InspectedRow<Token = unknown> =
  | { state: 'absent' }
  | { state: 'malformed'; token: Token }
  | { state: 'record'; record: EncryptedRecord; token: Token };

/**
 * A store that holds local-key ciphertexts. `read` returns the record and an
 * opaque `token` (the exact stored bytes) that `swap` compares against.
 */
export interface LocalCiphertextStore<Token = unknown> {
  /** Stable name; also the store's position in the walk (sorted by name). */
  readonly name: string;
  /** The row identity a ciphertext under `key` is bound to — the SAME binding the
   *  store's writer and reader use, so a re-wrapped row still opens. */
  binding(key: string): LocalKeyBinding;
  listKeys(storage: Storage): Promise<string[]>;
  read(storage: Storage, key: string): Promise<{ record: EncryptedRecord; token: Token } | null>;
  /** The row in one of three states (ADR 1190 review). Never throws for a damaged row. */
  inspect(storage: Storage, key: string): Promise<InspectedRow<Token>>;
  /** Write `next` only if the stored value is still `token`. Never inserts. */
  swap(storage: Storage, key: string, token: Token, next: EncryptedRecord): Promise<boolean>;
  /** Put the exact row `original` back, only if the stored value is still `current`. Never inserts. */
  restore(storage: Storage, key: string, current: Token, original: Token): Promise<boolean>;
}

/** True when `x` has the shape of a sealed local record (v1 or v2). Reads fields only; never decrypts. */
export function isSealedLocalRecord(x: unknown): x is EncryptedRecord {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  const strings = typeof r.iv === 'string' && typeof r.ct === 'string' && typeof r.tag === 'string';
  if (r.v === 1) return strings;
  return r.v === 2 && strings && typeof r.kid === 'string' && typeof r.kcv === 'string';
}

/** The flat `byok_secrets` partition (`__global__`): every `setSecret` on the local path. */
export const byokSecretsStore: LocalCiphertextStore<string> = {
  name: BYOK_SECRETS_STORE,
  binding: byokSecretsBinding,
  async listKeys(storage) {
    return [...(await storage.listSecretRefs())];
  },
  async read(storage, key) {
    const raw = await storage.getEncryptedSecret(key);
    if (raw === null) return null;
    return { record: parseRecord(raw), token: raw };
  },
  async inspect(storage, key) {
    const raw = await storage.getEncryptedSecret(key);
    if (raw === null) return { state: 'absent' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { state: 'malformed', token: raw };
    }
    return isSealedLocalRecord(parsed) ? { state: 'record', record: parsed, token: raw } : { state: 'malformed', token: raw };
  },
  async swap(storage, key, token, next) {
    const swapped = await storage.compareAndSwapEncryptedSecret(key, token, JSON.stringify(next), new Date().toISOString());
    if (swapped) invalidateFlatSecretCache(key);
    return swapped;
  },
  async restore(storage, key, current, original) {
    const swapped = await storage.compareAndSwapEncryptedSecret(key, current, original, new Date().toISOString());
    if (swapped) invalidateFlatSecretCache(key);
    return swapped;
  },
};

/**
 * ADR 1190 §D6 — the hold switch. `hold` keeps every legacy v1 row in the v1
 * format so a rollback below ADR 1183 can still read it. Read from THIS
 * process's environment on every call: it holds only the revision it is set on,
 * so an operator sets it on every running revision.
 */
export const SECRET_ENVELOPE_MIGRATION_ENV = 'OPENWOP_BYOK_SECRET_ENVELOPE_MIGRATION';

export function isSecretEnvelopeMigrationHeld(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[SECRET_ENVELOPE_MIGRATION_ENV] ?? '').trim().toLowerCase() === 'hold';
}

/** Blocked-row code for a held v1 row that only an OLDER key opens (ADR 1190 review, fix 4). */
export const HELD_LEGACY_UNDER_OLDER_KEY = 'held_legacy_under_older_key';

/** Blocked-row code for a v1 row whose ciphertext another row shares (ADR 1190 review). */
export { DUPLICATE_LEGACY_COPY };

/** The keyring cut down to its current key alone. */
function currentKeyOnly(ring: LocalKeyring): LocalKeyring {
  const key = ring.keys.get(ring.currentId);
  return { currentId: ring.currentId, keys: new Map(key ? [[ring.currentId, key]] : []) };
}

/**
 * Under the hold, a v1 row is left as v1. It is still safe to retire the older
 * keys if the CURRENT key alone opens it; otherwise retiring them would lose it.
 * The plaintext is discarded at once.
 */
function heldLegacyOpensUnderCurrentKey(record: EncryptedRecord, ring: LocalKeyring, binding: LocalKeyBinding): boolean {
  try {
    decrypt(record, currentKeyOnly(ring), binding);
    return true;
  } catch (err) {
    if (err instanceof LocalKeyDecryptError) return false;
    throw err;
  }
}

/** True when some key in `ring` opens the v1 `record`. The plaintext is discarded at once. */
function legacyOpensUnder(record: EncryptedRecord, ring: LocalKeyring, binding: LocalKeyBinding): boolean {
  try {
    decrypt(record, ring, binding);
    return true;
  } catch (err) {
    if (err instanceof LocalKeyDecryptError) return false;
    throw err;
  }
}

/** True when a v1 record is under the hold (ADR 1190 review, fix 4). */
const heldLegacy = (record: EncryptedRecord): boolean => record.v === 1 && isSecretEnvelopeMigrationHeld();

const extraStores = new Map<string, LocalCiphertextStore>();

/** Register another store of local-key ciphertexts (e.g. host OAuth clients). Idempotent by name. */
export function registerLocalCiphertextStore<T>(store: LocalCiphertextStore<T>): void {
  if (store.name === byokSecretsStore.name) throw new Error(`"${store.name}" is the built-in store`);
  // The generic is erased at the registry; each store only ever sees its own tokens.
  extraStores.set(store.name, store as LocalCiphertextStore);
}

/** Every store the job walks, in walk order. */
export function localCiphertextStores(): LocalCiphertextStore[] {
  return [byokSecretsStore as LocalCiphertextStore, ...extraStores.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Test seam. */
export function __resetLocalCiphertextStoresForTests(): void {
  extraStores.clear();
}

function parseRecord(raw: string): EncryptedRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LocalKeyDecryptError('malformed_record', 'stored local ciphertext is not JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new LocalKeyDecryptError('malformed_record', 'stored local ciphertext is not an object');
  }
  return parsed as EncryptedRecord;
}

/** One row that could not be re-wrapped. Names only — never values. */
export interface BlockedRow { store: string; key: string; code: string; keyId?: string }

/** At most this many blocked rows ride in the cursor; the rest are only counted. */
export const MAX_TRACKED_BLOCKED_ROWS = 200;

/**
 * Walk position plus the pass's blocked rows. `untracked` counts blocked rows
 * beyond {@link MAX_TRACKED_BLOCKED_ROWS}; a pass that had any restarts from the
 * top once the tracked ones clear, so none is ever skipped.
 */
interface Cursor { store: string; after: string | null; blocked: BlockedRow[]; untracked: number }

function encodeCursor(c: Cursor): string {
  return JSON.stringify(c);
}

const freshCursor = (stores: readonly LocalCiphertextStore[]): Cursor | null =>
  stores.length > 0 ? { store: stores[0].name, after: null, blocked: [], untracked: 0 } : null;

function isBlockedRow(x: unknown): x is BlockedRow {
  if (!x || typeof x !== 'object') return false;
  const b = x as Record<string, unknown>;
  return typeof b.store === 'string' && typeof b.key === 'string' && typeof b.code === 'string' &&
    (b.keyId === undefined || typeof b.keyId === 'string');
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
      };
    }
  } catch {
    /* fall through */
  }
  // An unreadable cursor restarts the walk; re-visiting converted rows is a no-op.
  return freshCursor(stores);
}

export class LocalKeyRewrapBlockedError extends Error {
  constructor(public readonly blocked: readonly BlockedRow[], public readonly untracked = 0) {
    const total = blocked.length + untracked;
    const shown = blocked.slice(0, 5).map((b) => `${b.store}:${b.key} (${b.code}${b.keyId ? ` key "${b.keyId}"` : ''})`);
    const held = blocked.some((b) => b.code === HELD_LEGACY_UNDER_OLDER_KEY);
    const copies = blocked.some((b) => b.code === DUPLICATE_LEGACY_COPY);
    super(
      `local_key_rewrap_blocked: ${total} row(s) cannot be opened with the configured local keys after the rotation: ` +
        `${shown.join('; ')}${total > shown.length ? `; … ${total - shown.length} more` : ''}. ` +
        'Restore the missing key in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS, or re-enter or delete these secrets.' +
        (held
          ? ` Rows coded ${HELD_LEGACY_UNDER_OLDER_KEY} are legacy secrets that ${SECRET_ENVELOPE_MIGRATION_ENV}=hold keeps in the old format and only an older key opens: keep that key configured until the hold is lifted on every revision.`
          : '') +
        (copies
          ? ` Rows coded ${DUPLICATE_LEGACY_COPY} are legacy secrets that hold the same ciphertext as another row, so it was copied between rows and the job cannot tell which row owns it; none of them was converted. Re-enter the secret on each row that should have it and delete the rest.`
          : ''),
    );
    this.name = 'LocalKeyRewrapBlockedError';
  }
}

/** Rows remain under an older key and there is no store left to walk them in. */
export class LocalKeyRewrapIncompleteError extends Error {
  constructor(public readonly remaining: number) {
    super(`local_key_rewrap_incomplete: ${remaining} row(s) are still not under the current local key`);
    this.name = 'LocalKeyRewrapIncompleteError';
  }
}

type RowOutcome = 'current' | 'rewrapped' | 'gone' | 'held' | BlockedRow;

/**
 * Re-wrap one row, retrying a lost compare-and-swap against the fresh value.
 * `duplicates` holds the {@link legacyRowId}s of cross-row v1 copies; such a
 * row is blocked, never sealed (ADR 1190 review).
 */
async function rewrapRow(
  storage: Storage,
  store: LocalCiphertextStore,
  key: string,
  ring: LocalKeyring,
  duplicates: ReadonlySet<string> = new Set(),
): Promise<RowOutcome> {
  for (let attempt = 0; attempt < 5; attempt++) {
    let read: { record: EncryptedRecord; token: unknown } | null;
    try {
      read = await store.read(storage, key);
    } catch (err) {
      if (err instanceof LocalKeyDecryptError) return { store: store.name, key, code: err.code };
      throw err;
    }
    if (read === null) return 'gone';
    if (!needsRewrap(read.record, ring)) return 'current';
    if (heldLegacy(read.record)) {
      // ADR 1190 review (fix 4): the hold keeps v1 rows v1, during a rotation too.
      // A held row the current key opens needs nothing; one only an older key
      // opens blocks the rotation, because retiring that key would lose it.
      if (heldLegacyOpensUnderCurrentKey(read.record, ring, store.binding(key))) return 'held';
      return { store: store.name, key, code: HELD_LEGACY_UNDER_OLDER_KEY };
    }
    if (read.record.v === 1 && duplicates.has(legacyRowId({ store: store.name, key }))) {
      // A cross-row copy: sealing it here would bind the copy to the wrong row.
      return { store: store.name, key, code: DUPLICATE_LEGACY_COPY };
    }
    let next: EncryptedRecord;
    try {
      // Same row, same binding: the record opens and is re-sealed for exactly this row.
      const binding = store.binding(key);
      next = encrypt(decrypt(read.record, ring, binding), ring, binding);
    } catch (err) {
      if (err instanceof LocalKeyDecryptError) {
        return { store: store.name, key, code: err.code, ...(err.kid ? { keyId: err.kid } : {}) };
      }
      throw err;
    }
    if (await store.swap(storage, key, read.token, next)) return 'rewrapped';
    // Lost the race to a concurrent write (or delete). Re-read and decide again.
  }
  throw new Error(`local-key re-wrap of ${store.name}:${key} lost its compare-and-swap 5 times in a row`);
}

/** Count rows NOT under the current key id (including unreadable ones). For Data Health. */
export async function countRowsNotUnderCurrentKey(storage: Storage, ring: LocalKeyring = getLocalKeyring()): Promise<number> {
  let n = 0;
  for (const store of localCiphertextStores()) {
    for (const key of await store.listKeys(storage)) {
      try {
        const read = await store.read(storage, key);
        if (!read || !needsRewrap(read.record, ring)) continue;
        // Under the hold a v1 row the current key opens is not left to do (fix 4).
        if (heldLegacy(read.record) && heldLegacyOpensUnderCurrentKey(read.record, ring, store.binding(key))) continue;
        n++;
      } catch (err) {
        if (err instanceof LocalKeyDecryptError) n++;
        else throw err;
      }
    }
  }
  return n;
}

/** {@link countRowsByKeyId}'s bucket for a v1 row no configured key opens (grade KEY-2). */
export const LEGACY_V1_UNOPENED = 'legacy-v1-unopened';

/**
 * grade-code KEY-2 — rows per key id, across every local-ciphertext store. Keyed
 * by the id a v2 record names, `legacy-v1` for a record with no id, and
 * `unreadable` for a row that is not a parseable record (ENV-N7: including one a
 * store's `read` reports as absent but `inspect` finds malformed). Ids and counts only.
 *
 * With `ring`, a v1 record (which names no key) is trial-opened against it, and
 * one that no configured key opens counts under {@link LEGACY_V1_UNOPENED}
 * instead of `legacy-v1`: it is as lost as a v2 row under a removed key, and
 * counting it as present hid it (grade KEY-2). The plaintext is discarded at once.
 */
export async function countRowsByKeyId(storage: Storage, ring?: LocalKeyring): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const bump = (k: string): void => { out[k] = (out[k] ?? 0) + 1; };
  for (const store of localCiphertextStores()) {
    for (const key of await store.listKeys(storage)) {
      let read: { record: EncryptedRecord } | null;
      try {
        read = await store.read(storage, key);
      } catch (err) {
        if (err instanceof LocalKeyDecryptError) { bump('unreadable'); continue; }
        throw err;
      }
      if (read === null) {
        // grade ENV-N7 — `read` returns null for a damaged row as well as a
        // missing one (KEY-3). A damaged row holds nothing any key opens, so it
        // counts as `unreadable` instead of vanishing from every count.
        if ((await store.inspect(storage, key)).state === 'malformed') bump('unreadable');
        continue;
      }
      const kid = recordKeyId(read.record);
      if (kid !== null) { bump(kid); continue; }
      bump(ring !== undefined && !legacyOpensUnder(read.record, ring, store.binding(key)) ? LEGACY_V1_UNOPENED : 'legacy-v1');
    }
  }
  return out;
}

/**
 * grade-code KEY-2 — with ONE key configured the re-wrap job is not registered,
 * so nothing used to notice a row still sealed under a key that has since been
 * REMOVED from the keyring: it reads as a decrypt failure only when something
 * asks for it. At boot, count rows by key id and warn (`byok_rows_under_missing_key`,
 * ids and counts, never material) when any row names an id the keyring lacks.
 * Returns the missing ids' counts. Never throws: a failed count is logged.
 */
export async function warnRowsUnderMissingKeys(storage: Storage, ring: LocalKeyring = getLocalKeyring()): Promise<Record<string, number>> {
  try {
    const counts = await countRowsByKeyId(storage, ring);
    const missing: Record<string, number> = {};
    for (const [kid, n] of Object.entries(counts)) {
      if (kid === 'legacy-v1' || kid === 'unreadable') continue;
      if (!ring.keys.has(kid)) missing[kid] = n;
    }
    if (Object.keys(missing).length > 0) {
      log.warn('byok_rows_under_missing_key', {
        missing,
        configured: [...ring.keys.keys()],
        note: 'these rows cannot be decrypted; restore the key in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS or re-enter the secrets',
      });
    }
    if ((counts.unreadable ?? 0) > 0) log.warn('byok_rows_unreadable', { count: counts.unreadable });
    return missing;
  } catch (err) {
    log.error('byok_key_census_failed', { error: err instanceof Error ? err.message : String(err) });
    return {};
  }
}

/**
 * ENV-6 / KEY-4 — the cross-row duplicate set used to be a full walk of every
 * store before EVERY batch (about 2N²/batch reads for a whole rotation). It is
 * now cached per storage for {@link REWRAP_COPIES_TTL_MS}, the window the
 * secret-envelope migration already uses (ENV-4), so a copy written during a
 * long walk is still seen within a minute; the end-of-walk re-check stays live.
 * Exported for tests.
 */
export const REWRAP_COPIES_TTL_MS = 60_000;
let rewrapCopies = new WeakMap<Storage, { at: number; ids: ReadonlySet<string> }>();

/** Test seam: forget the cached duplicate sets. */
export function __resetRewrapCopiesCacheForTests(): void {
  rewrapCopies = new WeakMap();
}

export async function rewrapDuplicates(storage: Storage, stores: readonly LocalCiphertextStore[], opts: { live?: boolean; now?: number } = {}): Promise<ReadonlySet<string>> {
  const now = opts.now ?? Date.now();
  const hit = rewrapCopies.get(storage);
  if (opts.live !== true && hit && now - hit.at < REWRAP_COPIES_TTL_MS) return hit.ids;
  const ids = new Set((await findLegacyDuplicateCopiesIn(storage, stores)).map(legacyRowId));
  rewrapCopies.set(storage, { at: now, ids });
  return ids;
}

/** Build the re-wrap job for the current key. Exported for tests. */
export function createLocalKeyRewrapJob(ringOf: () => LocalKeyring = getLocalKeyring): BackfillJob {
  const currentId = ringOf().currentId;
  return {
    id: localKeyRewrapJobId(currentId),
    // grade-data BF-3 — the runner must never write done while `remaining()`
    // still counts a row under an older key: retiring that key would lose it.
    strictRemaining: true,
    description: `Re-encrypt stored secrets under local key "${currentId}" so older local keys can be retired (ADR 1183).`,
    async runBatch(storage, rawCursor, { batchSize }) {
      const ring = ringOf();
      if (ring.currentId !== currentId) {
        // The keyring changed under a running job: refuse rather than mark the
        // wrong target done.
        throw new Error(`local key changed from "${currentId}" to "${ring.currentId}" while re-wrapping; restart required`);
      }
      const stores = localCiphertextStores();
      const cursor = decodeCursor(rawCursor, stores);
      if (cursor === null) return { cursor: null, processed: 0 };
      // ADR 1190 review: cross-row v1 copies are found before any row of this
      // batch is sealed. Under the hold v1 rows are never sealed, so no check.
      // ENV-6 — cached per storage for a minute (see rewrapDuplicates); the
      // end-of-walk re-check below reads it live.
      const copiesNow = async (live = false): Promise<ReadonlySet<string>> =>
        isSecretEnvelopeMigrationHeld() ? new Set<string>() : rewrapDuplicates(storage, stores, { live });
      const duplicates = await copiesNow();
      // Rows recorded as blocked by EARLIER batches of this pass; re-checked at the end.
      const carried = cursor.blocked;
      const found: BlockedRow[] = [];
      let untracked = cursor.untracked;
      let pos: { store: string; after: string | null } | null = { store: cursor.store, after: cursor.after };
      let processed = 0;
      let rewrapped = 0;
      const record = (row: BlockedRow): void => {
        // Names only — never key material or plaintext.
        log.warn('local_key_rewrap_row_blocked', { jobKeyId: currentId, store: row.store, key: row.key, code: row.code, ...(row.keyId ? { keyId: row.keyId } : {}) });
        if (carried.length + found.length < MAX_TRACKED_BLOCKED_ROWS) found.push(row);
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
          const outcome = await rewrapRow(storage, store, key, ring, duplicates);
          processed++;
          if (outcome === 'rewrapped') rewrapped++;
          else if (typeof outcome === 'object') record(outcome);
        }
        if (keys.length > 0 && processed >= batchSize) {
          pos = { store: store.name, after: keys[keys.length - 1] };
          break;
        }
        // This store is exhausted: move to the next one (or finish the walk).
        pos = idx + 1 < stores.length ? { store: stores[idx + 1].name, after: null } : null;
      }
      if (rewrapped > 0) log.info('local_key_rewrap_batch', { jobKeyId: currentId, processed, rewrapped });

      if (pos !== null) {
        // Mid-walk: advance past this window, blocked rows included, and carry them.
        return { cursor: encodeCursor({ ...pos, blocked: [...carried, ...found], untracked }), processed };
      }

      // End of the walk. Re-check the rows earlier batches recorded: a key may have
      // been restored, or the secret re-entered or deleted, since.
      const stillBlocked: BlockedRow[] = [...found];
      // A copy may have been re-entered or deleted since: re-detect before re-checking.
      const stillDuplicates = carried.length > 0 ? await copiesNow(true) : duplicates;
      for (const row of carried) {
        const store = stores.find((s) => s.name === row.store);
        if (!store) continue; // the store is no longer registered: nothing left to convert there
        const outcome = await rewrapRow(storage, store, row.key, ring, stillDuplicates);
        processed++;
        if (typeof outcome === 'object') stillBlocked.push(outcome);
      }
      if (stillBlocked.length > 0) {
        // Not done. The runner keeps the PREVIOUS cursor, so the retry re-walks the
        // last window and re-checks every carried row; the done-marker is never written.
        throw new LocalKeyRewrapBlockedError(stillBlocked, untracked);
      }
      if (untracked > 0) {
        // Every tracked row cleared, but some blocked rows were only counted: walk
        // again from the top so each is re-checked rather than assumed fixed.
        const restart = freshCursor(stores);
        return { cursor: restart === null ? null : encodeCursor(restart), processed: Math.max(processed, 1) };
      }
      // grade-code KEY-1 — the final check. The walk only proves the rows it
      // visited; a row written under an older key BEHIND the cursor during the pass
      // (a peer still on the old key) was never seen. The runner's generic re-check
      // allows one extra pass and then writes done with a warning, and retiring the
      // old key after that makes the row unreadable. So the job itself never ends
      // while any row is not under the current key: it walks again from the top,
      // as many times as it takes. Done is reachable only on a clean count.
      const left = await countRowsNotUnderCurrentKey(storage, ring);
      if (left > 0) {
        log.warn('local_key_rewrap_rows_left_after_pass', { jobKeyId: currentId, remaining: left, note: 'walking again from the top; not done' });
        const restart = freshCursor(stores);
        if (restart === null) throw new LocalKeyRewrapIncompleteError(left);
        return { cursor: encodeCursor(restart), processed: Math.max(processed, 1) };
      }
      return { cursor: null, processed };
    },
    async remaining(storage) {
      return countRowsNotUnderCurrentKey(storage, ringOf());
    },
  };
}

/**
 * Register the re-wrap job for the configured current key. Call once at boot,
 * after `configureSecretResolver` and before `startBackfills`. Idempotent.
 *
 * Registers ONLY while a previous key is configured, i.e. during a rotation.
 * With a single key there is nothing to retire, and leaving legacy v1 rows as
 * they are keeps a rollback to a pre-ADR 1183 release able to read them (old
 * code rejects v2). Returns whether the job was registered.
 */
export function registerLocalKeyRewrapBackfill(): boolean {
  const ring = getLocalKeyring();
  if (ring.keys.size < 2) return false;
  const job = createLocalKeyRewrapJob();
  if (!listRegisteredBackfills().some((j) => j.id === job.id)) registerBackfill(job);
  return true;
}
