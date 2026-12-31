/** Real Bubble + ErrorCard + localized copy: failure rows are presentation, not history authority. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n/index.js';
import { MessageBubble } from '../MessageBubble.js';
import type { ChatMessage } from '../types.js';
import { FAILED_ATTEMPT, HISTORICAL_FAILED_ATTEMPT, projectFailedRow } from '../lib/failedConversationAttempt.js';
const AT = '2026-11-09T00:00:00.000Z';
const ID = 'fa_' + 'a'.repeat(56);
const REF = { v: 1, runId: 'run', nodeId: 'gate', eventId: 'failure', sequence: 1, startSeq: 0, turnIndex: 1, code: 'internal_error' };
function saved(): ChatMessage { return projectFailedRow({ id: ID, role: 'user', content: 'Copyable captured request', createdAt: AT }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF })); }
afterEach(cleanup);
describe('failed attempt real Bubble recovery actions', () => {
  it('labels the normalized captured text and exposes a working current-attempt Retry', () => {
    const retry = vi.fn();
    render(<MemoryRouter><MessageBubble message={saved()} onRegenerate={retry} /></MemoryRouter>);
    expect(screen.getByText(i18n.t('chat:failedAttemptCaptured'))).toBeTruthy();
    expect(screen.getByText('Copyable captured request')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:retry') }));
    expect(retry).toHaveBeenCalledExactlyOnceWith(ID);
  });
  it('keeps historical text readable but never offers a Retry against the child binding', () => {
    const message = projectFailedRow({ id: 'child-m0', role: 'user', content: 'Historical captured request', createdAt: AT }, JSON.stringify({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: 'parent', messageId: ID, reference: REF } }));
    const retry = vi.fn();
    render(<MemoryRouter><MessageBubble message={message} onRegenerate={retry} /></MemoryRouter>);
    expect(screen.getByText(i18n.t('chat:failedAttemptHistorical'))).toBeTruthy();
    expect(screen.getByText('Historical captured request')).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('common:retry') })).toBeNull();
    expect(retry).not.toHaveBeenCalled();
  });
  it('shows unconfirmed save copy and preserves selectable prompt text without a dead Retry', () => {
    const message: ChatMessage = { id: 'local-prompt', role: 'user', content: 'Local recovery text', createdAt: AT, meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { pairId: 'local-prompt', part: 'prompt' }, error: { code: 'internal_error', message: 'safe failure', userMessage: 'safe failure', action: 'retry' } } };
    render(<MemoryRouter><MessageBubble message={message} onRegenerate={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText(i18n.t('chat:failedAttemptNotSaved'))).toBeTruthy();
    expect(screen.getByText('Local recovery text')).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('common:retry') })).toBeNull();
  });
  it('lets tombstones dominate captured words, error cards, labels and all recovery actions', () => {
    const message = saved(); message.meta = { ...message.meta, deletedAt: AT };
    render(<MemoryRouter><MessageBubble message={message} onRegenerate={vi.fn()} /></MemoryRouter>);
    expect(screen.getByText(i18n.t('chat:messageDeleted'))).toBeTruthy();
    expect(screen.queryByText('Copyable captured request')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(i18n.t('chat:failedAttemptCaptured'))).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the waiting bubble says why it waits (issue 7729)', () => {
  it('names the wait until it is over, then goes back to Thinking', () => {
    vi.useFakeTimers();
    try {
      const waiting: ChatMessage = { id: 'w', role: 'assistant', content: '', createdAt: AT, isStreaming: true, meta: { providerWaitUntil: Date.now() + 30_000 } };
      render(<MemoryRouter><MessageBubble message={waiting} /></MemoryRouter>);
      expect(screen.getByText('The AI provider is busy. Trying again in 30 seconds.')).toBeTruthy();
      expect(screen.queryByText(i18n.t('chat:thinkingLabel'))).toBeNull();
      act(() => { vi.advanceTimersByTime(30_000); });
      expect(screen.getByText(i18n.t('chat:thinkingLabel'))).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });
});
