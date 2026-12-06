/**
 * ADR 1040 D5 / ADR 1213 D5 — `useChatSessions({ agentId })` lists ONE agent's
 * conversations and never falls back to the local session index, which holds
 * every agent's threads.
 *
 * Claims:
 *  1. The agent id reaches the server read (`?agentId=`).
 *  2. An empty agent list stays empty even when the local index has rows.
 *  3. A failed agent list shows the error, not the local index.
 *  4. Unscoped, the local-index fallback is unchanged (control).
 *
 * Sabotage that turns it red: drop `agentId` from the read (1); remove the
 * agent guard on either fallback (2, 3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ChatSessionHeader, listChatSessions as ListChatSessions } from '../../client/chatSessionsClient.js';
import { STORAGE_KEYS, getStorageSubject, scopedKey } from '../../platform/storage.js';
import { LS_SESSION_INDEX_VERSION } from '../lib/storageKeys.js';

const listChatSessions = vi.fn<typeof ListChatSessions>();
vi.mock('../../client/chatSessionsClient.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../client/chatSessionsClient.js')>();
  return { ...original, listChatSessions: (...a: Parameters<typeof ListChatSessions>) => listChatSessions(...a) };
});

import { useChatSessions } from '../hooks/useChatSessions.js';

const local: ChatSessionHeader = {
  sessionId: 'other-agent-thread', tenantId: 'local', title: 'Another agent', createdAt: '2026-12-01T09:00:00.000Z', updatedAt: '2026-12-01T09:00:00.000Z', messageCount: 3,
};

beforeEach(() => {
  localStorage.setItem(
    scopedKey(STORAGE_KEYS.chatSessionsIndex, getStorageSubject()),
    JSON.stringify({ v: LS_SESSION_INDEX_VERSION, items: [local] }),
  );
});
afterEach(() => { listChatSessions.mockReset(); localStorage.clear(); });

describe('useChatSessions — agent scope', () => {
  it('sends the agent id to the server read', async () => {
    listChatSessions.mockResolvedValue([]);
    renderHook(() => useChatSessions({ agentId: 'host:guide' }));
    await waitFor(() => expect(listChatSessions).toHaveBeenCalled());
    expect(listChatSessions).toHaveBeenCalledWith({ agentId: 'host:guide' });
  });

  it('an empty agent list stays empty (no local-index fallback)', async () => {
    listChatSessions.mockResolvedValue([]);
    const { result } = renderHook(() => useChatSessions({ agentId: 'host:guide' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.sessions).toEqual([]);
  });

  it('a failed agent list shows the error, not the local index', async () => {
    listChatSessions.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useChatSessions({ agentId: 'host:guide' }));
    await waitFor(() => expect(result.current.error).toBe('boom'));
    expect(result.current.sessions).toEqual([]);
  });

  it('control: unscoped, an empty server list still falls back to the local index', async () => {
    listChatSessions.mockResolvedValue([]);
    const { result } = renderHook(() => useChatSessions());
    await waitFor(() => expect(result.current.sessions.map((s) => s.sessionId)).toEqual(['other-agent-thread']));
  });
});
