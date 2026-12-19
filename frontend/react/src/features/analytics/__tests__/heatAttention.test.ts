/**
 * Campaign Studio BEH-03 — attention levels. Pure.
 *
 * Sabotage (heatAttention.ts), one at a time: comparing with a fixed number of
 * seconds instead of the page's longest reds 1; listing a removed section (no
 * `position`) as unseen reds 3; listing unseen sections when nothing was measured
 * reds 4; dropping the `measured` filter reds 2.
 */
import { describe, expect, it } from 'vitest';
import { attentionRows } from '../heatAttention.js';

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
