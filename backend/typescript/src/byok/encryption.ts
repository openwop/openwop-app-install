/**
 * BYOK encryption at rest — AES-256-GCM under a VERSIONED local key (ADR 1183).
 *
 * Security model (best-effort, honest about its limits):
 *
 *   ✅ Protects against: backup leakage, database file extraction,
 *      casual sqlite browser inspection.
 *
 *   ✗ Does NOT protect against: an attacker with full filesystem
 *      access to the data directory (because the master key is on
 *      disk alongside the database, in the dev disk-key posture).
 *
 *   ✗ Does NOT protect against: process memory inspection. The
 *      `secretResolver.ts` cache holds decrypted plaintexts in a bounded
 *      in-process cache after first resolve. A real KMS keeps the master key
 *      inside an HSM; signed-in tenants use that path (`kmsEncryption.ts`),
 *      which never touches this file's key.
 *
 * WHO USES THIS KEY. The local key protects the FLAT `byok_secrets` rows
 * (host-global refs, the managed-provider env keys, non-`user:`/`ws:` tenants
 * on the flat path) and the host OAuth client secrets sealed by
 * `sealHostSecret`. KMS-enveloped tenant secrets carry their own wrapped DEK
 * and are rotated KMS-side; they are out of scope here.
 *
 * KEYRING (ADR 1183 §2):
 *   - current key material: `OPENWOP_BYOK_ENCRYPTION_KEY` (64 hex), else the
 *     dev-only `data/.byok-master-key` file (never auto-generated in production,
 *     SEC-3).
 *   - current key id: `OPENWOP_BYOK_ENCRYPTION_KEY_ID`, default `1`.
 *   - previous keys: `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS`, a comma-separated
 *     list of `<id>:<64 hex>`. Read-only: nothing is ever written under them.
 *   An id is `^[a-z0-9][a-z0-9-]{0,23}$` (it is embedded in the re-wrap job id).
 *   A malformed id or key, a previous id equal to the current id, a duplicate
 *   id, or the same material under two ids REFUSES TO LOAD — boot fails, so no
 *   write can ever be made under an ambiguous key.
 *
 * RECORD SHAPES (JSON, stored as text):
 *   v1 (legacy, pre-ADR 1183): { v: 1, iv, ct, tag }            — no key id, no AAD
 *   v2:                        { v: 2, kid, kcv, iv, ct, tag }
 *     AAD = JSON ["openwop-byok-local", 2, kid, store, key] — the key id AND the
 *     row's storage identity ({@link LocalKeyBinding}), so a v2 record moved to
 *     another row (ref, tenant flat key, store) fails closed as `decrypt_failed`.
 *   `kid` names exactly one key. `kcv` is a key check value — the first 8 bytes
 *   of HMAC-SHA256(key, "openwop-byok-local-kcv-v1"), hex — so an id that now
 *   names DIFFERENT material (an operator changed the key but not the id) fails
 *   as a typed `key_mismatch` instead of an opaque auth-tag error. A KCV reveals
 *   nothing usable about a 256-bit key.
 *
 * DECRYPT RULE (ADR 1183 §3):
 *   - v2: decrypt with EXACTLY the key `kid` names. No fallback, no trial: an
 *     unconfigured id is `unknown_key_id`, a KCV mismatch is `key_mismatch`.
 *   - v1: the only trial-decrypt. The record does not say which key wrote it,
 *     so the current key is tried first, then each previous key in the order
 *     configured. GCM authenticates, so a wrong key fails its tag check (false
 *     accept 2^-128) rather than returning garbage. Trial is confined to v1
 *     because once a record names its key, trying others could only MASK a
 *     misconfiguration.
 *   - Every failure is a {@link LocalKeyDecryptError} with a typed `code`. Its
 *     message names key IDS only, never material or plaintext.
 *
 * Per-secret IV: 12 random bytes (GCM standard). Auth tag: 16 bytes.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createLogger } from '../observability/logger.js';

const log = createLogger('byok.encryption');

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ALGO = 'aes-256-gcm' as const;
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
/** Key-id grammar. Lowercase so it can be embedded in a kebab-case backfill id. */
export const LOCAL_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const DEFAULT_LOCAL_KEY_ID = '1';
const KCV_LABEL = 'openwop-byok-local-kcv-v1';

/** Legacy record: written before ADR 1183, carries no key id. Still readable. */
export interface EncryptedRecordV1 {
  v: 1;
  iv: string;
  ct: string;
  tag: string;
}

/** ADR 1183 record: names the key that wrote it. Every new write is v2. */
export interface EncryptedRecordV2 {
  v: 2;
  kid: string;
  kcv: string;
  iv: string;
  ct: string;
  tag: string;
}

export type EncryptedRecord = EncryptedRecordV1 | EncryptedRecordV2;

/** The configured local keys. `keys` holds the current key and every previous key. */
export interface LocalKeyring {
  readonly currentId: string;
  /** Insertion order: current first, then previous keys in configured order. */
  readonly keys: ReadonlyMap<string, Buffer>;
}

/** The local key configuration is unusable. Thrown at load, so boot fails. */
export class LocalKeyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalKeyConfigError';
  }
}

export type LocalKeyDecryptCode =
  | 'unknown_key_id'
  | 'key_mismatch'
  | 'decrypt_failed'
  | 'unsupported_version'
  | 'malformed_record';

/** A local ciphertext could not be opened. Never carries key material or plaintext. */
export class LocalKeyDecryptError extends Error {
  constructor(
    public readonly code: LocalKeyDecryptCode,
    message: string,
    public readonly kid?: string,
  ) {
    super(message);
    this.name = 'LocalKeyDecryptError';
  }
}

let cachedKeyring: LocalKeyring | null = null;

function parseHexKey(raw: string, what: string): Buffer {
  // grade-code KEY-3 — a key pasted from a secret manager or a file often carries
  // a trailing newline or spaces; that is the same key, not a malformed one.
  const hex = raw.trim();
  if (!HEX_KEY.test(hex)) {
    throw new LocalKeyConfigError(
      `${what} must be 64 hex characters (32 bytes). Generate one with: openssl rand -hex 32`,
    );
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Validate a key id. An INVALID id is never echoed (ADR 1183 review): a reversed
 * `_PREVIOUS` entry (`<64 hex>:2`) or a key pasted into `_KEY_ID` puts the whole
 * key in the id position, and this message lands in the boot crash log. The
 * message names the variable (and entry), the id's length, and whether it looks
 * like key material — never any of its characters.
 */
function validateId(id: string, what: string): string {
  if (!LOCAL_KEY_ID_PATTERN.test(id)) {
    const looksLikeKey = /^[0-9a-fA-F]{32,}$/.test(id);
    throw new LocalKeyConfigError(
      `${what} is malformed (${id.length} characters` +
        (looksLikeKey ? '; it looks like hex key material — is the entry reversed, or the key pasted into the id?' : '') +
        '): a key id is 1–24 characters of a-z, 0-9 and "-", starting with a letter or digit. The value is not shown.',
    );
  }
  return id;
}

/** Parse `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS` (`<id>:<hex>[,<id>:<hex>…]`). */
function parsePreviousKeys(raw: string | undefined): Array<[string, Buffer]> {
  if (!raw || raw.trim() === '') return [];
  const out: Array<[string, Buffer]> = [];
  raw.split(',').forEach((entry, i) => {
    const trimmed = entry.trim();
    const sep = trimmed.indexOf(':');
    if (sep <= 0) {
      // Never echo the entry: it may be key material.
      throw new LocalKeyConfigError(
        `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS entry #${i + 1} is malformed: expected <id>:<64 hex>.`,
      );
    }
    const id = validateId(trimmed.slice(0, sep), `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS entry #${i + 1} id`);
    out.push([id, parseHexKey(trimmed.slice(sep + 1), `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS key "${id}"`)]);
  });
  return out;
}

/** Load the current key material from env or disk, generating on first dev boot. */
function loadCurrentKeyMaterial(masterKeyPath: string): { key: Buffer; source: 'env' | 'disk' | 'generated' } {
  const envKey = process.env.OPENWOP_BYOK_ENCRYPTION_KEY;
  if (envKey) {
    return { key: parseHexKey(envKey, 'OPENWOP_BYOK_ENCRYPTION_KEY'), source: 'env' };
  }

  if (existsSync(masterKeyPath)) {
    const hex = readFileSync(masterKeyPath, 'utf-8').trim();
    if (!HEX_KEY.test(hex)) {
      throw new LocalKeyConfigError(`BYOK master key file ${masterKeyPath} is malformed (expected 64 hex chars).`);
    }
    return { key: Buffer.from(hex, 'hex'), source: 'disk' };
  }

  // SEC-3: never silently auto-generate a master key in production. An
  // ephemeral disk key minted on a fresh instance would be unrecoverable across
  // instances/restarts and gives a false sense of at-rest protection. Production
  // MUST supply OPENWOP_BYOK_ENCRYPTION_KEY explicitly (or use the KMS-enveloped
  // tenant path). Fail closed rather than mint a throwaway key.
  if (process.env.NODE_ENV === 'production') {
    throw new LocalKeyConfigError(
      'BYOK local-AES master key is not configured in production. Set ' +
        'OPENWOP_BYOK_ENCRYPTION_KEY (openssl rand -hex 32) or configure KMS — ' +
        'refusing to auto-generate a throwaway disk key.',
    );
  }

  // Dev/test first boot: generate + persist with owner-only perms.
  mkdirSync(dirname(masterKeyPath), { recursive: true });
  const fresh = randomBytes(KEY_BYTES);
  writeFileSync(masterKeyPath, fresh.toString('hex'), { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(masterKeyPath, 0o600);
  } catch {
    /* chmod may no-op on some filesystems; the writeFileSync mode already set perms */
  }
  return { key: fresh, source: 'generated' };
}

/**
 * Resolve the local keyring (current + previous keys). Memoised. Throws
 * {@link LocalKeyConfigError} on any ambiguity, so a misconfigured host fails at
 * boot rather than at its first secret write.
 */
export function loadKeyring(masterKeyPath: string): LocalKeyring {
  if (cachedKeyring) return cachedKeyring;

  const currentId = validateId(
    process.env.OPENWOP_BYOK_ENCRYPTION_KEY_ID?.trim() || DEFAULT_LOCAL_KEY_ID,
    'OPENWOP_BYOK_ENCRYPTION_KEY_ID',
  );
  const previous = parsePreviousKeys(process.env.OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS);
  const { key: current, source } = loadCurrentKeyMaterial(masterKeyPath);

  const keys = new Map<string, Buffer>([[currentId, current]]);
  for (const [id, key] of previous) {
    if (id === currentId) {
      throw new LocalKeyConfigError(
        `Local key id "${id}" is both the current key (OPENWOP_BYOK_ENCRYPTION_KEY_ID) and a previous key. ` +
          'Each key needs its own id; give the new key a new id.',
      );
    }
    if (keys.has(id)) {
      throw new LocalKeyConfigError(`Local key id "${id}" is listed twice in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS.`);
    }
    for (const [otherId, other] of keys) {
      if (other.equals(key)) {
        throw new LocalKeyConfigError(
          `Local keys "${otherId}" and "${id}" are the same key material under two ids. ` +
            'An id must name exactly one key.',
        );
      }
    }
    keys.set(id, key);
  }

  cachedKeyring = { currentId, keys };
  const previousIds = previous.map(([id]) => id);
  if (source === 'generated') {
    log.warn(
      'GENERATED a new BYOK master key — persisted to disk with 0600 perms. ' +
        'For production, supply OPENWOP_BYOK_ENCRYPTION_KEY explicitly + wire KMS-wrapped storage.',
      { path: masterKeyPath, currentKeyId: currentId },
    );
  } else {
    // Ids only — never material.
    log.info('loaded BYOK local keyring', { source, currentKeyId: currentId, previousKeyIds: previousIds });
  }
  return cachedKeyring;
}

/** The CURRENT key's material. Kept for callers that only need to touch the key at boot. */
export function loadMasterKey(masterKeyPath: string): Buffer {
  const ring = loadKeyring(masterKeyPath);
  const key = ring.keys.get(ring.currentId);
  if (!key) throw new LocalKeyConfigError('local keyring has no current key'); // unreachable by construction
  return key;
}

/** Key check value: identifies key material without revealing it. */
export function keyCheckValue(key: Buffer): string {
  return createHmac('sha256', key).update(KCV_LABEL).digest().subarray(0, 8).toString('hex');
}

/**
 * The storage identity a v2 ciphertext is bound to (ADR 1183 review, mirroring
 * the KMS v3 (tenantId, credentialRef) binding — "M2" in secretResolver.ts).
 * `store` names the table/collection, `key` the row in it. A v2 record copied
 * onto any other row (another ref, another tenant's flat key, another store)
 * fails GCM authentication instead of decrypting as that row's secret.
 */
export interface LocalKeyBinding {
  readonly store: string;
  readonly key: string;
}

/** Store name for the flat `byok_secrets` table (setSecret, the managed-provider env rows). */
export const BYOK_SECRETS_STORE = 'byok_secrets';

/** The binding of a `byok_secrets` row, by its exact storage key (`ref` or `<tenant>::<ref>`). */
export const byokSecretsBinding = (storageKey: string): LocalKeyBinding => ({ store: BYOK_SECRETS_STORE, key: storageKey });

/** AAD = label, kid and the row identity, JSON-encoded so no field can bleed into another. */
const aadV2 = (kid: string, binding: LocalKeyBinding): Buffer =>
  Buffer.from(JSON.stringify(['openwop-byok-local', 2, kid, binding.store, binding.key]), 'utf-8');

function assertBinding(binding: LocalKeyBinding): void {
  if (!binding || typeof binding.store !== 'string' || binding.store === '' || typeof binding.key !== 'string' || binding.key === '') {
    // Fail closed: an unbound v2 record would be portable between rows.
    throw new LocalKeyConfigError('a local-key ciphertext needs a non-empty storage binding (store + key)');
  }
}

/**
 * Encrypt a UTF-8 plaintext under the CURRENT key, bound to `binding` (the row
 * it will be stored in). Always writes a v2 record.
 */
export function encrypt(plaintext: string, keyring: LocalKeyring, binding: LocalKeyBinding): EncryptedRecordV2 {
  assertBinding(binding);
  const kid = keyring.currentId;
  const key = keyring.keys.get(kid);
  if (!key) throw new LocalKeyConfigError('local keyring has no current key');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(aadV2(kid, binding));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  if (tag.length !== TAG_BYTES) throw new Error(`unexpected GCM tag length: ${tag.length}`);
  return {
    v: 2,
    kid,
    kcv: keyCheckValue(key),
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: tag.toString('base64'),
  };
}

function gcmOpen(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad: Buffer | null): string {
  const decipher = createDecipheriv(ALGO, key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf-8');
}

function decodeParts(record: { iv?: unknown; ct?: unknown; tag?: unknown }): { iv: Buffer; ct: Buffer; tag: Buffer } {
  if (typeof record.iv !== 'string' || typeof record.ct !== 'string' || typeof record.tag !== 'string') {
    throw new LocalKeyDecryptError('malformed_record', 'local ciphertext is missing iv/ct/tag');
  }
  const iv = Buffer.from(record.iv, 'base64');
  const ct = Buffer.from(record.ct, 'base64');
  const tag = Buffer.from(record.tag, 'base64');
  if (iv.length !== IV_BYTES) throw new LocalKeyDecryptError('malformed_record', `bad iv length: ${iv.length}`);
  if (tag.length !== TAG_BYTES) throw new LocalKeyDecryptError('malformed_record', `bad tag length: ${tag.length}`);
  return { iv, ct, tag };
}

/**
 * Decrypt a local record per the ADR 1183 rule (see the module header). `binding`
 * is the row the record was READ from; a v2 record only opens there. Legacy v1
 * records carry no AAD and ignore it. Throws {@link LocalKeyDecryptError}; never
 * returns an empty string in place of a failure.
 */
export function decrypt(record: EncryptedRecord, keyring: LocalKeyring, binding: LocalKeyBinding): string {
  const v: unknown = (record as { v?: unknown } | null)?.v;
  if (v === 2) {
    assertBinding(binding);
    const r = record as EncryptedRecordV2;
    const kid = typeof r.kid === 'string' ? r.kid : '';
    if (!LOCAL_KEY_ID_PATTERN.test(kid)) {
      throw new LocalKeyDecryptError('malformed_record', 'local ciphertext has a malformed key id');
    }
    const key = keyring.keys.get(kid);
    if (!key) {
      throw new LocalKeyDecryptError(
        'unknown_key_id',
        `local ciphertext was written under key "${kid}", which is not configured. ` +
          'Restore it in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS to read this secret.',
        kid,
      );
    }
    if (typeof r.kcv !== 'string' || r.kcv !== keyCheckValue(key)) {
      throw new LocalKeyDecryptError(
        'key_mismatch',
        `local key "${kid}" is configured with different material than the key that wrote this ciphertext. ` +
          'A key id must never be reused for a new key.',
        kid,
      );
    }
    const { iv, ct, tag } = decodeParts(r);
    try {
      return gcmOpen(key, iv, ct, tag, aadV2(kid, binding));
    } catch {
      throw new LocalKeyDecryptError(
        'decrypt_failed',
        `local ciphertext under key "${kid}" failed authentication (tampered, or copied from another row)`,
        kid,
      );
    }
  }
  if (v === 1) {
    // ADR 1190 (SEC-2) — the LEGACY READ FALLBACK. The `secret-envelope` backfill
    // re-wraps every v1 row into v2; this branch is removed only by a later
    // release, after `assertLegacySecretsRetired` (done marker + a live count of
    // zero) passes. Do not delete it before then.
    const { iv, ct, tag } = decodeParts(record);
    // The ONLY trial-decrypt: a v1 record does not name its key (ADR 1183 §3).
    for (const key of keyring.keys.values()) {
      try {
        return gcmOpen(key, iv, ct, tag, null);
      } catch {
        /* wrong key: GCM tag mismatch — try the next configured key */
      }
    }
    throw new LocalKeyDecryptError(
      'decrypt_failed',
      'legacy (v1) local ciphertext did not authenticate under any configured key ' +
        `(${[...keyring.keys.keys()].join(', ')}). Restore the key that wrote it in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS.`,
    );
  }
  throw new LocalKeyDecryptError('unsupported_version', `unsupported local encryption record version: ${String(v)}`);
}

/** True when `record` is not a v2 record under the current key (the re-wrap job's predicate). */
export function needsRewrap(record: EncryptedRecord, keyring: LocalKeyring): boolean {
  return !(record.v === 2 && record.kid === keyring.currentId);
}

/** The key id a record names, or `null` for a legacy v1 record. */
export function recordKeyId(record: EncryptedRecord): string | null {
  return record.v === 2 ? record.kid : null;
}

/** Test affordance — drop the cached keyring (forces re-load). */
export function resetCachedMasterKey(): void {
  cachedKeyring = null;
}
