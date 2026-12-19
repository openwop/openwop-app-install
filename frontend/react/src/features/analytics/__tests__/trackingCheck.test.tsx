/**
 * unique-kill: frontend/react/src/features/analytics/TrackingCheck.tsx — a failed tracking read shown as nothing yet, or a signal with no arrival marked as arrived
 *
 * Campaign Studio ANL-06 — the tracking check card.
 *
 * Sabotage (TrackingCheck.tsx), one at a time: showing a failed read as "nothing
 * yet" reds 3; saying "no … has been recorded" when older events were purged reds 2;
 * marking a signal with no arrival as arrived reds 1; not re-reading on "Check
 * again" reds 4; reading on mount reds all four.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as Client from '../analyticsClient.js';

const getTrackingCheck = vi.fn<typeof Client.getTrackingCheck>();
vi.mock('../analyticsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getTrackingCheck: (...a: Parameters<typeof Client.getTrackingCheck>) => getTrackingCheck(...a) }));
const { TrackingCheck } = await import('../TrackingCheck.js');

const row = (signal: string): HTMLElement => document.querySelector(`[data-signal="${signal}"]`) as HTMLElement;
const mountAndRun = (): void => {
  render(<TrackingCheck orgId="org:1" />);
  expect(getTrackingCheck).not.toHaveBeenCalled(); // nothing is read until asked
  fireEvent.click(screen.getByRole('button', { name: 'Run the check' }));
};

// Every case sets its own answer. `mockClear`, not `mockReset` in a beforeEach: with
// the latter this file's rejected read surfaced as the test's own error.
afterEach(() => { cleanup(); getTrackingCheck.mockClear(); });

describe('ANL-06 — TrackingCheck', () => {
  it('1. each signal says whether it arrived, and what to do when it has not', async () => {
    getTrackingCheck.mockResolvedValue({
      signals: [
        { signal: 'pageview', lastAt: new Date(Date.now() - 3 * 60_000).toISOString(), count: 1204 },
        { signal: 'form', lastAt: null, count: 0 },
        { signal: 'purchase', lastAt: null, count: 0 },
      ],
      retainedSince: null,
    });
    mountAndRun();
    await waitFor(() => expect(row('pageview')).toBeTruthy());
    expect(getTrackingCheck).toHaveBeenCalledWith('org:1');
    expect(row('pageview').getAttribute('data-arrived')).toBe('yes');
    expect(row('pageview').textContent).toContain('Arrived');
    expect(row('pageview').textContent).toContain('1,204 kept in all.');
    expect(row('form').getAttribute('data-arrived')).toBe('no');
    expect(row('form').textContent).toContain('Nothing yet');
    expect(row('form').textContent).toContain('Submit a published form to test it.');
    expect(row('purchase').textContent).toContain('Complete a test purchase to test it.');
  });

  it('2. when older events were removed, a missing signal is "none since", not "never"', async () => {
    getTrackingCheck.mockResolvedValue({
      signals: [{ signal: 'pageview', lastAt: null, count: 0 }, { signal: 'form', lastAt: null, count: 0 }, { signal: 'purchase', lastAt: null, count: 0 }],
      retainedSince: '2026-06-15T12:00:00.000Z',
    });
    mountAndRun();
    await waitFor(() => expect(row('form')).toBeTruthy());
    for (const s of ['pageview', 'form', 'purchase']) {
      expect(row(s).textContent, s).toMatch(/None since .*2026.*Older events were removed/);
      expect(row(s).textContent, s).not.toContain('has been recorded');
    }
  });

  it('3. a failed read is said, and is never shown as nothing arrived', async () => {
    getTrackingCheck.mockImplementation(async () => { throw new Error('down'); });
    mountAndRun();
    // On screen and in the announcement, so more than one match is expected.
    expect((await screen.findAllByText(/Could not read the tracking check/)).length).toBeGreaterThan(0);
    expect(document.querySelector('[data-signal]')).toBeNull();
    expect(screen.queryByText('Nothing yet')).toBeNull();
  });

  it('4. "Check again" reads it again', async () => {
    getTrackingCheck.mockResolvedValue({ signals: [{ signal: 'pageview', lastAt: null, count: 0 }, { signal: 'form', lastAt: null, count: 0 }, { signal: 'purchase', lastAt: null, count: 0 }], retainedSince: null });
    mountAndRun();
    await waitFor(() => expect(row('form')).toBeTruthy());
    getTrackingCheck.mockResolvedValue({ signals: [{ signal: 'pageview', lastAt: null, count: 0 }, { signal: 'form', lastAt: new Date().toISOString(), count: 1 }, { signal: 'purchase', lastAt: null, count: 0 }], retainedSince: null });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(row('form')?.getAttribute('data-arrived')).toBe('yes'));
    expect(getTrackingCheck).toHaveBeenCalledTimes(2);
    expect(row('form').textContent).toContain('1 kept in all.');
  });
});
