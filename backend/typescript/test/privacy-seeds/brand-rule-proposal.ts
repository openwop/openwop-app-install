/** ADR 1227 D3 — the ADR 1291 brand rule proposal: one rule an import proposed,
 *  with the passage it quotes. Its PII fields are `createdBy`/`decidedBy` (the
 *  importer and the decider) and `quote`/`value` (free text that can name a person).
 *  The seed writes one row imported by the subject whose quote names the subject
 *  and carries the canary: the export returns that quote (it mentions the person),
 *  and the eraser tombstones `createdBy` and replaces the quote.
 *
 *  Written through the store's own collection, not `importBrandRules`: the import
 *  calls an AI model, and the harness has no model. The row is the shape
 *  `importBrandRules` writes, and the collection's declared row schema checks it. */
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../src/host/hostExtPersistence.js';
import type { BrandRuleProposal } from '../../src/features/brand/ruleImport.js';
import type { Evidence, PrivacySeed } from './kit.js';

const ns = 'brand:rule-proposal';
const proposals = new DurableCollection<BrandRuleProposal>(ns, (p) => `${p.tenantId}::${p.brandId}::${p.id}`);

export const brandRuleProposalSeed: PrivacySeed = {
  id: 'brand-rule-proposal',
  owner: 'brand',
  covers: [ns],
  async run(ctx) {
    const { tenantId, orgId, userId, email } = ctx.subject;
    const value = ctx.canary(ns);
    await proposals.put({
      id: `bprop:${randomUUID()}`, tenantId, orgId, brandId: `brand:${randomUUID()}`, importId: `bimp:${randomUUID()}`,
      field: 'voiceProfile.samplePhrases', value: `as ${email} puts it`, quote: `Reviewed by ${email}: ${value}`,
      source: { kind: 'file', name: 'guide.pdf' }, status: 'pending', createdBy: userId, createdAt: new Date().toISOString(),
    });
    const evidence: Evidence[] = [{ namespace: ns, kind: 'canary', value }];
    return evidence;
  },
};
