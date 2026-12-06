/**
 * Grade-data (catalog batch 8, ADR 1169): two orphans the declarations exposed.
 *
 *  1. Deleting an email topic now deletes its opt-outs (`consent:topic-optout`),
 *     only that topic's, only in that org. Topic ids are random, so no later
 *     topic can inherit them.
 *  2. Deleting a conversation (`deleteConversationCompletely`) now deletes every
 *     user's display state (`chat:ui-state`) for it and for its messages, and
 *     leaves other conversations' state and other tenants' rows alone.
 *
 * Red when: either helper is not called, matches too widely, or crosses a tenant.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { deleteTopicOptOutsForTopic, isTopicOptedOut, setTopicOptOut } from '../src/features/consent/topicOptOuts.js';
import { listUiState, putUiState } from '../src/host/uiStateStore.js';
import { deleteConversationCompletely } from '../src/host/conversationCascade.js';

let storage: Storage;
beforeAll(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });

describe('catalog batch 8 orphan cascades', () => {
  it('1. a deleted topic takes its opt-outs with it, and nothing else', async () => {
    await setTopicOptOut('t1', 'org1', 'alice@example.com', 'etopic:a', true, 'test');
    await setTopicOptOut('t1', 'org1', 'bob@example.com', 'etopic:a', true, 'test');
    await setTopicOptOut('t1', 'org1', 'alice@example.com', 'etopic:b', true, 'test');
    await setTopicOptOut('t1', 'org2', 'alice@example.com', 'etopic:a', true, 'test');
    await setTopicOptOut('t2', 'org1', 'alice@example.com', 'etopic:a', true, 'test');
    expect(await deleteTopicOptOutsForTopic('t1', 'org1', 'etopic:a')).toBe(2);
    expect(await isTopicOptedOut('t1', 'org1', 'alice@example.com', 'etopic:a')).toBe(false);
    expect(await isTopicOptedOut('t1', 'org1', 'bob@example.com', 'etopic:a')).toBe(false);
    expect(await isTopicOptedOut('t1', 'org1', 'alice@example.com', 'etopic:b')).toBe(true);
    expect(await isTopicOptedOut('t1', 'org2', 'alice@example.com', 'etopic:a')).toBe(true);
    expect(await isTopicOptedOut('t2', 'org1', 'alice@example.com', 'etopic:a')).toBe(true);
  });

  it('2. deleting a conversation deletes its and its messages\' UI state for every user', async () => {
    const now = new Date().toISOString();
    for (const [t, sid] of [['t1', 'conv-1'], ['t1', 'conv-2'], ['t2', 'conv-1']] as const) {
      await storage.createChatSession({ sessionId: `${t}-${sid}`, tenantId: t, title: sid, createdAt: now, updatedAt: now, messageCount: 0 });
    }
    await storage.appendChatMessage({ messageId: 'msg-1', sessionId: 't1-conv-1', role: 'user', content: 'hi', createdAt: now } as Parameters<Storage['appendChatMessage']>[0]);
    await putUiState('t1', 'user:a', 'conversation', 't1-conv-1', 'collapsed', true);
    await putUiState('t1', 'user:b', 'conversation', 't1-conv-1', 'pinned', true);
    await putUiState('t1', 'user:a', 'message', 'msg-1', 'expanded', true);
    await putUiState('t1', 'user:a', 'conversation', 't1-conv-2', 'collapsed', true);
    await putUiState('t2', 'user:a', 'conversation', 't1-conv-1', 'collapsed', true);

    expect(await deleteConversationCompletely(storage, 't1', 't1-conv-1')).toBe(true);

    expect(await listUiState('t1', 'user:a', 'conversation', 't1-conv-1')).toHaveLength(0);
    expect(await listUiState('t1', 'user:b', 'conversation', 't1-conv-1')).toHaveLength(0);
    expect(await listUiState('t1', 'user:a', 'message', 'msg-1')).toHaveLength(0);
    expect(await listUiState('t1', 'user:a', 'conversation', 't1-conv-2')).toHaveLength(1);
    expect(await listUiState('t2', 'user:a', 'conversation', 't1-conv-1')).toHaveLength(1);
  });
});
