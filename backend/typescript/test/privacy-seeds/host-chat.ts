/** ADR 1227 P1 — host chat stores: a DM the subject is in, their rating with a
 *  reason, a reaction and a read marker. */
import { ensureConversationMeta, dmKeyOf } from '../../src/host/conversationStore.js';
import { setMessageFeedback } from '../../src/host/messageFeedbackStore.js';
import { addReaction } from '../../src/host/messageReactionsStore.js';
import { setReadMarker } from '../../src/host/conversationReadState.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const hostChatSeed: PrivacySeed = {
  id: 'host-chat',
  owner: 'host',
  covers: ['chat:conversation', 'chat:message-feedback', 'chat:message-reactions', 'chat:read-state'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const other = `user:prv5-other-${ctx.probe('peer')}`;
    const conversationId = ctx.probe('chat:conversation');
    await ensureConversationMeta(tenantId, conversationId, { type: 'person', participants: [userId, other], dmKey: dmKeyOf(userId, other) });
    await setMessageFeedback({
      tenantId, conversationId, messageId: 'm1', subjectRef: userId, rating: 'down',
      reason: `not helpful ${ctx.canary('chat:message-feedback')}`,
    });
    const reactConv = ctx.probe('chat:message-reactions');
    await ensureConversationMeta(tenantId, reactConv, { type: 'person', participants: [other] });
    await addReaction({ tenantId, conversationId: reactConv, messageId: 'm1', subjectRef: userId, emoji: '👍' });
    const readConv = ctx.probe('chat:read-state');
    await ensureConversationMeta(tenantId, readConv, { type: 'person', participants: [other] });
    await setReadMarker(tenantId, readConv, userId, new Date().toISOString(), 3);
    return [
      subjectEvidence(ctx, 'chat:conversation'),
      canary(ctx, 'chat:message-feedback'),
      subjectEvidence(ctx, 'chat:message-reactions'),
      subjectEvidence(ctx, 'chat:read-state'),
    ];
  },
};
