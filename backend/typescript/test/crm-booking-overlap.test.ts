/**
 * ADR 0402 (correction 2026-12-15): no two confirmed bookings overlap on one host's
 * calendar. The claim was atomic only for the exact link and start time, so two
 * visitors choosing different lengths, buffered neighbours, or two links of the same
 * person at the same moment were both confirmed.
 *
 * Red when: the availability check leaves the calendar lock (every "at once" case
 * confirms two); the calendar is read per link (the one-host case); a moved booking
 * blocks itself, or is released before its new time is secured; the check after the
 * write goes away (the frozen-holder cases); a claim stops re-reading its link; a move
 * keeps its new booking although the old one went elsewhere, or drops it although the old
 * one was moved there (a retry finished the move, or the store's answer was lost); a retry
 * accepts a claim that nobody has checked for overlaps since it was written.
 *
 * The same scenarios run on real Postgres in `crm-booking-overlap-postgres-live.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { openStorage } from '../src/storage/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  claim, loseTheCalendar, releaseWhoseAnswerIsLost, retriedMoveKeepsItsBooking, retryOfAnUncheckedClaim, concurrentBuffers, concurrentDurations, concurrentLinksOfOneHost, confirmed, expectNoOverlap, makeLink, moves, NOW, replaysAndCancels, settle, TEN,
} from './helpers/bookingOverlapScenario.js';
import { claimBooking, bookingIdFor, isSameClaim, type Booking } from '../src/features/crm/entities/bookings.js';
import { cancelBooking, deleteBookingLinkCascade, rescheduleBooking } from '../src/features/crm/bookingService.js';
import { ERASED_BOOKING_ACTOR, updateBookingLink } from '../src/features/crm/entities/bookingLinks.js';

let storage: Storage;
beforeEach(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });
afterEach(async () => { vi.restoreAllMocks(); await storage.close(); __resetHostExtPersistence(); });

describe('bookings never overlap on one host calendar', () => {
  it('different lengths claimed at once', () => concurrentDurations('t-durations'));
  it('neighbours that only the buffers push together, claimed at once', () => concurrentBuffers('t-buffers'));
  it('two links of one person claimed at once, across orgs; other people and tenants are unaffected', () => concurrentLinksOfOneHost('t-links'));
  it('a move may overlap its own old time, keeps the old booking when it loses, and lands once', () => moves('t-moves'));
  it('a double submit is one booking, and a cancelled time is free again', () => replaysAndCancels('t-replay'));

  it('a claim whose lock was taken from it (a frozen process) still cannot leave an overlap', async () => {
    const link = await makeLink('t-frozen');
    loseTheCalendar(storage);
    const won = await settle([claim(link, TEN, 60), claim(link, TEN + 30 * 60_000, 30)]);
    expect(won).toBeLessThanOrEqual(1);
    expect(await expectNoOverlap([link])).toBe(won);
  });

  it('two moves of one booking that both believe they hold the calendar leave one booking', async () => {
    const link = await makeLink('t-frozen-move');
    const { booking } = await claim(link, TEN, 60);
    loseTheCalendar(storage);
    const moves = await Promise.allSettled([2, 3].map((h) => rescheduleBooking(booking.bookingId, TEN + h * 3_600_000, 'https://app.example.test', NOW)));
    expect(moves.filter((m) => m.status === 'fulfilled')).toHaveLength(1);
    const left = await confirmed([link]);
    expect(left).toHaveLength(1);
    expect(left[0]!.b.bookingId).not.toBe(booking.bookingId);
  });

  it('a frozen move does not take back the booking its retry was told is confirmed', () => retriedMoveKeepsItsBooking(storage, 't-retried-move'));
  it('a frozen move does not touch the old time once someone else has booked it', () => retriedMoveKeepsItsBooking(storage, 't-resold', true));
  it('a move whose release was stored but not answered stands; one that was not stored is undone', () => releaseWhoseAnswerIsLost(storage, 't-lost-answer'));

  it('a retry does not accept a booking that overlapped another before anyone looked', () => retryOfAnUncheckedClaim(storage, 't-unchecked'));

  it('a failing move cannot withdraw a booking that its retry has taken over but not finished', async () => {
    const link = await makeLink('t-taken-over');
    const { booking } = await claim(link, TEN, 60);
    const to = TEN + 2 * 3_600_000;
    const again = () => rescheduleBooking(booking.bookingId, to, 'https://app.example.test', NOW);
    const second: { retry?: ReturnType<typeof again> } = {};
    let retryReached = (): void => {};
    let firstFailed = (): void => {};
    const failed = new Promise<void>((resolve) => { firstFailed = resolve; });
    loseTheCalendar(storage, booking.bookingId, [
      // The first move fails while the retry stands right before releasing the old booking.
      () => new Promise((_resolve, reject) => { retryReached = () => reject(new Error('connection lost')); second.retry = again(); }),
      async (write) => { retryReached(); await failed; return write(); },
    ]);
    await expect(again()).rejects.toThrow('connection lost');
    firstFailed();
    expect((await second.retry)?.booking.status).toBe('confirmed');
    expect((await confirmed([link])).map((r) => r.b.slotStartUtcMs)).toEqual([to]);
  });

  it('when the old booking cannot be read, the new one is kept: a double booking shows, a lost one does not', async () => {
    const link = await makeLink('t-unreadable');
    const { booking } = await claim(link, TEN, 60);
    const read = storage.kvGet.bind(storage);
    loseTheCalendar(storage, booking.bookingId, [async () => {
      vi.spyOn(storage, 'kvGet').mockImplementation(async (key, ...rest) => {
        if (key === `hostext:crm:booking:${booking.bookingId}`) throw new Error('connection lost');
        return read(key, ...rest);
      });
      throw new Error('connection lost');
    }]);
    const out = await rescheduleBooking(booking.bookingId, TEN + 2 * 3_600_000, 'https://app.example.test', NOW);
    expect(out?.booking.status).toBe('confirmed');
    expect(await confirmed([link])).toHaveLength(2);
  });

  it('a slow cancellation does not cancel whoever booked the freed time since', async () => {
    const link = await makeLink('t-slow-cancel');
    const { booking } = await claim(link, TEN, 60);
    const since: { booking?: Booking } = {};
    loseTheCalendar(storage, booking.bookingId, [async (write) => {
      await cancelBooking(booking.bookingId, NOW);
      since.booking = (await claim(link, TEN, 60)).booking;
      return write();
    }]);
    expect((await cancelBooking(booking.bookingId, NOW))?.status).toBe('cancelled');
    // An erasure in between leaves it the same booking, so it can still be released.
    expect(isSameClaim({ ...booking, inviteeEmail: ERASED_BOOKING_ACTOR }, booking)).toBe(true);
    expect((await confirmed([link])).map((r) => r.b.inviteeEmail)).toEqual([since.booking?.inviteeEmail]);
  });

  it('a claim that waited while its link was disabled or deleted books nothing', async () => {
    const disabled = await makeLink('t-gone');
    await updateBookingLink(disabled.tenantId, disabled.orgId, disabled.bookingLinkId, { status: 'disabled' });
    await expect(claim(disabled, TEN, 30)).rejects.toMatchObject({ httpStatus: 404 }); // `disabled` is the row read before the change
    const deleted = await makeLink('t-gone');
    // At once: whichever goes first, no booking outlives its link.
    const [gone] = await Promise.allSettled([deleteBookingLinkCascade(deleted.tenantId, deleted.orgId, deleted.bookingLinkId), claim(deleted, TEN, 30)]);
    expect(gone).toMatchObject({ status: 'fulfilled', value: true });
    expect(await confirmed([disabled, deleted])).toEqual([]);
  });

  it('bookings that already overlapped stay, block their time, and can be cancelled one by one', async () => {
    const link = await makeLink('t-legacy');
    const legacy = (startUtcMs: number, durationMin: number): Booking => ({
      bookingId: bookingIdFor(link.bookingLinkId, startUtcMs), tenantId: link.tenantId, orgId: link.orgId, bookingLinkId: link.bookingLinkId,
      slotStartUtcMs: startUtcMs, durationMin, status: 'confirmed', inviteeName: 'Old', inviteeEmail: 'old@example.test', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await claimBooking(legacy(TEN, 60));
    await claimBooking(legacy(TEN + 30 * 60_000, 30));
    expect(await settle([claim(link, TEN + 15 * 60_000, 15)])).toBe(0);
    expect(await confirmed([link])).toHaveLength(2);
    await cancelBooking(bookingIdFor(link.bookingLinkId, TEN), NOW);
    expect((await claim(link, TEN + 15 * 60_000, 15)).booking.status).toBe('confirmed');
    expect(await expectNoOverlap([link])).toBe(2);
  });
});
