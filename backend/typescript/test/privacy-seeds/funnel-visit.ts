/** ADR 1227 D3 — the ADR 1326 P5 visit store: where a consented visitor stopped in a
 *  funnel. `submissions` is a PII field and free text to the store, so it carries the
 *  canary; the subject is the consent subject and the visitor key. The eraser deletes
 *  the row and the `funnelVisits` export section holds the submission ids. */
import { keepVisit } from '../../src/features/funnels/funnelVisits.js';
import type { PrivacySeed } from './kit.js';

export const funnelVisitSeed: PrivacySeed = {
  id: 'funnel-visit',
  owner: 'funnels',
  covers: ['funnels:visit'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const value = ctx.canary('funnels:visit');
    await keepVisit(tenantId, { funnelId: ctx.probe('funnels:visit'), steps: [{ stepId: 's1', kind: 'landing' }] }, { subject: userId, visitorKey: userId }, { stepId: 's1', submission: { stepId: 's1', submissionId: value } });
    return [{ namespace: 'funnels:visit', kind: 'canary', value }];
  },
};
