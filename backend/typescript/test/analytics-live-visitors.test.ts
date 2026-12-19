/**
 * unique-kill: backend/typescript/src/features/analytics/liveVisitors.ts — live visitors counted per event, outside the time window, or across another organisation
 *
 * Campaign Studio ANL-13 — the live visitor count.
 *
 * Sabotages (each run, each red): events counted instead of distinct visitors reds
 * 1; the window ignored reds 2; a session counted beside its own visitor hash reds
 * 3; an event with no identity guessed into the count reds 3; a server-recorded
 * conversion counted as presence reds 4; another org's events counted reds 5.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __resetAnalyticsStore, recordEvent, FORM_SUBMITTED_EVENT } from '../src/features/analytics/analyticsService.js';
import { countLiveVisitors, liveVisitors, LIVE_WINDOW_MINUTES } from '../src/features/analytics/liveVisitors.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const pv = (ts: string, over: { visitorHash?: string; sessionKey?: string } = {}) => ({ ts, type: 'pageview' as const, ...over });

beforeEach(async () => {
  __resetHostExtPersistence();
  initHostExtPersistence(openSqliteStorage(':memory:'));
  await __resetAnalyticsStore();
});

describe('ANL-13 — live visitors', () => {
  it('1. counts distinct visitors, not events', () => {
    const out = countLiveVisitors([pv(ago(1), { visitorHash: 'a' }), pv(ago(2), { visitorHash: 'a' }), pv(ago(3), { visitorHash: 'a' }), pv(ago(1), { visitorHash: 'b' })], NOW);
    expect(out).toEqual({ visitors: 2, windowMinutes: LIVE_WINDOW_MINUTES, basis: 'visitor', unattributed: 0, capped: false, asOf: new Date(NOW).toISOString() });
  });

  it('2. only the last five minutes count; an event stamped in the future does not', () => {
    const out = countLiveVisitors([pv(ago(4.9), { visitorHash: 'in' }), pv(ago(5.1), { visitorHash: 'old' }), pv(ago(600), { visitorHash: 'older' }), pv(ago(-1), { visitorHash: 'future' })], NOW);
    expect(out.visitors).toBe(1);
    expect(countLiveVisitors([], NOW)).toMatchObject({ visitors: 0, basis: 'none' });
  });

  it('3. a session is counted only when it has no visitor hash; no identity is reported apart', () => {
    const out = countLiveVisitors([
      pv(ago(1), { visitorHash: 'a', sessionKey: 's1' }),
      pv(ago(1), { sessionKey: 's1' }), // the same person, one event without the hash
      pv(ago(1), { sessionKey: 's2' }),
      pv(ago(1), { sessionKey: 's2' }),
      pv(ago(1)), // nothing to tell people apart by
    ], NOW);
    expect(out).toMatchObject({ visitors: 2, basis: 'mixed', unattributed: 1 });
    expect(countLiveVisitors([pv(ago(1), { sessionKey: 's9' })], NOW)).toMatchObject({ visitors: 1, basis: 'session' });
  });

  it('4. a conversion the server recorded is not presence', () => {
    const out = countLiveVisitors([{ ts: ago(1), type: 'conversion', name: FORM_SUBMITTED_EVENT, sessionKey: 'server' }, { ts: ago(1), type: 'conversion', name: 'signup', sessionKey: 'real' }], NOW);
    expect(out.visitors).toBe(1);
  });

  it('5. the stored read is scoped to the tenant and org', async () => {
    await recordEvent({ tenantId: 't1', orgId: 'o1', raw: { type: 'pageview', path: '/a', sessionKey: 'mine-1' }, visitorHash: 'h1' });
    await recordEvent({ tenantId: 't1', orgId: 'o1', raw: { type: 'pageview', path: '/b', sessionKey: 'mine-1' }, visitorHash: 'h1' });
    await recordEvent({ tenantId: 't1', orgId: 'o2', raw: { type: 'pageview', path: '/a', sessionKey: 'other-org' }, visitorHash: 'h2' });
    await recordEvent({ tenantId: 't2', orgId: 'o1', raw: { type: 'pageview', path: '/a', sessionKey: 'other-tenant' }, visitorHash: 'h3' });
    expect(await liveVisitors('t1', 'o1')).toMatchObject({ visitors: 1, basis: 'visitor', capped: false });
    expect(await liveVisitors('t1', 'o3')).toMatchObject({ visitors: 0, basis: 'none' });
    // Read as of an hour from now, the same events are no longer live.
    expect((await liveVisitors('t1', 'o1', Date.now() + 3_600_000)).visitors).toBe(0);
  });
});
