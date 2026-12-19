/**
 * unique-kill: frontend/react/src/features/analytics/LiveVisitorsCard.tsx — the live count read without being asked, still polling after Stop, or a failed refresh leaving the old number up
 *
 * Campaign Studio ANL-13 — the live visitor card.
 *
 * Sabotages (each run, each red): reading on mount reds 1; no repeat read reds 2;
 * the timer left running after Stop reds 2; a failed refresh leaving the old
 * number up reds 3; sessions labelled as visitors reds 4; the previous
 * workspace's count kept reds 5.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, act } from '@testing-library/react';
import '../../../i18n/index.js';
import type * as Client from '../analyticsClient.js';

const api = vi.hoisted(() => ({ getLiveVisitors: vi.fn<typeof Client.getLiveVisitors>() }));
vi.mock('../analyticsClient.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...api }));

const { LiveVisitorsCard, LIVE_REFRESH_MS } = await import('../LiveVisitorsCard.js');

const live = (over: Partial<Client.LiveVisitors> = {}): Client.LiveVisitors => ({ visitors: 7, windowMinutes: 5, basis: 'visitor', unattributed: 0, capped: false, asOf: '2026-12-18T12:00:00.000Z', ...over });
const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
const tick = async (ms: number): Promise<void> => { await act(async () => { vi.advanceTimersByTime(ms); await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => { vi.useFakeTimers(); api.getLiveVisitors.mockReset(); api.getLiveVisitors.mockResolvedValue(live()); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('ANL-13 — live visitors', () => {
  it('1. reads nothing until turned on, then shows the count and what it rests on', async () => {
    render(<LiveVisitorsCard orgId="o1" />);
    await flush();
    expect(api.getLiveVisitors).not.toHaveBeenCalled();
    expect(screen.queryByTestId('live-visitors-count')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show live count' }));
    await flush();
    expect(api.getLiveVisitors).toHaveBeenCalledWith('o1');
    expect(screen.getByTestId('live-visitors-count').textContent).toBe('7');
    expect(screen.getByText('visitors in the last 5 minutes')).toBeTruthy();
    expect(screen.getByText(/anyone who declined tracking is not included/)).toBeTruthy();
  });

  it('2. refreshes every 30 seconds while on, and stops reading when stopped', async () => {
    render(<LiveVisitorsCard orgId="o1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Show live count' }));
    await flush();
    api.getLiveVisitors.mockResolvedValue(live({ visitors: 9 }));
    await tick(LIVE_REFRESH_MS);
    expect(api.getLiveVisitors).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('live-visitors-count').textContent).toBe('9');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await tick(LIVE_REFRESH_MS * 3);
    expect(api.getLiveVisitors).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('live-visitors-count')).toBeNull();
  });

  it('3. a failed refresh says so and takes the old number down, then recovers', async () => {
    render(<LiveVisitorsCard orgId="o1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Show live count' }));
    await flush();
    api.getLiveVisitors.mockImplementation(async () => { throw new Error('down'); });
    await tick(LIVE_REFRESH_MS);
    expect(screen.getByRole('alert').textContent).toContain('could not be read');
    expect(screen.queryByTestId('live-visitors-count')).toBeNull();
    api.getLiveVisitors.mockImplementation(async () => live({ visitors: 3 }));
    await tick(LIVE_REFRESH_MS);
    expect(screen.getByTestId('live-visitors-count').textContent).toBe('3');
  });

  it('4. says sessions when sessions were counted, and names what was left out', async () => {
    api.getLiveVisitors.mockResolvedValue(live({ visitors: 1, basis: 'session', unattributed: 2, capped: true }));
    render(<LiveVisitorsCard orgId="o1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Show live count' }));
    await flush();
    expect(screen.getByText('page session in the last 5 minutes')).toBeTruthy();
    expect(screen.queryByText(/visitors? in the last/)).toBeNull();
    const card = screen.getByTestId('live-visitors').textContent ?? '';
    expect(card).toContain('2 events could not be tied to a visitor');
    expect(card).toContain('the real number is higher');
    expect(card).toContain('1+');
  });

  it('5. switching workspace turns it off: the other workspace’s count is not kept', async () => {
    const { rerender } = render(<LiveVisitorsCard orgId="o1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Show live count' }));
    await flush();
    expect(screen.getByTestId('live-visitors-count')).toBeTruthy();
    rerender(<LiveVisitorsCard orgId="o2" />);
    await flush();
    expect(screen.queryByTestId('live-visitors-count')).toBeNull();
    await tick(LIVE_REFRESH_MS * 2);
    expect(api.getLiveVisitors.mock.calls.every(([org]) => org === 'o1')).toBe(true);
  });
});
