/**
 * ADR 0640 — the banner appears on the signal, counts down from the server's
 * `Retry-After`, and leaves on its own.
 *
 * Sabotage that turns it red: ignore `Retry-After` (fixed 5 s window); drop the
 * subscription; stop the 1 s tick; keep rendering after the deadline; round the
 * remaining time down instead of up.
 *
 * RLB-A11Y-1: conditionally inserting a complete status node does not establish
 * an announcement. Require the actual pre-mounted global host to receive onset,
 * with no second region or countdown spam; a later deadline/repeated onset speaks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { seconds?: number }) => (o && o.seconds !== undefined ? `${k}:${o.seconds}` : k) }),
}));
import { RateLimitBanner } from '../RateLimitBanner.js';
import { WriteQueueNotice } from '../WriteQueueNotice.js';
import { sendOrQueue } from '../../sw/writeQueue.js';
import { recordEntitlementAnswer } from '../../featureToggles/lastKnownEntitlement.js';
import { _resetRateLimitSignal, noteRateLimited } from '../../client/rateLimitSignal.js';
import { GlobalLiveRegion, announce, currentAnnouncements } from '../../ui/announce.js';

const res429 = (retryAfter: string): Response => new Response(null, { status: 429, headers: { 'retry-after': retryAfter } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-07T12:00:00Z'));
  _resetRateLimitSignal();
  announce('');
  announce('', { assertive: true });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('RateLimitBanner', () => {
  it('is absent until a 429 is noted, then shows the countdown and disappears when it lapses', () => {
    render(<RateLimitBanner />);
    expect(screen.queryByTestId('rate-limit-banner')).toBeNull();

    act(() => { noteRateLimited(res429('3')); });
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:3');

    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:2');

    act(() => { vi.advanceTimersByTime(2_500); });
    expect(screen.queryByTestId('rate-limit-banner')).toBeNull();
  });

  it('rounds a part-second remainder UP — 2.5 s left reads as 3, never 2', () => {
    render(<RateLimitBanner />);
    // The signal was raised 500 ms ago with Retry-After: 3 → 2.5 s remain now.
    act(() => { noteRateLimited(res429('3'), Date.now() - 500); });
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:3');
  });

  it('RLB-A11Y-1: the onset reaches the pre-mounted global live region without a duplicate region', () => {
    const { container } = render(<><GlobalLiveRegion /><RateLimitBanner /></>);
    const polite = container.querySelector('[data-owp-live="polite"]');
    if (!polite) throw new Error('fixture: the polite global host is absent');
    expect(polite.textContent).toBe('');
    act(() => { noteRateLimited(res429('3')); });
    expect(polite.textContent).toBe('rateLimitedBanner:3');
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:3');
    expect(screen.getByTestId('rate-limit-banner').getAttribute('role')).toBeNull();
    expect(screen.getByTestId('rate-limit-banner').getAttribute('aria-live')).toBeNull();
    expect(container.querySelectorAll('[data-owp-live]')).toHaveLength(2);
  });

  it('ticks the visible countdown without repeating speech, and ignores non-429/equal/shorter deadlines', () => {
    const { container } = render(<><GlobalLiveRegion /><RateLimitBanner /></>);
    const polite = container.querySelector('[data-owp-live="polite"]');
    if (!polite) throw new Error('fixture: the polite global host is absent');
    act(() => { noteRateLimited({ status: 200, headers: new Headers() }); });
    expect(screen.queryByTestId('rate-limit-banner')).toBeNull();
    expect(polite.textContent).toBe('');
    act(() => { noteRateLimited(res429('3')); });
    const onset = currentAnnouncements().polite;
    expect(onset).toBe('rateLimitedBanner:3');
    act(() => { noteRateLimited(res429('3')); noteRateLimited(res429('1')); });
    expect(currentAnnouncements().polite).toBe(onset);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:2');
    expect(polite.textContent).toBe(onset);
    expect(currentAnnouncements().polite).toBe(onset);
  });

  it('announces an extended deadline once while later ticks stay visual', () => {
    const { container } = render(<><GlobalLiveRegion /><RateLimitBanner /></>);
    const polite = container.querySelector('[data-owp-live="polite"]');
    if (!polite) throw new Error('fixture: the polite global host is absent');
    act(() => { noteRateLimited(res429('3')); });
    expect(polite.textContent).toBe('rateLimitedBanner:3');
    act(() => { vi.advanceTimersByTime(1_000); noteRateLimited(res429('5')); });
    expect(polite.textContent).toBe('rateLimitedBanner:5');
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:5');
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:4');
    expect(polite.textContent).toBe('rateLimitedBanner:5');
  });

  it('a fresh onset after expiry mutates the global host even with identical spoken copy', () => {
    const { container } = render(<><GlobalLiveRegion /><RateLimitBanner /></>);
    const polite = container.querySelector('[data-owp-live="polite"]');
    if (!polite) throw new Error('fixture: the polite global host is absent');
    act(() => { noteRateLimited(res429('3')); });
    const first = polite.textContent;
    expect(first).toBe('rateLimitedBanner:3');
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(screen.queryByTestId('rate-limit-banner')).toBeNull();
    act(() => { noteRateLimited(res429('3')); });
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:3');
    expect(polite.textContent).not.toBe(first);
    expect(polite.textContent?.replace(/\u200b$/u, '')).toBe('rateLimitedBanner:3');
  });

  it('announces a live signal already present when the banner mounts', () => {
    act(() => { noteRateLimited(res429('3')); });
    expect(currentAnnouncements().polite).toBe('');
    const { container } = render(<><GlobalLiveRegion /><RateLimitBanner /></>);
    const polite = container.querySelector('[data-owp-live="polite"]');
    if (!polite) throw new Error('fixture: the polite global host is absent');
    expect(screen.getByTestId('rate-limit-banner').textContent).toBe('rateLimitedBanner:3');
    expect(polite.textContent).toBe('rateLimitedBanner:3');
  });
});

/** ADR 0873 D14. Red when: a waiting write is not announced to the person; the refusal hides
 *  the server's reason; Discard or Try again does nothing; the notice stays when nothing waits. */
describe('WriteQueueNotice', () => {
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it('says what waits, sends it when the connection returns, and shows a refusal with its actions', async () => {
    vi.useRealTimers();
    localStorage.clear();
    recordEntitlementAnswer({ userId: 'u1', tenantId: 't1' }, ['dock'], []);
    let answer: (() => Response) | null = null;
    vi.stubGlobal('fetch', vi.fn(async () => { if (!answer) throw new TypeError('Failed to fetch'); return answer(); }));
    render(<WriteQueueNotice />);
    const save = () => sendOrQueue({ navigations: ['/dock'], queue: [{ method: 'POST', route: '/host/openwop-app/dock/counts' }] }, { method: 'POST', path: '/host/openwop-app/dock/counts', body: {}, label: 'PO 7' });
    await act(async () => { await save(); });
    await screen.findByText('queuedWritesWaiting');

    answer = () => new Response(JSON.stringify({ error: 'conflict', message: 'This delivery is closed.' }), { status: 409 });
    act(() => { window.dispatchEvent(new Event('online')); });
    await screen.findByText('This delivery is closed.');
    expect(screen.queryByText('queuedWritesWaiting')).toBeNull();
    answer = () => new Response('{}', { status: 201 });
    fireEvent.click(screen.getByRole('button', { name: 'queuedWriteRetry' }));
    await waitFor(() => expect(screen.queryByText('This delivery is closed.')).toBeNull());
    await waitFor(() => expect(localStorage.length, 'only the last known identity is left').toBe(1));

    answer = null;
    await act(async () => { await save(); });
    answer = () => new Response(JSON.stringify({ error: 'conflict', message: 'Closed again.' }), { status: 409 });
    act(() => { window.dispatchEvent(new Event('online')); });
    await screen.findByText('Closed again.');
    fireEvent.click(screen.getByRole('button', { name: 'queuedWriteDiscard' }));
    await waitFor(() => expect(screen.queryByText('Closed again.')).toBeNull());
  });
});
