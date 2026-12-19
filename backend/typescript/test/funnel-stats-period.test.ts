/**
 * Campaign Studio FUN-07 — the funnel stats period, the pure half. The route half
 * (wiring, refusals, an empty period) is in `funnels-phase3.test.ts`.
 *
 * Sabotage (funnelStats.ts): `days` in place of `days - 1` reds 1; `>` in place of
 * `>=` reds 2; filtering when `since` is null reds 3.
 */
import { describe, expect, it } from 'vitest';
import { funnelStatsInPeriod, funnelStatsSince, type FunnelDayStat } from '../src/features/funnels/funnelStats.js';

const day = (d: string): FunnelDayStat => ({ statId: `t:o:f:${d}`, tenantId: 't', orgId: 'o', funnelId: 'f', day: d, steps: {}, rebuiltAt: '2026-12-18T00:00:00.000Z' });
const NOW = Date.parse('2026-12-18T15:30:00.000Z');

describe('FUN-07 — funnel stats period', () => {
  it('1. a period ends today and counts today: 7 days is today and the six before', () => {
    expect(funnelStatsSince(7, NOW)).toBe('2026-12-12');
    expect(funnelStatsSince(30, NOW)).toBe('2026-11-19');
    expect(funnelStatsSince(90, NOW)).toBe('2026-09-20');
    expect(funnelStatsSince(7, Date.parse('2026-12-18T00:00:00.000Z'))).toBe('2026-12-12'); // the first instant of the UTC day
  });

  it('2. the first day of the period is in it; the day before is not', () => {
    const rows = [day('2026-12-11'), day('2026-12-12'), day('2026-12-18')];
    expect(funnelStatsInPeriod(rows, '2026-12-12').map((r) => r.day)).toEqual(['2026-12-12', '2026-12-18']);
  });

  it('3. no period is every row, as a copy', () => {
    const rows = [day('2020-01-01'), day('2026-12-18')];
    const out = funnelStatsInPeriod(rows, null);
    expect(out).toEqual(rows);
    expect(out).not.toBe(rows);
  });
});
