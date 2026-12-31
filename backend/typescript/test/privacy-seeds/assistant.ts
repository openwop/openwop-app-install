/** ADR 1227 P2 — seeds for the assistant memory graph (commitments, decisions,
 *  meetings, stakeholders). The subject is a workspace member (`{kind:'member'}`).
 *  The eraser deletes a stakeholder row and redacts a commitment's description on an
 *  owner match, so those hold the canary. A decision's statement and a meeting's title
 *  stay with the org after erasure, so they hold only the probe. */
import { logDecision, recordMeeting, upsertCommitmentBySource, upsertStakeholder } from '../../src/features/assistant/assistantService.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

const source = (externalId: string) => ({
  kind: 'manual' as const, externalId, contentHash: externalId, capturedAt: '2026-12-01T00:00:00.000Z',
});

export const assistantSeed: PrivacySeed = {
  id: 'assistant',
  owner: 'assistant',
  covers: ['assistant:commitment', 'assistant:decision', 'assistant:meeting', 'assistant:stakeholder'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const me = { kind: 'member' as const, subject: userId };
    await upsertCommitmentBySource(tenantId, {
      owner: me, description: `Send the Q3 numbers ${ctx.canary('assistant:commitment')}`, source: source(`prv5-c-${ctx.probe('assistant:commitment')}`),
    });
    await logDecision(tenantId, {
      statement: `Adopt ${ctx.probe('assistant:decision')}`, decidedBy: me, source: source(`prv5-d-${ctx.probe('assistant:decision')}`),
    });
    await recordMeeting(tenantId, {
      calendarEventId: `prv5-m-${ctx.probe('assistant:meeting')}`, title: ctx.probe('assistant:meeting'),
      startAt: '2026-12-02T15:00:00.000Z', attendees: [me],
    });
    await upsertStakeholder(tenantId, { person: me, importance: 70, notes: `Prefers email ${ctx.canary('assistant:stakeholder')}` });
    return [
      canary(ctx, 'assistant:commitment'), subjectEvidence(ctx, 'assistant:decision'),
      subjectEvidence(ctx, 'assistant:meeting'), canary(ctx, 'assistant:stakeholder'),
    ];
  },
};
