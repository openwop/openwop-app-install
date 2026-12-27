/**
 * BYOK SecretResolver — sqlite-backed with AES-256-GCM encryption at
 * rest. Persists across restarts.
 *
 * The wire-side contract (per spec/v1/auth.md + run-options.md):
 *   - Run requests carry opaque `credentialRef` strings — never values.
 *   - The resolver maps refs to raw secrets at execute time.
 *   - Resolved secrets MUST NOT appear in events / errors / traces /
 *     persisted run docs. Enforced by `ephemeralRunSecrets.ts` strip
 *     on the event-log + interrupt boundaries.
 *
 * Storage layer: encrypted records live in the `byok_secrets` sqlite
 * table (one row per credentialRef). Plaintext is decrypted on-demand
 * into an in-process cache to avoid hitting sqlite + crypto on every
 * node dispatch.
 *
 * Production deployers swap:
 *   - The master key (env var → KMS-wrapped DEK + KMS API call)
 *   - The storage (sqlite → Postgres / Firestore / Vault)
 * The resolver interface stays the same.
 */

import { resolve } from 'node:path';
import { createLogger } from '../observability/logger.js';
import {
  BYOK_SECRETS_STORE,
  byokSecretsBinding,
  decrypt,
  encrypt,
  loadKeyring,
  LocalKeyDecryptError,
  type EncryptedRecord,
  type LocalKeyBinding,
  type LocalKeyring,
} from './encryption.js';
import {
  isKmsConfigured,
  kmsDecrypt,
  kmsEncrypt,
  type KmsEncryptedRecord,
} from './kmsEncryption.js';
import type { Storage } from '../storage/storage.js';
import { OpenwopError } from '../types.js';
import { eraseSecretEnvelopeQuarantine, eraseTenantSecretEnvelopeQuarantine } from './secretEnvelopeQuarantine.js';
import { __hostExtStorage, hostExtStorage, keyableTenant, registerTenantPurgeHook } from '../host/hostExtPersistence.js';
import { declarePurgeHook } from '../host/dataCatalog.js';

const log = createLogger('byok.secretResolver');

let backend: Storage | null = null;
let masterKeyPath: string | null = null;

/**
 * SEC-1: bounded TTL + LRU cache for decrypted plaintext secrets. The prior
 * implementation was an unbounded `Map` — plaintext lived in process memory for
 * the full process lifetime with no eviction (a slow leak and a longer-than-
 * necessary exposure window for secret material). This caps both: entries
 * expire after `SECRET_CACHE_TTL_MS` (re-resolved on demand) and the map is
 * FIFO/LRU-bounded to `SECRET_CACHE_CAP`. It does NOT replace the documented
 * production swap-point — a managed vault (Vault/HSM) is still the production
 * action — but it closes the *eviction* gap for the reference host.
 */
const SECRET_CACHE_TTL_MS = 5 * 60_000;
const SECRET_CACHE_CAP = 5_000;

class BoundedSecretCache {
  private readonly map = new Map<string, { value: string; expiry: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly cap: number,
  ) {}

  get(key: string): string | undefined {
    const hit = this.map.get(key);
    if (hit === undefined) return undefined;
    if (Date.now() > hit.expiry) {
      this.map.delete(key);
      return undefined;
    }
    // LRU touch: re-insert so the most-recently-read key is the newest.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  /** `notAfterMs` caps the entry at the source row's own expiry (ADR 1202 D4),
   *  so a cached plaintext never outlives an expiring row. */
  set(key: string, value: string, notAfterMs?: number): void {
    this.map.delete(key);
    if (this.map.size >= this.cap) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    const expiry = Date.now() + this.ttlMs;
    this.map.set(key, { value, expiry: notAfterMs === undefined ? expiry : Math.min(expiry, notAfterMs) });
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  /** Drop every entry whose key begins with `prefix` (tenant-scoped wipe). */
  deleteByPrefix(prefix: string): void {
    for (const key of Array.from(this.map.keys())) {
      if (key.startsWith(prefix)) this.map.delete(key);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

/** Lazy-decryption cache for the SQLite-backed path. Keyed by ref. Bounded — see SEC-1. */
const plaintextCache = new BoundedSecretCache(SECRET_CACHE_TTL_MS, SECRET_CACHE_CAP);

/**
 * Per-tenant in-memory store for ephemeral-mode BYOK (P0.3 in the
 * deploy plan). Populated when `OPENWOP_BYOK_EPHEMERAL=true` is set on
 * the host. Secrets never touch disk; they live in this Map until the
 * daily cleanup endpoint (P0.5) wipes the tenant's entry, OR until the
 * process restarts. Cloud Run cold starts wipe all session secrets,
 * which is the intended public-demo posture documented in the demo
 * banner.
 *
 * Shape: `Map<tenantId, Map<credentialRef, plaintextValue>>`.
 */
const ephemeralSecrets = new Map<string, Map<string, string>>();

function ephemeralEnabled(): boolean {
  return process.env.OPENWOP_BYOK_EPHEMERAL === 'true';
}

function ephemeralBucket(tenantId: string): Map<string, string> {
  let b = ephemeralSecrets.get(tenantId);
  if (!b) { b = new Map(); ephemeralSecrets.set(tenantId, b); }
  return b;
}

/**
 * ADR 1202 (WS15 SEC-3) — the anonymous persisted lane. Off by default.
 *
 * With `OPENWOP_BYOK_ANON_PERSIST=on` AND ephemeral mode, an `anon:` tenant's
 * secrets are stored as encrypted TENANT rows with an expiry instead of in the
 * per-process Map: the KMS v3 envelope when KMS is configured, otherwise the
 * ADR 1183 local key bound to `ANON_LANE_STORE`. Expired rows are unreadable at
 * once (the adapters filter them) and the retention sweep purges them. The
 * sign-in fold carries or drops them (`foldAnonPersistedSecrets`), never re-keys.
 */
export function anonSecretsPersistEnabled(): boolean {
  return process.env.OPENWOP_BYOK_ANON_PERSIST === 'on';
}

const ANON_TTL_DEFAULT_HOURS = 24;
const ANON_TTL_MAX_HOURS = 168;
/** D5a — write caps on a lane that unauthenticated tenants can reach. */
export const ANON_LANE_MAX_VALUE_BYTES = 16 * 1024;
export const ANON_LANE_MAX_REFS = 32;
/** D3 — the local-key binding store, distinct from the flat path's. */
const ANON_LANE_STORE = 'byok_secrets.anon';

/** The lane's TTL in ms: `OPENWOP_BYOK_ANON_SECRET_TTL_HOURS`, default 24, clamped to 1..168. */
export function anonSecretTtlMs(): number {
  const raw = Number(process.env.OPENWOP_BYOK_ANON_SECRET_TTL_HOURS);
  const hours = Number.isFinite(raw) && raw > 0 ? Math.min(Math.max(Math.trunc(raw), 1), ANON_TTL_MAX_HOURS) : ANON_TTL_DEFAULT_HOURS;
  return hours * 3_600_000;
}

/** L9 — the ONE predicate every resolver entry point uses to pick the lane. */
function anonPersistLane(tenantId: string | undefined): tenantId is string {
  return anonSecretsPersistEnabled() && ephemeralEnabled() && typeof tenantId === 'string' && tenantId.startsWith('anon:');
}

const anonBinding = (tenantId: string, credentialRef: string): LocalKeyBinding => ({
  store: ANON_LANE_STORE,
  key: `${tenantId}::${credentialRef}`,
});

/** Seal under the envelope the current configuration writes (D3). */
async function sealAnonSecret(tenantId: string, credentialRef: string, value: string): Promise<string> {
  if (isKmsConfigured()) return JSON.stringify(await kmsEncrypt(value, { tenantId, credentialRef }));
  const { keyring } = requireConfigured();
  return JSON.stringify(encrypt(value, keyring, anonBinding(tenantId, credentialRef)));
}

/** Open a lane row. Only the envelope the current configuration writes is
 *  accepted: KMS v3 (never the unbound v2, review M4) or local v2. Throws otherwise. */
async function openAnonSecret(tenantId: string, credentialRef: string, json: string): Promise<string> {
  const shape = JSON.parse(json) as { v?: unknown; wrappedDek?: unknown } | null;
  if (isKmsConfigured()) {
    if (!shape || shape.v !== 3 || typeof shape.wrappedDek !== 'string') throw new Error('anon lane row is not a KMS v3 record');
    return kmsDecrypt(JSON.parse(json) as KmsEncryptedRecord, { tenantId, credentialRef });
  }
  if (!shape || shape.v !== 2 || shape.wrappedDek !== undefined) throw new Error('anon lane row is not a local-key v2 record');
  const { keyring } = requireConfigured();
  return decrypt(JSON.parse(json) as EncryptedRecord, keyring, anonBinding(tenantId, credentialRef));
}

async function resolveAnonPersistedSecret(tenantId: string, credentialRef: string): Promise<string | null> {
  const cacheKey = tenantCacheKey(tenantId, credentialRef);
  const cached = tenantPlaintextCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const { storage } = requireConfigured();
  const row = await storage.getTenantSecretWithExpiry(tenantId, credentialRef);
  if (!row) return null;
  try {
    const plaintext = await openAnonSecret(tenantId, credentialRef, row.encryptedRecord);
    tenantPlaintextCache.set(cacheKey, plaintext, row.expiresAt ? Date.parse(row.expiresAt) : undefined);
    return plaintext;
  } catch (err) {
    // Fails closed and loud; names only the tenant, the ref and a code.
    log.error('failed to open anonymous persisted secret', {
      tenantId, credentialRef,
      code: err instanceof LocalKeyDecryptError ? err.code : 'anon_lane_open_failed',
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function setAnonPersistedSecret(tenantId: string, credentialRef: string, value: string, actorId?: string): Promise<void> {
  if (Buffer.byteLength(value, 'utf-8') > ANON_LANE_MAX_VALUE_BYTES) {
    throw new OpenwopError('validation_error', `A secret value is limited to ${ANON_LANE_MAX_VALUE_BYTES} bytes without signing in.`, 400, { field: 'value' });
  }
  const { storage } = requireConfigured();
  const live = await storage.listTenantSecretRefs(tenantId);
  if (!live.includes(credentialRef) && live.length >= ANON_LANE_MAX_REFS) {
    throw new OpenwopError('validation_error', `Without signing in, at most ${ANON_LANE_MAX_REFS} keys can be stored.`, 400, { limit: ANON_LANE_MAX_REFS });
  }
  const now = Date.now();
  const expiresAtMs = now + anonSecretTtlMs();
  const record = await sealAnonSecret(tenantId, credentialRef, value);
  await storage.upsertTenantSecret(tenantId, credentialRef, record, new Date(now).toISOString(), new Date(expiresAtMs).toISOString());
  // ANS-2 — the check above is check-then-act: concurrent first writes of NEW refs
  // can all pass it. Re-count after the write; a new ref that left the tenant over
  // the cap removes itself and is refused. Under a race a write that would have
  // fitted may be refused (the caller retries); the stored count never ends above it.
  if (!live.includes(credentialRef) && (await storage.listTenantSecretRefs(tenantId)).length > ANON_LANE_MAX_REFS) {
    await storage.deleteTenantSecret(tenantId, credentialRef);
    throw new OpenwopError('validation_error', `Without signing in, at most ${ANON_LANE_MAX_REFS} keys can be stored.`, 400, { limit: ANON_LANE_MAX_REFS });
  }
  tenantPlaintextCache.set(tenantCacheKey(tenantId, credentialRef), value, expiresAtMs);
  log.info('secret_set', { tenantId, credentialRef, tier: isKmsConfigured() ? 'anon-persist-kms' : 'anon-persist-local', actor: actorId });
}

/**
 * ADR 1202 D5 — the sign-in fold for the anonymous persisted lane. Runs BEFORE
 * `reassignTenant`, which would otherwise re-key these rows into the user
 * tenant where their (anon tenant, ref) binding can never decrypt.
 *
 * With KMS configured, each live row whose ref the user does NOT already hold is
 * carried to the user (KMS v3, no expiry). A ref the user holds is skipped: the
 * destination wins (review H1 — an anonymous cookie must never replace a
 * signed-in user's key). Then every anonymous secret row is deleted, so nothing
 * is left for the fold to re-key. Runs whatever the option says: rows can
 * outlive a flip to off.
 */
export async function foldAnonPersistedSecrets(
  fromAnonTenantId: string,
  toUserTenantId: string,
): Promise<{ migrated: number; skipped: number; failed: number; dropped: number }> {
  const out = { migrated: 0, skipped: 0, failed: 0, dropped: 0 };
  if (!fromAnonTenantId.startsWith('anon:') || fromAnonTenantId === toUserTenantId) return out;
  const { storage } = requireConfigured();
  const refs = await storage.listTenantSecretRefs(fromAnonTenantId);
  if (refs.length > 0 && isKmsConfigured() && isSignedInTenant(toUserTenantId)) {
    const held = new Set(await storage.listTenantSecretRefs(toUserTenantId));
    for (const ref of refs) {
      if (held.has(ref)) { out.skipped++; continue; }
      try {
        const row = await storage.getTenantSecretWithExpiry(fromAnonTenantId, ref);
        if (!row) continue; // expired between the list and the read
        const value = await openAnonSecret(fromAnonTenantId, ref, row.encryptedRecord);
        await setSecret(ref, value, { tenantId: toUserTenantId });
        out.migrated++;
      } catch (err) {
        out.failed++;
        log.warn('anonymous persisted secret not carried; dropped', {
          fromAnonTenantId, toUserTenantId, credentialRef: ref,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  const deleted = await storage.deleteAllTenantSecrets(fromAnonTenantId);
  out.dropped = Math.max(0, deleted - out.migrated);
  clearTenantSecretCache(fromAnonTenantId);
  return out;
}

/** ADR 1202 D4 — purge expired tenant-secret rows in bounded batches. Called by
 *  the retention sweep on every tick; finds nothing on an install that never
 *  enabled the lane. Returns the count deleted. */
export async function purgeExpiredTenantSecrets(storage: Storage, now: number = Date.now()): Promise<number> {
  const BATCH = 500;
  const MAX_BATCHES = 20;
  const nowIso = new Date(now).toISOString();
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = await storage.purgeExpiredTenantSecrets(nowIso, BATCH);
    total += n;
    if (n < BATCH) break;
  }
  return total;
}

/** ADR 1202 — say at boot what the lane will do (never a value, never a key). */
export function logAnonPersistPosture(): void {
  if (!anonSecretsPersistEnabled()) return;
  if (!ephemeralEnabled()) {
    log.warn('OPENWOP_BYOK_ANON_PERSIST=on has no effect without OPENWOP_BYOK_EPHEMERAL=true: anonymous secrets already persist on the flat path');
    return;
  }
  log.info('anonymous BYOK secrets persist with an expiry (ADR 1202)', {
    ttlHours: anonSecretTtlMs() / 3_600_000,
    envelope: isKmsConfigured() ? 'kms-v3' : 'local-key-v2',
  });
}

/** Scope context for secret operations. Required in ephemeral mode
 *  and for signed-in (`user:*`) tenants; optional otherwise. */
export interface SecretScope {
  tenantId: string;
  /** Principal that initiated this secret mutation, stamped into the audit
   *  log (SEC-4). Optional: system-initiated calls (token refresh, eviction)
   *  leave it unset; user-facing routes populate it from `req.principal`. */
  actorId?: string;
}

/**
 * Tenant policy:
 *   - `user:<sha>`  → signed-in personal workspace; persistent, KMS-encrypted
 *   - `ws:<uuid>`   → shared workspace (ADR 0015); same persistent, KMS-encrypted
 *                     posture — a team's BYOK secrets MUST survive + stay wrapped
 *   - `anon:<sid>`  → anonymous; ephemeral, never persisted — unless
 *                     OPENWOP_BYOK_ANON_PERSIST=on (ADR 1202): encrypted
 *                     tenant rows with an expiry
 *   - anything else (`demo`, conformance) → flat path (legacy)
 */
function isSignedInTenant(tenantId: string | undefined): tenantId is string {
  return (
    typeof tenantId === 'string' && (tenantId.startsWith('user:') || tenantId.startsWith('ws:'))
  );
}

/** Per-tenant decrypt cache (keyed by tenantId + ref). Bounded — see SEC-1. */
const tenantPlaintextCache = new BoundedSecretCache(SECRET_CACHE_TTL_MS, SECRET_CACHE_CAP);
const tenantCachePrefix = (tenantId: string) => `${tenantId}::`;
const tenantCacheKey = (tenantId: string, ref: string) => `${tenantCachePrefix(tenantId)}${ref}`;

/**
 * Storage/cache key for the LEGACY flat path (no KMS, no ephemeral). (2026-07
 * vuln-scan M3) When a caller scope carries a tenantId, the key is tenant-prefixed
 * (`${tenantId}::${ref}`, matching `tenantCacheKey`'s convention) so two tenants
 * storing the same ref are ISOLATED — the prior code keyed by bare `ref`, silently
 * dropping the tenant and letting non-`user:`/`ws:` tenants read each other's secrets.
 * A SCOPELESS call (host-global refs — `loadSecretsFromEnv`/`sealHostSecret`) keeps
 * the bare-ref key, so host config stays in the global namespace.
 */
const flatKey = (credentialRef: string, scope?: SecretScope): string => {
  // GRADE-PASS 2026-07-17 (DATA-8): on the UNSCOPED (host-global) path the raw
  // ref IS the storage key — a crafted ref containing '::' would byte-collide
  // with another tenant's prefixed key, letting a host-bucket caller reach a
  // tenant's flat-path secrets. No legitimate host ref contains '::' (the host
  // listing filter has always excluded them), so refuse outright.
  if (!scope?.tenantId && credentialRef.includes('::')) {
    throw new Error(`credentialRef must not contain '::' (reserved tenant-prefix separator): ${credentialRef}`);
  }
  return scope?.tenantId ? `${scope.tenantId}::${credentialRef}` : credentialRef;
};

/**
 * Wire the resolver to the storage backend + master-key location.
 * Called once at boot from index.ts.
 */
export function configureSecretResolver(input: { storage: Storage; dataDir: string }): void {
  backend = input.storage;
  masterKeyPath = resolve(input.dataDir, '.byok-master-key');
  // Load the local keyring at boot so we crash fast on a misconfigured env var
  // (malformed key, malformed or colliding key id — ADR 1183), rather than at
  // first-secret-write.
  loadKeyring(masterKeyPath);
}

function requireConfigured(): { storage: Storage; keyring: LocalKeyring } {
  if (!backend || !masterKeyPath) {
    throw new Error('secretResolver not configured — call configureSecretResolver() at boot.');
  }
  return { storage: backend, keyring: loadKeyring(masterKeyPath) };
}

/** ADR 1183 — the local keyring, for the re-wrap job. Throws when unconfigured. */
export function getLocalKeyring(): LocalKeyring {
  return requireConfigured().keyring;
}

/** ADR 1183 — drop cached plaintext for a flat-path storage key after the re-wrap
 *  job replaced its ciphertext (the plaintext is unchanged, so this is hygiene). */
export function invalidateFlatSecretCache(storageKey: string): void {
  plaintextCache.delete(storageKey);
}

/**
 * Seal / open a HOST-GLOBAL secret with the BYOK master key (AES-256-GCM).
 *
 * Unlike `setSecret`/`resolveSecret` (which are TENANT-scoped, keyed by
 * credentialRef + SecretScope), these are for operator/host-level config that
 * has no tenant — e.g. a provider's OAuth *client* secret (ADR 0024 § host-managed
 * OAuth client config). The caller persists the returned `EncryptedRecord`
 * itself (e.g. in a DurableCollection row); the plaintext never lands in storage.
 * This keeps the BYOK envelope the single owner of encrypt-at-rest — callers
 * compose it rather than re-deriving the master key.
 *
 * `binding` is the row the record will be stored in (ADR 1183 review): the
 * ciphertext only opens again when read back from that same row, and the
 * re-wrap job re-encrypts it with the same binding.
 */
export function sealHostSecret(plaintext: string, binding: LocalKeyBinding): EncryptedRecord {
  const { keyring } = requireConfigured();
  return encrypt(plaintext, keyring, binding);
}

/** Reverse `sealHostSecret` for the row the record was read from. Throws on
 *  tamper / wrong key / wrong row — callers that must fail closed (resolve to
 *  "unconfigured") should catch and treat as absent. */
export function openHostSecret(record: EncryptedRecord, binding: LocalKeyBinding): string {
  const { keyring } = requireConfigured();
  return decrypt(record, keyring, binding);
}

/**
 * Bulk-load secrets from OPENWOP_BOOT_SECRETS at boot. Reads a JSON
 * object `{credentialRef: value}` and upserts each into storage. Useful
 * for conformance / scripted test environments that want a known set
 * of refs without going through the wizard. (Legacy alias
 * OPENWOP_SAMPLE_SECRETS still honored for existing deploys.)
 *
 * Returns the count of secrets loaded.
 */
export async function loadSecretsFromEnv(): Promise<number> {
  const raw = process.env.OPENWOP_BOOT_SECRETS ?? process.env.OPENWOP_SAMPLE_SECRETS;
  if (!raw) return 0;
  // PARSE and WRITE are reported separately, and this is load-bearing.
  //
  // One `try` used to wrap both, so ANY `setSecret` throw surfaced as
  // "OPENWOP_BOOT_SECRETS parse failed" — telling an operator with perfectly valid
  // JSON that their JSON was broken. The throw that actually fires in practice is
  // ephemeral mode's `setSecret in ephemeral mode requires scope.tenantId` (these
  // writes are scopeless by design), so under `OPENWOP_BYOK_EPHEMERAL=true` every
  // boot secret silently fails and the log points at the one thing that is fine.
  //
  // The shared catch also discarded `count`, so a failure on secret 3 of 5
  // returned 0 and hid the two that DID land — an under-report that reads as
  // "nothing loaded" while storage says otherwise.
  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(raw) as Record<string, string>;
  } catch (err) {
    log.warn('OPENWOP_BOOT_SECRETS parse failed; secrets disabled', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }

  let count = 0;
  const failed: string[] = [];
  for (const [ref, value] of Object.entries(parsed)) {
    try {
      await setSecret(ref, value);
      count++;
    } catch (err) {
      // Per-secret, so one bad ref cannot mask the rest. The REF is logged, never
      // the value.
      failed.push(ref);
      log.error('OPENWOP_BOOT_SECRETS: could not store secret', {
        credentialRef: ref,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (failed.length > 0) {
    log.warn('OPENWOP_BOOT_SECRETS: some secrets were NOT stored', {
      stored: count,
      failed: failed.length,
      failedRefs: failed,
    });
  } else {
    log.info('loaded BYOK secrets from env', { count });
  }
  return count;
}

export async function resolveSecret(credentialRef: string, scope?: SecretScope): Promise<string | null> {
  // Signed-in tenant: KMS-encrypted tenant-scoped storage.
  if (isSignedInTenant(scope?.tenantId)) {
    return resolveTenantSecret(scope!.tenantId, credentialRef);
  }

  if (anonPersistLane(scope?.tenantId)) {
    return resolveAnonPersistedSecret(scope!.tenantId, credentialRef);
  }

  if (ephemeralEnabled()) {
    if (!scope?.tenantId) {
      // In ephemeral mode the caller MUST provide a scope. Without
      // tenantId we'd have to fall back to a global map, which would
      // share secrets across tenants — exactly the leak we're closing.
      log.warn('resolveSecret called without scope in ephemeral mode', { credentialRef });
      return null;
    }
    return ephemeralBucket(scope.tenantId).get(credentialRef) ?? null;
  }

  // (2026-07 vuln-scan M3) The flat path is now keyed by `${tenantId}::${ref}` for a
  // scoped caller (was: bare `ref`, which leaked secrets across non-user/-ws tenants).
  // UPGRADE NOTE: a self-host on the local-AES flat posture (no KMS, no ephemeral) with
  // EXISTING scoped secrets must re-enter them once — an automatic bare-key fallback is
  // deliberately NOT done, because a bare-keyed row is indistinguishable from a genuine
  // HOST-GLOBAL secret (loadSecretsFromEnv/sealHostSecret), so a fallback would leak
  // host-global secrets to a tenant (a worse regression). The reference deploys
  // (KMS for user:/ws:, ephemeral for anon:, re-seedable demo/conformance) never hit this.
  const key = flatKey(credentialRef, scope);
  const cached = plaintextCache.get(key);
  if (cached !== undefined) return cached;

  const { storage, keyring } = requireConfigured();
  const encryptedJson = await storage.getEncryptedSecret(key);
  if (!encryptedJson) return null;

  try {
    const record = JSON.parse(encryptedJson) as EncryptedRecord;
    // Bound to this row's storage key (ADR 1183 review, like the KMS M2 binding):
    // a v2 record copied from another ref or tenant fails authentication here.
    const plaintext = decrypt(record, keyring, byokSecretsBinding(key));
    plaintextCache.set(key, plaintext);
    return plaintext;
  } catch (err) {
    // Fails CLOSED (the ref reads as unresolvable, never as an empty secret) and
    // LOUD: the typed ADR 1183 code says whether a key is missing
    // (`unknown_key_id`), reused (`key_mismatch`) or the row is damaged. The
    // message names key ids only.
    log.error('failed to decrypt BYOK secret', {
      credentialRef,
      code: err instanceof LocalKeyDecryptError ? err.code : 'malformed_record',
      ...(err instanceof LocalKeyDecryptError && err.kid ? { keyId: err.kid } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function resolveTenantSecret(tenantId: string, credentialRef: string): Promise<string | null> {
  const cacheKey = tenantCacheKey(tenantId, credentialRef);
  const cached = tenantPlaintextCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (!isKmsConfigured()) {
    log.warn('signed-in tenant secret requested but KMS not configured', { tenantId, credentialRef });
    return null;
  }

  const { storage } = requireConfigured();
  const encryptedJson = await storage.getTenantSecret(tenantId, credentialRef);
  if (!encryptedJson) return null;

  try {
    const record = JSON.parse(encryptedJson) as KmsEncryptedRecord;
    // v3 AAD is reconstructed from the row's OWN (tenant, ref) — a storage misroute
    // that returned another tenant's row fails the GCM auth-tag check (M2).
    const plaintext = await kmsDecrypt(record, { tenantId, credentialRef });
    tenantPlaintextCache.set(cacheKey, plaintext);
    return plaintext;
  } catch (err) {
    log.error('failed to KMS-decrypt tenant secret', {
      tenantId, credentialRef,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Persist a new (or updated) secret. Called by POST /v1/host/openwop-app/byok/secrets. */
export async function setSecret(credentialRef: string, value: string, scope?: SecretScope): Promise<void> {
  if (isSignedInTenant(scope?.tenantId)) {
    if (!isKmsConfigured()) {
      throw new Error('signed-in tenant cannot set secret: KMS not configured');
    }
    const { storage } = requireConfigured();
    const record = await kmsEncrypt(value, { tenantId: scope!.tenantId, credentialRef });
    await storage.upsertTenantSecret(
      scope!.tenantId,
      credentialRef,
      JSON.stringify(record),
      new Date().toISOString(),
    );
    tenantPlaintextCache.set(tenantCacheKey(scope!.tenantId, credentialRef), value);
    // Audit the mutation (SEC-4) — credentialRef is a NAME, never the value;
    // `actor` is the initiating principal (undefined for system-initiated calls).
    log.info('secret_set', { tenantId: scope!.tenantId, credentialRef, tier: 'kms', actor: scope?.actorId });
    return;
  }

  if (anonPersistLane(scope?.tenantId)) {
    await setAnonPersistedSecret(scope!.tenantId, credentialRef, value, scope?.actorId);
    return;
  }

  if (ephemeralEnabled()) {
    if (!scope?.tenantId) {
      throw new Error('setSecret in ephemeral mode requires scope.tenantId');
    }
    ephemeralBucket(scope.tenantId).set(credentialRef, value);
    log.info('secret_set', { tenantId: scope.tenantId, credentialRef, tier: 'ephemeral', actor: scope.actorId });
    return;
  }
  const { storage, keyring } = requireConfigured();
  const key = flatKey(credentialRef, scope);
  const record = encrypt(value, keyring, byokSecretsBinding(key));
  await storage.upsertEncryptedSecret(key, JSON.stringify(record), new Date().toISOString());
  plaintextCache.set(key, value);
  log.info('secret_set', { credentialRef, tenantId: scope?.tenantId, tier: 'local-aes', actor: scope?.actorId });
}

/** Remove a secret. Called by DELETE /v1/host/openwop-app/byok/secrets/:ref. */
export async function removeSecret(credentialRef: string, scope?: SecretScope): Promise<void> {
  if (isSignedInTenant(scope?.tenantId)) {
    const { storage } = requireConfigured();
    await storage.deleteTenantSecret(scope!.tenantId, credentialRef);
    tenantPlaintextCache.delete(tenantCacheKey(scope!.tenantId, credentialRef));
    log.info('secret_removed', { tenantId: scope!.tenantId, credentialRef, tier: 'kms', actor: scope?.actorId });
    return;
  }
  if (anonPersistLane(scope?.tenantId)) {
    const { storage } = requireConfigured();
    await storage.deleteTenantSecret(scope!.tenantId, credentialRef);
    tenantPlaintextCache.delete(tenantCacheKey(scope!.tenantId, credentialRef));
    log.info('secret_removed', { tenantId: scope!.tenantId, credentialRef, tier: 'anon-persist', actor: scope?.actorId });
    return;
  }
  if (ephemeralEnabled()) {
    if (!scope?.tenantId) throw new Error('removeSecret in ephemeral mode requires scope.tenantId');
    ephemeralBucket(scope.tenantId).delete(credentialRef);
    log.info('secret_removed', { tenantId: scope.tenantId, credentialRef, tier: 'ephemeral', actor: scope.actorId });
    return;
  }
  const { storage } = requireConfigured();
  const key = flatKey(credentialRef, scope);
  await storage.deleteSecret(key);
  plaintextCache.delete(key);
  // ADR 1190 grade ENV-2 — a quarantined original of this secret goes with it.
  await eraseSecretEnvelopeQuarantine(storage, BYOK_SECRETS_STORE, key);
  log.info('secret_removed', { credentialRef, tenantId: scope?.tenantId, tier: 'local-aes', actor: scope?.actorId });
}

/**
 * ADR 1190 grade ENV-2 — tenant teardown erases the `secret-envelope` quarantine
 * rows of the tenant's flat `<tenant>::<ref>` secrets. Registered as a tenant
 * purge hook, so every teardown lane (account delete, the anon retention sweep)
 * runs it inside `purgeTenantHostExt`, on the same storage that walk uses (the
 * quarantine rows are host_ext_kv rows). Idempotent and tenant-scoped.
 */
export async function purgeTenantSecretQuarantine(tenantId: string): Promise<number> {
  if (!keyableTenant(tenantId)) return 0;
  return eraseTenantSecretEnvelopeQuarantine(hostExtStorage(), tenantId);
}

registerTenantPurgeHook('byok-secret-envelope-quarantine', purgeTenantSecretQuarantine);
// ENV-N4 — a raw host-global kv prefix, not a host-extension collection.
declarePurgeHook({ id: 'byok-secret-envelope-quarantine', owner: 'byok', covers: ['external:secret-envelope-quarantine'],
  description: "The ADR 1190 migration's kept originals of the tenant's secrets, raw kv rows secret-envelope-quarantine:<store>:<key>" });

/**
 * ADR 1190 grade ENV-2 — erase the quarantined original of a deleted secret in
 * another local-ciphertext store (the host OAuth client store). No-op before
 * the resolver is configured.
 */
export async function eraseSecretQuarantineFor(store: string, key: string): Promise<void> {
  const storage = __hostExtStorage() ?? backend;
  if (storage) await eraseSecretEnvelopeQuarantine(storage, store, key);
}

/** Return all stored credentialRefs for the given scope. NEVER returns values. */
export async function listSecretRefs(scope?: SecretScope): Promise<readonly string[]> {
  if (isSignedInTenant(scope?.tenantId)) {
    const { storage } = requireConfigured();
    return storage.listTenantSecretRefs(scope!.tenantId);
  }
  if (anonPersistLane(scope?.tenantId)) {
    const { storage } = requireConfigured();
    return storage.listTenantSecretRefs(scope!.tenantId);
  }
  if (ephemeralEnabled()) {
    if (!scope?.tenantId) return [];
    return Array.from(ephemeralBucket(scope.tenantId).keys());
  }
  const { storage } = requireConfigured();
  const all = await storage.listSecretRefs();
  // (2026-07 vuln-scan M3) A scoped caller sees ONLY its own tenant-prefixed refs
  // (stripped back to the bare ref) — never another tenant's ref NAMES. Flat/demo
  // scale, so an in-memory filter is correct + avoids a storage prefix-scan.
  if (scope?.tenantId) {
    const prefix = `${scope.tenantId}::`;
    return all.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }
  // Scopeless (host-global/admin) — the un-prefixed refs only.
  return all.filter((k) => !k.includes('::'));
}

/**
 * Migrate an anon tenant's in-memory ephemeral secrets into the user
 * tenant's KMS-encrypted persistent store. Called by the anon→user
 * migration handler after Firebase Auth sign-in.
 *
 * Returns `{ migrated, failed }`. Per-entry failures (KMS API blip,
 * network error) re-insert the value into the source bucket so a
 * later retry can pick them up; successfully-migrated entries are
 * dropped from the source. This avoids the partial-loss window
 * flagged in code-review MEDIUM #3.
 *
 * Throws if KMS isn't configured (signed-in writes require KMS) —
 * callers should gate on `isKmsConfigured()` first.
 */
export async function migrateEphemeralSecretsToTenant(
  fromAnonTenantId: string,
  toUserTenantId: string,
): Promise<{ migrated: number; failed: number }> {
  if (!ephemeralEnabled()) return { migrated: 0, failed: 0 };
  if (!isSignedInTenant(toUserTenantId)) {
    throw new Error('migration target must be a signed-in (user:*) tenant');
  }
  const bucket = ephemeralSecrets.get(fromAnonTenantId);
  if (!bucket || bucket.size === 0) return { migrated: 0, failed: 0 };
  const entries = Array.from(bucket.entries());
  let migrated = 0;
  let failed = 0;
  for (const [ref, value] of entries) {
    try {
      await setSecret(ref, value, { tenantId: toUserTenantId });
      bucket.delete(ref);
      migrated++;
    } catch (err) {
      log.warn('per-secret migration failed; left in source bucket for retry', {
        fromAnonTenantId, toUserTenantId, credentialRef: ref,
        error: err instanceof Error ? err.message : String(err),
      });
      failed++;
    }
  }
  // Drop the source bucket only when it's empty (every entry moved).
  if (bucket.size === 0) ephemeralSecrets.delete(fromAnonTenantId);
  return { migrated, failed };
}

/**
 * Drop only the in-process plaintext-cache entries for a tenant.
 * Cheaper companion to `deleteAllSecretsForTenant` for the account-
 * deletion flow where the cascade has already removed the rows.
 */
export function clearTenantSecretCache(tenantId: string): void {
  // Reuse the exact prefix builder the keys are made with, so the wipe delimiter
  // can never drift from the key-builder (SEC-1).
  tenantPlaintextCache.deleteByPrefix(tenantCachePrefix(tenantId));
}

/**
 * Delete every secret owned by `tenantId` — rows + cache. Used when
 * the caller has NOT already wiped the rows via `deleteAllTenantData`
 * (account deletion handles that itself via the storage cascade).
 * Returns the count of rows removed.
 */
export async function deleteAllSecretsForTenant(tenantId: string): Promise<number> {
  if (!backend) {
    throw new Error('secretResolver not configured');
  }
  clearTenantSecretCache(tenantId);
  return backend.deleteAllTenantSecrets(tenantId);
}

/** Wipe one tenant's ephemeral secrets. Called from the daily cleanup
 *  endpoint (P0.5) when an anon session passes its TTL. */
export function clearTenantEphemeralSecrets(tenantId: string): number {
  if (!ephemeralEnabled()) return 0;
  const b = ephemeralSecrets.get(tenantId);
  if (!b) return 0;
  const n = b.size;
  ephemeralSecrets.delete(tenantId);
  return n;
}

/** Wipe ephemeral secrets for any tenant whose id is NOT in `keep`.
 *  Used by the daily cleanup job to GC expired anon sessions in bulk. */
export function clearExpiredEphemeralSecrets(keep: ReadonlySet<string>): number {
  if (!ephemeralEnabled()) return 0;
  let n = 0;
  for (const tenantId of Array.from(ephemeralSecrets.keys())) {
    if (keep.has(tenantId)) continue;
    const bucket = ephemeralSecrets.get(tenantId);
    if (!bucket) continue;
    n += bucket.size;
    ephemeralSecrets.delete(tenantId);
  }
  return n;
}

/** Test affordance — wipe every in-process cache without touching storage. */
export function clearCache(): void {
  plaintextCache.clear();
  tenantPlaintextCache.clear();
  ephemeralSecrets.clear();
}

/** Test affordance — wipe storage AND cache. */
export async function clearAllSecrets(): Promise<void> {
  if (ephemeralEnabled()) {
    ephemeralSecrets.clear();
    return;
  }
  const { storage } = requireConfigured();
  for (const ref of await storage.listSecretRefs()) await storage.deleteSecret(ref);
  plaintextCache.clear();
  tenantPlaintextCache.clear();
}
