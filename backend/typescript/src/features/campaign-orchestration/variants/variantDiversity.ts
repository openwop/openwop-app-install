/**
 * Campaign Studio CRV-11 — score a variant set's diversity when it is saved.
 *
 * ADR 0946 D2 defined the score and `host/contentRules/creative/diversity.ts`
 * computes it, but nothing ever ran it on a stored set: every version showed
 * "not scored yet". This adapts a set to that scorer, once, at write time.
 *
 * Pure: `asOf` is the row's own `createdAt`, so a version's report is a function
 * of its content and its timestamp and never changes afterwards (the row is
 * immutable). No embeddings and no image hashes are supplied here, so copy is
 * compared by wording (token overlap) and images are NOT compared; the report
 * says which, and two image members of one concept in one channel are counted
 * as alike without being looked at. That is the scorer's stated rule: a fact
 * nobody measured never passes.
 */
import { conceptDistance, scoreDiversity } from '../../../host/contentRules/creative/diversity.js';
import { CREATIVE_RULES_VERSION } from '../../../host/contentRules/creative/index.js';
import type { Concept, DiversityReport, VariantMember } from './types.js';

export function scoreSetDiversity(concepts: readonly Concept[], members: readonly VariantMember[], asOf: string): DiversityReport {
  const plain = concepts.map((c) => ({ conceptId: c.conceptId, axes: { ...c.axes } }));
  const { report } = scoreDiversity({
    asOf,
    concepts: plain,
    members: members.map((m) => ({
      memberId: m.memberId, conceptId: m.conceptId, channel: m.channel, kind: m.kind,
      ...('copy' in m.ref ? { copy: m.ref.copy } : {}),
    })),
  }, CREATIVE_RULES_VERSION);
  const byId = new Map(plain.map((c) => [c.conceptId, c]));
  const conceptOf = new Map(members.map((m) => [m.memberId, m.conceptId]));
  const widest = (ids: readonly string[]): number => {
    let max = 0;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = byId.get(conceptOf.get(ids[i]) ?? ''); const b = byId.get(conceptOf.get(ids[j]) ?? '');
        if (a && b && a.conceptId !== b.conceptId) max = Math.max(max, conceptDistance(a, b));
      }
    }
    return max;
  };
  return {
    conceptDistance: report.conceptDistance,
    clusters: report.clusters.map((c) => ({ memberIds: c.memberIds, distance: widest(c.memberIds), adSet: c.adSet })),
    copyMeasure: report.copyMeasure,
    imageMeasure: report.imageMeasure,
    rulesetVersion: report.rulesetVersion,
    scoredAt: report.scoredAt,
  };
}
