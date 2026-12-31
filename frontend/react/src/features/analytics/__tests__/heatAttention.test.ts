/**
 * Campaign Studio BEH-03 — attention levels. Pure.
 *
 * Sabotage (heatAttention.ts), one at a time: comparing with a fixed number of
 * seconds instead of the page's longest reds 1; listing a removed section (no
 * `position`) as unseen reds 3; listing unseen sections when nothing was measured
 * reds 4; dropping the `measured` filter reds 2.
 *
 * ADR 0951 P5 (BEH-14) — the reading pattern, at each edge. Red when: a threshold moves;
 * averages are used in place of total time; page order or an unseen section is ignored.
 */
import { describe, expect, it } from 'vitest';
import { attentionRows, readingPattern } from '../heatAttention.js';

const label = (id: string, position?: number) => ({ id, type: 'hero', heading: '', ...(position !== undefined ? { position } : {}) });

describe('BEH-03 — attentionRows', () => {
  it('1. levels compare each section with the one held longest on the page', () => {
    const rows = attentionRows([
      { section: 'a', avgMs: 9000, views: 10 },
      { section: 'b', avgMs: 6000, views: 10 }, // exactly two thirds: hot
      { section: 'c', avgMs: 5999, views: 10 },
      { section: 'd', avgMs: 3000, views: 10 }, // exactly one third: warm
      { section: 'e', avgMs: 2999, views: 10 },
    ], undefined);
    expect(rows.map((r) => [r.section, r.level])).toEqual([['a', 'hot'], ['b', 'hot'], ['c', 'warm'], ['d', 'warm'], ['e', 'cold']]);
    // The same seconds on a page whose longest is shorter rank differently.
    expect(attentionRows([{ section: 'e', avgMs: 2999, views: 1 }], undefined)).toEqual([{ section: 'e', level: 'hot', avgMs: 2999, views: 1 }]);
  });

  it('2. a section on the page with no heat row is listed last, in page order, with no time', () => {
    const rows = attentionRows([{ section: 'b', avgMs: 4000, views: 3 }], [label('c', 3), label('a', 1), label('b', 2)]);
    expect(rows).toEqual([
      { section: 'b', level: 'hot', avgMs: 4000, views: 3 },
      { section: 'a', level: 'none', avgMs: null, views: 0 },
      { section: 'c', level: 'none', avgMs: null, views: 0 },
    ]);
  });

  it('3. a section no longer on the page is never called unseen', () => {
    expect(attentionRows([{ section: 'b', avgMs: 4000, views: 3 }], [label('gone')]).map((r) => r.section)).toEqual(['b']);
  });

  it('4. nothing measured: no rows at all, so the empty state shows', () => {
    expect(attentionRows([], [label('a', 1), label('b', 2)])).toEqual([]);
  });

  it('5. zero time everywhere is cold, never a division by zero', () => {
    expect(attentionRows([{ section: 'a', avgMs: 0, views: 2 }], undefined)).toEqual([{ section: 'a', level: 'cold', avgMs: 0, views: 2 }]);
  });
});

describe('ADR 0951 P5 — readingPattern', () => {
  const ID = ['a', 'b', 'c', 'd', 'e', 'f'];
  /** Sections in page order holding these total times (one view each). */
  const pattern = (times: number[], views = 100): ReturnType<typeof readingPattern> =>
    readingPattern(times.map((ms, i) => ({ section: ID[i]!, avgMs: ms, views: 1 })), times.map((_, i) => label(ID[i]!, i + 1)), views);

  it('says nothing under 100 page views or five placed sections', () => {
    expect(pattern([90, 5, 3, 1, 1], 99)).toBeNull();
    expect(pattern([90, 5, 3, 1, 1], 100)).toBe('top_heavy');
    expect(pattern([90, 5, 3, 2])).toBeNull();
    // A section no longer on the page is not one of the five.
    expect(readingPattern([], [label('a', 1), label('b', 2), label('c', 3), label('d', 4), label('gone')], 100)).toBeNull();
    expect(readingPattern([{ section: 'a', avgMs: 9, views: 9 }], undefined, 500)).toBeNull();
  });

  it('top-heavy: from 60% of the time in the first third, rounded up', () => {
    expect(pattern([500, 100, 400, 0, 0])).toBe('top_heavy'); // exactly 60% in two of five
    expect(pattern([499, 100, 401, 0, 0])).toBe('unclear');
  });

  it('even: the longest is at most twice the shortest', () => {
    expect(pattern([20, 10, 10, 10, 20])).toBe('even');
    expect(pattern([20, 10, 10, 10, 21])).toBe('skips_ahead');
  });

  it('skips ahead: a section gets more time than two above it, not one', () => {
    expect(pattern([30, 1, 40, 5, 4])).toBe('skips_ahead'); // the third beats both above it
    expect(pattern([30, 1, 29, 1, 1])).toBe('unclear'); // it beats only one
    // Nobody held the first two: they may be hidden on this device, so nothing was skipped.
    expect(pattern([0, 0, 40, 5, 4])).toBe('unclear');
  });

  it('uses total time in page order, and counts an unseen section as none', () => {
    const page = [label('c', 3), label('a', 1), label('e', 5), label('b', 2), label('d', 4)];
    // The last section has the longest average, held by one person.
    const seen = [{ section: 'e', avgMs: 9000, views: 1 }, { section: 'a', avgMs: 2000, views: 100 }, { section: 'b', avgMs: 1000, views: 80 }];
    expect(readingPattern(seen, page, 100)).toBe('top_heavy');
    expect(pattern([0, 0, 0, 0, 0])).toBe('unclear');
  });
});
