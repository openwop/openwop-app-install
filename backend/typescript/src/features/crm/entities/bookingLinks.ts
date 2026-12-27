/**
 * CRM booking links (ADR 0402 §a) — a published, self-serve availability
 * surface a visitor books a slot on (`/book/:slug`). Org-scoped and RBAC-gated
 * like the other ADR 0008 CRM entities; a KV-blob `DurableCollection` over
 * `host_ext_kv` (ADR 0383 family — NO SQL migration).
 *
 * The public page resolves by SLUG ALONE (tenant-from-resource), so slugs are
 * GLOBALLY unique. Uniqueness is enforced atomically through a separate slug
 * index collection claimed with insert-if-absent CAS — a point lookup on the
 * public path, never a cross-tenant scan.
 *
 * @see docs/adr/0402-crm-booking-and-esign.md
 */

import { declareCollection } from '../../../host/dataCatalog.js';
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../../host/hostExtPersistence.js';
import { OpenwopError } from '../../../types.js';
import { slugify } from '../../../host/slug.js';
import { cleanContent, optionalCleanContent } from '../../../host/boundedStrings.js';
import { MAX, MAX_PER_ORG_ENTITIES, assertUnderCap, nowIso } from './shared.js';
import { isValidTimeZone, parseHhmm, type WeeklyHours } from '../bookingTime.js';
import { crmMutated, emitOptsOf, type CrmEmitOptions } from '../emit.js';

export type BookingLinkStatus = 'draft' | 'published' | 'disabled';
export const BOOKING_LINK_STATUSES: BookingLinkStatus[] = ['draft', 'published', 'disabled'];

/** Guard-rails on the availability config (bound scan cost + abuse). */
const LIMITS = {
  weeklyHours: 40, // ≤ ~6 windows/day
  durations: 8,
  maxDurationMin: 8 * 60,
  maxAdvanceDays: 365,
  maxNoticeMin: 90 * 24 * 60,
  slugTries: 50,
} as const;

export interface BookingLink {
  bookingLinkId: string;
  tenantId: string;
  orgId: string;
  slug: string;
  /** Whose calendar/meeting this books. */
  ownerUserId: string;
  title: string;
  description?: string;
  status: BookingLinkStatus;
  /** IANA zone the availability is expressed in (display/compute-only). */
  timezone: string;
  weeklyHours: WeeklyHours[];
  /** Offered slot lengths, minutes. */
  durations: number[];
  bufferBeforeMin: number;
  bufferAfterMin: number;
  minNoticeMin: number;
  maxAdvanceDays: number;
  /** Optional static video-call link (v1: static only; `'generate'` deferred). */
  videoLink?: string;
  location?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

function isBookingLink(v: unknown): BookingLink | null {
  if (!v || typeof v !== 'object') return null;
  const b = v as Record<string, unknown>;
  if (typeof b.bookingLinkId !== 'string' || typeof b.tenantId !== 'string' || typeof b.slug !== 'string') return null;
  if (!Array.isArray(b.weeklyHours) || !Array.isArray(b.durations)) return null;
  return v as BookingLink;
}

const links = new DurableCollection<BookingLink>('crm:booking-link', (b) => b.bookingLinkId, isBookingLink, (b) => b.tenantId);
declareCollection('crm:booking-link', { // ADR 1169 P2
  owner: 'crm', description: 'A published self-serve booking page: its owner, slug, availability and meeting settings', tenantKey: 'indexed', pii: ['ownerUserId', 'createdBy', 'slug'], erasure: 'eraser', eraser: 'eraseCrmTaskAssignees', retention: { kind: 'permanent', reason: 'kept until deleted; an erasure anonymizes the owner and creator and re-slugs the link' },
});

interface SlugEntry { slug: string; bookingLinkId: string; tenantId: string }
// `tenantOf` arms the tenant secondary index so tenant teardown (ADR 0284
// purgeTenantRows) reclaims slug rows — otherwise a deleted tenant's slugs
// orphan and could block a future tenant from reusing them.
const slugIndex = new DurableCollection<SlugEntry>('crm:booking-link-slug', (s) => s.slug, undefined, (s) => s.tenantId);
declareCollection('crm:booking-link-slug', { // ADR 1169 P2
  owner: 'crm', description: 'A globally unique booking slug claimed by one booking link', tenantKey: 'indexed', pii: ['slug'], erasure: 'eraser', eraser: 'eraseCrmTaskAssignees', retention: { kind: 'permanent', reason: 'lives as long as its booking link; released when the link is deleted or its owner is erased' },
  references: [{ field: 'bookingLinkId', target: 'crm:booking-link', onDelete: 'cascade' }],
});
// ── availability validation (fail-closed) ──────────────────────────────────

function cleanWeeklyHours(raw: unknown): WeeklyHours[] {
  if (!Array.isArray(raw)) return [];
  const out: WeeklyHours[] = [];
  for (const item of raw) {
    if (out.length >= LIMITS.weeklyHours) break;
    if (!item || typeof item !== 'object') continue;
    const w = item as Record<string, unknown>;
    const day = typeof w.day === 'number' ? w.day : NaN;
    if (!Number.isInteger(day) || day < 0 || day > 6) continue;
    const start = typeof w.start === 'string' ? w.start : '';
    const end = typeof w.end === 'string' ? w.end : '';
    const s = parseHhmm(start);
    const e = parseHhmm(end);
    if (s === null || e === null || e <= s) continue;
    out.push({ day, start, end });
  }
  return out;
}

function cleanDurations(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const v of raw) {
    if (out.length >= LIMITS.durations) break;
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0 || v > LIMITS.maxDurationMin) continue;
    if (!out.includes(v)) out.push(v);
  }
  return out.sort((a, b) => a - b);
}

function boundedInt(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return fallback;
  return v;
}

export interface BookingLinkInput {
  tenantId: string;
  orgId: string;
  ownerUserId: string;
  title: string;
  description?: unknown;
  status?: BookingLinkStatus;
  timezone: string;
  weeklyHours: unknown;
  durations: unknown;
  bufferBeforeMin?: unknown;
  bufferAfterMin?: unknown;
  minNoticeMin?: unknown;
  maxAdvanceDays?: unknown;
  videoLink?: unknown;
  location?: unknown;
  createdBy: string;
  slug?: string;
  /** Deterministic id (ADR 0162). MUST be `booking-link:`-prefixed. */
  bookingLinkId?: string;
}

function assertConfig(input: { timezone: string; weeklyHours: WeeklyHours[]; durations: number[] }): void {
  if (!isValidTimeZone(input.timezone)) {
    throw new OpenwopError('validation_error', '`timezone` MUST be a valid IANA zone id.', 400, { field: 'timezone' });
  }
  if (input.durations.length === 0) {
    throw new OpenwopError('validation_error', 'At least one valid `durations` entry (minutes) is required.', 400, { field: 'durations' });
  }
  if (input.weeklyHours.length === 0) {
    throw new OpenwopError('validation_error', 'At least one valid `weeklyHours` window is required.', 400, { field: 'weeklyHours' });
  }
}

/** Claim a globally-unique slug via insert-if-absent CAS (never a scan). */
async function claimSlug(desired: string, bookingLinkId: string, tenantId: string): Promise<string> {
  const base = slugify(desired, 'meeting');
  for (let i = 0; i < LIMITS.slugTries; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`;
    const ok = await slugIndex.compareAndSwap(null, { slug: candidate, bookingLinkId, tenantId });
    if (ok) return candidate;
  }
  throw new OpenwopError('validation_error', 'Could not allocate a unique booking-link slug — try a different title.', 409, {});
}

export async function listBookingLinks(tenantId: string, orgId: string): Promise<BookingLink[]> {
  return (await links.listForTenantIndexed(tenantId))
    .filter((b) => b.orgId === orgId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getBookingLink(tenantId: string, orgId: string, bookingLinkId: string): Promise<BookingLink | null> {
  const b = await links.get(bookingLinkId);
  return b && b.tenantId === tenantId && b.orgId === orgId ? b : null;
}

/** The bare user id behind an owner reference: rows can hold it bare or `user:`-tagged. */
function ownerIdOf(link: BookingLink): string {
  let id = link.ownerUserId;
  while (id.startsWith('user:')) id = id.slice('user:'.length);
  return id;
}

/** Whose time a link books: one person, inside one tenant, across every link they own
 *  (any org, any status). An erased owner is one shared placeholder, not one person,
 *  so each of those links stands alone. */
export function bookingCalendarKey(link: BookingLink): string {
  return `${link.tenantId}:${link.ownerUserId === ERASED_BOOKING_ACTOR ? link.bookingLinkId : ownerIdOf(link)}`;
}

/** Every link that books the same person's time as `link`, itself included. */
export async function linksOnSameCalendar(link: BookingLink): Promise<BookingLink[]> {
  const key = bookingCalendarKey(link);
  const others = (await links.listForTenantIndexed(link.tenantId))
    .filter((l) => l.tenantId === link.tenantId && l.bookingLinkId !== link.bookingLinkId && bookingCalendarKey(l) === key);
  return [link, ...others];
}

/** Public resolve by slug — point lookup on the slug index, tenant-from-resource. */
export async function getPublishedBookingLinkBySlug(slug: string): Promise<BookingLink | null> {
  if (typeof slug !== 'string' || slug.length === 0 || slug.length > 80) return null;
  const entry = await slugIndex.get(slug);
  if (!entry) return null;
  const link = await links.get(entry.bookingLinkId);
  if (!link || link.status !== 'published') return null;
  return link;
}

export async function createBookingLink(input: BookingLinkInput & CrmEmitOptions): Promise<BookingLink> {
  if (input.bookingLinkId !== undefined) {
    if (!input.bookingLinkId.startsWith('booking-link:')) {
      throw new OpenwopError('validation_error', 'bookingLinkId must be `booking-link:`-prefixed.', 400, { bookingLinkId: input.bookingLinkId });
    }
    const existing = await links.get(input.bookingLinkId);
    if (existing) {
      if (existing.tenantId === input.tenantId && existing.orgId === input.orgId) return existing;
      throw new OpenwopError('not_found', 'Booking link not found.', 404, { bookingLinkId: input.bookingLinkId });
    }
  }
  assertUnderCap((await listBookingLinks(input.tenantId, input.orgId)).length, MAX_PER_ORG_ENTITIES, 'booking links');
  const weeklyHours = cleanWeeklyHours(input.weeklyHours);
  const durations = cleanDurations(input.durations);
  assertConfig({ timezone: input.timezone, weeklyHours, durations });

  const bookingLinkId = input.bookingLinkId ?? `booking-link:${randomUUID()}`;
  const title = cleanContent(input.title, MAX.name, 'title', 'Meeting');
  // Complete fallible content validation before reserving a public slug.
  const description = optionalCleanContent(input.description, MAX.body, 'description');
  const videoLink = optionalCleanContent(input.videoLink, MAX.short, 'videoLink');
  const location = optionalCleanContent(input.location, MAX.short, 'location');
  const slug = await claimSlug(input.slug || title, bookingLinkId, input.tenantId);
  const ts = nowIso();
  const link: BookingLink = {
    bookingLinkId,
    tenantId: input.tenantId,
    orgId: input.orgId,
    slug,
    ownerUserId: input.ownerUserId,
    title,
    ...(description ? { description } : {}),
    status: input.status && BOOKING_LINK_STATUSES.includes(input.status) ? input.status : 'draft',
    timezone: input.timezone,
    weeklyHours,
    durations,
    bufferBeforeMin: boundedInt(input.bufferBeforeMin, 0, LIMITS.maxNoticeMin, 0),
    bufferAfterMin: boundedInt(input.bufferAfterMin, 0, LIMITS.maxNoticeMin, 0),
    minNoticeMin: boundedInt(input.minNoticeMin, 0, LIMITS.maxNoticeMin, 0),
    maxAdvanceDays: boundedInt(input.maxAdvanceDays, 1, LIMITS.maxAdvanceDays, 60),
    ...(videoLink ? { videoLink } : {}),
    ...(location ? { location } : {}),
    createdBy: input.createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
  await links.put(link);
  // ADR 0627 D2 — the ONE `booking-link.created` site (route + surface verb).
  crmMutated({ entity: 'booking-link', verb: 'created', tenantId: link.tenantId, orgId: link.orgId, entityId: link.bookingLinkId, ...emitOptsOf(input) });
  return link;
}

export async function updateBookingLink(
  tenantId: string,
  orgId: string,
  bookingLinkId: string,
  patch: Partial<Pick<BookingLinkInput, 'title' | 'description' | 'status' | 'timezone' | 'weeklyHours' | 'durations' | 'bufferBeforeMin' | 'bufferAfterMin' | 'minNoticeMin' | 'maxAdvanceDays' | 'videoLink' | 'location'>>,
): Promise<BookingLink | null> {
  const cur = await getBookingLink(tenantId, orgId, bookingLinkId);
  if (!cur) return null;
  const next: BookingLink = { ...cur, updatedAt: nowIso() };
  if (patch.title !== undefined) next.title = cleanContent(patch.title, MAX.name, 'title', cur.title);
  if (patch.description !== undefined) {
    const d = optionalCleanContent(patch.description, MAX.body, 'description');
    if (d) next.description = d; else delete next.description;
  }
  if (patch.status !== undefined && BOOKING_LINK_STATUSES.includes(patch.status)) next.status = patch.status;
  if (patch.timezone !== undefined) next.timezone = String(patch.timezone);
  if (patch.weeklyHours !== undefined) next.weeklyHours = cleanWeeklyHours(patch.weeklyHours);
  if (patch.durations !== undefined) next.durations = cleanDurations(patch.durations);
  if (patch.bufferBeforeMin !== undefined) next.bufferBeforeMin = boundedInt(patch.bufferBeforeMin, 0, LIMITS.maxNoticeMin, cur.bufferBeforeMin);
  if (patch.bufferAfterMin !== undefined) next.bufferAfterMin = boundedInt(patch.bufferAfterMin, 0, LIMITS.maxNoticeMin, cur.bufferAfterMin);
  if (patch.minNoticeMin !== undefined) next.minNoticeMin = boundedInt(patch.minNoticeMin, 0, LIMITS.maxNoticeMin, cur.minNoticeMin);
  if (patch.maxAdvanceDays !== undefined) next.maxAdvanceDays = boundedInt(patch.maxAdvanceDays, 1, LIMITS.maxAdvanceDays, cur.maxAdvanceDays);
  if (patch.videoLink !== undefined) {
    const v = optionalCleanContent(patch.videoLink, MAX.short, 'videoLink');
    if (v) next.videoLink = v; else delete next.videoLink;
  }
  if (patch.location !== undefined) {
    const l = optionalCleanContent(patch.location, MAX.short, 'location');
    if (l) next.location = l; else delete next.location;
  }
  // Re-validate the (possibly changed) availability config before persisting.
  assertConfig({ timezone: next.timezone, weeklyHours: next.weeklyHours, durations: next.durations });
  await links.put(next);
  return next;
}

export async function deleteBookingLink(tenantId: string, orgId: string, bookingLinkId: string): Promise<boolean> {
  const cur = await getBookingLink(tenantId, orgId, bookingLinkId);
  if (!cur) return false;
  await links.delete(bookingLinkId);
  await slugIndex.delete(cur.slug);
  return true;
}

/** ADR 1170 P2 — the read half of `eraseBookingLinkSubject` (same forms, same
 *  tenant): each booking link the person OWNS, with its availability, and each link
 *  they only CREATED for someone else, as its id and their creation only (that link
 *  is the owner's availability page, which the eraser keeps running). The other of
 *  owner and creator, when someone else, is `other-participant`. Never the
 *  `videoLink`: a meeting URL can carry its passcode. Invitees' bookings are not
 *  this eraser's and are not listed. Read only. */
export async function bookingLinksNaming(tenantId: string, forms: ReadonlySet<string>): Promise<Record<string, unknown>[]> {
  if (!tenantId || forms.size === 0) return [];
  return (await links.listForTenantIndexed(tenantId))
    .filter((l) => l.tenantId === tenantId && (forms.has(l.ownerUserId) || forms.has(l.createdBy)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.bookingLinkId.localeCompare(b.bookingLinkId))
    .map((l) => {
      const createdBy = forms.has(l.createdBy) ? l.createdBy : 'other-participant';
      if (!forms.has(l.ownerUserId)) return { bookingLinkId: l.bookingLinkId, orgId: l.orgId, ownerUserId: 'other-participant', createdBy, createdAt: l.createdAt };
      const { videoLink: _video, ...rest } = l;
      return { ...rest, weeklyHours: l.weeklyHours.map((w) => ({ ...w })), durations: [...l.durations], createdBy };
    });
}

/** The value an erased person's id is replaced with on a booking link. */
export const ERASED_BOOKING_ACTOR = 'erased:subject';

/**
 * CHAN-F19 follow-up B (ADR 0464 §9, user decision 2026-11-22): a member DSAR on booking
 * links. A link the subject OWNS is their own availability page, so it is disabled, its
 * owner and creator become `ERASED_BOOKING_ACTOR`, and its slug (the public URL, which the
 * owner may have typed with their name in it) is replaced with a neutral random one. The
 * old slug's index row is released. Invitees' bookings are kept: they are other people's
 * records and the workspace's. A link the subject only CREATED for another owner keeps
 * running; only `createdBy` is replaced. The title, description and location are kept:
 * they describe the meeting, not the person (stated limit, ADR 0464 §9).
 * Idempotent. Returns how many links changed.
 */
export async function eraseBookingLinkSubject(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  if (!tenantId || forms.size === 0) return 0; // fail-closed — never a tenant-wide sweep
  let changed = 0;
  for (const cur of await links.listForTenantIndexed(tenantId)) {
    if (cur.tenantId !== tenantId) continue;
    const owns = forms.has(cur.ownerUserId);
    const created = forms.has(cur.createdBy);
    if (!owns && !created) continue;
    const next: BookingLink = { ...cur, updatedAt: nowIso() };
    if (created) next.createdBy = ERASED_BOOKING_ACTOR;
    if (owns) {
      next.ownerUserId = ERASED_BOOKING_ACTOR;
      next.status = 'disabled';
      next.slug = await claimSlug(`meeting-${randomUUID().slice(0, 8)}`, cur.bookingLinkId, tenantId);
    }
    await links.put(next);
    // Release the old slug only after the link points at the new one, and only if the
    // index row is still this link's (a slug is globally unique; never free another's).
    if (owns) {
      const old = await slugIndex.get(cur.slug);
      if (old && old.bookingLinkId === cur.bookingLinkId) await slugIndex.delete(cur.slug);
    }
    changed += 1;
  }
  return changed;
}

// ── Test-only reset ─────────────────────────────────────────────────────────
export async function __clearBookingLinks(): Promise<void> {
  await links.__clear();
  await slugIndex.__clear();
}
