/**
 * ADR 1170 P2 — `listUsageForBucket` on REAL Postgres: the managed-usage
 * exporter's read of one person's usage bucket. Pins an exact-key match (a
 * bucket that is a prefix of another is not merged in, and `%`/`_` are not
 * wildcards), date order, and numeric coercion of the counters.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips (live-infra; skipped
 * in `npm run ci`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
const B = `adr1170-bucket-${Date.now()}`;

beforeAll(async () => {
  if (!dsn) { console.warn('[adr1170-usage-bucket-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.'); return; }
  storage = await openPostgresStorage(dsn);
  await storage.incrementManagedUsage(B, 'anthropic', '2026-11-02', 10, 5);
  await storage.incrementManagedUsage(B, 'anthropic', '2026-11-01', 3, 1);
  await storage.incrementManagedUsage(B, 'anthropic', '2026-11-01', 2, 1);
  await storage.incrementManagedUsage(`${B}-other`, 'anthropic', '2026-11-01', 99, 99);
  await storage.incrementManagedUsage(`${B.slice(0, -1)}_`, 'anthropic', '2026-11-01', 77, 77);
  await storage.incrementMediaUsage(B, '2026-11-03', 120, 4096);
}, 60_000);

afterAll(async () => {
  if (!storage) return;
  for (const t of [B, `${B}-other`, `${B.slice(0, -1)}_`]) {
    await storage.deleteManagedUsageForTenant(t).catch(() => 0);
    await storage.deleteMediaUsageForTenant(t).catch(() => 0);
  }
  await storage.close().catch(() => {});
});

describe.skipIf(!dsn)('listUsageForBucket on Postgres', () => {
  it('returns exactly this bucket, date-ordered, with numeric counters', async () => {
    const r = await storage!.listUsageForBucket(B);
    expect(r.managed).toEqual([
      { providerId: 'anthropic', dateUtc: '2026-11-01', inputTokens: 5, outputTokens: 2 },
      { providerId: 'anthropic', dateUtc: '2026-11-02', inputTokens: 10, outputTokens: 5 },
    ]);
    expect(r.media).toEqual([{ dateUtc: '2026-11-03', ttsChars: 120, sttBytes: 4096 }]);
  });

  it('an unknown bucket is empty', async () => {
    expect(await storage!.listUsageForBucket(`${B}-none`)).toEqual({ managed: [], media: [] });
  });
});
