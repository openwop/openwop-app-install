/**
 * Brand compliance scorer + voice resolver (ADR 0155, Phase 2) — PURE unit
 * tests (no app boot). Verifies:
 *   - banned-phrase hit → hasBannedPhrase + score capped ≤30 + fails threshold
 *   - whole-word matching (no false positive on a substring)
 *   - per-channel length cap → length error + deduction
 *   - formality heuristic flags casual content against a formal brand
 *   - resolveVoice renders the channel rule, approved + banned phrases
 *   - clean content scores 100 and passes
 *
 * TST-BBR-2 (w66 g4, sabotage-witnessed). Expected scores are hand-computed from
 * the rule table, never by the scorer. Red when: the banned-phrase cap is removed;
 * phrase matching stops anchoring on word boundaries; the length deduction (25)
 * or the casual-marker deduction (min(20, n×6)) changes; the formality threshold
 * moves; a channel's formalityOverride stops winning in resolveVoice.
 */

import { describe, expect, it } from 'vitest';
import {
  scoreComplianceDeterministic, resolveVoice, phraseSpans, BANNED_SCORE_CEILING, MAX_ISSUE_SPANS,
} from '../src/features/brand/scoring.js';
import {
  DEFAULT_GOVERNANCE, EMPTY_KEY_PHRASES, EMPTY_POSITIONING, EMPTY_VOICE_PROFILE, type Brand,
} from '../src/features/brand/types.js';

function brand(overrides: Partial<Brand> = {}): Brand {
  return {
    id: 'b1', tenantId: 't1', orgId: 'o1', name: 'FlashPick',
    description: '', status: 'active',
    voiceProfile: { ...EMPTY_VOICE_PROFILE },
    positioning: { ...EMPTY_POSITIONING },
    keyPhrases: { ...EMPTY_KEY_PHRASES },
    channelVoiceRules: [],
    governance: { ...DEFAULT_GOVERNANCE },
    createdBy: 'u1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('brand scoring — banned phrases', () => {
  it('caps the score ≤30 and fails the threshold on a banned-phrase hit', () => {
    const b = brand({ keyPhrases: { ...EMPTY_KEY_PHRASES, bannedPhrases: ['revolutionary'] } });
    const r = scoreComplianceDeterministic('Our revolutionary new system saves time.', b);
    expect(r.hasBannedPhrase).toBe(true);
    expect(r.deterministicScore).toBeLessThanOrEqual(BANNED_SCORE_CEILING);
    expect(r.passesThreshold).toBe(false);
    expect(r.issues.some((i) => i.category === 'banned-phrase' && i.severity === 'error')).toBe(true);
  });

  it('matches whole words only (no false positive on a substring)', () => {
    const b = brand({ keyPhrases: { ...EMPTY_KEY_PHRASES, bannedPhrases: ['pick'] } });
    // "FlashPicker" contains "pick" as a substring but not as a whole word.
    const r = scoreComplianceDeterministic('The FlashPicker handles it.', b);
    expect(r.hasBannedPhrase).toBe(false);
  });
});

describe('brand scoring — channel length + formality', () => {
  it('flags content over the per-channel length cap', () => {
    const b = brand({
      channelVoiceRules: [{ channel: 'ad_variants', tone: 'punchy', maxLength: 20, samplePhrases: [], avoidPhrases: [] }],
    });
    const r = scoreComplianceDeterministic('This ad copy is definitely far too long for the cap.', b, { channel: 'ad_variants' });
    expect(r.issues.some((i) => i.category === 'length' && i.severity === 'error')).toBe(true);
    expect(r.deterministicScore).toBe(75); // 100 − 25 (length is the only rule tripped)
  });

  it('flags casual content against a formal brand voice', () => {
    const b = brand({ voiceProfile: { ...EMPTY_VOICE_PROFILE, formalityLevel: 5 } });
    const r = scoreComplianceDeterministic('Hey, this is gonna be totally awesome!', b);
    expect(r.issues.some((i) => i.category === 'formality')).toBe(true);
    // hey, gonna, totally, awesome = 4 markers × 6 = 24, capped at 20 → 80.
    expect(r.deterministicScore).toBe(80);
  });
});

describe('brand scoring — clean content', () => {
  it('scores 100 and passes for on-brand content with no rules tripped', () => {
    const b = brand();
    const r = scoreComplianceDeterministic('A clear, professional statement about the product.', b);
    expect(r.deterministicScore).toBe(100);
    expect(r.passesThreshold).toBe(true);
    expect(r.issues).toHaveLength(0);
  });
});

describe('brand voice resolver', () => {
  it('renders formality, the channel rule, approved + banned phrases', () => {
    const b = brand({
      voiceProfile: { ...EMPTY_VOICE_PROFILE, voice: 'confident, not arrogant', formalityLevel: 4 },
      positioning: { ...EMPTY_POSITIONING, tagline: 'Pick faster.' },
      keyPhrases: { ...EMPTY_KEY_PHRASES, approvedTaglines: ['Pick faster.'], bannedPhrases: ['cheap'] },
      channelVoiceRules: [{ channel: 'social_posts', tone: 'conversational', maxLength: 280, samplePhrases: ['Ship it.'], avoidPhrases: [] }],
    });
    const out = resolveVoice(b, { channel: 'social_posts' });
    expect(out).toContain('confident, not arrogant');
    expect(out).toContain('Formality: 4/5');
    expect(out).toContain('social_posts');
    expect(out).toContain('Pick faster.');
    expect(out).toContain('NEVER use (banned): cheap');
    expect(out).toContain('280 characters');
  });

  it('applies a channel formality override over the base voice', () => {
    const b = brand({
      voiceProfile: { ...EMPTY_VOICE_PROFILE, formalityLevel: 5 },
      channelVoiceRules: [{ channel: 'social_posts', tone: 'casual', formalityOverride: 2, samplePhrases: [], avoidPhrases: [] }],
    });
    expect(resolveVoice(b, { channel: 'social_posts' })).toContain('Formality: 2/5');
  });
});

// Campaign Studio BRD-05 — each issue says which rule it is, the phrase, and WHERE in
// the text, so a screen can mark it. Sabotage (each reds a case here): spans that
// ignore word boundaries or case; only the first occurrence; an inherited ban reported
// as the brand's own; a channel's avoid phrase reported as the voice's; alternatives
// invented when the brand has none; the length span starting at 0; no cap on spans.
describe('BRD-05 — where a rule matched, and what to use instead', () => {
  const at = (text: string, spans: Array<{ start: number; end: number }> | undefined): string[] => (spans ?? []).map((s) => text.slice(s.start, s.end));

  it('phraseSpans finds every occurrence, whole words only, whatever the case', () => {
    const text = 'Cheap is cheap, but cheaper is not CHEAP.';
    expect(at(text, phraseSpans(text, 'cheap'))).toEqual(['Cheap', 'cheap', 'CHEAP']);
    expect(phraseSpans(text, 'cheap')).toEqual([{ start: 0, end: 5 }, { start: 9, end: 14 }, { start: 35, end: 40 }]);
    // A phrase that does not start and end in a word character is matched as written.
    expect(at('Save 50%! Really, 50%!', phraseSpans('Save 50%! Really, 50%!', '50%!'))).toEqual(['50%!', '50%!']);
    expect(phraseSpans('a.b', '.')).toEqual([{ start: 1, end: 2 }]); // the dot is a dot, not "any character"
    expect(phraseSpans(text, '   ')).toEqual([]);
    expect(phraseSpans('no match here', 'cheap')).toEqual([]);
    expect(phraseSpans('x '.repeat(MAX_ISSUE_SPANS + 20), 'x')).toHaveLength(MAX_ISSUE_SPANS);
  });

  it("a banned phrase names its rule and marks each place; a parent brand's ban says it is inherited", () => {
    const b = brand({ keyPhrases: { ...EMPTY_KEY_PHRASES, bannedPhrases: ['revolutionary'] } });
    const text = 'A revolutionary idea. Truly Revolutionary, and guaranteed.';
    const r = scoreComplianceDeterministic(text, b, { extraBannedPhrases: ['guaranteed'] });
    const [own, inherited] = r.issues;
    expect(own).toMatchObject({ category: 'banned-phrase', rule: 'banned', phrase: 'revolutionary' });
    expect(at(text, own!.spans)).toEqual(['revolutionary', 'Revolutionary']);
    expect(inherited).toMatchObject({ category: 'banned-phrase', rule: 'banned-inherited', phrase: 'guaranteed' });
    expect(at(text, inherited!.spans)).toEqual(['guaranteed']);
    expect(r.issues).toHaveLength(2);
  });

  it("an avoid phrase says whether the voice or the channel set it, and offers the brand's own sample phrases", () => {
    const withSamples = brand({
      voiceProfile: { ...EMPTY_VOICE_PROFILE, avoidPhrases: ['synergy'], samplePhrases: ['Pick faster.', '  ', 'Ship today.', 'Built for the floor.', 'A fourth one.'] },
      channelVoiceRules: [{ channel: 'ad_variants', tone: 'punchy', samplePhrases: [], avoidPhrases: ['click here'] }],
    });
    const text = 'Synergy for all. Click here for synergy.';
    const r = scoreComplianceDeterministic(text, withSamples, { channel: 'ad_variants' });
    expect(r.issues.map((i) => [i.rule, i.phrase, at(text, i.spans)])).toEqual([
      ['avoid', 'synergy', ['Synergy', 'synergy']],
      ['channel-avoid', 'click here', ['Click here']],
    ]);
    for (const i of r.issues) {
      expect(i.alternatives).toEqual(['Pick faster.', 'Ship today.', 'Built for the floor.']);
      expect(i.suggestion).toBe('Prefer an on-brand alternative, such as "Pick faster." or "Ship today." or "Built for the floor.".');
    }
    // Without the channel, the channel's phrase is not a rule at all.
    expect(scoreComplianceDeterministic(text, withSamples).issues.map((i) => i.phrase)).toEqual(['synergy']);
    // A brand with no sample phrases is not given any.
    const bare = scoreComplianceDeterministic(text, brand({ voiceProfile: { ...EMPTY_VOICE_PROFILE, avoidPhrases: ['synergy'] } })).issues[0]!;
    expect('alternatives' in bare).toBe(false);
    expect(bare.suggestion).toBe('Prefer an on-brand alternative.');
  });

  it('the casual rule lists every casual word and marks each, in reading order', () => {
    const text = 'Hey, this is totally awesome stuff. Hey!';
    const [issue] = scoreComplianceDeterministic(text, brand({ voiceProfile: { ...EMPTY_VOICE_PROFILE, formalityLevel: 5 } })).issues;
    expect(issue).toMatchObject({ category: 'formality', rule: 'casual', words: ['hey', 'awesome', 'totally', 'stuff'] });
    expect(at(text, issue!.spans)).toEqual(['Hey', 'totally', 'awesome', 'stuff', 'Hey']);
  });

  it('the length rule marks the part past the limit', () => {
    const b = brand({ channelVoiceRules: [{ channel: 'social_posts', tone: 'short', maxLength: 10, samplePhrases: [], avoidPhrases: [] }] });
    const text = '0123456789 and the rest';
    const [issue] = scoreComplianceDeterministic(text, b, { channel: 'social_posts' }).issues;
    expect(issue).toMatchObject({ category: 'length', rule: 'length' });
    expect(at(text, issue!.spans)).toEqual([' and the rest']);
    expect(scoreComplianceDeterministic('0123456789', b, { channel: 'social_posts' }).issues).toEqual([]); // at the limit is inside it
  });
});
