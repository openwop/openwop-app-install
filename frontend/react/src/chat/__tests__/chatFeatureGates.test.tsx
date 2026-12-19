/**
 * Core-shrink W2 (ADR 1241 P5 Wave 2) — `chat-export` and `conversation-search` left
 * core for `chat-extras`. Their controls stay in core chat, so each is gated on its
 * feature id instead (`chat/chatFeatureGates.ts`). Pinned here:
 *
 *  1. The rail runs the server message search only while `conversation-search` is on
 *     and entitled; off (or locked) it sends no request and the title filter says
 *     "no matches" on its own.
 *  2. The ChatHeader ⋯ menu offers Export/Import only when the surface passes the
 *     handlers, and both surfaces (ChatSidebar, TabSession) pass or build them only
 *     behind the `chat-export` gate.
 *
 * Sabotage-witnessed: render `MessageSearchResults` unconditionally → the "off" and
 * "locked" cases red (a request is sent); drop the `exportOn` spread in ChatSidebar or
 * the `exportOn &&` guards in TabSession → the source cases red.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatSessionHeader } from '../../client/chatSessionsClient.js';

const access = vi.hoisted(() => ({ off: new Set<string>(), locked: new Set<string>() }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureVisible: () => (id?: string) => !id || !access.off.has(id),
  useFeatureLocked: () => (id?: string) => !!id && !access.off.has(id) && access.locked.has(id),
}));

const search = vi.hoisted(() => vi.fn());
vi.mock('../../client/chatSessionsClient.js', async (orig) => ({
  ...(await orig<typeof import('../../client/chatSessionsClient.js')>()),
  searchChatConversations: search,
}));

const { ConversationsRail } = await import('../conversations/ConversationsRail.js');
const { CHAT_EXPORT_FEATURE, CONVERSATION_SEARCH_FEATURE } = await import('../chatFeatureGates.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const src = (rel: string): string => readFileSync(join(HERE, '..', rel), 'utf8');

const CONVERSATIONS: ChatSessionHeader[] = [
  { sessionId: 'ag-1', tenantId: 't', title: 'Support Triage', type: 'agent', messageCount: 2, createdAt: '2026-10-07T00:00:00.000Z', updatedAt: '2026-10-07T00:00:00.000Z' },
];

function renderRail(): void {
  render(
    <ConversationsRail
      conversations={CONVERSATIONS}
      isLoading={false}
      error={null}
      activeSessionId="ag-1"
      onRefresh={vi.fn(() => Promise.resolve())}
      onSelect={vi.fn()}
      onRename={vi.fn(() => Promise.resolve())}
      onDelete={vi.fn(() => Promise.resolve())}
      onNewChat={vi.fn()}
      onOpenWorkspace={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}

/** Type a query that matches no title, then let the 250 ms debounce elapse. */
async function typeNoTitleMatch(): Promise<void> {
  fireEvent.change(screen.getByRole('searchbox', { name: /search/i }), { target: { value: 'harbour' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
}

beforeEach(() => {
  vi.useFakeTimers();
  search.mockReset();
  search.mockResolvedValue({ hits: [], truncated: false });
});
afterEach(() => { cleanup(); vi.useRealTimers(); access.off.clear(); access.locked.clear(); });

describe('conversation-search gate (the rail)', () => {
  it('ON: the rail runs the server message search', async () => {
    renderRail();
    await typeNoTitleMatch();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]![0]).toBe('harbour');
  });

  it('OFF: no request is sent, and the title filter says it found nothing', async () => {
    access.off.add(CONVERSATION_SEARCH_FEATURE);
    renderRail();
    await typeNoTitleMatch();
    expect(search).not.toHaveBeenCalled();
    expect(screen.getByText('No conversations or messages match.')).toBeTruthy();
  });

  it('LOCKED (on, not entitled): no request is sent', async () => {
    access.locked.add(CONVERSATION_SEARCH_FEATURE);
    renderRail();
    await typeNoTitleMatch();
    expect(search).not.toHaveBeenCalled();
  });

  it('OFF for chat-export only: message search is unaffected', async () => {
    access.off.add(CHAT_EXPORT_FEATURE);
    renderRail();
    await typeNoTitleMatch();
    expect(search).toHaveBeenCalledTimes(1);
  });
});

describe('chat-export gate (Export/Import menu items)', () => {
  it('ChatHeader builds Export only from `onExport` and Import only from `onImport`', () => {
    const header = src('ChatHeader.tsx');
    expect(header).toMatch(/hasTurns && onExport \?/);
    expect(header).toMatch(/onImport \? \[\{ id: 'import'/);
  });

  it('ChatSidebar passes the handlers only behind the chat-export gate', () => {
    const sidebar = src('ChatSidebar.tsx');
    expect(sidebar).toMatch(/const exportOn = useChatFeatureUsable\(CHAT_EXPORT_FEATURE\)/);
    expect(sidebar).toMatch(/\{\.\.\.\(exportOn \? \{\s*onExport:/);
    expect(sidebar).not.toMatch(/^\s*onExport=\{/m);
    expect(sidebar).not.toMatch(/^\s*onImport=\{/m);
  });

  it('TabSession builds Export/Import and the file input only behind the chat-export gate', () => {
    const tab = src('tabDeck/TabSession.tsx');
    expect(tab).toMatch(/const exportOn = useChatFeatureUsable\(CHAT_EXPORT_FEATURE\)/);
    expect(tab).toMatch(/hasTurns && exportOn \? \[\s*\{ id: 'export'/);
    expect(tab).toMatch(/exportOn \? \[\{ id: 'import'/);
    expect(tab).toMatch(/\{exportOn && \(\s*<input\s+ref=\{importInputRef\}/);
  });
});
