/**
 * The ONE rule engine for anything that opens over a public page by itself
 * (ADR-1324 D2; FRM-10 forms today, on-page messages later). Pure: no DOM, no
 * storage, no clock and no idea what is inside the overlay. The caller says what is
 * true right now, and the engine answers what may open.
 *
 * The server has already narrowed the rules to this page, so page ids never reach a
 * visitor's browser.
 *
 * The limits below are not settings, so no configuration can make a page hostile:
 *  - at most one overlay by itself per page view, never in the first 5 seconds;
 *  - never on a step where money or an application is being handled;
 *  - never while something else has the visitor (a dialog, the consent banner, a
 *    field they are typing in);
 *  - `leave` needs a mouse, so it never fires on touch;
 *  - once the visitor has done what it asks, it never opens again.
 *
 * A `button` display is the visitor's own request. It skips the limits that exist to
 * stop interruptions (the 5 seconds, once per view, "every N days") and keeps the rest.
 */

export type DisplayKind = 'popup' | 'slide-in' | 'bar';
export type DisplayTrigger =
  | { kind: 'delay'; seconds: number }
  | { kind: 'scroll'; percent: number }
  | { kind: 'leave' }
  | { kind: 'button'; label: string };

export interface DisplayRule {
  displayId: string;
  as: DisplayKind;
  trigger: DisplayTrigger;
  audience: 'everyone' | 'returning';
  everyDays: number;
}

/** What this browser remembers of one display (epoch milliseconds). */
export interface DisplaySeen { shownAt?: number; doneAt?: number }

export interface DisplayMoment {
  /** What kind of page this is; see `NEVER_PLACES`. */
  place: string;
  now: number;
  arrivedAt: number;
  /** The furthest the visitor has scrolled in this view, 0 to 100. */
  scrolledPercent: number;
  /** The pointer has just left through the top of the window. */
  leaving: boolean;
  /** The visitor has a mouse or trackpad. */
  hasMouse: boolean;
  /** A dialog or the consent banner is open, or the visitor is typing. */
  busy: boolean;
  /** Known, with consent, from an earlier day. */
  returning: boolean;
  /** Something already opened by itself in this page view. */
  shownThisView: boolean;
  seen: Readonly<Record<string, DisplaySeen>>;
}

export const MIN_SECONDS_ON_PAGE = 5;
const DAY_MS = 86_400_000;
const NEVER_PLACES: ReadonlySet<string> = new Set(['checkout', 'upsell', 'downsell', 'application']);

/** May anything open on this kind of page at all? */
export function placeAllowsDisplays(place: string): boolean {
  return !NEVER_PLACES.has(place);
}

function eligible(rule: DisplayRule, m: DisplayMoment): boolean {
  return placeAllowsDisplays(m.place)
    && m.seen[rule.displayId]?.doneAt === undefined
    && (rule.audience !== 'returning' || m.returning);
}

function triggered(t: DisplayTrigger, m: DisplayMoment): boolean {
  switch (t.kind) {
    case 'delay': return m.now - m.arrivedAt >= t.seconds * 1000;
    case 'scroll': return m.scrolledPercent >= t.percent;
    case 'leave': return m.leaving && m.hasMouse;
    case 'button': return false; // only the visitor opens it
  }
}

/** What should open by itself right now: the first rule that qualifies, or null. */
export function displayToOpen<R extends DisplayRule>(rules: readonly R[], m: DisplayMoment): R | null {
  if (m.shownThisView || m.busy || m.now - m.arrivedAt < MIN_SECONDS_ON_PAGE * 1000) return null;
  return rules.find((r) => {
    const shownAt = m.seen[r.displayId]?.shownAt;
    const rested = shownAt === undefined || m.now - shownAt >= r.everyDays * DAY_MS;
    return eligible(r, m) && rested && triggered(r.trigger, m);
  }) ?? null;
}

/** The display whose button is on the page now: at most one, so buttons never stack. */
export function displayToOffer<R extends DisplayRule>(rules: readonly R[], m: Pick<DisplayMoment, 'place' | 'returning' | 'seen'>): (R & { trigger: { kind: 'button'; label: string } }) | null {
  const full: DisplayMoment = { now: 0, arrivedAt: 0, scrolledPercent: 0, leaving: false, hasMouse: false, busy: false, shownThisView: false, ...m };
  for (const r of rules) if (r.trigger.kind === 'button' && eligible(r, full)) return { ...r, trigger: r.trigger };
  return null;
}
