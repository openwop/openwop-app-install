/**
 * ADR 0402 (correction 2026-12-15): the booking-overlap scenarios, run by the
 * memory suite and by its real-Postgres twin. They drive the real
 * `claimSlot` / `rescheduleBooking` over the real stores. Only the frozen-process cases
 * touch the storage: `loseTheCalendar` makes every caller believe it holds the lock.
 */
import { expect, vi } from 'vitest';
import type { Storage } from '../../src/storage/storage.js';
import { createBookingLink, type BookingLink } from '../../src/features/crm/entities/bookingLinks.js';
import { bookingIdFor, claimBooking, getBookingById, listBookingsForLink, type Booking } from '../../src/features/crm/entities/bookings.js';
import { availableSlots, cancelBooking, claimSlot, rescheduleBooking, type ClaimOutput } from '../../src/features/crm/bookingService.js';
import { intervalsOverlap, reservedInterval } from '../../src/features/crm/bookingTime.js';
import { OpenwopError } from '../../src/types.js';

const MIN = 60_000;
export const NOW = Date.UTC(2027, 2, 1, 0, 0);
/** 10:00 UTC the next day: on every duration's grid below. */
export const TEN = Date.UTC(2027, 2, 2, 10, 0);
const ALL_DAYS = Array.from({ length: 7 }, (_, day) => ({ day, start: '00:00', end: '23:00' }));

export const makeLink = (tenantId: string, over: { ownerUserId?: string; orgId?: string; durations?: number[]; bufferBeforeMin?: number; bufferAfterMin?: number } = {}): Promise<BookingLink> =>
  createBookingLink({ tenantId, orgId: 'o1', ownerUserId: 'user:host-1', title: 'Intro', status: 'published', timezone: 'UTC', weeklyHours: ALL_DAYS, durations: [15, 30, 60], createdBy: 'user:host-1', ...over });

let visitor = 0;
export const claim = (link: BookingLink, slotStartUtcMs: number, durationMin: number, idempotencyKey?: string): Promise<ClaimOutput> =>
  claimSlot(link, { slotStartUtcMs, durationMin, inviteeName: 'Visitor', inviteeEmail: `v${++visitor}@example.test`, ...(idempotencyKey ? { idempotencyKey } : {}), baseUrl: 'https://app.example.test', nowMs: NOW });

export async function confirmed(links: readonly BookingLink[]): Promise<Array<{ b: Booking; link: BookingLink }>> {
  const out: Array<{ b: Booking; link: BookingLink }> = [];
  for (const link of links) for (const b of await listBookingsForLink(link)) if (b.status === 'confirmed') out.push({ b, link });
  return out;
}

export async function expectNoOverlap(links: readonly BookingLink[]): Promise<number> {
  const rows = (await confirmed(links)).map(({ b, link }) => reservedInterval({ startUtcMs: b.slotStartUtcMs, durationMin: b.durationMin, bufferBeforeMin: link.bufferBeforeMin, bufferAfterMin: link.bufferAfterMin }));
  rows.forEach((x, i) => rows.slice(i + 1).forEach((y) => expect(intervalsOverlap(x, y), JSON.stringify({ x, y })).toBe(false)));
  return rows.length;
}

/** Settle claims; a refusal must be the typed "taken" one, never a crash. */
export async function settle(claims: Array<Promise<unknown>>): Promise<number> {
  let won = 0;
  for (const r of await Promise.allSettled(claims)) {
    if (r.status === 'fulfilled') { won += 1; continue; }
    const e: unknown = r.reason;
    if (!(e instanceof OpenwopError)) throw e;
    expect(e.details).toMatchObject({ reason: 'slot_taken' });
  }
  return won;
}

/** Different lengths and starts on one link, all at once. */
export async function concurrentDurations(tenantId: string): Promise<void> {
  const link = await makeLink(tenantId);
  const won = await settle([claim(link, TEN, 60), claim(link, TEN + 15 * MIN, 15), claim(link, TEN + 30 * MIN, 30), claim(link, TEN + 45 * MIN, 15)]);
  expect(won).toBeGreaterThan(0);
  expect(await expectNoOverlap([link])).toBe(won);
}

/** Adjacent slots that only the buffers push into each other. */
export async function concurrentBuffers(tenantId: string): Promise<void> {
  const link = await makeLink(tenantId, { durations: [30], bufferBeforeMin: 10, bufferAfterMin: 10 });
  expect(await settle([claim(link, TEN, 30), claim(link, TEN + 30 * MIN, 30)])).toBe(1);
  expect(await expectNoOverlap([link])).toBe(1);
}

/** Two links of one person, in two orgs, one owner reference tagged and one bare. */
export async function concurrentLinksOfOneHost(tenantId: string): Promise<void> {
  const a = await makeLink(tenantId, { durations: [30], bufferAfterMin: 15 });
  const b = await makeLink(tenantId, { durations: [60], orgId: 'o2', ownerUserId: 'host-1' });
  expect(await settle([claim(a, TEN, 30), claim(b, TEN, 60)])).toBe(1);
  expect(await expectNoOverlap([a, b])).toBe(1);
  // The page of the other link no longer offers the time either.
  expect(await availableSlots(b, { fromMs: TEN, toMs: TEN, durationMin: 60 }, NOW)).toEqual([]);
  // Another person, and the same id in another tenant, are other calendars.
  await claim(await makeLink(tenantId, { durations: [30], ownerUserId: 'user:host-2' }), TEN, 30);
  await claim(await makeLink(`${tenantId}-other`, { durations: [30] }), TEN, 30);
}

/** A move onto a time that overlaps the booking being moved; a move that loses. */
export async function moves(tenantId: string): Promise<void> {
  const link = await makeLink(tenantId);
  const mine = (await claim(link, TEN, 60)).booking;
  // 60-minute slots start on the hour; a 15-minute buffer makes 11:00 clash with 10:00.
  const padded = await makeLink(`${tenantId}-pad`, { durations: [60], bufferAfterMin: 15 });
  const old = (await claim(padded, TEN, 60)).booking;
  const moved = await rescheduleBooking(old.bookingId, TEN + 60 * MIN, 'https://app.example.test', NOW);
  expect(moved?.booking).toMatchObject({ status: 'confirmed', slotStartUtcMs: TEN + 60 * MIN });
  expect((await confirmed([padded])).map((r) => r.b.slotStartUtcMs)).toEqual([TEN + 60 * MIN]);

  // The new time is taken: refused, and the old booking stands.
  await claim(link, TEN + 60 * MIN, 30);
  await expect(rescheduleBooking(mine.bookingId, TEN + 60 * MIN, 'https://app.example.test', NOW)).rejects.toMatchObject({ details: { reason: 'slot_taken' } });
  expect((await confirmed([link])).map((r) => r.b.bookingId)).toContain(mine.bookingId);

  // Two moves of one booking at once: it ends up in one place.
  const outcomes = await Promise.allSettled([120, 180].map((m) => rescheduleBooking(mine.bookingId, TEN + m * MIN, 'https://app.example.test', NOW)));
  expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  expect(await expectNoOverlap([link])).toBe(2);
}

/** One visitor's double submit is one booking; a cancelled time is free for anyone. */
export async function replaysAndCancels(tenantId: string): Promise<void> {
  const link = await makeLink(tenantId);
  const [a, b] = await Promise.all([claim(link, TEN, 30, 'same-key'), claim(link, TEN, 30, 'same-key')]);
  expect(a.booking.bookingId).toBe(b.booking.bookingId);
  expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
  expect(await expectNoOverlap([link])).toBe(1);
  expect((await cancelBooking(a.booking.bookingId, NOW))?.status).toBe('cancelled');
  expect((await claim(link, TEN, 60)).booking.status).toBe('confirmed');
}

type Swap = ReturnType<Storage['kvCompareAndSwap']>;

/** The worst case of a lost lease: every caller believes it holds the calendar. The nth
 *  cancellation written to `bookingId` goes through `cancels[n]`, so a test can freeze a
 *  move at the moment it releases the old booking, or lose the store's answer. `claimed`
 *  does the same for the first time a booking is written. */
export function loseTheCalendar(storage: Storage, bookingId?: string, cancels: Array<(write: () => Swap) => Swap> = [], claimed?: { bookingId: string; hook: (write: () => Swap) => Swap }): void {
  const real = storage.kvCompareAndSwap.bind(storage);
  const queue = [...cancels];
  let first = claimed;
  vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...args) => {
    const [key, , next] = args;
    if (key.startsWith('crm-booking-calendar:')) return { swapped: true, actual: null };
    if (first && key === `hostext:crm:booking:${first.bookingId}`) {
      const { hook } = first;
      first = undefined;
      return hook(() => real(...args));
    }
    const hook = key === `hostext:crm:booking:${bookingId}` && next.includes('"status":"cancelled"') ? queue.shift() : undefined;
    return hook ? hook(() => real(...args)) : real(...args);
  });
}

const move = (bookingId: string, toUtcMs: number): Promise<ClaimOutput | null> => rescheduleBooking(bookingId, toUtcMs, 'https://app.example.test', NOW);

/** A move freezes before releasing the old booking; the visitor retries the same time and
 *  is told it is confirmed. The frozen move wakes up and must not take that booking away,
 *  nor touch the old time, which someone else has booked by then when `resold`. */
export async function retriedMoveKeepsItsBooking(storage: Storage, tenantId: string, resold = false): Promise<void> {
  const link = await makeLink(tenantId);
  const old = (await claim(link, TEN, 60)).booking;
  const to = TEN + 120 * MIN;
  const second: { out?: ClaimOutput | null } = {};
  loseTheCalendar(storage, old.bookingId, [async (write) => {
    second.out = await move(old.bookingId, to);
    if (resold) await claim(link, TEN, 60);
    return write();
  }]);
  const first = await move(old.bookingId, to);
  expect(second.out).toMatchObject({ booking: { status: 'confirmed', slotStartUtcMs: to } });
  expect(first?.booking).toMatchObject({ status: 'confirmed', slotStartUtcMs: to });
  expect((await confirmed([link])).map((r) => r.b.slotStartUtcMs).sort()).toEqual(resold ? [TEN, to] : [to]);
  if (!resold) expect(await getBookingById(old.bookingId)).toMatchObject({ status: 'cancelled', movedTo: first?.booking.bookingId });
}

/** The release is stored but its answer is lost: the move still stands. Not stored: the
 *  old booking stands and the new one goes. */
export async function releaseWhoseAnswerIsLost(storage: Storage, tenantId: string): Promise<void> {
  const lost = new Error('connection lost');
  for (const stored of [true, false]) {
    const link = await makeLink(`${tenantId}-${stored}`);
    const old = (await claim(link, TEN, 60)).booking;
    const to = TEN + 120 * MIN;
    loseTheCalendar(storage, old.bookingId, [async (write) => { if (stored) await write(); throw lost; }]);
    if (stored) expect((await move(old.bookingId, to))?.booking.status).toBe('confirmed');
    else await expect(move(old.bookingId, to)).rejects.toBe(lost);
    vi.restoreAllMocks();
    expect((await confirmed([link])).map((r) => r.b.slotStartUtcMs)).toEqual([stored ? to : TEN]);
  }
}

/** A claim or a move freezes between its availability check and its write. Someone else
 *  books an overlapping time, the write lands, and the visitor retries before the first
 *  attempt has looked again. The retry must not accept a booking that overlaps. */
export async function retryOfAnUncheckedClaim(storage: Storage, tenantId: string): Promise<void> {
  const to = TEN + 120 * MIN;
  for (const moving of [false, true]) {
    const link = await makeLink(`${tenantId}-${moving}`);
    const old = moving ? (await claim(link, TEN, 60)).booking : null;
    const attempt = () => (old ? move(old.bookingId, to) : claim(link, to, 60, 'same-key'));
    const other = () => claim(link, to + 30 * MIN, 30);
    const at = (hook: (write: () => Swap) => Swap) => loseTheCalendar(storage, undefined, [], { bookingId: bookingIdFor(link.bookingLinkId, to), hook });

    at(async (write) => {
      await other();
      const out = await write();
      await expect(attempt()).rejects.toMatchObject({ details: { reason: 'slot_taken' } });
      return out;
    });
    await expect(attempt()).rejects.toMatchObject({ details: { reason: 'slot_taken' } });
    vi.restoreAllMocks();
    expect((await confirmed([link])).map((r) => r.b.slotStartUtcMs).sort()).toEqual([...(old ? [TEN] : []), to + 30 * MIN]);

    // Nothing overlaps when the retry looks: it is confirmed, the later visitor is refused,
    // and the first attempt ends on the same booking.
    await cancelBooking(bookingIdFor(link.bookingLinkId, to + 30 * MIN), NOW);
    at(async (write) => {
      const out = await write();
      expect((await attempt())?.booking.status).toBe('confirmed');
      await expect(other()).rejects.toMatchObject({ details: { reason: 'slot_taken' } });
      return out;
    });
    expect((await attempt())?.booking).toMatchObject({ status: 'confirmed', slotStartUtcMs: to });
    vi.restoreAllMocks();
    const left = await confirmed([link]);
    expect(left.map((r) => r.b.slotStartUtcMs)).toEqual([to]);
    expect(left[0]!.b.unchecked).toBeUndefined();

    // A booking that was checked and reported stays, whatever overlaps it later.
    if (old) continue;
    await claimBooking({ ...left[0]!.b, bookingId: bookingIdFor(link.bookingLinkId, to + 30 * MIN), slotStartUtcMs: to + 30 * MIN, idempotencyKey: 'other' });
    expect(await attempt()).toMatchObject({ replayed: true, booking: { status: 'confirmed', slotStartUtcMs: to } });
    expect(await confirmed([link])).toHaveLength(2);
  }
}
