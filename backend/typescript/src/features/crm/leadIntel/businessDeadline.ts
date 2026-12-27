/**
 * ADR 0954 D10 — when a lead's first touch is due, for the queue.
 *
 * The instant that drives the clock is computed by the pure `sla-deadline` node
 * (`packs/feature.crm.nodes`) and frozen in the routing run. The queue shows many
 * leads at once, so it computes the same instant from the same recorded snapshot
 * instead of reading every run's events. A pack cannot import host code, so there
 * are two implementations; `adr0954-p3-speed-to-lead.test.ts` holds them equal,
 * daylight-saving changes included.
 */
import { parseHhmm, wallClockInZone, wallClockToUtc, type WeeklyHours } from '../bookingTime.js';

const MINUTE = 60_000;

/** A wall-clock minute in `timeZone` as an instant. A time inside a
 *  daylight-saving gap is the first instant after the gap. */
function instantOf(wallMs: number, timeZone: string): number {
  for (let k = 0; k <= 24 * 60; k++) {
    const d = new Date(wallMs + k * MINUTE);
    const at = wallClockToUtc({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() }, timeZone);
    if (at !== null) return at;
  }
  throw new Error(`no such time in ${timeZone}`);
}

/** Add `minutes` of business time to `fromMs` (around the clock when no hours are
 *  set). Throws when the hours never open long enough, never returns a guess. */
export function addBusinessTime(fromMs: number, minutes: number, timeZone?: string, weekly?: readonly WeeklyHours[]): number {
  if (!timeZone || !weekly || weekly.length === 0) return fromMs + minutes * MINUTE;
  let t = Math.ceil(fromMs / MINUTE) * MINUTE;
  let left = minutes;
  for (let i = 0; i < 1000; i++) {
    if (left <= 0) return t;
    const wall = wallClockInZone(t, timeZone);
    if (!wall) throw new Error(`unknown time zone ${timeZone}`);
    const midnight = Date.UTC(wall.year, wall.month - 1, wall.day);
    const weekday = new Date(midnight).getUTCDay();
    const now = wall.hour * 60 + wall.minute;
    const open = weekly.filter((w) => w.day === weekday)
      .map((w) => ({ start: parseHhmm(w.start) ?? 0, end: parseHhmm(w.end) ?? 0 }))
      .sort((a, b) => a.start - b.start)
      .find((w) => w.end > now);
    let next: number;
    if (!open) next = instantOf(midnight + 24 * 60 * MINUTE, timeZone);
    else if (now < open.start) next = instantOf(midnight + open.start * MINUTE, timeZone);
    else {
      const available = open.end - now;
      if (left <= available) return t + left * MINUTE;
      left -= available;
      next = instantOf(midnight + open.end * MINUTE, timeZone);
    }
    if (next <= t) throw new Error(`the business-hours clock did not advance in ${timeZone}`);
    t = next;
  }
  throw new Error('the business hours never open long enough for this target');
}
