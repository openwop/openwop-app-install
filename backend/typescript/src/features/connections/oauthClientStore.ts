/**
 * Host-managed OAuth *client* credentials (ADR 0024 § host-managed OAuth client
 * config). Lets a superadmin operator configure each provider's OAuth app
 * (client id + secret) through the admin UI instead of `OPENWOP_OAUTH_*` env
 * vars — so adding Google / Slack is self-service, no redeploy.
 *
 * Boundary discipline:
 *  - The non-secret metadata (clientId, updatedAt/By) lives in a per-entity
 *    DurableCollection row keyed by provider.
 *  - The client SECRET is sealed with the BYOK envelope (`sealHostSecret`,
 *    AES-256-GCM, host-global — NOT the tenant-scoped setSecret) and stored as
 *    the row's `secret` ciphertext. Plaintext never lands in our store, and is
 *    NEVER returned on any read surface (only `getHostOAuthClient`, the internal
 *    resolver, decrypts it).
 *  - This is host-global config: one row per provider, no tenant axis.
 */

import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { sealHostSecret, openHostSecret, eraseSecretQuarantineFor } from '../../byok/secretResolver.js';
import type { EncryptedRecord, LocalKeyBinding } from '../../byok/encryption.js';
import { isSealedLocalRecord, registerLocalCiphertextStore, type InspectedRow } from '../../byok/localKeyRewrap.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('connections.oauthClientStore');

interface OAuthClientRecord {
  provider: string;
  clientId: string;
  /** The client secret, sealed with the BYOK master key. Never returned. */
  secret: EncryptedRecord;
  /** ADR 1204 — Facebook Login for Business configuration ids (not secret): `read`
   *  for a read-only connect, `write` for the write re-consent. */
  loginConfig?: LoginConfig;
  updatedAt: string;
  updatedBy?: string;
}

/** ADR 1204 — Meta login configuration ids, each a numeric id from the app dashboard. */
export interface LoginConfig { read?: string; write?: string }

/** A login configuration id is numeric; anything else is refused at save. */
export function validLoginConfigId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9]{1,32}$/.test(v);
}

/** What a read surface may expose — metadata + `configured: true`, NEVER the secret. */
export interface OAuthClientConfigSummary {
  provider: string;
  clientId: string;
  loginConfig?: LoginConfig;
  configured: true;
  updatedAt: string;
  updatedBy?: string;
}

const store = new DurableCollection<OAuthClientRecord>('connections:oauth-client', (r) => r.provider);
declareCollection('connections:oauth-client', { // ADR 1169 P2
  owner: 'connections', description: 'The host OAuth app of one provider: client id, a sealed reference to the client secret, and the last editor', tenantKey: 'host-global', pii: ['updatedBy'], erasure: 'tenant-only', retention: { kind: 'permanent', reason: 'host configuration, one row per provider, overwritten in place' },
});
// Census wave G — declared so the census sees it. Host-global operator config: a tenant-scoped DSAR must not rewrite it (subjectErasure.ts, WF-TWIN-3), so no eraser reaches it; REVIEWED_EXEMPT in the census (user decision 2026-11-30).
declarePiiFields('connections:oauth-client', ['updatedBy'], { maskGloballyByFieldName: false });

/** Upsert a provider's host OAuth client (idempotent — keyed by provider id). */
export async function setHostOAuthClient(input: {
  provider: string;
  clientId: string;
  clientSecret: string;
  loginConfig?: LoginConfig;
  updatedBy?: string;
}): Promise<void> {
  const lc = input.loginConfig && (input.loginConfig.read || input.loginConfig.write)
    ? { ...(input.loginConfig.read ? { read: input.loginConfig.read } : {}), ...(input.loginConfig.write ? { write: input.loginConfig.write } : {}) }
    : undefined;
  const record: OAuthClientRecord = {
    provider: input.provider,
    clientId: input.clientId,
    secret: sealHostSecret(input.clientSecret, secretBinding(input.provider)),
    ...(lc ? { loginConfig: lc } : {}),
    updatedAt: new Date().toISOString(),
    ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
  };
  await store.put(record);
}

const STORE_NAME = 'connections:oauth-client';

/** ADR 1183 review — the row identity a provider's sealed secret is bound to.
 *  Seal, open and the re-wrap job all use this one function. */
const secretBinding = (provider: string): LocalKeyBinding => ({ store: STORE_NAME, key: provider });

/**
 * Resolve the host-configured OAuth client for a provider, or `null`.
 * Fails CLOSED: a decrypt failure (corruption / rotated master key) returns
 * `null` so the provider falls back to env / reads as unconfigured — never a
 * thrown 500 mid-authorize.
 */
export async function getHostOAuthClient(
  provider: string,
): Promise<{ clientId: string; clientSecret: string } | null> {
  const record = await store.get(provider);
  if (!record) return null;
  try {
    return { clientId: record.clientId, clientSecret: openHostSecret(record.secret, secretBinding(provider)) };
  } catch {
    return null;
  }
}

/** ADR 1204 — the provider's login configuration ids, or null when none is set. */
export async function getHostOAuthLoginConfig(provider: string): Promise<LoginConfig | null> {
  return (await store.get(provider))?.loginConfig ?? null;
}

/** List configured providers as metadata summaries — the secret is never included. */
export async function listHostOAuthClients(): Promise<OAuthClientConfigSummary[]> {
  return (await store.list()).map((r) => ({
    provider: r.provider,
    clientId: r.clientId,
    ...(r.loginConfig ? { loginConfig: r.loginConfig } : {}),
    configured: true as const,
    updatedAt: r.updatedAt,
    ...(r.updatedBy ? { updatedBy: r.updatedBy } : {}),
  }));
}

/** Remove a provider's host OAuth client. Returns whether it existed. After
 *  this the provider falls back to env vars (or reads as unconfigured). */
export async function deleteHostOAuthClient(provider: string): Promise<boolean> {
  const existed = await store.delete(provider);
  // ADR 1190 grade ENV-2 — a quarantined original of this client secret goes with it.
  await eraseSecretQuarantineFor(STORE_NAME, provider);
  return existed;
}

/**
 * ADR 1183 — expose this collection to the local-key re-wrap job: every row's
 * `secret` is a local-key ciphertext. The swap is the collection's real
 * cross-instance compare-and-swap against the exact row bytes read, so an
 * operator saving a new client secret mid-re-wrap always wins. Only `secret`
 * changes. Called once at boot (index.ts), explicitly, so the store can never
 * be missed because of import order.
 *
 * ADR 1190 review — the token is the row's RAW stored bytes, so `inspect` can
 * tell a damaged row (not JSON, or a `secret` that is not a sealed record) from
 * a missing one, and `restore` can put back the exact original bytes over it.
 */
export function registerOAuthClientLocalCiphertextStore(): void {
  registerLocalCiphertextStore<string>({
    name: STORE_NAME,
    binding: secretBinding,
    async listKeys() {
      return (await store.list()).map((r) => r.provider);
    },
    async read(_storage, key) {
      const row = await inspectRow(key);
      // grade-code KEY-3 — a row whose `secret` is not a sealed record (hand-edited,
      // truncated) must not throw a TypeError out of the re-wrap walk or the key
      // census. It holds nothing any key can open, so it reads as absent here (fail
      // closed: never a secret) and is logged by provider name only. `inspect`
      // reports it as malformed for callers that must tell the two apart.
      if (row.state === 'malformed') {
        log.warn('oauth_client_secret_malformed', { provider: key, note: 'skipped; re-enter this client secret' });
        return null;
      }
      return row.state === 'record' ? { record: row.record, token: row.token } : null;
    },
    async inspect(_storage, key) {
      return inspectRow(key);
    },
    async swap(_storage, key, token, next) {
      const row = parseRow(token);
      if (row === null) return false; // a damaged row is never "updated", only restored
      return store.compareAndSwapRaw(key, token, JSON.stringify({ ...row, secret: next }));
    },
    async restore(_storage, key, current, original) {
      return store.compareAndSwapRaw(key, current, original);
    },
  });
}

function parseRow(raw: string): (OAuthClientRecord & Record<string, unknown>) | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as OAuthClientRecord & Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function inspectRow(key: string): Promise<InspectedRow<string>> {
  const raw = await store.getRaw(key);
  if (raw === null) return { state: 'absent' };
  const row = parseRow(raw);
  if (row === null || !isSealedLocalRecord(row.secret)) return { state: 'malformed', token: raw };
  return { state: 'record', record: row.secret, token: raw };
}

/** Test-only: clear the store. */
export async function __resetOAuthClientStore(): Promise<void> {
  await store.__clear();
}
