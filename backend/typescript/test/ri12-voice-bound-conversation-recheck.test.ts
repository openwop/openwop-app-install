/**
 * ADR 1169 RI-12 — `voice-realtime-session`: the conversation a live call is bound to is
 * re-checked at the point of use, not only at mint.
 *
 * The registry binds `conversationId` once, after the mint's existence + visibility gate,
 * and every `…/tool-call` for the next hour ran tools scoped to it. Pins:
 *  1. the registry resolves a session while its conversation exists and the opener can
 *     see it (control);
 *  2. after the opener is removed from the (group) conversation, the session no longer
 *     resolves, so `…/tool-call` refuses (fail closed, never re-run unscoped);
 *  3. after the conversation is deleted, the same;
 *  4. the OpenAI sideband's per-event re-check refuses a tool call, and ends the call,
 *     once its opener lost the conversation;
 *  5. a store error while re-checking is NOT a loss: the sideband refuses that one event
 *     (`authority_unavailable`) and keeps the call, and a later real deletion still revokes;
 *  6. the same on `…/tool-call`: the resolve throws a retryable 503 and the session
 *     resolves again once the store answers.
 *
 * Sabotage: making `boundConversationState` answer 'holds' reds 2, 3 and 4; mapping a
 * store error to 'lost' reds 5 and 6.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { addParticipant, ensureConversationMeta, removeParticipant, userRef } from '../src/host/conversationStore.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { issueRealtimeSession, resolveRealtimeSession } from '../src/features/voice/realtime/sessionRegistry.js';
import { handleSidebandEvent, type SidebandSession } from '../src/features/voice/realtime/openaiSideband.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { voiceFeature } from '../src/features/voice/feature.js';
import type { VoiceAuthoritySnapshot } from '../src/features/voice/voiceAuthority.js';

const T = 'default';
const OWNER = 'owner-ri12-voice';
const MEMBER = 'member-ri12-voice';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  // The app boot wires the toggle store the sideband's authority re-check reads.
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await saveConfig({ ...voiceFeature.toggleDefault!, status: 'on' }, 'test');
});

let n = 0;
/** A group conversation the MEMBER can see (a participant), as the mint required. */
async function groupConversation(): Promise<string> {
  const conversationId = `conv-ri12-voice-${n++}`;
  const now = new Date().toISOString();
  await hostExtStorage().createChatSession({ sessionId: conversationId, tenantId: T, title: 'Voice', createdAt: now, updatedAt: now, messageCount: 0 });
  await ensureConversationMeta(T, conversationId, { type: 'group', ownerUserId: OWNER });
  await addParticipant(T, conversationId, userRef(MEMBER));
  return conversationId;
}

describe('ADR 1169 RI-12 — the bound conversation is re-checked on use', () => {
  it('1. control: resolves while the opener can see its conversation', async () => {
    const c = await groupConversation();
    const id = issueRealtimeSession(T, undefined, { userId: MEMBER, conversationId: c });
    expect((await resolveRealtimeSession(id, T))?.conversationId).toBe(c);
  });

  it('2. an opener removed from the conversation: the session no longer resolves', async () => {
    const c = await groupConversation();
    const id = issueRealtimeSession(T, undefined, { userId: MEMBER, conversationId: c });
    expect(await resolveRealtimeSession(id, T)).not.toBeNull();
    await removeParticipant(T, c, userRef(MEMBER));
    expect(await resolveRealtimeSession(id, T)).toBeNull();
  });

  it('3. a deleted conversation: the session no longer resolves', async () => {
    const c = await groupConversation();
    const id = issueRealtimeSession(T, undefined, { userId: MEMBER, conversationId: c });
    await hostExtStorage().deleteChatSession(T, c);
    expect(await resolveRealtimeSession(id, T)).toBeNull();
  });

  it('4. the OpenAI sideband refuses the tool call and ends the call once the opener lost the conversation', async () => {
    const c = await groupConversation();
    const authority: VoiceAuthoritySnapshot = { tenantId: T, toggleSubject: { tenantId: T }, lane: 'wildcard', scopeEscape: true };
    const s: SidebandSession = { callId: `rtc_ri12_${n++}`, tenantId: T, authority, conversationId: c, userId: MEMBER };
    await removeParticipant(T, c, userRef(MEMBER));
    const out = await handleSidebandEvent(s, { type: 'response.function_call_arguments.done', name: 'openwop:anything', call_id: 'fc_ri12', arguments: '{}' });
    expect(s.revoked).toBe('conversation_lost');
    expect(JSON.stringify(out)).toContain('voice_session_revoked');
  });

  it('5. a store error on the sideband re-check refuses that event and keeps the call; a deletion still revokes', async () => {
    const c = await groupConversation();
    const authority: VoiceAuthoritySnapshot = { tenantId: T, toggleSubject: { tenantId: T }, lane: 'wildcard', scopeEscape: true };
    const s: SidebandSession = { callId: `rtc_ri12_${n++}`, tenantId: T, authority, conversationId: c, userId: MEMBER };
    const spy = vi.spyOn(hostExtStorage(), 'getChatSession').mockRejectedValueOnce(new Error('db blip'));
    try {
      const out = await handleSidebandEvent(s, { type: 'response.function_call_arguments.done', name: 'openwop:anything', call_id: 'fc_ri12_blip', arguments: '{}' });
      expect(s.revoked).toBeUndefined();
      // The tool call is refused (fail closed), but no neutralising session.update ends the call.
      expect(JSON.stringify(out)).toContain('fc_ri12_blip');
      expect(out.map((f) => f.type)).not.toContain('session.update');
    } finally { spy.mockRestore(); }
    await hostExtStorage().deleteChatSession(T, c);
    const out = await handleSidebandEvent(s, { type: 'response.function_call_arguments.done', name: 'openwop:anything', call_id: 'fc_ri12_gone', arguments: '{}' });
    expect(s.revoked).toBe('conversation_lost');
    expect(out.map((f) => f.type)).toContain('session.update');
  });

  it('6. a store error on the …/tool-call resolve is a retryable 503, not a lost session', async () => {
    const c = await groupConversation();
    const id = issueRealtimeSession(T, undefined, { userId: MEMBER, conversationId: c });
    const spy = vi.spyOn(hostExtStorage(), 'getChatSession').mockRejectedValueOnce(new Error('db blip'));
    try {
      await expect(resolveRealtimeSession(id, T)).rejects.toMatchObject({ httpStatus: 503, details: { reason: 'authority_unavailable' } });
    } finally { spy.mockRestore(); }
    expect((await resolveRealtimeSession(id, T))?.conversationId).toBe(c);
  });
});
