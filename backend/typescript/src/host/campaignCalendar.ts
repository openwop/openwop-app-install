/**
 * ADR-1302 D1 (CMP-11) — the campaign calendar seam: every date a campaign calendar
 * shows, read from the feature that owns it. The fourth keyed campaign read, with the
 * contract of `campaignAttention.ts` and `campaignResults.ts`:
 *
 * - Registrations are KEYED, so a repeated boot overwrites the same slot. This module
 *   imports no feature, and there is no calendar store: a date changes where it lives.
 * - Every source is read in parallel. One whose feature is off is `unavailable`; one
 *   that throws or runs past its bound is `failed`. Neither fails the read, touches
 *   another source, or is ever shown as "nothing on these days".
 * - The registrant owns ACCESS: it gets the READER, never a request, and decides with
 *   its own feature's predicate which rows this person may see. So a route and a chat
 *   tool can ask the same question. The seam never widens that.
 * - No acting person, no dates: every source answers `unavailable` / `no_person`.
 * - Reads only. Moving a date is the owner's own route (D4).
 *
 * Window: `from` and `to` are calendar dates, both included. An instant is placed by
 * its UTC date, so a client that draws days in the viewer's zone asks for one day more
 * on each side.
 */
import { createLogger } from '../observability/logger.js';
import type { PlanExemptScope } from './operatorPlanExemption.js';

const log = createLogger('host.campaignCalendar');

export type CalendarItemKind =
  | 'campaign-start' | 'campaign-end' | 'goal' | 'launch' | 'email' | 'post'
  | 'page-publish' | 'page-unpublish' | 'review-due' | 'deliverable' | 'milestone';

export interface CalendarItem {
  /** `<source key>:<owner row id>[:<field>]`. */
  id: string;
  kind: CalendarItemKind;
  title: string;
  /** `YYYY-MM-DD` when `allDay`, else a UTC ISO instant. */
  at: string;
  allDay: boolean;
  orgId: string;
  campaignId?: string;
  /** `overdue` is the owner's record of unfinished work past its date; `held` waits on a person. */
  state: 'planned' | 'done' | 'held' | 'overdue' | 'cancelled';
  /** The owner's own screen. Absent when the owner has none yet (social posts). */
  href?: string;
  /** Which owner's change flow moves this date. Absent: this caller cannot move it here.
   *  Present: the owner's route accepts this caller and this row's state, and still checks
   *  the new date. An `email` is cancelled and scheduled again, and scheduling asks for more
   *  (the `email.scheduled-sends` toggle, approval, the mover's own recent test send, sender details): its flow must read
   *  `readiness` from the schedule route BEFORE it cancels, or a refusal loses the send. */
  move?: 'campaign' | 'launch' | 'email' | 'post' | 'page' | 'milestone';
}

/** The person the dates are read for, as plain facts the caller has resolved. */
export interface CampaignCalendarReader {
  /** Who the campaign and project rules judge (`callerSubject` on a route). */
  subject: string;
  /** The person's account, which the client-org rules judge. Absent: no account, so
   *  sources behind those rules have no rows for them. */
  userId?: string;
  /** Their own workspace, and whether it belongs to a signed-in account rather than an
   *  anonymous sandbox (`personalTenantOf`, `isDurableCaller`). */
  personalTenant?: string;
  durable: boolean;
}

/** What is switched on for this reader. Both throw when the answer cannot be read, so
 *  that source is `failed`, never "off". */
export interface CampaignCalendarAccess {
  /** The feature's toggle, and its plan when it is sold in a bundle. */
  isEnabled: (featureId: string) => Promise<boolean>;
  /** The plan alone, for a feature that checks it on every route (email). */
  planIncludes: (featureId: string) => Promise<boolean>;
  /** The operator's plan exemption (ADR 1108), as the owners' routes pass it: a rule that
   *  reads the plan answers here what it answers there. `null`: none. */
  planExemption: PlanExemptScope | null;
}

export interface CampaignCalendarQuery {
  /** `null`: nobody is asking (a system turn). */
  reader: CampaignCalendarReader | null;
  tenantId: string;
  /** One client; absent: every client the caller may read. */
  orgId?: string;
  /** One campaign; absent: all of them, and rows that belong to none. */
  campaignId?: string;
  from: string;
  to: string;
}

export interface CampaignCalendarContext extends CampaignCalendarQuery, CampaignCalendarAccess {
  reader: CampaignCalendarReader;
  now: number;
  /** Aborted when this source has run past its bound: its answer is no longer wanted, so a
   *  loop that reads per row asks `throwIfAborted()` before each one. */
  signal: AbortSignal;
}

/** `undated`: rows holding a date that is not a real date ("week 3"), so they cannot be
 *  placed. `null`: this caller's plan or settings do not include the source. */
export type CampaignCalendarRead = { items: CalendarItem[]; undated?: number } | null;

export type CampaignCalendarSource =
  | { status: 'ok'; count: number; truncated?: true; undated?: number }
  | { status: 'unavailable'; reason: 'feature_off' | 'no_person' }
  | { status: 'failed'; error: 'read_failed' | 'timeout' };

export interface CampaignCalendar { items: CalendarItem[]; sources: Record<string, CampaignCalendarSource> }

interface Registrant {
  /** The owner's toggle; `null` for a feature that is always on. */
  featureId: string | null;
  read: (ctx: CampaignCalendarContext) => Promise<CampaignCalendarRead>;
}

/** Per-source bounds: a slow source fails alone, and a crowded one says it was cut. */
export const CALENDAR_TIMEOUT_MS = 5_000;
export const CALENDAR_MAX_ITEMS = 200;
export const CALENDAR_MAX_DAYS = 92;

const DAY_MS = 86_400_000;
const registrants = new Map<string, Registrant>();

export function registerCampaignCalendar(key: string, registrant: Registrant): void {
  registrants.set(key, registrant);
}

/** Test seam: remove one source. */
export function __unregisterCampaignCalendar(key: string): void {
  registrants.delete(key);
}

// ── Dates ────────────────────────────────────────────────────────────────────

/** A real calendar date written `YYYY-MM-DD` ("2026-02-30" is not one). */
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** How many days `from`..`to` covers, both included (0 or less when reversed). */
export function calendarDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS) + 1;
}

/** An owner's stored date as a calendar place, or null when it is not one. */
export function calendarPlace(raw: string): Pick<CalendarItem, 'at' | 'allDay'> | null {
  if (isCalendarDate(raw)) return { at: raw, allDay: true };
  if (!/^\d{4}-\d{2}-\d{2}T/.test(raw)) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? { at: new Date(t).toISOString(), allDay: false } : null;
}

/** Is this time over? A date is over only once that day has ended everywhere (UTC-12). */
export function calendarPast(place: Pick<CalendarItem, 'at' | 'allDay'>, now: number): boolean {
  return (place.allDay ? Date.parse(`${place.at}T00:00:00.000Z`) + 1.5 * DAY_MS : Date.parse(place.at)) < now;
}

/** Is this row in the days and the client asked for? Not an access check. */
export function inCalendarView(ctx: Pick<CampaignCalendarQuery, 'from' | 'to' | 'orgId'>, row: { at: string; orgId: string }): boolean {
  const day = row.at.slice(0, 10);
  return day >= ctx.from && day <= ctx.to && (!ctx.orgId || row.orgId === ctx.orgId);
}

// ── Campaign links ───────────────────────────────────────────────────────────

/** Rows whose campaign link is held by ANOTHER feature: a page's by campaign-ops (its
 *  registered asset), a project's by campaign-orchestration. */
export type CalendarLinkKind = 'page' | 'project';
interface LinkReader { featureId: string | null; read: (tenantId: string) => Promise<Map<string, string>> }
const linkReaders = new Map<CalendarLinkKind, LinkReader>();

export function registerCalendarCampaignLinks(kind: CalendarLinkKind, reader: LinkReader): void {
  linkReaders.set(kind, reader);
}

/** Row id → campaign id. `null` when no feature holds such links or it is off, so which
 *  rows are a campaign's is unknown, not "none"; a failed read throws, so the source reads `failed` rather than "belongs to no campaign". */
export async function calendarCampaignLinks(ctx: CampaignCalendarContext, kind: CalendarLinkKind): Promise<Map<string, string> | null> {
  const reader = linkReaders.get(kind);
  if (!reader || (reader.featureId !== null && !(await ctx.isEnabled(reader.featureId)))) return null;
  return reader.read(ctx.tenantId);
}

// ── The read ─────────────────────────────────────────────────────────────────

const byTime = (a: CalendarItem, b: CalendarItem): number => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
const TIMED_OUT = Symbol('timeout');

async function readOne(key: string, r: Registrant, base: Omit<CampaignCalendarContext, 'signal'>, timeoutMs: number): Promise<{ source: CampaignCalendarSource; items: CalendarItem[] }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new AbortController();
  const ctx: CampaignCalendarContext = { ...base, signal: stop.signal };
  try {
    // The toggle read is inside the bound too: a hung one costs its own source only.
    const read = async (): Promise<CampaignCalendarRead> => {
      if (r.featureId !== null && !(await ctx.isEnabled(r.featureId))) return null;
      stop.signal.throwIfAborted();
      return r.read(ctx);
    };
    const out = await Promise.race([
      read(),
      new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => { resolve(TIMED_OUT); stop.abort(); }, timeoutMs); }),
    ]);
    if (out === TIMED_OUT) {
      log.warn('campaign_calendar_timeout', { key, tenantId: ctx.tenantId });
      return { source: { status: 'failed', error: 'timeout' }, items: [] };
    }
    if (out === null) return { source: { status: 'unavailable', reason: 'feature_off' }, items: [] };
    const all = out.items.filter((i) => inCalendarView(ctx, i) && (!ctx.campaignId || i.campaignId === ctx.campaignId)).sort(byTime);
    const items = all.slice(0, CALENDAR_MAX_ITEMS);
    return {
      source: { status: 'ok', count: items.length, ...(all.length > items.length ? { truncated: true as const } : {}), ...(out.undated ? { undated: out.undated } : {}) },
      items,
    };
  } catch (err) {
    log.warn('campaign_calendar_failed', { key, tenantId: ctx.tenantId, error: err instanceof Error ? err.message : String(err) });
    return { source: { status: 'failed', error: 'read_failed' }, items: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Read every source and put the items in time order. Never throws. The caller has
 *  checked the Campaign Studio toggle, the window and, for one campaign, its scope. */
export async function readCampaignCalendar(
  query: CampaignCalendarQuery,
  access: CampaignCalendarAccess,
  opts: { timeoutMs?: number; now?: number } = {},
): Promise<CampaignCalendar> {
  const { reader } = query;
  if (!reader) {
    const none: CampaignCalendarSource = { status: 'unavailable', reason: 'no_person' };
    return { items: [], sources: Object.fromEntries([...registrants.keys()].sort().map((key) => [key, none])) };
  }
  const ctx = { ...query, ...access, reader, now: opts.now ?? Date.now() };
  const read = await Promise.all([...registrants.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(async ([key, r]) => ({ key, ...(await readOne(key, r, ctx, opts.timeoutMs ?? CALENDAR_TIMEOUT_MS)) })));
  return {
    items: read.flatMap((r) => r.items).sort(byTime),
    sources: Object.fromEntries(read.map((r) => [r.key, r.source])),
  };
}
