/**
 * Promoting a chat to a board group (`markAsBoardGroup`) must keep the fields it
 * does not own. It rebuilt the meta from a fixed list, so the owner's
 * `capabilityScope` was dropped and the agent's tools WIDENED back to its full
 * ceiling the moment a restricted chat became a board group (found while fixing
 * RI-12, ADR 1169). `conversationRunId` was dropped too.
 *
 * Red when: the scope or the run binding is lost, or a 1:1 `dmKey` survives the
 * promotion (the "open my chat with X" lookup would land on a group).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import {
  ensureConversationMeta, findByDmKey, getConversationMeta, markAsBoardGroup,
  setConversationCapabilityScope, setConversationRun, agentRef, type ConversationMeta,
} from '../src/host/conversationStore.js';

// A test-side handle on the same namespace, to seed a pre-rename (legacy) row.
const rawMetas = new DurableCollection<ConversationMeta & { strategyContext?: string }>('chat:conversation', (m) => `${m.tenantId}:${m.conversationId}`);

beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });

describe('markAsBoardGroup keeps fields it does not own', () => {
  it('keeps the capability scope and the run binding', async () => {
    await ensureConversationMeta('t1', 'c1', { type: 'agent', ownerUserId: 'u1' });
    const scope = { mode: 'restricted' as const, enabled: ['openwop:kb.search'], requireApproval: ['openwop:kb.search'], setBy: 'u1' };
    await setConversationCapabilityScope('t1', 'c1', scope);
    await setConversationRun('t1', 'c1', 'run-1');

    await markAsBoardGroup('t1', 'c1', 'board-1', [agentRef('a1')], 'u1');

    const meta = await getConversationMeta('t1', 'c1');
    expect(meta?.type).toBe('group');
    expect(meta?.boardId).toBe('board-1');
    expect(meta?.capabilityScope).toEqual(scope);
    expect(meta?.conversationRunId).toBe('run-1');
    expect(meta?.participants.map((p) => p.subjectRef)).toEqual(['user:u1', 'agent:a1']);
  });

  it('drops the 1:1 key, so a direct-chat lookup no longer finds the group', async () => {
    await ensureConversationMeta('t1', 'c2', { type: 'person', ownerUserId: 'u1', participants: ['user:u2'], dmKey: 'user:u1|user:u2' });
    expect((await findByDmKey('t1', 'user:u1|user:u2'))?.conversationId).toBe('c2');
    await markAsBoardGroup('t1', 'c2', 'board-1', [agentRef('a1')], 'u1');
    expect(await findByDmKey('t1', 'user:u1|user:u2')).toBeNull();
  });

  it('a cleared context snapshot stays cleared on a legacy row (the old strategyContext key is not carried)', async () => {
    const ts = new Date().toISOString();
    await rawMetas.put({ tenantId: 't1', conversationId: 'c3', type: 'group', boardId: 'board-1', participants: [], createdAt: ts, updatedAt: ts, strategyContext: 'old board context' });
    expect((await getConversationMeta('t1', 'c3'))?.injectedContextBlock).toBe('old board context');
    await markAsBoardGroup('t1', 'c3', 'board-1', [agentRef('a1')], 'u1', undefined, null);
    expect((await getConversationMeta('t1', 'c3'))?.injectedContextBlock).toBeUndefined();
  });
});
