/**
 * Wall-clock cron evaluator (host/cronSchedule.ts) — parsing + next-fire.
 *
 * Covers the four UI cadence presets (parsed field sets AND next fire), the union
 * day rule, step/range/list tokens, timezone-aware evaluation, and
 * malformed-expression rejection, and the two daylight-saving days.
 *
 * Tracker TST-CQF-3 (w68). Sabotage-witnessed: red when the union rule becomes
 * AND, when dow 7 is not folded to 0, when the first candidate is not strictly
 * after the anchor, when an out-of-range hi bound is accepted, when the timezone
 * is ignored, when a match is returned one minute late, and when dowRestricted is
 * hard-wired false. w68 cut "a far-past anchor yields the next future slot": the
 * function has no collapse logic (that is the daemon's), so the case was the
 * hourly case on another date — the same sabotage (a match returned a minute
 * late) reddened both, and 'hourly fires at the top of the next hour' remains.
 */

import { describe, expect, it, vi } from 'vitest';
import { parseCron, computeNextFire } from '../src/host/cronSchedule.js';

/** Render an epoch-ms instant to a UTC ISO minute string for stable asserts. */
function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

describe('parseCron', () => {
  it('parses the four UI presets into their exact field sets', () => {
    const fields = (expr: string) => {
      const c = parseCron(expr);
      return c && { minute: [...c.minute], hour: [...c.hour].length, dow: [...c.dow] };
    };
    // hourly: minute 0 of every hour, every day
    expect(fields('0 * * * *')).toEqual({ minute: [0], hour: 24, dow: [0, 1, 2, 3, 4, 5, 6] });
    // daily 09:00
    expect([...(parseCron('0 9 * * *')?.hour ?? [])]).toEqual([9]);
    // weekdays 09:00 — the range expands to EXACTLY Mon..Fri
    expect(fields('0 9 * * 1-5')).toEqual({ minute: [0], hour: 1, dow: [1, 2, 3, 4, 5] });
    // weekly Mon 09:00
    expect(fields('0 9 * * 1')).toEqual({ minute: [0], hour: 1, dow: [1] });
  });

  it('rejects malformed expressions', () => {
    expect(parseCron('')).toBeNull();
    expect(parseCron('* * * *')).toBeNull(); // 4 fields
    expect(parseCron('* * * * * *')).toBeNull(); // 6 fields
    expect(parseCron('60 * * * *')).toBeNull(); // minute out of range
    expect(parseCron('* 24 * * *')).toBeNull(); // hour out of range
    expect(parseCron('* * * * 7')).not.toBeNull(); // dow 7 is valid (Sunday)
    expect(parseCron('* * * * 8')).toBeNull(); // dow 8 is out of range
    expect(parseCron('abc * * * *')).toBeNull();
    expect(parseCron('5-2 * * * *')).toBeNull(); // inverted range
    expect(parseCron('*/0 * * * *')).toBeNull(); // zero step
  });

  it('treats dow 7 and 0 both as Sunday', () => {
    const a = parseCron('0 0 * * 0')!;
    const b = parseCron('0 0 * * 7')!;
    expect([...a.dow]).toEqual([0]);
    expect([...b.dow]).toEqual([0]);
  });

  it('tracks dom/dow restriction flags for the union rule', () => {
    expect(parseCron('0 0 * * *')!.domRestricted).toBe(false);
    expect(parseCron('0 0 * * *')!.dowRestricted).toBe(false);
    expect(parseCron('0 0 15 * *')!.domRestricted).toBe(true);
    expect(parseCron('0 0 * * 1')!.dowRestricted).toBe(true);
  });
});

describe('computeNextFire — UTC', () => {
  it('hourly fires at the top of the next hour', () => {
    const after = Date.parse('2026-06-02T10:15:00Z');
    expect(iso(computeNextFire('0 * * * *', after))).toBe('2026-06-02T11:00:00.000Z');
  });

  it('daily 09:00 rolls to the next day when already past', () => {
    const after = Date.parse('2026-06-02T10:00:00Z');
    expect(iso(computeNextFire('0 9 * * *', after))).toBe('2026-06-03T09:00:00.000Z');
  });

  it('daily 09:00 fires same day when still before', () => {
    const after = Date.parse('2026-06-02T08:00:00Z');
    expect(iso(computeNextFire('0 9 * * *', after))).toBe('2026-06-02T09:00:00.000Z');
  });

  it('weekdays skip the weekend (2026-06-06 is a Saturday)', () => {
    const after = Date.parse('2026-06-05T10:00:00Z'); // Friday after 09:00
    expect(iso(computeNextFire('0 9 * * 1-5', after))).toBe('2026-06-08T09:00:00.000Z'); // Monday
  });

  it('weekly Monday 09:00', () => {
    const after = Date.parse('2026-06-02T10:00:00Z'); // Tuesday
    expect(iso(computeNextFire('0 9 * * 1', after))).toBe('2026-06-08T09:00:00.000Z'); // next Monday
  });

  it('is strictly after — a fire exactly on a slot advances to the following slot', () => {
    const onSlot = Date.parse('2026-06-02T11:00:00Z');
    expect(iso(computeNextFire('0 * * * *', onSlot))).toBe('2026-06-02T12:00:00.000Z');
  });

  it('union day rule: dom OR dow when both restricted', () => {
    // 15th of the month OR any Monday, at 00:00.
    const after = Date.parse('2026-06-02T01:00:00Z'); // Tue Jun 2
    // Next Monday (Jun 8) comes before the 15th.
    expect(iso(computeNextFire('0 0 15 * 1', after))).toBe('2026-06-08T00:00:00.000Z');
  });

  it('returns null for an unparseable expression', () => {
    expect(computeNextFire('not a cron', Date.now())).toBeNull();
  });
});

describe('computeNextFire — timezone', () => {
  it('daily 09:00 in America/New_York is 13:00Z in June (EDT, UTC-4)', () => {
    const after = Date.parse('2026-06-02T05:00:00Z'); // 01:00 EDT
    expect(iso(computeNextFire('0 9 * * *', after, 'America/New_York'))).toBe('2026-06-02T13:00:00.000Z');
  });

  it('the same expression in UTC fires at 09:00Z', () => {
    const after = Date.parse('2026-06-02T05:00:00Z');
    expect(iso(computeNextFire('0 9 * * *', after, 'UTC'))).toBe('2026-06-02T09:00:00.000Z');
  });

  /** The next `count` fires after `from`, each searched from the one before. */
  const fires = (cron: string, from: string, zone: string, count: number): Array<string | null> => {
    const out: Array<string | null> = [];
    let at: number | null = Date.parse(from);
    for (let i = 0; i < count && at !== null; i++) { at = computeNextFire(cron, at, zone); out.push(iso(at)?.slice(0, 16) ?? null); }
    return out;
  };

  it.each([
    ['New York', '0 2 * * 0', '2027-03-13T12:00:00Z', 'America/New_York', ['2027-03-14T07:00', '2027-03-21T06:00']], // 03:00, then 02:00
    ['London', '30 1 * * *', '2027-03-27T12:00:00Z', 'Europe/London', ['2027-03-28T01:30', '2027-03-29T00:30']], // 02:30, then 01:30
    ['Lord Howe', '15 2 * * *', '2026-10-03T00:00:00Z', 'Australia/Lord_Howe', ['2026-10-03T15:45', '2026-10-04T15:15']], // 02:45, then 02:15
    ['two times that land together fire once', '0 2,3 * * *', '2027-03-13T12:00:00Z', 'America/New_York', ['2027-03-14T07:00', '2027-03-15T06:00', '2027-03-15T07:00']],
  ])('a fixed time the clocks skip moves forward, that day: %s', (_where, cron, from, zone, want) => {
    expect(fires(cron, from, zone, want.length)).toEqual(want);
  });

  it.each([
    ['New York', '0 1 1 * *', '2026-10-31T12:00:00Z', 'America/New_York', ['2026-11-01T05:00', '2026-12-01T06:00']],
    ['London', '30 1 * * *', '2026-10-24T12:00:00Z', 'Europe/London', ['2026-10-25T00:30', '2026-10-26T01:30']],
    ['Lord Howe', '45 1 * * *', '2026-04-04T00:00:00Z', 'Australia/Lord_Howe', ['2026-04-04T14:45', '2026-04-05T15:15']],
  ])('a fixed time the clocks repeat fires the first time only: %s', (_where, cron, from, zone, want) => {
    expect(fires(cron, from, zone, want.length)).toEqual(want);
  });

  it('a list of every minute and hour reads the zone per day, not per time (one job must not hold up the host)', () => {
    const list = (n: number): string => Array.from({ length: n }, (_, i) => i).join(',');
    const every = `${list(60)} ${list(24)} * * *`;
    const read = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    try {
      // An ordinary day, then the spring and the autumn change.
      for (const [from, want] of [['2026-06-02T05:00:00Z', '2026-06-02T05:01'], ['2027-03-14T06:59:00Z', '2027-03-14T07:00'], ['2026-11-01T05:59:00Z', '2026-11-01T07:00']] as const) {
        read.mockClear();
        expect(fires(every, from, 'America/New_York', 1)).toEqual([want]);
        expect(read.mock.calls.length, from).toBeGreaterThan(0);
        expect(read.mock.calls.length, from).toBeLessThan(100);
      }
    } finally { read.mockRestore(); }
  });

  it('a wildcard, step or range in the hour keeps running every real hour', () => {
    for (const cron of ['0 * * * *', '0 */1 * * *', '0 0-23 * * *']) {
      expect(fires(cron, '2026-11-01T04:30:00Z', 'America/New_York', 3), cron).toEqual(['2026-11-01T05:00', '2026-11-01T06:00', '2026-11-01T07:00']);
      expect(fires(cron, '2027-03-14T05:30:00Z', 'America/New_York', 3), cron).toEqual(['2027-03-14T06:00', '2027-03-14T07:00', '2027-03-14T08:00']);
    }
  });
});
