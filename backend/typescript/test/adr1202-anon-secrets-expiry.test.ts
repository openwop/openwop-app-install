/**
 * ADR 1202 (WS15 SEC-3) — anonymous BYOK secrets persisted with an expiry.
 *
 * Pins, on both adapters (SQLite + pg-mem) and through the resolver:
 *   - OFF (the default) changes nothing: anon secrets stay in the Map, no row;
 *   - ON persists them encrypted (never plaintext) across a restart-equivalent,
 *     under the local key and under the KMS v3 envelope;
 *   - expiry hides a row at once (cache included), then the purge deletes it;
 *   - the sign-in fold carries (destination wins) or drops, never re-keys;
 *   - tenant isolation: another tenant can neither read nor list, and a row
 *     copied to another tenant does not open;
 *   - the D5a write caps; erasure through deleteAllTenantData.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb, DataType } = require('pg-mem') as typeof import('pg-mem');
  const db = newDb();
  db.public.registerFunction({ name: 'strpos', args: [DataType.text, DataType.text], returns: DataType.integer, implementation: (s: string, sub: string) => s.indexOf(sub) + 1 });
  return { pgMemAdapters: db.adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import {
  ANON_LANE_MAX_REFS,
  ANON_LANE_MAX_VALUE_BYTES,
  clearCache,
  configureSecretResolver,
  foldAnonPersistedSecrets,
  listSecretRefs,
  purgeExpiredTenantSecrets,
  removeSecret,
  resolveSecret,
  setSecret,
} from '../src/byok/secretResolver.js';
import { _resetKmsForTesting, configureKmsClient, createLocalAesKmsClient, kmsDecrypt } from '../src/byok/kmsEncryption.js';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-11-30T12:00:00.000Z');

const ENV_KEYS = ['OPENWOP_BYOK_EPHEMERAL', 'OPENWOP_BYOK_ANON_PERSIST', 'OPENWOP_BYOK_ANON_SECRET_TTL_HOURS'] as const;
const savedEnv: Record<string, string | undefined> = {};

function lane(on: boolean): void {
  process.env.OPENWOP_BYOK_EPHEMERAL = 'true';
  if (on) process.env.OPENWOP_BYOK_ANON_PERSIST = 'on';
  else delete process.env.OPENWOP_BYOK_ANON_PERSIST;
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.useRealTimers();
  _resetKmsForTesting();
  clearCache();
});

// ── Storage contract, both adapters ─────────────────────────────────────────

const backendNames = ['sqlite', 'postgres'] as const;
const storages = new Map<(typeof backendNames)[number], Storage>();

beforeAll(async () => {
  storages.set('sqlite', openSqliteStorage(':memory:'));
  storages.set('postgres', await openPostgresStorage('postgres://test/test'));
});
afterAll(async () => {
  for (const s of storages.values()) await s.close();
});

describe.each(backendNames)('storage: tenant-secret expiry (%s)', (name) => {
  it('hides an expired row from every read; a row without expiry is untouched', async () => {
    const s = storages.get(name)!;
    const exp = new Date(T0 + HOUR).toISOString();
    await s.upsertTenantSecret(`anon:exp-${name}`, 'K', '{"r":1}', new Date(T0).toISOString(), exp);
    await s.upsertTenantSecret(`user:keep-${name}`, 'K', '{"r":2}', new Date(T0).toISOString());
    expect(await s.getTenantSecret(`anon:exp-${name}`, 'K')).toBe('{"r":1}');
    expect((await s.getTenantSecretWithExpiry(`anon:exp-${name}`, 'K'))?.expiresAt).toBe(exp);
    expect(await s.listTenantSecretRefs(`anon:exp-${name}`)).toEqual(['K']);

    vi.setSystemTime(T0 + HOUR + 1);
    expect(await s.getTenantSecret(`anon:exp-${name}`, 'K')).toBeNull();
    expect(await s.getTenantSecretWithExpiry(`anon:exp-${name}`, 'K')).toBeNull();
    expect(await s.listTenantSecretRefs(`anon:exp-${name}`)).toEqual([]);
    expect(await s.getTenantSecret(`user:keep-${name}`, 'K')).toBe('{"r":2}');

    // The purge removes the expired row only.
    expect(await s.purgeExpiredTenantSecrets(new Date(T0 + HOUR + 1).toISOString(), 500)).toBe(1);
    expect(await s.deleteAllTenantSecrets(`anon:exp-${name}`)).toBe(0);
    expect(await s.getTenantSecret(`user:keep-${name}`, 'K')).toBe('{"r":2}');
  });

  it('a rewrite without an expiry clears the old one', async () => {
    const s = storages.get(name)!;
    await s.upsertTenantSecret(`user:clr-${name}`, 'K', '{"r":1}', new Date(T0).toISOString(), new Date(T0 + HOUR).toISOString());
    await s.upsertTenantSecret(`user:clr-${name}`, 'K', '{"r":2}', new Date(T0).toISOString());
    vi.setSystemTime(T0 + 2 * HOUR);
    expect(await s.getTenantSecret(`user:clr-${name}`, 'K')).toBe('{"r":2}');
  });

  it('erasure: deleteAllTenantData removes an anonymous secret row', async () => {
    const s = storages.get(name)!;
    await s.upsertTenantSecret(`anon:erase-${name}`, 'K', '{"r":1}', new Date(T0).toISOString(), new Date(T0 + HOUR).toISOString());
    const res = await s.deleteAllTenantData(`anon:erase-${name}`);
    expect(res.secrets).toBe(1);
    expect(await s.deleteAllTenantSecrets(`anon:erase-${name}`)).toBe(0);
  });

  // Grade fix ANS-1 — the purge deletes at most `limit` rows. The Postgres
  // delete used to match `tenant_id = ANY(..) AND credential_ref = ANY(..)`,
  // the cross product of the picked batch, so picking (A,K1) and (B,K2) also
  // deleted (A,K2) and (B,K1). Insertion order makes the first batch exactly
  // that diagonal on pg-mem.
  it('the purge deletes exactly the picked batch, never more than the limit', async () => {
    const s = storages.get(name)!;
    const created = new Date(T0).toISOString();
    const exp = new Date(T0 + HOUR).toISOString();
    const a = `anon:pa-${name}`;
    const b = `anon:pb-${name}`;
    await s.upsertTenantSecret(a, 'K1', '{"r":1}', created, exp);
    await s.upsertTenantSecret(b, 'K2', '{"r":2}', created, exp);
    await s.upsertTenantSecret(a, 'K2', '{"r":3}', created, exp);
    await s.upsertTenantSecret(b, 'K1', '{"r":4}', created, exp);
    const at = new Date(T0 + HOUR + 1).toISOString();
    expect(await s.purgeExpiredTenantSecrets(at, 2)).toBe(2);
    expect(await s.purgeExpiredTenantSecrets(at, 2)).toBe(2);
    expect(await s.purgeExpiredTenantSecrets(at, 2)).toBe(0);
  });
});

// ── Resolver lane ───────────────────────────────────────────────────────────

let dataDir: string;
let dbPath: string;
let storage: Storage;

function boot(): void {
  storage = openSqliteStorage(dbPath);
  configureSecretResolver({ storage, dataDir });
}
async function restart(): Promise<void> {
  // Restart-equivalent: drop every in-process cache, close and reopen the store.
  clearCache();
  await storage.close();
  boot();
}

describe('resolver: anonymous persisted lane', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'openwop-adr1202-'));
    dbPath = join(dataDir, 'db.sqlite');
    boot();
  });
  afterEach(async () => {
    await storage.close();
  });

  it('OFF (default): anonymous secrets stay in memory, no row is written, a restart loses them', async () => {
    lane(false);
    await setSecret('OPENAI_API_KEY', 'sk-off', { tenantId: 'anon:off' });
    expect(await resolveSecret('OPENAI_API_KEY', { tenantId: 'anon:off' })).toBe('sk-off');
    expect(await storage.listTenantSecretRefs('anon:off')).toEqual([]);
    expect(await storage.listSecretRefs()).toEqual([]);
    await restart();
    expect(await resolveSecret('OPENAI_API_KEY', { tenantId: 'anon:off' })).toBeNull();
  });

  it('ON without ephemeral mode has no effect (the flat path, unchanged)', async () => {
    process.env.OPENWOP_BYOK_ANON_PERSIST = 'on';
    delete process.env.OPENWOP_BYOK_EPHEMERAL;
    await setSecret('K', 'v', { tenantId: 'anon:flat' });
    expect(await storage.listTenantSecretRefs('anon:flat')).toEqual([]);
    expect(await storage.listSecretRefs()).toEqual(['anon:flat::K']);
  });

  it('ON, local key: persists encrypted across a restart-equivalent', async () => {
    lane(true);
    await setSecret('OPENAI_API_KEY', 'sk-local-plaintext', { tenantId: 'anon:p' });
    const row = await storage.getTenantSecretWithExpiry('anon:p', 'OPENAI_API_KEY');
    expect(row).not.toBeNull();
    expect(row!.encryptedRecord).not.toContain('sk-local-plaintext');
    expect(JSON.parse(row!.encryptedRecord)).toMatchObject({ v: 2 });
    expect(row!.expiresAt).toBe(new Date(T0 + 24 * HOUR).toISOString());
    await restart();
    expect(await resolveSecret('OPENAI_API_KEY', { tenantId: 'anon:p' })).toBe('sk-local-plaintext');
    expect(await listSecretRefs({ tenantId: 'anon:p' })).toEqual(['OPENAI_API_KEY']);
  });

  it('ON, KMS: persists as a v3 envelope across a restart-equivalent; an unbound v2 record is refused', async () => {
    lane(true);
    const kmsKey = randomBytes(32);
    configureKmsClient(createLocalAesKmsClient(kmsKey, 'test/local-aes'));
    await setSecret('K', 'sk-kms-plaintext', { tenantId: 'anon:k' });
    const row = await storage.getTenantSecretWithExpiry('anon:k', 'K');
    expect(row!.encryptedRecord).not.toContain('sk-kms-plaintext');
    expect(JSON.parse(row!.encryptedRecord)).toMatchObject({ v: 3 });
    await restart();
    const kms = createLocalAesKmsClient(kmsKey, 'test/local-aes');
    configureKmsClient(kms);
    expect(await resolveSecret('K', { tenantId: 'anon:k' })).toBe('sk-kms-plaintext');

    // Review M4 — a genuine legacy v2 KMS record (no AAD, so portable between
    // tenants) planted on the lane does not open, though kmsDecrypt would open it.
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    const ct = Buffer.concat([cipher.update('planted', 'utf-8'), cipher.final()]);
    const v2 = { v: 2 as const, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64'), wrappedDek: (await kms.encrypt(dek)).toString('base64'), kmsKeyName: 'test/local-aes' };
    expect(await kmsDecrypt(v2, { tenantId: 'anon:k', credentialRef: 'P' })).toBe('planted');
    await storage.upsertTenantSecret('anon:k', 'P', JSON.stringify(v2), new Date(T0).toISOString(), new Date(T0 + HOUR).toISOString());
    expect(await resolveSecret('P', { tenantId: 'anon:k' })).toBeNull();
  });

  it('expiry hides the secret immediately (cache included), then the sweep purges the row', async () => {
    lane(true);
    process.env.OPENWOP_BYOK_ANON_SECRET_TTL_HOURS = '1';
    await setSecret('K', 'v', { tenantId: 'anon:e' });
    expect(await resolveSecret('K', { tenantId: 'anon:e' })).toBe('v'); // cached now
    vi.setSystemTime(T0 + HOUR + 1); // past the row's expiry
    expect(await resolveSecret('K', { tenantId: 'anon:e' })).toBeNull();
    expect(await listSecretRefs({ tenantId: 'anon:e' })).toEqual([]);
    expect(await purgeExpiredTenantSecrets(storage)).toBe(1);
    expect(await storage.deleteAllTenantSecrets('anon:e')).toBe(0);
  });

  it('the cache never outlives the row (expiry inside the 5-minute cache window)', async () => {
    lane(true);
    process.env.OPENWOP_BYOK_ANON_SECRET_TTL_HOURS = '1';
    await setSecret('K', 'v', { tenantId: 'anon:c' });
    vi.setSystemTime(T0 + HOUR - 60_000);
    // A cache miss (the write-time entry aged out) re-reads and re-caches, 1 min before expiry.
    expect(await resolveSecret('K', { tenantId: 'anon:c' })).toBe('v');
    vi.setSystemTime(T0 + HOUR + 1); // 1 min later: still inside the 5-min cache TTL
    expect(await resolveSecret('K', { tenantId: 'anon:c' })).toBeNull();
  });

  it('tenant isolation: another anonymous tenant cannot read, list, or open a copied row', async () => {
    lane(true);
    await setSecret('K', 'mine', { tenantId: 'anon:a' });
    expect(await resolveSecret('K', { tenantId: 'anon:b' })).toBeNull();
    expect(await listSecretRefs({ tenantId: 'anon:b' })).toEqual([]);
    const row = await storage.getTenantSecretWithExpiry('anon:a', 'K');
    await storage.upsertTenantSecret('anon:b', 'K', row!.encryptedRecord, new Date(T0).toISOString(), row!.expiresAt ?? undefined);
    expect(await resolveSecret('K', { tenantId: 'anon:b' })).toBeNull();
    expect(await resolveSecret('K', { tenantId: 'anon:a' })).toBe('mine');
  });

  it('remove deletes the row and the cached plaintext', async () => {
    lane(true);
    await setSecret('K', 'v', { tenantId: 'anon:r' });
    await removeSecret('K', { tenantId: 'anon:r' });
    expect(await resolveSecret('K', { tenantId: 'anon:r' })).toBeNull();
    expect(await storage.deleteAllTenantSecrets('anon:r')).toBe(0);
  });

  it('D5a: caps value size and live ref count; re-setting an existing ref is allowed', async () => {
    lane(true);
    await expect(setSecret('BIG', 'x'.repeat(ANON_LANE_MAX_VALUE_BYTES + 1), { tenantId: 'anon:cap' })).rejects.toMatchObject({ code: 'validation_error' });
    for (let i = 0; i < ANON_LANE_MAX_REFS; i++) await setSecret(`R${i}`, 'v', { tenantId: 'anon:cap' });
    await expect(setSecret('ONE_MORE', 'v', { tenantId: 'anon:cap' })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(setSecret('R0', 'v2', { tenantId: 'anon:cap' })).resolves.toBeUndefined();
    expect(await resolveSecret('R0', { tenantId: 'anon:cap' })).toBe('v2');
  });

  it('ANS-2: concurrent first writes cannot leave the tenant over the cap', async () => {
    lane(true);
    const t = { tenantId: 'anon:race' };
    for (let i = 0; i < ANON_LANE_MAX_REFS - 1; i++) await setSecret(`R${i}`, 'v', t);
    const results = await Promise.allSettled(['X1', 'X2', 'X3'].map((ref) => setSecret(ref, 'v', t)));
    const refs = await storage.listTenantSecretRefs('anon:race');
    expect(refs.length).toBeLessThanOrEqual(ANON_LANE_MAX_REFS);
    ['X1', 'X2', 'X3'].forEach((ref, i) => {
      // A refused write left no row behind; an accepted one is stored.
      expect(refs.includes(ref), ref).toBe(results[i]!.status === 'fulfilled');
    });
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'validation_error' });
  });

  it('fold with KMS: carries refs the user lacks, keeps the user\'s own (destination wins), leaves no anon row to re-key', async () => {
    lane(true);
    configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
    await setSecret('SHARED', 'users-own', { tenantId: 'user:u' });
    await setSecret('SHARED', 'planted-by-anon', { tenantId: 'anon:f' });
    await setSecret('NEW', 'anon-new', { tenantId: 'anon:f' });

    const out = await foldAnonPersistedSecrets('anon:f', 'user:u');
    expect(out).toEqual({ migrated: 1, skipped: 1, failed: 0, dropped: 1 });
    // The route then runs the generic fold; nothing secret is left for it to move.
    await storage.reassignTenant('anon:f', 'user:u');
    clearCache();
    expect(await resolveSecret('SHARED', { tenantId: 'user:u' })).toBe('users-own');
    expect(await resolveSecret('NEW', { tenantId: 'user:u' })).toBe('anon-new');
    expect(await storage.deleteAllTenantSecrets('anon:f')).toBe(0);
    // Carried rows are the user's own now: no expiry.
    expect((await storage.getTenantSecretWithExpiry('user:u', 'NEW'))?.expiresAt).toBeNull();
  });

  it('fold without KMS: drops every anonymous row (the user tenant cannot hold secrets)', async () => {
    lane(true);
    await setSecret('K', 'v', { tenantId: 'anon:nk' });
    const out = await foldAnonPersistedSecrets('anon:nk', 'user:nk');
    expect(out).toEqual({ migrated: 0, skipped: 0, failed: 0, dropped: 1 });
    expect(await storage.deleteAllTenantSecrets('anon:nk')).toBe(0);
    expect(await storage.listTenantSecretRefs('user:nk')).toEqual([]);
  });
});
