/**
 * ADR 1190 — the Postgres scenario shared by the pg-mem test and the live
 * Postgres test, so both backends are held to the same assertions.
 *
 * The caller opens the Storage. This drives the REAL resolver, the REAL
 * `secret-envelope` job and the REAL ADR 1164 runner against it, and returns
 * nothing: every check is an `expect`.
 */
import { expect } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Storage } from '../../src/storage/storage.js';
import * as enc from '../../src/byok/encryption.js';
import * as resolver from '../../src/byok/secretResolver.js';
import * as rewrap from '../../src/byok/localKeyRewrap.js';
import * as runner from '../../src/host/backfill/backfillRunner.js';
import * as mig from '../../src/byok/secretEnvelopeMigration.js';

const KEY = '5a'.repeat(32);

function legacyV1(plaintext: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf-8'), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') });
}

/**
 * `prefix` makes the rows unique per run. The job walks the WHOLE `__global__`
 * partition, so on a live database use a scratch one: an unrelated legacy row
 * no key here opens would (correctly) block the job.
 */
export async function runSecretEnvelopeScenario(storage: Storage, prefix: string): Promise<void> {
  const env = ['OPENWOP_BYOK_ENCRYPTION_KEY', 'OPENWOP_BYOK_ENCRYPTION_KEY_ID', 'OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS', 'OPENWOP_BYOK_EPHEMERAL'] as const;
  const saved = Object.fromEntries(env.map((k) => [k, process.env[k]]));
  const dir = mkdtempSync(join(tmpdir(), 'owp-adr1190-pg-'));
  const hostRef = `${prefix}-host`;
  const tenantA = `${prefix}-a`;
  const tenantB = `${prefix}-b`;
  try {
    process.env.OPENWOP_BYOK_ENCRYPTION_KEY = KEY;
    delete process.env.OPENWOP_BYOK_ENCRYPTION_KEY_ID;
    delete process.env.OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.OPENWOP_BYOK_EPHEMERAL;
    enc.resetCachedMasterKey();
    resolver.clearCache();
    resolver.configureSecretResolver({ storage, dataDir: dir });
    rewrap.__resetLocalCiphertextStoresForTests(); // byok_secrets only: no host-ext collection here
    runner.__resetBackfillsForTests();
    await storage.setAppMeta(runner.stateKey(mig.SECRET_ENVELOPE_JOB_ID), JSON.stringify({ id: mig.SECRET_ENVELOPE_JOB_ID, status: 'pending' }));

    const now = new Date().toISOString();
    await storage.upsertEncryptedSecret(hostRef, legacyV1('pg-plain-host-31'), now);
    await storage.upsertEncryptedSecret(`${tenantA}::openai`, legacyV1('pg-plain-a-32'), now);
    await storage.upsertEncryptedSecret(`${tenantB}::openai`, legacyV1('pg-plain-b-33'), now);

    // Read fallback before the job.
    expect(await resolver.resolveSecret('openai', { tenantId: tenantA })).toBe('pg-plain-a-32');
    expect(await mig.countLegacyFlatSecrets(storage)).toBeGreaterThanOrEqual(3);

    // Re-wrap through the runner, two rows per batch.
    mig.registerSecretEnvelopeBackfill({});
    const job = runner.listRegisteredBackfills().find((j) => j.id === mig.SECRET_ENVELOPE_JOB_ID)!;
    const out = await runner.runBackfillSlice(storage, job, { batchDelayMs: 0, sleep: async () => {}, batchSize: 2 });
    expect(out.outcome).toBe('done');
    expect(await mig.countLegacyFlatSecrets(storage)).toBe(0);
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0); // every verified row cleared its quarantine row
    for (const key of [hostRef, `${tenantA}::openai`, `${tenantB}::openai`]) {
      expect(JSON.parse((await storage.getEncryptedSecret(key))!)).toMatchObject({ v: 2, kid: '1' });
    }
    resolver.clearCache();
    expect(await resolver.resolveSecret(hostRef)).toBe('pg-plain-host-31');
    expect(await resolver.resolveSecret('openai', { tenantId: tenantA })).toBe('pg-plain-a-32');
    expect(await resolver.resolveSecret('openai', { tenantId: tenantB })).toBe('pg-plain-b-33');
    await expect(mig.assertLegacySecretsRetired(storage)).resolves.toBeUndefined();

    // Idempotent: a second pass from the top changes no byte.
    const before = await storage.getEncryptedSecret(`${tenantA}::openai`);
    expect(await mig.createSecretEnvelopeJob().runBatch(storage, null, { batchSize: 50 })).toMatchObject({ cursor: null });
    expect(await storage.getEncryptedSecret(`${tenantA}::openai`)).toBe(before);

    // Tenant scope: A's envelope copied onto B's row does not open for B.
    await storage.upsertEncryptedSecret(`${tenantB}::openai`, before!, new Date().toISOString());
    resolver.clearCache();
    expect(await resolver.resolveSecret('openai', { tenantId: tenantB })).toBeNull();
  } finally {
    // Leave a shared live database as it was found.
    for (const key of [hostRef, `${tenantA}::openai`, `${tenantB}::openai`]) await storage.deleteSecret(key).catch(() => {});
    for (const k of env) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    enc.resetCachedMasterKey();
    resolver.clearCache();
    runner.__resetBackfillsForTests();
    rmSync(dir, { recursive: true, force: true });
  }
}
