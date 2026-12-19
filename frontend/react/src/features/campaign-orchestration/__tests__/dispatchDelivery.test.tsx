/**
 * ADR 0571 (revised 2026-12-19) — a dispatched ad's delivery on the Launch ledger.
 *
 * unique-kill: frontend/react/src/features/campaign-orchestration/DispatchDelivery.tsx — the ledger chip going back to a hard-coded "Created paused", or a failed platform read drawn as a platform state
 *
 *   - D4: an ad Go live turned on reads "Turned on by Go live", not "Created
 *     paused"; with no request stamp it still says what it was at dispatch.
 *   - D5: the platform's state shows with its age; an old one, or one with a
 *     failed sync since, reads as possibly out of date — and so does one whose
 *     delivery read failed since while the sync itself was only `partial`.
 *   - A failed read is named, and never drawn as "Paused".
 *   - A platform with no verified reader says so; it never guesses a state.
 *   - The hook does not read until the ledger has rows.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { AdDispatch } from '../campaignStudioClient.js';
import type { DeliverySection } from '../resultsClient.js';

const h = vi.hoisted(() => ({ getCampaignResults: vi.fn() }));
vi.mock('../resultsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignResults: h.getCampaignResults }));

import { DispatchDeliveryChips, isStale, useDeliverySection, type DeliveryRead } from '../DispatchDelivery.js';

const D: AdDispatch = { platform: 'meta', platformCampaignId: '111', platformAdSetId: '112', platformAdId: '113', createdAt: '2026-12-01T00:00:00.000Z' };
const now = new Date().toISOString();
const section = (over: Partial<DeliverySection> = {}): DeliverySection => ({
  items: [{ platform: 'meta', platformCampaignId: '111', reader: 'available', observed: [{ platformAdId: '113', state: 'rejected', rawStatus: 'DISAPPROVED', reasons: ['Misleading claims'], observedAt: now, changedAt: now }] }],
  staleAfterMs: 48 * 3600_000, lastAttempt: {}, ...over,
});

function Chips({ dispatch, delivery }: { dispatch: AdDispatch; delivery: DeliveryRead }): JSX.Element {
  return <div data-testid="row"><DispatchDeliveryChips dispatch={dispatch} delivery={delivery} /></div>;
}
const row = () => screen.getByTestId('row').textContent ?? '';

beforeEach(() => { h.getCampaignResults.mockReset(); });
afterEach(cleanup);

describe('ADR 0571 — DispatchDeliveryChips', () => {
  it('D4: Go live turned it on ⇒ "Turned on by Go live", not "Created paused"', () => {
    render(<Chips dispatch={{ ...D, requested: { status: 'active', by: 'launch', at: '2026-12-19T14:02:00.000Z' } }} delivery={{ kind: 'unavailable' }} />);
    expect(row()).toContain('Turned on by Go live');
    expect(row()).not.toContain('Created paused');
  });

  it('D4: no request stamp ⇒ still the dispatch-time fact', () => {
    render(<Chips dispatch={D} delivery={{ kind: 'unavailable' }} />);
    expect(row()).toContain('Created paused');
  });

  it('D5: the platform state, its reason and its age', () => {
    render(<Chips dispatch={D} delivery={{ kind: 'ok', data: section() }} />);
    expect(row()).toContain('Platform: Rejected');
    expect(row()).toContain('Misleading claims');
    expect(row()).not.toContain('out of date');
  });

  it('D5: an old observation, or a failed sync since, reads as possibly out of date', () => {
    const old = '2026-01-01T00:00:00.000Z';
    const s = section({ items: [{ platform: 'meta', platformCampaignId: '111', reader: 'available', observed: [{ state: 'active', rawStatus: 'ACTIVE', reasons: [], observedAt: old, changedAt: old }] }] });
    render(<Chips dispatch={D} delivery={{ kind: 'ok', data: s }} />);
    expect(row()).toContain('may be out of date');
    const fresh = section().items[0]!.observed[0]!;
    expect(isStale(fresh, section({ lastAttempt: { meta: { at: '9999-01-01T00:00:00.000Z', outcome: 'failed' } } }), 'meta')).toBe(true);
    expect(isStale(fresh, section({ lastAttempt: { meta: { at: '9999-01-01T00:00:00.000Z', outcome: 'ok' } } }), 'meta')).toBe(false);
  });

  it('D5: metrics landed but the delivery read failed since ⇒ possibly out of date', () => {
    const earlier = new Date(Date.now() - 3 * 3600_000).toISOString();
    const later = new Date(Date.now() - 3600_000).toISOString();
    const s = section({
      items: [{ platform: 'meta', platformCampaignId: '111', reader: 'available', observed: [{ platformAdId: '113', state: 'active', rawStatus: 'ACTIVE', reasons: [], observedAt: earlier, changedAt: earlier }] }],
      lastAttempt: { meta: { at: later, outcome: 'partial' } },
      lastDeliveryAttempt: { meta: { at: later, outcome: 'failed' } },
    });
    render(<Chips dispatch={D} delivery={{ kind: 'ok', data: s }} />);
    expect(row()).toContain('Platform: Delivering');
    expect(row()).toContain('may be out of date');
    // A delivery read that worked since, or failed BEFORE the observation, is not stale.
    const obs = s.items[0]!.observed[0]!;
    expect(isStale(obs, { ...s, lastDeliveryAttempt: { meta: { at: later, outcome: 'ok' } } }, 'meta')).toBe(false);
    expect(isStale(obs, { ...s, lastDeliveryAttempt: { meta: { at: '2000-01-01T00:00:00.000Z', outcome: 'failed' } } }, 'meta')).toBe(false);
  });

  it('a failed read is named and is never drawn as a platform state', () => {
    render(<Chips dispatch={D} delivery={{ kind: 'failed' }} />);
    expect(row()).toContain("Couldn't read the platform status.");
    expect(row()).not.toContain('Platform:');
  });

  it('no verified reader: says so, never a guessed state', () => {
    render(<Chips dispatch={D} delivery={{ kind: 'ok', data: section({ items: [{ platform: 'meta', platformCampaignId: '111', reader: 'unavailable', observed: [] }] }) }} />);
    expect(row()).toContain('Live status is not available for this platform yet.');
    expect(row()).not.toContain('Platform:');
  });
});

describe('ADR 0571 — useDeliverySection', () => {
  it('reads nothing until the ledger has rows, then maps the section', async () => {
    h.getCampaignResults.mockResolvedValue({ campaignId: 'c1', sections: { delivery: { status: 'failed', error: 'timeout' } } });
    const { result, rerender } = renderHook(({ on }: { on: boolean }) => useDeliverySection('c1', on), { initialProps: { on: false } });
    expect(h.getCampaignResults).not.toHaveBeenCalled();
    rerender({ on: true });
    await waitFor(() => expect(result.current).toEqual({ kind: 'failed' }));
  });
});
