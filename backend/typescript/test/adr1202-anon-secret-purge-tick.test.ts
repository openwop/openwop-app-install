/**
 * ADR 1202 D4 — grade fixes FIWF-1 / FIWF-4: the expired anonymous BYOK secret
 * purge runs at the DAEMON TICK, on the default posture, and before the dry-run
 * return.
 *
 * The only earlier witness called `purgeExpiredTenantSecrets` directly, so the
 * tick could stop calling it, call it after `if (dryRun) return`, or the boot
 * gate could stop starting the loop for the lane, and nothing went red. ADR 0473
 * shipped a sweep that was dead at exactly this layer
 * (`proposal-sweep-daemon-tick.test.ts`).
 *
 * Reads past the adapter's expiry filter: a second purge finding 0 proves the
 * row is GONE, not merely hidden from reads.
 *
 * Red when (sabotage-witnessed): the purge leg is removed from the tick (1, 2);
 * it moves after the dry-run return (2); the dry-run count loses `dryRun: true`
 * (2); `shouldStartRetentionSweep` drops `anonSecretsPersistEnabled()` (3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { shouldStartRetentionSweep, startRetentionSweepDaemon } from '../src/host/retentionSweepDaemon.js';
import type { Storage } from '../src/storage/storage.js';

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const ENVS = [
  'OPENWOP_RETENTION_SWEEP_ENABLED', 'OPENWOP_RETENTION_SWEEP_DRY_RUN', 'OPENWOP_RUN_RETENTION_DAYS',
  'OPENWOP_IDEMPOTENCY_TTL_DAYS', 'OPENWOP_BYOK_ANON_PERSIST', 'OPENWOP_BYOK_EPHEMERAL',
] as const;
const saved: Record<string, string | undefined> = {};

let storage: Storage;
let daemon: { stop(): void; tickNow(): Promise<void> } | null = null;

beforeEach(async () => {
  for (const k of ENVS) { saved[k] = process.env[k]; delete process.env[k]; }
  // The default posture: no sweep opt-in, no run retention window set.
  process.env.OPENWOP_RUN_RETENTION_DAYS = '0';
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});

afterEach(async () => {
  daemon?.stop();
  daemon = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  await storage.close();
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

async function seedExpired(tenant: string): Promise<void> {
  await storage.upsertTenantSecret(tenant, 'ref', '{"v":2}', new Date(T0).toISOString(), new Date(T0 + 1000).toISOString());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0 + 2000);
}

describe('ADR 1202 D4 — the expired anon-secret purge runs in the retention tick', () => {
  it('1. on the default posture (no OPENWOP_RETENTION_SWEEP_ENABLED), the tick deletes the expired row', async () => {
    await seedExpired('anon:tick-1');
    daemon = startRetentionSweepDaemon({ storage });
    await daemon.tickNow();
    expect(await storage.purgeExpiredTenantSecrets(new Date(T0 + 2000).toISOString(), 10)).toBe(0);
  });

  it('2. under OPENWOP_RETENTION_SWEEP_DRY_RUN=true it still deletes (before the dry-run return) and says so', async () => {
    process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN = 'true';
    await seedExpired('anon:tick-2');
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as typeof process.stdout.write);
    daemon = startRetentionSweepDaemon({ storage });
    await daemon.tickNow();
    expect(await storage.purgeExpiredTenantSecrets(new Date(T0 + 2000).toISOString(), 10)).toBe(0);
    const line = out.find((l) => l.includes('byok_expired_secrets_purged'));
    expect(line, 'the purge count is logged').toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ deleted: 1, dryRun: true });
  });

  it('3. boot starts the loop for the lane alone (every other trigger off)', () => {
    process.env.OPENWOP_IDEMPOTENCY_TTL_DAYS = '0';
    expect(shouldStartRetentionSweep()).toBe(false);
    process.env.OPENWOP_BYOK_EPHEMERAL = 'true';
    process.env.OPENWOP_BYOK_ANON_PERSIST = 'on';
    expect(shouldStartRetentionSweep()).toBe(true);
  });
});
