/**
 * The ONE Intl wrapper for "what time is it there?" (ADR 0955 P2 architect finding 3).
 * Used by notification quiet hours (fails toward delivering) and journey send windows
 * (fail toward not sending): the semantics differ, the clock reading must not.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  let f = formatters.get(timeZone);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-US', { timeZone, hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit' }); }
    catch { return null; }
    formatters.set(timeZone, f);
  }
  return f;
}

/** True iff `tz` is an IANA zone this runtime knows. */
export function isValidTimeZone(tz: unknown): tz is string {
  return typeof tz === 'string' && tz.length > 0 && tz.length <= 64 && formatterFor(tz) !== null;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Local minute-of-day (0–1439) and weekday (0 = Sunday) of `at` in `timeZone`; null on a bad zone. */
export function localClock(at: Date, timeZone: string): { minuteOfDay: number; weekday: number } | null {
  const f = formatterFor(timeZone);
  if (!f) return null;
  const parts = f.formatToParts(at);
  const weekday = WEEKDAYS.indexOf(parts.find((p) => p.type === 'weekday')?.value ?? '');
  const hour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  if (weekday < 0 || !Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { minuteOfDay: hour * 60 + minute, weekday };
}

/** `"HH:MM"` → minutes, or null. */
export function parseClockTime(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const fullFormatters = new Map<string, Intl.DateTimeFormat>();

/** The zone's UTC offset at `ms`, in ms (local wall time read as UTC, minus `ms`). */
function offsetAt(ms: number, timeZone: string): number | null {
  let f = fullFormatters.get(timeZone);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    catch { return null; }
    fullFormatters.set(timeZone, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  const wall = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!, p.second!);
  return Number.isFinite(wall) ? wall - (ms - (ms % 1000 + 1000) % 1000) : null;
}

/**
 * ADR 1257 P2 — the UTC instant of a local wall time (`YYYY-MM-DD`, `HH:MM`) in `timeZone`;
 * null on a bad zone or date. Across a DST change it follows the usual "compatible" rule:
 *  - a time that does not exist (the spring-forward gap, e.g. 02:30 when clocks jump from
 *    02:00 to 03:00) is moved FORWARD by the gap (03:30 local);
 *  - a time that happens twice (the fall-back repeat, e.g. 01:30) is the FIRST of the two.
 * Pure: the same inputs give the same instant, whatever the clock says.
 */
export function zonedWallTimeToInstant(localDate: string, localTime: string, timeZone: string): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  const minute = parseClockTime(localTime);
  if (!d || minute === null) return null;
  const wall = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Math.floor(minute / 60), minute % 60);
  const back = new Date(wall);
  if (!Number.isFinite(wall) || back.getUTCFullYear() !== Number(d[1]) || back.getUTCMonth() !== Number(d[2]) - 1 || back.getUTCDate() !== Number(d[3])) return null;
  // Offsets a day either side bracket any single transition (no zone changes twice in 48 h).
  const before = offsetAt(wall - 86_400_000, timeZone);
  const after = offsetAt(wall + 86_400_000, timeZone);
  if (before === null || after === null) return null;
  const fits = (t: number): boolean => offsetAt(t, timeZone) === wall - t;
  const candidates = [wall - before, wall - after].filter(fits);
  if (candidates.length > 0) return Math.min(...candidates); // the repeat: the first of the two
  return wall - before; // the gap: read with the offset in force before it, i.e. moved forward
}

/**
 * The rule of `zonedWallTimeToInstant` for MANY times of one local day: the zone is read a
 * bounded number of times for the day, and each time of it is then arithmetic (a cron may
 * list 1,440). `dayUtcMs` is the local date's midnight written as UTC; null on a bad zone.
 */
export function zonedDayToInstants(dayUtcMs: number, timeZone: string): ((minuteOfDay: number) => number) | null {
  // Every instant of a local day lies between these two (no zone changes twice in 72 h).
  let lo = dayUtcMs - 86_400_000;
  let hi = dayUtcMs + 2 * 86_400_000;
  const before = offsetAt(lo, timeZone);
  const after = offsetAt(hi, timeZone);
  if (before === null || after === null) return null;
  if (before === after) return (minuteOfDay) => dayUtcMs + minuteOfDay * 60_000 - before;
  while (hi - lo > 60_000) { // the first minute on the new offset
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (offsetAt(mid, timeZone) === before) lo = mid; else hi = mid;
  }
  return (minuteOfDay) => {
    const wall = dayUtcMs + minuteOfDay * 60_000;
    // Before the change: the only reading, or the first of two. After it: the new offset,
    // unless that reads before the change, which is the gap (moved forward).
    return wall - before < hi || wall - after < hi ? wall - before : wall - after;
  };
}

// ADR 1257 P2 — moved here from `features/campaign-journeys/sendPolicy.ts` (which re-exports
// it), so every feature reads a recipient's zones in the ADR 0955 D4 order from one place.
/** Countries whose numbers map to a known set of zones. Several zones ⇒ intersect. */
const COUNTRY_ZONES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['+1', ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu']],
  ['+44', ['Europe/London']], ['+353', ['Europe/Dublin']], ['+33', ['Europe/Paris']], ['+49', ['Europe/Berlin']],
  ['+34', ['Europe/Madrid']], ['+39', ['Europe/Rome']], ['+31', ['Europe/Amsterdam']], ['+32', ['Europe/Brussels']],
  ['+41', ['Europe/Zurich']], ['+46', ['Europe/Stockholm']], ['+47', ['Europe/Oslo']], ['+45', ['Europe/Copenhagen']],
  ['+351', ['Europe/Lisbon']], ['+48', ['Europe/Warsaw']], ['+91', ['Asia/Kolkata']], ['+81', ['Asia/Tokyo']],
  ['+65', ['Asia/Singapore']], ['+64', ['Pacific/Auckland']],
  ['+61', ['Australia/Perth', 'Australia/Adelaide', 'Australia/Sydney']],
  ['+55', ['America/Manaus', 'America/Sao_Paulo']],
  ['+52', ['America/Tijuana', 'America/Mexico_City', 'America/Cancun']],
];

export interface ZoneResolution { zones: string[]; basis: 'contact_timezone' | 'client_default' | 'phone_country' | 'unknown' }

/** Which zones a recipient may be in, by the D4 order. */
export function zonesFor(input: { contactTimezone?: unknown; defaultTimezone?: string; phone?: string }): ZoneResolution {
  if (isValidTimeZone(input.contactTimezone)) return { zones: [input.contactTimezone], basis: 'contact_timezone' };
  if (input.defaultTimezone && isValidTimeZone(input.defaultTimezone)) return { zones: [input.defaultTimezone], basis: 'client_default' };
  if (input.phone) {
    const match = [...COUNTRY_ZONES].sort((a, b) => b[0].length - a[0].length).find(([prefix]) => input.phone!.startsWith(prefix));
    if (match) return { zones: [...match[1]], basis: 'phone_country' };
  }
  return { zones: [], basis: 'unknown' };
}
