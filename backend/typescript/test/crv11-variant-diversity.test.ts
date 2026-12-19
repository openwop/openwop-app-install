/**
 * unique-kill: backend/typescript/src/features/campaign-orchestration/variants/variantDiversity.ts — a saved variant set reporting no cluster for two near-identical ads of one concept, or clustering ads that differ in concept, channel or wording.
 *
 * Campaign Studio CRV-11 — the diversity report a variant set gets when saved.
 * Pure: no app, no store. Expected values are worked by hand from the rule
 * (ADR 0946 D2): two members cluster when they share an ad set (the channel),
 * their concepts differ on at most 1 of 5 axes, and their copy overlaps 80% or
 * more by token; members whose content cannot be compared count as alike.
 *
 * Sabotage (each run, each red): the adapter dropping the copy text; passing no
 * channel (everything in one ad set); `distance` reporting the smallest instead
 * of the largest gap; the report dropping what was measured.
 */
import { describe, expect, it } from 'vitest';
import { scoreSetDiversity } from '../src/features/campaign-orchestration/variants/variantDiversity.js';
import type { Concept, VariantMember } from '../src/features/campaign-orchestration/variants/types.js';

const AT = '2026-12-18T12:00:00.000Z';
const concept = (id: string, over: Partial<Concept['axes']> = {}): Concept => ({
  conceptId: id, rationale: 'r', axes: { angle: 'Saves an hour a day', hook: 'benefit', visual: 'product_hero', format: 'static', ...over },
});
const copy = (memberId: string, conceptId: string, headline: string, channel = 'meta.feed'): VariantMember =>
  ({ memberId, conceptId, channel, kind: 'copy', ref: { copy: { headline } }, contentHash: headline });
const img = (memberId: string, conceptId: string, channel = 'meta.feed'): VariantMember =>
  ({ memberId, conceptId, channel, kind: 'image', ref: { mediaAssetId: `asset-${memberId}` }, contentHash: memberId });

const SAME = 'Save an hour every single day with FlashPick';
const NEARLY = 'Save an hour every single day with FlashPick now'; // 8 of 9 tokens shared: 0.89
const OTHER = 'Teams of five onboard in an afternoon';

describe('scoreSetDiversity (CRV-11)', () => {
  it('clusters two near-identical ads of one concept in one channel, and names them', () => {
    const r = scoreSetDiversity([concept('c1')], [copy('m2', 'c1', NEARLY), copy('m1', 'c1', SAME)], AT);
    expect(r.clusters).toEqual([{ memberIds: ['m1', 'm2'], distance: 0, adSet: 'meta.feed' }]);
    expect(r.copyMeasure).toBe('jaccard');
    expect(r.imageMeasure).toBe('not_measured');
    expect(r.scoredAt).toBe(AT);
    expect(r.rulesetVersion).toBeTruthy();
  });

  it('does not cluster the same concept when the words differ', () => {
    expect(scoreSetDiversity([concept('c1')], [copy('m1', 'c1', SAME), copy('m2', 'c1', OTHER)], AT).clusters).toEqual([]);
  });

  it('does not cluster the same words in different channels: they do not compete', () => {
    expect(scoreSetDiversity([concept('c1')], [copy('m1', 'c1', SAME), copy('m2', 'c1', SAME, 'google.rsa')], AT).clusters).toEqual([]);
  });

  it('does not cluster the same words under concepts that differ on two axes', () => {
    const far = concept('c2', { hook: 'social_proof', visual: 'ugc' }); // 2 of 5 axes: 0.4 > 0.2
    expect(scoreSetDiversity([concept('c1'), far], [copy('m1', 'c1', SAME), copy('m2', 'c2', SAME)], AT).clusters).toEqual([]);
  });

  it('clusters the same words under concepts that differ on one axis, and reports that gap', () => {
    const near = concept('c2', { visual: 'ugc' }); // 1 of 5 axes: 0.2
    const r = scoreSetDiversity([concept('c1'), near], [copy('m1', 'c1', SAME), copy('m2', 'c2', SAME), copy('m3', 'c1', NEARLY)], AT);
    expect(r.clusters).toEqual([{ memberIds: ['m1', 'm2', 'm3'], distance: 0.2, adSet: 'meta.feed' }]);
    expect(r.conceptDistance).toMatchObject({ mean: 0.2, min: 0.2 });
  });

  it('counts two images of one concept as alike WITHOUT comparing them, and says nothing was measured', () => {
    const r = scoreSetDiversity([concept('c1')], [img('i1', 'c1'), img('i2', 'c1')], AT);
    expect(r.clusters).toEqual([{ memberIds: ['i1', 'i2'], distance: 0, adSet: 'meta.feed' }]);
    expect(r.copyMeasure).toBe('not_measured');
    expect(r.imageMeasure).toBe('not_measured');
  });

  it('an empty set and a single member have nothing to cluster', () => {
    expect(scoreSetDiversity([concept('c1')], [], AT)).toMatchObject({ clusters: [], conceptDistance: { mean: 0, min: 0 } });
    expect(scoreSetDiversity([concept('c1')], [copy('m1', 'c1', SAME)], AT).clusters).toEqual([]);
  });
});
