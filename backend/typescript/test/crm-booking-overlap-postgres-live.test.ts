/**
 * ADR 0402 (correction 2026-12-15): the booking-overlap scenarios on REAL Postgres,
 * where claims truly run in parallel on separate connections. See
 * `crm-booking-overlap.test.ts` for what turns each one red.
 *
 * Runs only when `OPENWOP_PG_TEST_DSN` names a scratch database
 * (`npm run ci:pg-live`); skips with a notice otherwise.
 */
import { afterAll, afterEach, beforeAll, describe, it, vi } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { concurrentBuffers, concurrentDurations, concurrentLinksOfOneHost, moves, releaseWhoseAnswerIsLost, replaysAndCancels, retriedMoveKeepsItsBooking, retryOfAnUncheckedClaim } from './helpers/bookingOverlapScenario.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
const tenant = (name: string): string => `t-${name}-${Date.now()}`;

beforeAll(async () => {
  if (!dsn) {
    console.warn('[crm-booking-overlap-postgres-live] OPENWOP_PG_TEST_DSN is not set — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
  initHostExtPersistence(storage);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  if (storage) await storage.close().catch(() => {});
  __resetHostExtPersistence();
});

describe.skipIf(!dsn)('bookings never overlap on one host calendar (real Postgres)', () => {
  it('different lengths claimed at once', () => concurrentDurations(tenant('durations')), 60_000);
  it('buffered neighbours claimed at once', () => concurrentBuffers(tenant('buffers')), 60_000);
  it('two links of one person claimed at once', () => concurrentLinksOfOneHost(tenant('links')), 60_000);
  it('moves', () => moves(tenant('moves')), 60_000);
  it('a frozen move keeps the booking its retry confirmed', () => retriedMoveKeepsItsBooking(storage!, tenant('retried-move')), 60_000);
  it('a retry of a claim nobody has checked', () => retryOfAnUncheckedClaim(storage!, tenant('unchecked')), 60_000);
  it('a release whose answer is lost', () => releaseWhoseAnswerIsLost(storage!, tenant('lost-answer')), 60_000);
  it('double submits and cancellations', () => replaysAndCancels(tenant('replay')), 60_000);
});
