/**
 * unique-kill: backend/typescript/src/features/campaign-brief/briefService.ts — a brief in strict evidence mode with no knowledge collection reported as valid by the brief review
 *
 * Campaign Studio CMP-02 (part) — the brief review and claims without a source.
 * `validateBrief` is a pure function of the brief, so these cases call it directly.
 *
 *  1. Strict mode with no knowledge collection is NOT valid: the review names the
 *     knowledge collection field. With a collection chosen the same brief is valid.
 *  2. In the other modes the brief stays valid and the review WARNS: proof points
 *     with no collection are counted (singular and plural worded), and a brief
 *     with only a value proposition gets the no-approved-source warning.
 *  3. A brief with a knowledge collection has no warnings field at all, and blank
 *     proof points are not counted as claims.
 *  4. Warnings never change `valid`, and never appear among the blocking issues.
 *
 * Sabotage (each run, each red): strict without a source treated as valid (1); the
 * warning dropped (2); blank proof points counted (3); an empty warnings array
 * always returned (3); the warning pushed into `issues` (4).
 */
import { describe, expect, it } from 'vitest';
import { validateBrief } from '../src/features/campaign-brief/briefService.js';
import type { CampaignBrief } from '../src/features/campaign-brief/types.js';

const AT = '2026-12-18T10:00:00.000Z';
function brief(over: Partial<CampaignBrief> = {}): CampaignBrief {
  return {
    id: 'b-1', tenantId: 't-1', orgId: 'org-1', name: 'Spring launch', objective: 'Grow trials', personaIds: ['p-1'],
    productName: 'FlashPick', productDescription: '', industryVertical: 'Logistics',
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
    messaging: { primaryValueProp: 'Pick faster', toneOverride: '', proofPoints: [], ctaStrategy: '' },
    status: 'draft', kernelStale: false, createdBy: 'u-1', createdAt: AT, updatedAt: AT,
    ...over,
  };
}
const withProof = (points: string[], over: Partial<CampaignBrief> = {}): CampaignBrief =>
  brief({ messaging: { primaryValueProp: 'Pick faster', toneOverride: '', proofPoints: points, ctaStrategy: '' }, ...over });

describe('CMP-02: the brief review and claims with no source', () => {
  it('1. strict mode with no knowledge collection is not valid, and is valid once one is chosen', () => {
    const none = validateBrief(withProof(['40 crates an hour'], { groundingPolicy: 'strict' }));
    expect(none.valid).toBe(false);
    expect(none.issues).toEqual([{ field: 'kbCollectionId', message: expect.stringContaining('Strict evidence mode needs a knowledge collection') }]);
    // Strict already stops it: it is not also repeated as a warning.
    expect(none).not.toHaveProperty('warnings');
    // A blank id is no collection.
    expect(validateBrief(brief({ groundingPolicy: 'strict', kbCollectionId: '   ' })).valid).toBe(false);

    const chosen = validateBrief(withProof(['40 crates an hour'], { groundingPolicy: 'strict', kbCollectionId: 'col-1' }));
    expect(chosen.valid).toBe(true);
    expect(chosen.issues).toEqual([]);
  });

  it('2. the other modes stay valid and warn about claims that cannot be checked', () => {
    for (const groundingPolicy of [undefined, 'best-effort', 'off'] as const) {
      const one = validateBrief(withProof(['40 crates an hour'], groundingPolicy ? { groundingPolicy } : {}));
      expect(one.valid, String(groundingPolicy)).toBe(true);
      expect(one.warnings, String(groundingPolicy)).toEqual([{ field: 'messaging.proofPoints', message: expect.stringMatching(/^1 proof point has no knowledge collection to be checked against, so generated copy can repeat it unverified\.$/) }]);
    }
    const three = validateBrief(withProof(['a', 'b', 'c']));
    expect(three.warnings?.[0]?.message).toMatch(/^3 proof points have no knowledge collection .* repeat them unverified\.$/);

    // No proof points: the value proposition itself has no approved source.
    const bare = validateBrief(brief());
    expect(bare.valid).toBe(true);
    expect(bare.warnings).toEqual([{ field: 'kbCollectionId', message: expect.stringContaining('no approved source') }]);
  });

  it('3. a brief with a knowledge collection has no warnings field; blank proof points are not claims', () => {
    const sourced = validateBrief(withProof(['40 crates an hour'], { kbCollectionId: 'col-1' }));
    expect(sourced.valid).toBe(true);
    expect(sourced).not.toHaveProperty('warnings');

    const blanks = validateBrief(withProof(['', '   ', 'real claim']));
    expect(blanks.warnings?.[0]?.message).toMatch(/^1 proof point has /);
    // Only blanks: falls back to the value-proposition warning, not "0 proof points".
    const onlyBlanks = validateBrief(withProof(['', '  ']));
    expect(onlyBlanks.warnings).toHaveLength(1);
    expect(onlyBlanks.warnings?.[0]?.field).toBe('kbCollectionId');
  });

  it('4. a warning never makes a brief invalid and is never listed as a blocking issue', () => {
    const incomplete = validateBrief(withProof(['40 crates an hour'], { personaIds: [] }));
    expect(incomplete.valid).toBe(false);
    expect(incomplete.issues.map((i) => i.field)).toEqual(['personaIds']);
    expect(incomplete.warnings?.map((w) => w.field)).toEqual(['messaging.proofPoints']);

    const warned = validateBrief(withProof(['40 crates an hour']));
    expect(warned.valid).toBe(true);
    expect(warned.issues).toEqual([]);
  });
});
