/**
 * ADR 1169 RI-12 — does a live voice call's bound conversation still hold?
 *
 * A realtime session binds its conversation ONCE, at mint, after the existence +
 * visibility gate (ADR 0324). The call then runs tools scoped to it, records held calls
 * in its approval ledger and (OpenAI sideband) writes the transcript into it, for up to
 * an hour. A conversation deleted meanwhile, or one its opener can no longer see (removed
 * from a group, a private room), kept all of that. This re-asks the same gate at the
 * point of use, and the mint asks it through this same helper (one gate, not two).
 *
 * Three answers, because a store fault is not a deletion:
 *  - `holds`       — it exists, is not a channel, and the opener can see it;
 *  - `lost`        — definitively gone, a channel (ADR 0879 H3), or invisible;
 *  - `unavailable` — a store error while asking. The caller refuses THIS action
 *                    (fail-closed) but must not treat it as a revoke: a DB blip does
 *                    not end a live call (the voice `authority_unavailable` lane).
 * Never "carry on unscoped" on either refusal, which would also drop the
 * conversation's own tool restrictions (a widening).
 */
import type { Storage } from '../../../storage/storage.js';
import { hostExtStorage } from '../../../host/hostExtPersistence.js';
import { getConversationMeta } from '../../../host/conversationStore.js';
import { isVisibleToAsync } from '../../../host/conversationVisibility.js';

export type BoundConversationState = 'holds' | 'lost' | 'unavailable';

export async function boundConversationState(
  tenantId: string,
  conversationId: string,
  userId: string | undefined,
  storage?: Storage,
): Promise<BoundConversationState> {
  try {
    if (!(await (storage ?? hostExtStorage()).getChatSession(tenantId, conversationId))) return 'lost';
    const meta = await getConversationMeta(tenantId, conversationId);
    // The mint never binds a channel (ADR 0879 H3); a conversation that became one does not hold.
    if (meta?.type === 'channel') return 'lost';
    return (await isVisibleToAsync(meta, tenantId, userId)) ? 'holds' : 'lost';
  } catch {
    return 'unavailable';
  }
}
