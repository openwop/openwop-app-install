/**
 * UX_UPGRADE-app-builder ROUND 3 — AB-R2-1, the "try to fix" affordance.
 *
 * A failed AI-AUTHORING turn (`structured_output_invalid` — the invalid-model-
 * output class the backend's bounded error-fed repair guards) and an empty
 * completion both used to classify with NO action: the ErrorCard rendered a
 * dead end while the repair loop sat one click away. Both now carry the retry
 * action, and the card renders the button when the retry callback is wired.
 *
 * The deliberate NON-retry polarity is pinned too: `safety_filter` stays
 * action-less — re-running filtered content is not a fix, and a blanket
 * "always offer retry" change must fail here.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { classifyChatError } from '../lib/errorClassify.js';
import { ErrorCard } from '../ErrorCard.js';

afterEach(cleanup);

describe('AB-R2-1 — authoring failures offer a retry; filtered content never does', () => {
  it('structured_output_invalid classifies WITH a retry action', () => {
    const k = classifyChatError({ code: 'structured_output_invalid', message: 'schema mismatch' });
    expect(k.action?.kind).toBe('retry');
  });

  it('empty_completion classifies WITH a retry action', () => {
    const k = classifyChatError({ code: 'empty_completion', message: 'no output' });
    expect(k.action?.kind).toBe('retry');
  });

  it('safety_filter stays action-less (re-running filtered content is not a fix)', () => {
    const k = classifyChatError({ code: 'safety_filter', message: 'filtered' });
    expect(k.action).toBeUndefined();
  });

  it('the card renders the retry button for an authoring failure when wired', () => {
    const onRetry = vi.fn();
    render(<ErrorCard error={{ code: 'structured_output_invalid', message: 'schema mismatch' }} onRetry={onRetry} />);
    const btn = screen.getByRole('button', { name: /retry/i });
    btn.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('the card renders NO button when the callback is absent (no dead onClick)', () => {
    render(<ErrorCard error={{ code: 'structured_output_invalid', message: 'schema mismatch' }} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('ErrorCard — the free tier could not answer', () => {
  it('names only the free tier, and offers a retry', () => {
    const { container } = render(<ErrorCard error={{ code: 'internal_error', message: 'Conversation reply failed: minimax_503: MiniMax-M3 is overloaded', reason: 'managed_unavailable' }} onRetry={vi.fn()} />);
    expect(screen.getByText('The free tier could not answer')).toBeTruthy();
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
    expect(container.textContent).not.toMatch(/minimax|overloaded/i);
  });
});

describe('ErrorCard — the free tier cannot serve this request, or is not offered here', () => {
  it.each([
    ['internal_error', 'Conversation reply failed: The free tier could not take this request. Try a shorter message, or add your own API key.'],
    ['internal_error', 'Agent tool turn failed: Free tier not configured on this server.'],
    ['managed_request_refused', 'The free tier could not take this request. Try a shorter message, or add your own API key.'],
    ['managed_not_offered', 'Tool calling is not available on this managed tier.'],
  ])('%s: "%s" is shown as it is, with no retry', (code, message) => {
    const { container } = render(<ErrorCard error={{ code, message }} onRetry={vi.fn()} />);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(container.textContent).not.toContain('Try again in a minute');
  });
});

describe('ErrorCard — the models that were really called', () => {
  const upstream = { code: 'internal_error', message: 'Conversation reply failed: google_503: busy (google/a, then google/b)' };
  it('names every one, in order, when the friendly detail does not', () => {
    render(<ErrorCard error={{ ...upstream, modelsCalled: ['google/a', 'google/b'] }} />);
    expect(screen.getByText('Models called, in order: google/a, google/b')).toBeTruthy();
  });
  it('names a single one, and nothing when none was called', () => {
    render(<ErrorCard error={{ ...upstream, modelsCalled: ['google/a'] }} />);
    expect(screen.getByText('Model called: google/a')).toBeTruthy();
    cleanup();
    render(<ErrorCard error={upstream} />);
    expect(screen.queryByText(/called/)).toBeNull();
  });
  it('is not repeated when the detail already names them', () => {
    render(<ErrorCard error={{ code: 'internal_error', message: 'Agent tool turn failed: Provider 5xx. (google/a)', modelsCalled: ['google/a'] }} />);
    expect(screen.getByText(/Provider 5xx\. \(google\/a\)/)).toBeTruthy();
    expect(screen.queryByText(/Model called/)).toBeNull();
  });
});
