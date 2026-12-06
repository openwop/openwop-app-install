/**
 * ADR 1175 — a tenant fold survives unique-key collisions.
 *
 * Before: `UPDATE … SET tenant_id = to WHERE tenant_id = from` threw a unique
 * violation the moment the source and the destination both held a row with the
 * same key (a credential named `openai`, usage for the same provider and day),
 * and the whole fold rolled back. The person's anonymous work was never adopted.
 *
 * Red when: a collision aborts the fold (1); the destination's credential is
 * replaced by the source's (1); usage counts are lost instead of summed (2);
 * non-colliding rows stop moving (1); the two backends disagree (3, real
 * Postgres, skipped without OPENWOP_PG_TEST_DSN).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';

const NOW = '2026-11-27T12:00:00.000Z';
const DAY = '2026-11-27';

async function scenario(storage: Storage, suffix: string): Promise<void> {
  const from = `anon:fold-${suffix}`;
  const to = `user:fold-${suffix}`;
  // Same credential name on both sides: the account's own wins.
  await storage.upsertTenantSecret(from, 'openai', '{"from":"anon"}', NOW);
  await storage.upsertTenantSecret(to, 'openai', '{"from":"account"}', NOW);
  await storage.upsertTenantSecret(from, 'anthropic', '{"from":"anon-only"}', NOW); // no collision: moves
  // Same provider and day on both sides: the counts add up.
  await storage.incrementManagedUsage(from, 'minimax', DAY, 100, 10);
  await storage.incrementManagedUsage(to, 'minimax', DAY, 1000, 50);

  const res = await storage.reassignTenant(from, to);

  expect(await storage.getTenantSecret(to, 'openai')).toBe('{"from":"account"}');
  expect(await storage.getTenantSecret(to, 'anthropic')).toBe('{"from":"anon-only"}');
  expect(await storage.getTenantSecret(from, 'openai')).toBeNull();
  expect(await storage.getManagedUsage(to, 'minimax', DAY)).toEqual({ inputTokens: 1100, outputTokens: 60 });
  expect(await storage.getManagedUsage(from, 'minimax', DAY)).toEqual({ inputTokens: 0, outputTokens: 0 });
  expect(res.foldCollisions).toMatchObject({ managed_provider_usage: 1 });
  // The credential table is `byok_secrets` on Postgres and `byok_tenant_secrets` on SQLite.
  expect((res.foldCollisions?.byok_secrets ?? 0) + (res.foldCollisions?.byok_tenant_secrets ?? 0)).toBe(1);
  // Idempotent: a re-run finds nothing under `from`.
  const again = await storage.reassignTenant(from, to);
  expect(again.foldCollisions ?? {}).toEqual({});
}

describe('ADR 1175 — fold collisions (SQLite)', () => {
  it('1–2. the fold completes: the destination wins credentials, counters are summed', async () => {
    await scenario(await openStorage('memory://'), 'sqlite');
  });
});

const dsn = process.env.OPENWOP_PG_TEST_DSN;
describe.skipIf(!dsn)('ADR 1175 — fold collisions (real Postgres)', () => {
  let storage: Storage;
  beforeAll(async () => { storage = await openPostgresStorage(dsn!); }, 120_000);
  afterAll(async () => { await storage?.close(); });
  it('3. the same outcome on Postgres', async () => {
    await scenario(storage, `pg-${Date.now().toString(36)}`);
  });
});
