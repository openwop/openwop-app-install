/**
 * CRM booking orchestration (ADR 0402 §a) — the public claim path and the
 * authenticated management operations, composed over the booking entities, the
 * tz slot math, and the existing crm/email/notification/sharing seams.
 *
 * The public claim is idempotent + double-book-safe. A booking belongs to its HOST's
 * calendar (`bookingCalendarKey`: the link owner, across all their links), and the
 * availability check plus the claim run as one step under that calendar's lock, on
 * every instance (ADR 0402 correction 2026-12-15). Contact
 * capture + the meeting activity + owner notification + confirmation email are
 * best-effort AFTER the durable claim — a side-effect failure never loses the
 * visitor's slot (mirrors forms' "the lead is captured even if the follow-on
 * fails" posture), but is logged for the operator.
 *
 * @see docs/adr/0402-crm-booking-and-esign.md
 */

import { createHash } from 'node:crypto';
import { sendTransactional } from '../../host/transactionalEmail.js';
import { isBareAddress } from '../../host/emailHeaderFields.js';
import { BOOKING_CONFIRMED_KIND, BOOKING_CANCELLED_KIND, type BookingConfirmedData, type BookingCancelledData } from './bookingTemplates.js';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { configuredPublicBaseUrl } from '../featureRoute.js';
import { createActivity, makeLinkValidators } from './crmEntitiesService.js';
import { ensureContactWithOutcome } from './contactsService.js';

/** ADR 0837 D4 — the capture block's "erased subject, skip quietly" exit. */
const SKIP_CONTACT = Symbol('skip-contact');
import { type BookingLink } from './entities/bookingLinks.js';
import {
  type Booking,
  adoptClaim,
  bookingIdFor,
  claimBooking as claimBookingRow,
  countBookingsCreatedOn,
  getBookingById,
  isSameClaim,
  listBookingsForLink,
  deleteBookingsOfLink,
  swapBooking,
  withdrawClaim,
} from './entities/bookings.js';
import { bookingCalendarKey, deleteBookingLink as svcDeleteBookingLink, getBookingLink, linksOnSameCalendar } from './entities/bookingLinks.js';
import { takeShared } from '../../host/sharedRateLimit.js';
import { normalizeEmail } from './suppressionService.js';
import { alreadySent } from '../../host/emailSentLedger.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { withTenantOpLock } from '../../host/tenantOpLock.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { canonicalTimeZone, generateSlots, intervalsOverlap, reservedInterval, type ClaimedSlot } from './bookingTime.js';
import { buildIcs } from './ics.js';
import { cleanString, optionalCleanString } from '../../host/boundedStrings.js';

const log = createLogger('crm.booking');

/** Per-link daily booking cap (abuse) — env-tunable like the rate-limit knobs. */
function dailyCap(): number {
  const raw = Number(process.env.OPENWOP_CRM_BOOKING_DAILY_CAP);
  return Number.isInteger(raw) && raw > 0 ? raw : 100;
}

const linkFull = (details: Record<string, unknown> = {}): OpenwopError =>
  new OpenwopError('rate_limited', 'This booking link has reached its daily limit. Please try again tomorrow.', 429, details);

/** Count one booking or move against its link's day, cancelled ones included: `dailyCap`
 *  counts only bookings that still stand, so cancelling each one never reaches it. Taken
 *  only once the time is known to be free, so invalid requests cannot close a page.
 *  Cancelling is not counted, so a busy page never keeps a visitor from cancelling. */
async function takeLinkRoom(link: BookingLink): Promise<void> {
  const take = await takeShared({ scope: 'crm.booking.write.link', key: link.bookingLinkId, limit: dailyCap() * 3, windowS: 86_400, failure: 'closed' });
  if (!take.allowed) throw linkFull({ retryAfterS: take.retryAfterS });
}

/** Whether the public booking surface is exposed (default on when crm is on). */
export function bookingEnabled(): boolean {
  return process.env.OPENWOP_CRM_BOOKING_ENABLED !== 'false';
}

const MS_MIN = 60_000;

// ── projections ─────────────────────────────────────────────────────────────

/** Public page projection — no tenant/owner/internal fields leak. */
export function publicLinkView(link: BookingLink): Record<string, unknown> {
  return {
    slug: link.slug,
    title: link.title,
    ...(link.description ? { description: link.description } : {}),
    timezone: link.timezone,
    durations: link.durations,
    ...(link.location ? { location: link.location } : {}),
    minNoticeMin: link.minNoticeMin,
    maxAdvanceDays: link.maxAdvanceDays,
  };
}

/** Manage-page projection (behind the capability token). */
export function manageView(booking: Booking, link: BookingLink): Record<string, unknown> {
  return {
    bookingId: booking.bookingId,
    status: booking.status,
    slotStartUtcMs: booking.slotStartUtcMs,
    durationMin: booking.durationMin,
    inviteeName: booking.inviteeName,
    timezone: link.timezone,
    title: link.title,
    slug: link.slug,
    ...(booking.videoLink ? { videoLink: booking.videoLink } : {}),
    ...(link.location ? { location: link.location } : {}),
    // R2 CRMPUB2-14 — the reschedule grid's window comes from the LINK, not a
    // hardcoded client constant.
    maxAdvanceDays: link.maxAdvanceDays,
    // R2 CRMPUB2-5 — add-to-calendar is available on the manage page itself
    // (a confirmed booking's current invite), not only at claim time.
    ...(booking.status === 'confirmed' ? { icsContent: icsFor(link, booking, 'REQUEST', 0, Date.now()) } : {}),
  };
}

// ── slot listing ──────────────────────────────────────────────────────────

export interface SlotQuery { fromMs: number; toMs: number; durationMin: number }

/** Every confirmed booking on the host's calendar: all their links, each booking with
 *  its own link's buffers. `exceptId` leaves one out (a booking being moved must not
 *  block its own new time). */
async function busyOnCalendar(link: BookingLink, exceptId?: string): Promise<Array<{ bookingId: string; slot: Required<ClaimedSlot> }>> {
  const out: Array<{ bookingId: string; slot: Required<ClaimedSlot> }> = [];
  for (const l of await linksOnSameCalendar(link)) {
    for (const b of await listBookingsForLink(l)) {
      if (b.status !== 'confirmed' || b.bookingId === exceptId) continue;
      out.push({ bookingId: b.bookingId, slot: { startUtcMs: b.slotStartUtcMs, durationMin: b.durationMin, bufferBeforeMin: l.bufferBeforeMin, bufferAfterMin: l.bufferAfterMin } });
    }
  }
  return out;
}

/** The lock outlives a slow claim by heartbeat; a killed holder frees it after this. */
const CALENDAR_LOCK_TTL_MS = 30_000;
/** How long a visitor waits behind other claims on the same calendar. */
const CALENDAR_LOCK_WAIT_MS = 10_000;

const calendarBusy = (message = 'This booking is being changed. Please try again in a moment.'): OpenwopError =>
  new OpenwopError('conflict', message, 409, { reason: 'calendar_busy' });

/** Run `fn` while no other claim, move or cancellation touches this host's calendar,
 *  on any instance. The key is a digest: no user id sits in a lock row. */
async function onCalendar<T>(link: BookingLink, fn: () => Promise<T>): Promise<T> {
  const key = `crm-booking-calendar:${createHash('sha256').update(bookingCalendarKey(link)).digest('hex')}`;
  const giveUpAt = Date.now() + CALENDAR_LOCK_WAIT_MS;
  for (let wait = 25; ; wait = Math.min(wait * 2, 400)) {
    const out = await withTenantOpLock(hostExtStorage(), key, CALENDAR_LOCK_TTL_MS, fn);
    if (out.held) return out.value;
    if (Date.now() >= giveUpAt) throw calendarBusy('This calendar is busy right now. Please try again in a moment.');
    await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * wait));
  }
}

export async function availableSlots(link: BookingLink, q: SlotQuery, nowMs: number, exceptId?: string): Promise<number[]> {
  if (!link.durations.includes(q.durationMin)) {
    throw new OpenwopError('validation_error', 'Requested duration is not offered for this link.', 400, { field: 'durationMin' });
  }
  const claimed = (await busyOnCalendar(link, exceptId)).map((b) => b.slot);
  return generateSlots(
    {
      timeZone: link.timezone,
      weeklyHours: link.weeklyHours,
      durationMin: q.durationMin,
      bufferBeforeMin: link.bufferBeforeMin,
      bufferAfterMin: link.bufferAfterMin,
      minNoticeMin: link.minNoticeMin,
      maxAdvanceDays: link.maxAdvanceDays,
    },
    q.fromMs,
    q.toMs,
    nowMs,
    claimed,
  );
}

/** True iff `slotStartUtcMs` is a currently-offerable slot for `durationMin`. */
async function isOfferedSlot(link: BookingLink, slotStartUtcMs: number, durationMin: number, nowMs: number, exceptId?: string): Promise<boolean> {
  // A ±1-day window around the requested instant is enough to regenerate it.
  const slots = await availableSlots(link, { fromMs: slotStartUtcMs - MS_MIN, toMs: slotStartUtcMs + MS_MIN, durationMin }, nowMs, exceptId);
  return slots.includes(slotStartUtcMs);
}

// ── the public claim ────────────────────────────────────────────────────────

export interface ClaimInput {
  slotStartUtcMs: number;
  durationMin: number;
  inviteeName: string;
  inviteeEmail: string;
  inviteeNote?: string;
  /** The visitor's zone as their browser reported it; ignored when it is not one. */
  inviteeTimezone?: string;
  idempotencyKey?: string;
  baseUrl: string;
  nowMs: number;
}

export interface ClaimOutput {
  booking: Booking;
  icsContent: string;
  manageUrl?: string;
  replayed: boolean;
  /** Did the email provider ACCEPT the confirmation (now, or on the first attempt of a
   *  retried claim)? False when the workspace has no sender address or the host no email
   *  connection, and when the send was refused, failed or timed out. Transient — never
   *  persisted — so a caller can say "confirmed, but we could not email you the invite". */
  confirmationEmailed: boolean;
}

/** Mint a `booking_manage` capability token via the sharing seam. Dynamic import
 *  avoids the crm↔sharing module cycle (sharing statically imports this feature
 *  for its resolver — the same shape commerce uses, `commerceService.ts`). */
async function mintManageToken(tenantId: string, orgId: string, bookingId: string): Promise<string | null> {
  try {
    const { createLink } = await import('../sharing/sharingService.js');
    const link = await createLink(tenantId, orgId, 'system:crm-booking', { resourceType: 'booking_manage', resourceId: bookingId, expiresInDays: 365 }, { lane: 'visitor', why: 'the booker manage link, minted for the public booker' });
    return link.token;
  } catch (err) {
    log.warn('booking manage-token mint failed', { bookingId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

async function revokeManageTokens(tenantId: string, bookingId: string): Promise<void> {
  try {
    const { purgeLinksForResource } = await import('../sharing/sharingService.js');
    await purgeLinksForResource(tenantId, 'booking_manage', bookingId);
  } catch (err) {
    log.warn('booking manage-token revoke failed', { bookingId, error: err instanceof Error ? err.message : String(err) });
  }
}

function icsFor(link: BookingLink, booking: Booking, method: 'REQUEST' | 'CANCEL', sequence: number, stampMs: number): string {
  return buildIcs({
    uid: `${booking.bookingId}@openwop`,
    sequence,
    startUtcMs: booking.slotStartUtcMs,
    endUtcMs: booking.slotStartUtcMs + booking.durationMin * MS_MIN,
    summary: link.title,
    ...(link.description ? { description: link.description } : {}),
    ...(booking.videoLink ? { location: booking.videoLink } : link.location ? { location: link.location } : {}),
    attendeeEmail: booking.inviteeEmail,
    method,
    stampMs,
  });
}

/** Flip a confirmed booking to cancelled. Null when it is gone, already cancelled, or its
 *  slot was freed and now holds someone else's booking.
 *  Called while holding the calendar; the retry covers a writer that does not take it
 *  (an erasure, or a claim still linking its contact). */
async function markCancelled(asRead: Booking, nowMs: number, why: { reason?: string; movedTo?: string } = {}): Promise<Booking | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await getBookingById(asRead.bookingId);
    if (!current || current.status === 'cancelled' || !isSameClaim(current, asRead)) return null;
    const next: Booking = {
      ...current, status: 'cancelled', cancelledAt: new Date(nowMs).toISOString(),
      // ADR 0837 D4 — the reason is kept on the booking (erasure-scrubbed), not in the timeline.
      ...(why.reason ? { cancelReason: why.reason } : {}),
      ...(why.movedTo ? { movedTo: why.movedTo } : {}),
    };
    if (await swapBooking(current, next)) return next;
  }
  throw calendarBusy();
}

const slotTaken = (): OpenwopError =>
  new OpenwopError('conflict', 'That time is no longer available. Please pick another slot.', 409, { reason: 'slot_taken' });

const alreadyReleased = (): OpenwopError =>
  new OpenwopError('validation_error', 'A cancelled booking cannot be rescheduled.', 409, { reason: 'cancelled_booking' });

interface CalendarClaim { booking: Booking; replayed: boolean; released: Booking | null }

/** Withdraw a claim, unless a retry of the same request has taken it over. */
async function withdraw(row: Booking): Promise<void> {
  if (!(await withdrawClaim(row))) log.warn('booking claim not withdrawn: it changed since it was written', { bookingId: row.bookingId });
}

/**
 * The second half of a move: release `old`, now that `mine` is written. When this call did
 * not see its own release succeed, the old row says what happened. It names the booking the
 * visitor was moved to: if that is `mine`, the move is done (a retry of this request
 * finished it, or the store's reply was lost) and `mine` stands. If the old booking is still
 * confirmed, or went elsewhere, `mine` goes: one booking never becomes two. If the old row
 * cannot tell (unreadable, or its slot already holds someone else's booking), `mine` is
 * kept: the host can see and fix a double booking, but not a lost one. Without `owned`,
 * another attempt of this request accepted `mine` and will finish or withdraw it.
 */
async function finishMove(old: Booking, mine: Booking, replayed: boolean, nowMs: number, owned = true): Promise<CalendarClaim> {
  let released: Booking | null = null;
  let failure: unknown;
  try { released = await markCancelled(old, nowMs, { movedTo: mine.bookingId }); } catch (err) { failure = err; }
  if (released) return { booking: mine, replayed, released };

  const keep = (why: string): CalendarClaim => {
    log.error('booking_move_unconfirmed', { bookingId: old.bookingId, keptBookingId: mine.bookingId, why, ...(failure ? { error: failure instanceof Error ? failure.message : String(failure) } : {}) });
    return { booking: mine, replayed, released: null };
  };
  let oldNow: Booking | null;
  let mineNow: Booking | null;
  try {
    oldNow = await getBookingById(old.bookingId);
    mineNow = await getBookingById(mine.bookingId);
  } catch (err) {
    failure ??= err;
    return keep('the old booking could not be read');
  }
  // Since cancelled or moved on from here by the visitor: nothing to confirm or withdraw.
  if (!mineNow || mineNow.status !== 'confirmed' || !isSameClaim(mineNow, mine)) throw failure ?? alreadyReleased();
  if (oldNow && !isSameClaim(oldNow, old)) return keep('the old time is already booked by someone else');
  if (oldNow?.status === 'cancelled' && oldNow.movedTo === mine.bookingId) {
    // After a failure the release was this call's own, so the notices are still to send.
    return { booking: mineNow, replayed, released: failure ? oldNow : null };
  }
  if (owned) await withdraw(mine);
  throw failure ?? alreadyReleased();
}

/**
 * The atomic half of a claim: check the host's calendar and write the booking, with no
 * other claim on that calendar in between. `replaces` is the booking being moved: it
 * never blocks its own new time, it stays confirmed unless the new time is secured,
 * and it is cancelled in the same step.
 */
async function claimOnCalendar(asRead: BookingLink, row: Booking, nowMs: number, replaces?: Booking): Promise<CalendarClaim> {
  return onCalendar(asRead, async () => {
    // The link may have been deleted, disabled or edited while this claim waited. A new
    // booking needs it published; moving an existing one only needs it to exist.
    const link = await getBookingLink(asRead.tenantId, asRead.orgId, asRead.bookingLinkId);
    if (!link || (!replaces && link.status !== 'published')) {
      throw new OpenwopError('not_found', 'Booking link not found.', 404, {});
    }
    if (replaces) {
      const old = await getBookingById(replaces.bookingId);
      if (old?.status !== 'confirmed' || !isSameClaim(old, replaces)) throw alreadyReleased();
    }
    // The lock is a lease, not a fence: a process frozen past its TTL can wake up and
    // write after another claim took the calendar. Every claim is therefore checked again
    // AFTER it was written, so of two overlapping writes at least one sees the other and
    // withdraws. Both may. Only a checked claim is accepted or reported as confirmed.
    const overlaps = async (): Promise<boolean> => {
      const mine = reservedInterval({ startUtcMs: row.slotStartUtcMs, durationMin: row.durationMin, bufferBeforeMin: link.bufferBeforeMin, bufferAfterMin: link.bufferAfterMin });
      return (await busyOnCalendar(link, replaces?.bookingId)).some((b) => b.bookingId !== row.bookingId && intervalsOverlap(mine, reservedInterval(b.slot)));
    };
    const replay = async (existing: Booking): Promise<CalendarClaim> => {
      const unchecked = existing.unchecked === true && existing.status === 'confirmed';
      if (unchecked && await overlaps()) {
        await withdraw(existing);
        throw slotTaken();
      }
      if (!replaces && !unchecked) return { booking: existing, replayed: true, released: null };
      // A move whose new booking was since cancelled secured nothing: keep the old one.
      if (replaces && existing.status !== 'confirmed') throw slotTaken();
      // Take the new booking over BEFORE releasing the old one, so the earlier attempt,
      // if it is still running, cannot withdraw what this visitor is about to be told.
      const adopted = await adoptClaim(existing);
      if (!adopted) throw calendarBusy();
      return replaces ? finishMove(replaces, adopted, true, nowMs) : { booking: adopted, replayed: true, released: null };
    };

    // A retry carrying the same key returns the existing booking WITHOUT re-checking
    // availability (the slot is already ours).
    const prior = row.idempotencyKey !== undefined ? await getBookingById(row.bookingId) : null;
    if (prior && prior.idempotencyKey === row.idempotencyKey) return replay(prior);

    // Per-link daily abuse cap (confirmed bookings created today, UTC).
    if (countBookingsCreatedOn(await listBookingsForLink(link), row.createdAt.slice(0, 10)) >= dailyCap()) {
      throw linkFull();
    }
    // The slot must be a currently-offered slot (real local time, within the
    // window, clear of every booking on the calendar).
    if (!(await isOfferedSlot(link, row.slotStartUtcMs, row.durationMin, nowMs, replaces?.bookingId))) throw slotTaken();
    await takeLinkRoom(link);

    const result = await claimBookingRow({ ...row, unchecked: true });
    if (result.outcome === 'slot_taken') throw slotTaken();
    if (result.outcome === 'replayed') return replay(result.booking);
    if (await overlaps()) {
      await withdraw(result.booking);
      throw slotTaken();
    }
    const accepted = await adoptClaim(result.booking);
    // Changed since it was written: a retry of this request accepted it, or withdrew it.
    const booking = accepted ?? await getBookingById(row.bookingId);
    if (!booking || booking.status !== 'confirmed' || booking.unchecked || !isSameClaim(booking, row)) throw slotTaken();
    return replaces ? finishMove(replaces, booking, false, nowMs, accepted !== null) : { booking, replayed: false, released: null };
  });
}

/**
 * Claim a slot on a published link. The durable claim happens first; contact
 * capture, the meeting activity, the owner notification, and the confirmation
 * email are best-effort after it.
 */
export async function claimSlot(link: BookingLink, input: ClaimInput): Promise<ClaimOutput> {
  return (await claim(link, input)).out;
}

async function claim(link: BookingLink, input: ClaimInput, replaces?: Booking): Promise<{ out: ClaimOutput; released: Booking | null }> {
  const inviteeName = cleanString(input.inviteeName, 160, '');
  const inviteeEmail = cleanString(input.inviteeEmail, 254, '');
  if (!inviteeName || !inviteeEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inviteeEmail)) {
    throw new OpenwopError('validation_error', 'A name and a valid email are required to book.', 400, {});
  }
  if (!link.durations.includes(input.durationMin)) {
    throw new OpenwopError('validation_error', 'Requested duration is not offered.', 400, { field: 'durationMin' });
  }
  if (!Number.isInteger(input.slotStartUtcMs)) {
    throw new OpenwopError('validation_error', 'Invalid slot.', 400, { field: 'slotStartUtcMs' });
  }

  const nowIso = new Date(input.nowMs).toISOString();
  const bookingId = bookingIdFor(link.bookingLinkId, input.slotStartUtcMs);
  const cleanKey = input.idempotencyKey ? (cleanString(input.idempotencyKey, 128, '') || undefined) : undefined;

  const inviteeTimezone = canonicalTimeZone(input.inviteeTimezone);

  const row: Booking = {
    bookingId,
    tenantId: link.tenantId,
    orgId: link.orgId,
    bookingLinkId: link.bookingLinkId,
    slotStartUtcMs: input.slotStartUtcMs,
    durationMin: input.durationMin,
    status: 'confirmed',
    ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
    inviteeName,
    inviteeEmail,
    ...(optionalCleanString(input.inviteeNote, 2000) ? { inviteeNote: optionalCleanString(input.inviteeNote, 2000) } : {}),
    ...(inviteeTimezone ? { inviteeTimezone } : {}),
    ...(link.videoLink ? { videoLink: link.videoLink } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const result = await claimOnCalendar(link, row, input.nowMs, replaces);
  if (result.replayed) {
    // Idempotent retry — return the existing booking + a fresh manage token/ICS.
    const existing = result.booking;
    const token = await mintManageToken(existing.tenantId, existing.orgId, existing.bookingId);
    const icsContent = icsFor(link, existing, 'REQUEST', 0, input.nowMs);
    // The send ledger answers for an email that already went out, so this mails only
    // when the first attempt did not get that far. A since-cancelled booking gets none.
    const confirmationEmailed = existing.status === 'confirmed' && await sendConfirmationEmail(link, existing, icsContent, token);
    return {
      released: result.released,
      out: {
        booking: existing,
        icsContent,
        ...(token ? { manageUrl: `${input.baseUrl}/book/manage/${token}` } : {}),
        replayed: true,
        confirmationEmailed,
      },
    };
  }

  // ── best-effort side effects (claim already durable) ──
  const finalized = { ...result.booking };
  try {
    // ADR 0627 D2 — a public booking IS a new lead: `contact.created` fires inside
    // `createContact` (stated: it ignites `route-new-lead` where bound). D6 review
    // N3 — through the ONE find-or-create seam: a concurrent create at the same
    // address is ADOPTED (the 409 → survivor map), never swallowed by the
    // best-effort catch below with the booking's contactId lost.
    const outcome = await ensureContactWithOutcome({ tenantId: link.tenantId, orgId: link.orgId, name: inviteeName, email: inviteeEmail, leadSource: 'booking', actor: 'system:crm-booking' });
    // ADR 0837 D4 — an erased subject is served (the booking stands) but no CRM
    // profile is rebuilt for them; nothing to log, it is the intended outcome.
    if (outcome.erased) throw SKIP_CONTACT;
    if (outcome.erasureUnreadable) throw new Error('erasure register unreadable — contact capture skipped'); // logged below (CRM2CD-4)
    const contact = outcome.contact;
    if (!contact) throw new OpenwopError('validation_error', 'A valid email is required to book.', 400, { field: 'inviteeEmail' });
    finalized.contactId = contact.contactId;
    const activity = await createActivity({
      tenantId: link.tenantId,
      orgId: link.orgId,
      kind: 'meeting',
      // ADR 0837 D4 — the visitor's free-text note stays on the booking row
      // (erasure scrubs it there); the timeline, which erasure keeps, says only
      // what happened.
      body: `Booked "${link.title}" via ${link.slug}`,
      contactId: contact.contactId,
      createdBy: 'system:crm-booking',
      createdAt: new Date(input.slotStartUtcMs).toISOString(),
      validators: makeLinkValidators(link.tenantId, link.orgId),
    });
    finalized.activityId = activity.activityId;
    // Lost only when the booking changed meanwhile (cancelled, erased): that write stands.
    if (!(await swapBooking(result.booking, finalized))) log.warn('booking changed before its contact was linked', { bookingId });
  } catch (err) {
    if (err !== SKIP_CONTACT) log.warn('booking contact/activity capture failed', { bookingId, error: err instanceof Error ? err.message : String(err) });
  }

  const token = await mintManageToken(link.tenantId, link.orgId, bookingId);

  try {
    await getNotificationEmitter().emit({
      tenantId: link.tenantId,
      recipientUserId: link.ownerUserId,
      type: 'task.assigned',
      priority: 'normal',
      title: 'New booking',
      message: `${inviteeName} booked "${link.title}".`,
      actionUrl: `/crm?tab=booking&org=${encodeURIComponent(link.orgId)}`,
      ...(finalized.contactId ? { metadata: { contactId: finalized.contactId, bookingId } } : { metadata: { bookingId } }),
    });
  } catch (err) {
    log.warn('booking owner-notification emit failed', { bookingId, error: err instanceof Error ? err.message : String(err) });
  }

  const icsContent = icsFor(link, finalized, 'REQUEST', 0, input.nowMs);
  const manageUrl = token ? `${input.baseUrl}/book/manage/${token}` : undefined;
  // Awaited: the visitor is told whether the email went out, so the answer must exist.
  // The slot is already theirs and the calendar lock is released.
  const confirmationEmailed = await sendConfirmationEmail(link, finalized, icsContent, token);
  return { released: result.released, out: { booking: finalized, icsContent, ...(manageUrl ? { manageUrl } : {}), replayed: false, confirmationEmailed } };
}

/** Booking emails one address may get from one workspace in a day: a booking, three moves
 *  (two emails each) and a cancellation. */
const RECIPIENT_MAILS_PER_DAY = 8;

/** Whether this address may be mailed again today. Anyone can book with anyone's address,
 *  and book, cancel, book again would mail it without end. A `+tag` reaches the same
 *  inbox, so it is not a new recipient. The limiter stores only a hash of the key. */
async function recipientHasRoom(booking: Booking): Promise<boolean> {
  const inbox = normalizeEmail(booking.inviteeEmail).replace(/\+[^@]*(?=@)/, '');
  const take = await takeShared({ scope: 'crm.booking.mail.recipient', key: `${booking.tenantId}:${inbox}`, limit: RECIPIENT_MAILS_PER_DAY, windowS: 86_400, failure: 'closed' });
  return take.allowed;
}

/** Send one booking email from the org's sender address over the host's email connection,
 *  with its calendar file. True only when the provider accepted it. Never throws: the
 *  booking stands whatever happens to its email. */
async function sendBookingEmail<D>(kind: string, data: D, link: BookingLink, booking: Booking, ics: string): Promise<boolean> {
  // The address was typed on a public page, and one the egress guard cannot read as a
  // single address cannot be checked against the erasure and suppression registers.
  if (!isBareAddress(booking.inviteeEmail)) return false;
  // The row id is the SLOT, which a later visitor can book again once it is freed, so the
  // ledger key names this visitor's claim (the `isSameClaim` fields). A digest: the ledger
  // outlives an erasure, so no address goes into it.
  const claimId = createHash('sha256').update(JSON.stringify([booking.bookingId, booking.createdAt, booking.idempotencyKey ?? '', booking.inviteeEmail])).digest('hex');
  const idempotencyKey = `crm-booking:${claimId}:${kind}`;
  try {
    // Asked before the limit: a retry of an email that went out uses none of it, and is told so.
    if (await alreadySent(booking.tenantId, idempotencyKey)) return true;
    if (!(await recipientHasRoom(booking))) {
      log.warn('booking email not sent', { bookingId: booking.bookingId, kind, reason: 'recipient_limit' });
      return false;
    }
    const out = await sendTransactional<D>(kind, {
      to: booking.inviteeEmail,
      data,
      context: { tenantId: booking.tenantId, orgId: booking.orgId, actingUserId: link.ownerUserId, idempotencyKey },
      attachments: [{ filename: 'invite.ics', content: ics, contentType: 'text/calendar' }],
    });
    if (!out.sent) log.warn('booking email not sent', { bookingId: booking.bookingId, kind, ...(out.reason ? { reason: out.reason } : {}) });
    return out.sent;
  } catch (err) {
    log.warn('booking email failed', { bookingId: booking.bookingId, kind, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

function sendConfirmationEmail(link: BookingLink, booking: Booking, ics: string, manageToken: string | null): Promise<boolean> {
  // Anyone can claim with someone else's address, and without a configured origin the
  // link's host would be whatever the request's headers say. Then the email has no link.
  const base = configuredPublicBaseUrl();
  return sendBookingEmail<BookingConfirmedData>(BOOKING_CONFIRMED_KIND, {
    title: link.title, startUtcMs: booking.slotStartUtcMs, timeZone: booking.inviteeTimezone ?? link.timezone,
    ...(booking.videoLink ? { videoLink: booking.videoLink } : link.location ? { location: link.location } : {}),
    ...(manageToken && base ? { manageUrl: `${base}/book/manage/${manageToken}` } : {}),
  }, link, booking, ics);
}

/**
 * ADR 0837 D6 — whose meeting a link books. An `ownerUserId` other than the
 * caller must be a member who can READ the link's org: the public page shows
 * that user's display name (a global `getUser`, so a foreign id would show
 * another tenant's user) and booking notifications go to them. The caller's own
 * id, and the surface's default owner, are not re-checked here — the route or
 * the run already passed the org gate as that principal.
 */
export async function assertBookingOwnerEligible(tenantId: string, orgId: string, ownerUserId: string, callerId: string | undefined): Promise<void> {
  if (ownerUserId === callerId) return;
  const access = await resolveEffectiveAccess(tenantId, { subject: ownerUserId, orgId });
  if (!access.scopes.includes('workspace:read')) {
    throw new OpenwopError('validation_error', 'The booking link owner must be a member of this workspace.', 400, { field: 'ownerUserId' });
  }
}

/** Delete a booking link AND cascade: remove its booking rows and revoke each
 *  booking's `booking_manage` capability token (else the rows orphan in the org
 *  list forever and the tokens linger until their 365-day expiry). */
export async function deleteBookingLinkCascade(tenantId: string, orgId: string, bookingLinkId: string): Promise<boolean> {
  // ADR 0837 D1 — resolve under the caller's tenant + org FIRST; a miss touches
  // nothing. Then delete the link (and its slug), which closes the public claim
  // door, and only then sweep the bookings of THIS link. Both run on the host's
  // calendar: a claim re-reads its link there, so none can land between the two
  // and leave an orphan booking (A8).
  const link = await getBookingLink(tenantId, orgId, bookingLinkId);
  if (!link) return false;
  const removed = await onCalendar(link, async (): Promise<Booking[] | null> => {
    if (!(await svcDeleteBookingLink(tenantId, orgId, link.bookingLinkId))) return null;
    // CRM2CD-6 — the link is already gone, so a retry would 404: the sweep is
    // per-row best-effort (logged), never an exception that strands the rest.
    try { return await deleteBookingsOfLink(link); } catch (err) {
      log.error('booking_link_cascade_sweep_failed', { bookingLinkId: link.bookingLinkId, error: err instanceof Error ? err.message : String(err) });
      return [];
    }
  });
  if (!removed) return false;
  for (const b of removed) {
    try { await revokeManageTokens(tenantId, b.bookingId); } catch (err) {
      log.error('booking_link_cascade_revoke_failed', { bookingId: b.bookingId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return true;
}

// ── sharing resolver hooks (booking_manage capability token) ─────────────────
// Called by the sharing feature's RESOLVERS map (sharing → crm static import).
// crm → sharing is only the DYNAMIC mint import above, so there is no eval cycle
// (the same shape commerce uses for `commerce_order`).

/** Mint-time existence gate for a `booking_manage` share token. */
export async function bookingShareValidate(tenantId: string, orgId: string, bookingId: string): Promise<void> {
  const b = await getBookingById(bookingId);
  if (!b || b.tenantId !== tenantId || b.orgId !== orgId) {
    throw new OpenwopError('not_found', 'Booking not found.', 404, { bookingId });
  }
}

/** Public projection behind the token (fail-closed: booking-off ⇒ dark). */
export async function bookingShareLoad(tenantId: string, orgId: string, bookingId: string): Promise<Record<string, unknown> | null> {
  if (!bookingEnabled()) return null;
  const b = await getBookingById(bookingId);
  if (!b || b.tenantId !== tenantId || b.orgId !== orgId) return null;
  const { getBookingLink } = await import('./entities/bookingLinks.js');
  const link = await getBookingLink(tenantId, orgId, b.bookingLinkId);
  if (!link) return null;
  return { kind: 'booking_manage', ...manageView(b, link) };
}

// ── manage: reschedule / cancel (behind the capability token) ────────────────

/** Resolve the booking a `booking_manage` token authorizes, with its link. */
export async function resolveManagedBooking(bookingId: string): Promise<{ booking: Booking; link: BookingLink } | null> {
  const booking = await getBookingById(bookingId);
  if (!booking) return null;
  // Load the link by (tenant, org) via the slug-less path: the booking carries
  // the link id; re-read through the org-guarded accessor is not available
  // publicly, so read the published link and re-verify tenant/org match.
  const { getBookingLink } = await import('./entities/bookingLinks.js');
  const link = await getBookingLink(booking.tenantId, booking.orgId, booking.bookingLinkId);
  if (!link) return null;
  return { booking, link };
}

export async function cancelBooking(bookingId: string, nowMs: number, opts?: { reason?: string }): Promise<Booking | null> {
  const resolved = await resolveManagedBooking(bookingId);
  if (!resolved) return null;
  const { booking, link } = resolved;
  if (booking.status === 'cancelled') return booking;
  const cancelled = await onCalendar(link, () => markCancelled(booking, nowMs, opts?.reason ? { reason: opts.reason } : {}));
  if (!cancelled) {
    // Cancelled or moved meanwhile; that call reported it. The slot may hold someone else's booking by now.
    const now = await getBookingById(bookingId);
    return now && !isSameClaim(now, booking) ? { ...booking, status: 'cancelled' } : now;
  }
  await afterCancel(link, cancelled, nowMs, opts);
  return cancelled;
}

/** What follows a cancellation that is already stored: the manage link dies, the
 *  timeline says what happened, and the invitee's calendar drops the event. */
async function afterCancel(link: BookingLink, booking: Booking, nowMs: number, opts?: { rescheduledToMs?: number; reason?: string }): Promise<void> {
  const bookingId = booking.bookingId;
  await revokeManageTokens(booking.tenantId, bookingId);
  // The meeting activity is append-only (a historical record that the meeting
  // WAS booked), so record the cancellation as its own timeline note rather than
  // mutating history — the honest reflection of the state change. Best-effort.
  if (booking.contactId) {
    try {
      await createActivity({
        tenantId: booking.tenantId,
        orgId: booking.orgId,
        kind: 'note',
        // R2 CRMPUB2-8 — a reschedule's cancel leg is not a cancellation to the
        // timeline: say what actually happened.
        // R3-CP1 — the visitor's optional cancellation reason (the catalog's
        // manage-page convention) rides the SAME timeline note the host already
        // reads. Absent ⇒ the note is byte-identical to before. The visitor was
        // told at the input that this is shared with the host; it is authored
        // free text on an internal surface, sanitized+bounded at the route.
        body: opts?.rescheduledToMs !== undefined
          ? `Booking rescheduled: "${link.title}" (${new Date(booking.slotStartUtcMs).toISOString()} → ${new Date(opts.rescheduledToMs).toISOString()})`
          : `Booking cancelled: "${link.title}" (${new Date(booking.slotStartUtcMs).toISOString()})${opts?.reason ? ' — the visitor gave a reason, shown on the booking in the Booking tab' : ''}`,
        contactId: booking.contactId,
        createdBy: 'system:crm-booking',
        validators: makeLinkValidators(booking.tenantId, booking.orgId),
      });
    } catch (err) {
      log.warn('booking cancel note-activity failed', { bookingId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // A CANCEL ics so the invitee's calendar drops the event; best-effort, awaited so the
  // send is not left to an instance that may stop after the response.
  // R2 CRMPUB2-8 — a reschedule says "rescheduled", not "cancelled". The CANCEL ics still
  // rides: the new confirmation carries a new UID, so the old entry must drop.
  await sendBookingEmail<BookingCancelledData>(BOOKING_CANCELLED_KIND, {
    title: link.title, rescheduled: opts?.rescheduledToMs !== undefined, previousStartUtcMs: booking.slotStartUtcMs, timeZone: booking.inviteeTimezone ?? link.timezone,
  }, link, booking, icsFor(link, booking, 'CANCEL', 1, nowMs));
}

/**
 * Reschedule under the manage token: claim the new time, then release the old one, as
 * one step on the host's calendar. The old booking does not block its own new time, and
 * it is kept when the new time is taken. The claim carries a key derived from the old
 * booking, so a retry after a crash between the two writes finds the new booking and
 * finishes the release instead of failing on it.
 */
export async function rescheduleBooking(bookingId: string, newSlotStartUtcMs: number, baseUrl: string, nowMs: number): Promise<ClaimOutput | null> {
  const resolved = await resolveManagedBooking(bookingId);
  if (!resolved) return null;
  const { booking, link } = resolved;
  if (booking.status === 'cancelled') {
    throw new OpenwopError('validation_error', 'A cancelled booking cannot be rescheduled.', 409, { reason: 'cancelled_booking' });
  }
  if (newSlotStartUtcMs === booking.slotStartUtcMs) {
    throw new OpenwopError('validation_error', 'Pick a different time to reschedule.', 400, { reason: 'same_slot' });
  }
  const moveKey = createHash('sha256').update(`${booking.bookingId}|${booking.createdAt}|${booking.inviteeEmail}`).digest('hex');
  const { out, released } = await claim(link, {
    slotStartUtcMs: newSlotStartUtcMs,
    durationMin: booking.durationMin,
    inviteeName: booking.inviteeName,
    inviteeEmail: booking.inviteeEmail,
    ...(booking.inviteeNote ? { inviteeNote: booking.inviteeNote } : {}),
    ...(booking.inviteeTimezone ? { inviteeTimezone: booking.inviteeTimezone } : {}),
    idempotencyKey: `reschedule:${moveKey}`,
    baseUrl,
    nowMs,
  }, booking);
  // With reschedule context, so the email + timeline note say what actually
  // happened — R2 CRMPUB2-8.
  if (released) await afterCancel(link, released, nowMs, { rescheduledToMs: newSlotStartUtcMs });
  return out;
}
