/**
 * ADR 0355 — generation QA enforcement. Pins:
 *  - the limits table + validators (per-platform per-field, exact numbers,
 *    findings carry the SET index — QA-CODE-1);
 *  - table↔schema parity: the ad_variants schema maxLengths ARE
 *    AD_FIELD_SCHEMA_MAX, which IS the per-field max over PLATFORM_LIMITS
 *    (QA-CODE-5);
 *  - truncateAt word-boundary + flag; near-dup Jaccard; readability banding;
 *    unsupported-claim extraction (per text FIELD — QA-CODE-2);
 *  - the generate node ENFORCES limits (over-limit draft → regen once → the
 *    survivor is truncated + flagged BY SET INDEX, never shipped over-limit);
 *  - A/B pair shape is validated when pairing metadata is present (QA-CODE-4);
 *  - the prompt solicits every PLATFORM_LIMITS platform incl. TikTok (QA-CODE-6);
 *  - strict grounding floors kb.rag at STRICT_MIN_SCORE (KB-CODE-2 mirror);
 *  - ADR 1020 D14: `generate` creates NO managed creative briefs; the
 *    after-approval `create-creative-briefs` node is idempotent, counts a partial
 *    failure, fails typed when nothing landed, and refuses a non-creative_briefs
 *    draft (CB-CODE-5);
 *  - ADR 1020 D13 (CS70WF-23): drafts are checked closed-world with ONE
 *    error-fed repair (an empty list, a wrong type, an identity field), messages
 *    in plain words; harmless nulls and stray citations cost no repair; the
 *    platform-limit regeneration must pass the same check or the validated
 *    draft is kept and truncated (grade-code H1);
 *  - platform names (2026-12-15): "Google Ads", "Twitter/X" and the other spellings
 *    the app uses are limited like the plain name, and a platform with no check is
 *    reported (`limits_not_checked`), never silent;
 *  - strict grounding (2026-12-15): a claim with no source fails like an unsupported
 *    one, after one repair that names it; offers and calls to action do not fail;
 *  - GEN-11: stock phrases from the maintained list are named on the report (a
 *    capped warning), and near-duplicates say how many variants are distinct;
 *  - iteration ops (unknown op fails; a valid op transforms the prompt);
 *  - persona lens + competitor block reach the prompt;
 *  - QA v2 findings (near-dups, readability) ride the quality report; the
 *    claim-level factCheck finding is pinned by QA-CODE-2 (wave 30: dropping
 *    claim extraction reds that case + the pure extractor case — the QA v2
 *    case's old factCheck line was also satisfied by the unconditional
 *    "No citations" issue, so it was removed rather than kept as a non-witness).
 *
 * Note: QA-CODE-6's per-platform loop is satisfied by construction (the
 * system prompt interpolates every PLATFORM_LIMITS key); the failable part is
 * the hand-written 'TikTok' platform list.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_LIMITS, AD_FIELD_SCHEMA_MAX, validateAdVariants, validateSocialPosts, truncateAt, truncateCited, strictClaimFailures, adPlatformOf, socialPlatformOf,
  findNearDuplicates, readabilityBand, findUnsupportedClaims, verifyClaims, claimEvidence, groundingSources, passageFingerprint,
} from '../../../packs/feature.campaign-channels.nodes/platformLimits.mjs';
import { passageFingerprint as kbPassageFingerprint } from '../src/features/kb/kbService.js';
import { nodes as channelNodes, CHANNEL_SPEC, claimTextsOf, strictClaimFields, offerTermIssues } from '../../../packs/feature.campaign-channels.nodes/index.mjs';
import { stripSourceMarkers } from '../src/host/contentRules/sourceMarkers.js';
import { foldChannelChecks } from '../src/features/campaign-orchestration/channelChecks.js';
import { findGenericPhrases, distinctTextCount, GENERIC_PHRASES } from '../src/host/contentRules/similarity.js';

// ADR 1020 D3 — `enabledChannels` lists every channel. A chain that sets
// `config.skipDisabledChannel` skips a channel the brief does not enable; these
// cases pass no config (so nothing is skipped), and the full list keeps them
// valid if that default ever flips.
// FU-CODE-1 — the fields the REAL assembleContext projection carries (pinned by
// the projection-contract test in campaign-brief-kb-integration.test.ts). The
// mock REJECTS anything else, so a test can never go green on a field the real
// surface silently omits (exactly how the missing-competitors seam hid).
const PROJECTION_FIELDS = new Set(['id', 'orgId', 'brandId', 'kbCollectionId', 'productName', 'industryVertical', 'groundingPolicy', 'competitors', 'personaIds']);
function briefFeature(extra: Record<string, unknown> = {}) {
  for (const k of Object.keys(extra)) {
    if (!PROJECTION_FIELDS.has(k)) throw new Error(`briefFeature mock: '${k}' is not a field the real assembleContext projection carries`);
  }
  return {
    assembleContext: async () => ({ found: true, brief: { id: 'b1', orgId: 'o1', productName: 'FlashPick', ...extra }, contextText: 'CONTEXT', valid: true, enabledChannels: ['landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts'], kernel: { headline: 'H', primaryCta: 'C', proofPoints: [] }, personaOrder: ['cfo-1'] }),
    getKernel: async () => ({ found: true, kernel: { headline: 'H', primaryCta: 'C', proofPoints: [] } }),
    draftVerdicts: async (a: { draft: unknown }) => ({ draft: a.draft, leftOut: [], kept: 1 }), // ADR-1347: nothing rejected
  };
}

describe('limits table + validators', () => {
  it('exact per-platform caps; findings carry the set index (QA-CODE-1)', () => {
    expect(PLATFORM_LIMITS.google).toEqual({ headline: 30, description: 90 });
    const findings = validateAdVariants({ platformSets: [{ platform: 'Google', variants: [{ headline: 'x'.repeat(31), description: 'ok' }] }] });
    expect(findings).toEqual([{ platform: 'google', set: 0, index: 0, field: 'headline', length: 31, limit: 30 }]);
    expect(validateSocialPosts({ posts: [{ platform: 'twitter', content: 'x'.repeat(281) }] }))
      .toEqual([{ platform: 'x', index: 0, field: 'content', length: 281, limit: 280 }]);
  });

  it('duplicate same-platform sets: each finding names ITS set (QA-CODE-1)', () => {
    const findings = validateAdVariants({ platformSets: [
      { platform: 'google', variants: [{ headline: 'ok', description: 'ok' }] },
      { platform: ' Google ', variants: [{ headline: 'y'.repeat(31), description: 'ok' }] }, // norm() trims + lowercases
    ] });
    expect(findings).toEqual([{ platform: 'google', set: 1, index: 0, field: 'headline', length: 31, limit: 30 }]);
  });

  it('table↔schema parity: schema maxLengths ARE AD_FIELD_SCHEMA_MAX, which IS the per-field max over PLATFORM_LIMITS (QA-CODE-5)', () => {
    const limits = PLATFORM_LIMITS as Record<string, Record<string, number>>;
    for (const field of ['headline', 'description']) {
      const widest = Math.max(...Object.values(limits).map((l) => l[field]!));
      expect(AD_FIELD_SCHEMA_MAX[field]).toBe(widest);
    }
    // The schema numbers are BUILT from the constant — assert the built shape.
    const schemaJson = JSON.stringify(CHANNEL_SPEC.ad_variants!.schema);
    expect(schemaJson).toContain(`"headline":{"type":"string","maxLength":${AD_FIELD_SCHEMA_MAX.headline}}`);
    expect(schemaJson).toContain(`"description":{"type":"string","maxLength":${AD_FIELD_SCHEMA_MAX.description}}`);
    expect(schemaJson).toContain(`"cta":{"type":"string","maxLength":${AD_FIELD_SCHEMA_MAX.cta}}`);
  });

  it('the ad prompt solicits every PLATFORM_LIMITS platform incl. TikTok (QA-CODE-6)', () => {
    const system = CHANNEL_SPEC.ad_variants!.system;
    expect(system).toContain('TikTok');
    for (const p of Object.keys(PLATFORM_LIMITS)) expect(system.toLowerCase()).toContain(p);
  });

  it('truncateAt cuts at a word boundary + flags', () => {
    const r = truncateAt('alpha beta gamma delta', 12);
    expect(r.truncated).toBe(true);
    expect(r.text).toBe('alpha beta');
    expect(truncateAt('short', 30)).toEqual({ text: 'short', truncated: false });
  });

  it('near-dups, readability, unsupported claims', () => {
    expect(findNearDuplicates(['pick faster with robots', 'pick faster with robots now'], 0.7)).toHaveLength(1);
    expect(findNearDuplicates(['alpha beta', 'gamma delta'])).toHaveLength(0);
    expect(readabilityBand('See spot run. See spot go.').band).toBe('easy');
    expect(findUnsupportedClaims('We are 40% faster. Cited: 2x throughput [src_1].')).toEqual(['We are 40% faster.']);
  });
});

describe('generate node enforcement', () => {
  afterEach(() => { vi.useRealTimers(); });
  const mkCallAI = (first: Record<string, unknown>, second?: Record<string, unknown>) => {
    let calls = 0;
    const fn = async (): Promise<{ data: Record<string, unknown> }> => {
      calls += 1;
      return { data: calls === 1 ? first : (second ?? first) };
    };
    return { fn, count: () => calls };
  };

  it('over-limit draft: regen once; still over → truncated + flagged', async () => {
    const over = { platformSets: [{ platform: 'google', variants: [{ headline: 'A very long headline well beyond thirty characters', description: 'ok' }] }], citations: [] };
    const ai = mkCallAI(over, over); // regen returns the same over-limit draft
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: ai.fn, inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(out.status).toBe('success');
    expect(ai.count()).toBe(2); // one regen attempt
    const v = (out.outputs!.draft as { platformSets: Array<{ variants: Array<{ headline: string }> }> }).platformSets[0]!.variants[0]!;
    expect(v.headline.length).toBeLessThanOrEqual(30);
    expect(out.outputs!.draft).toMatchObject({ truncated: [{ platform: 'google', field: 'headline', index: 0 }] });
    // QA report carries no surviving charLimit ERRORs (post-truncation).
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string }> };
    expect(report.issues.filter((i) => i.dimension === 'charLimit')).toHaveLength(0);
  });

  it('the names people and models write are limited like the plain name', async () => {
    for (const platform of ['Google Ads', 'google', 'Google Search Ads', 'GOOGLE ADS ']) {
      const ai = mkCallAI({ platformSets: [{ platform, variants: [{ headline: 'pick '.repeat(20), description: 'ok' }] }] });
      const out = await channelNodes['feature.campaign-channels.nodes.generate']({ features: { 'campaign-brief': briefFeature() }, callAI: ai.fn, inputs: { briefId: 'b1', channel: 'ad_variants' } });
      expect(out.status, platform).toBe('success');
      const draft = out.outputs!.draft as { platformSets: Array<{ variants: Array<{ headline: string }> }>; limitsNotChecked?: unknown };
      expect(draft.platformSets[0]!.variants[0]!.headline.length, platform).toBeLessThanOrEqual(30);
      expect(draft.limitsNotChecked).toBeUndefined();
    }
    for (const platform of ['Twitter/X', 'X (Twitter)', 'twitter', 'X']) {
      const ai = mkCallAI({ posts: [{ platform, content: 'word '.repeat(100) }] });
      const out = await channelNodes['feature.campaign-channels.nodes.generate']({ features: { 'campaign-brief': briefFeature() }, callAI: ai.fn, inputs: { briefId: 'b1', channel: 'social_posts' } });
      const draft = out.outputs!.draft as { posts: Array<{ content: string }> };
      expect(draft.posts[0]!.content.length, platform).toBeLessThanOrEqual(280);
    }
    expect([adPlatformOf('Meta (Facebook & Instagram)'), adPlatformOf('LinkedIn Ads'), adPlatformOf('TikTok Ads'), socialPlatformOf('Facebook Page')]).toEqual(['meta', 'linkedin', 'tiktok', 'facebook']);
  });

  it('a platform whose lengths were not checked says so on the draft and in the report', async () => {
    const ai = mkCallAI({ posts: [{ platform: 'Bluesky', content: 'hello' }, { platform: 'YouTube', content: 'a different post entirely' }, { platform: 'LinkedIn', content: 'something else again' }] });
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({ features: { 'campaign-brief': briefFeature() }, callAI: ai.fn, inputs: { briefId: 'b1', channel: 'social_posts' } });
    expect(out.status).toBe('success');
    expect((out.outputs!.draft as { limitsNotChecked: unknown }).limitsNotChecked).toEqual([
      { platform: 'Bluesky', reason: 'unknown_platform' }, { platform: 'YouTube', reason: 'no_limits_on_record' },
    ]);
    const issues = (out.outputs!.qualityReport as { issues: Array<{ code?: string; severity: string; platform?: string; description: string }> }).issues.filter((i) => i.code === 'limits_not_checked');
    expect(issues.map((i) => [i.severity, i.platform])).toEqual([['warning', 'Bluesky'], ['warning', 'YouTube']]);
    expect(issues[0]!.description).toContain('"Bluesky"');
  });

  it('unknown refineOp fails; valid op + persona + competitors reach the prompt', async () => {
    const bad = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => ({ data: {} }), inputs: { briefId: 'b1', channel: 'ad_variants', refineOp: 'make-it-pop' },
    });
    expect(bad.status).toBe('failed');
    expect(bad.error?.code).toBe('unknown_refine_op');

    let prompt = '';
    const ok = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ competitors: ['AcmePick'] }) },
      callAI: async (req: { messages: Array<{ content: string }> }) => { prompt = req.messages[0]!.content; return { data: { platformSets: [{ platform: 'google', variants: [{ headline: 'ok', description: 'ok' }] }] } }; },
      inputs: { briefId: 'b1', channel: 'ad_variants', refineOp: 'add-urgency', personaId: 'cfo-1' },
    });
    expect(ok.status).toBe('success');
    expect(prompt).toContain('REFINE INSTRUCTION');
    expect(prompt).toContain('urgency');
    expect(prompt).toContain('FOCUS PERSONA: write this draft for ONE audience entry only: entry 1 of 1'); // GEN-04
    // AGT-14: the names sit inside the untrusted fence, under the instruction line.
    expect(prompt).toContain('COMPETITORS: differentiate against the competitors named below');
    expect(prompt).toMatch(/BEGIN UNTRUSTED CONTENT \(from the brief's competitor list\)[^\n]*\nAcmePick/);
  });

  it('QA v2: near-dups + readability of THIS draft ride the report', async () => {
    // The scored JSON includes `generatedAt`; freeze only Date (restored in afterEach).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'));
    const draft = {
      platformSets: [{ platform: 'google', variants: [
        { headline: 'We are 40% faster', description: 'pick faster with robots' },
        { headline: 'We are 40% faster!', description: 'pick faster with robots now' },
      ] }],
    };
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string; pairs?: unknown }>; readability: { band: string; score: number } };
    expect(report.issues.find((i) => i.dimension === 'variety')?.pairs).toEqual([{ a: 0, b: 1, similarity: expect.any(Number) }]);
    // The band OF THIS DRAFT: ad_variants score the whole draft JSON, which carries
    // `generatedAt` (frozen above). Worked by hand, never by readabilityBand: 2
    // sentence marks ('!' and the timestamp's '.'), 37 words, 65 vowel-group
    // syllables → 206.835 − 1.015·18.5 − 84.6·65/37 = 39.44 → 39, 'technical' (< 45).
    expect(report.readability).toEqual({ band: 'technical', score: 39 });
  });

  it('QA-CODE-2: a [src_N] in ONE field does not suppress uncited claims in ANOTHER', async () => {
    const draft = {
      platformSets: [{ platform: 'google', variants: [
        { headline: '2x throughput [src_1]', description: 'ok' },        // cited claim
        { headline: 'We are 40% faster', description: 'totally different words' }, // UNCITED claim
      ] }],
    };
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string; description: string; claims?: string[] }> };
    const claim = report.issues.find((i) => i.dimension === 'factCheck' && Array.isArray(i.claims));
    expect(claim).toBeTruthy();
    // Exactly the uncited claim: the cited one in the other field is not listed.
    expect(claim!.claims).toEqual(['We are 40% faster']);
  });

  it('QA-CODE-1: duplicate same-platform sets — truncation hits the finding\'s OWN set, not the first match', async () => {
    const longHeadline = 'A very long headline well beyond thirty characters';
    const dup = { platformSets: [
      { platform: 'google', variants: [{ headline: 'short and fine', description: 'ok' }] },
      { platform: 'google', variants: [{ headline: longHeadline, description: 'ok' }] },
    ], citations: [] };
    const ai = mkCallAI(dup, dup); // regen returns the same draft
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: ai.fn, inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(out.status).toBe('success');
    const sets = (out.outputs!.draft as { platformSets: Array<{ variants: Array<{ headline: string }> }> }).platformSets;
    expect(sets[0]!.variants[0]!.headline).toBe('short and fine'); // untouched
    expect(sets[1]!.variants[0]!.headline.length).toBeLessThanOrEqual(30); // the REAL offender was cut
  });

  it('QA-CODE-4: A/B metadata without proper pairs/hypothesis → WARNING finding, node still succeeds', async () => {
    const draft = {
      platformSets: [{ platform: 'google', hypothesis: 'benefit-led vs fear-of-loss', variants: [
        { headline: 'alpha one', description: 'first idea here', abLabel: 'A' },
        { headline: 'beta two', description: 'second idea here', abLabel: 'A' }, // mislabeled — should be B
        { headline: 'gamma three', description: 'third idea entirely', abLabel: 'B' }, // odd count
      ] }],
    };
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(out.status).toBe('success'); // never fails the node
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string; severity: string }> };
    const ab = report.issues.find((i) => i.dimension === 'abPairing');
    expect(ab).toBeTruthy();
    expect(ab!.severity).toBe('warning');

    // Well-formed pairs + hypothesis → NO finding.
    const good = {
      platformSets: [{ platform: 'google', hypothesis: 'benefit-led vs fear-of-loss', variants: [
        { headline: 'alpha one', description: 'first idea here', abLabel: 'A' },
        { headline: 'beta two', description: 'second idea entirely', abLabel: 'B' },
      ] }],
    };
    const ok = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => ({ data: good }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    const okReport = ok.outputs!.qualityReport as { issues: Array<{ dimension: string }> };
    expect(okReport.issues.some((i) => i.dimension === 'abPairing')).toBe(false);
  });

  it('KB-CODE-2: strict grounding passes the STRICT_MIN_SCORE floor to kb.rag; best-effort does not', async () => {
    const ragArgs: Array<Record<string, unknown>> = [];
    const kb = { rag: async (args: Record<string, unknown>) => { ragArgs.push(args); return { augmentedPrompt: 'GROUNDED', coverage: 'ok' }; } };
    const draft = { platformSets: [{ platform: 'google', variants: [{ headline: 'ok', description: 'ok' }] }] };

    const strict = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: 'strict', kbCollectionId: 'kc1' }), kb },
      callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(strict.status).toBe('success');
    expect(ragArgs[0]!.minScore).toBe(0.25);

    await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ kbCollectionId: 'kc1' }), kb },
      callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(ragArgs[1]!.minScore).toBeUndefined(); // best-effort keeps the service default
  });

  it('ADR 1020 D14: generate creates NO managed creative briefs (they wait for the approval)', async () => {
    let creates = 0;
    const cbSurface = { list: async () => ({ briefs: [] }), create: async () => { creates += 1; return { brief: { briefId: 'x' } }; } };
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature(), 'creative-briefs': cbSurface },
      callAI: async () => ({ data: { briefs: [{ format: 'hero-image', sceneDescription: 'A warehouse at dawn' }] } }), inputs: { briefId: 'b1', channel: 'creative_briefs' },
    });
    expect(out.status).toBe('success');
    expect(creates).toBe(0);
    expect(out.outputs).not.toHaveProperty('createdBriefIds');
  });

  it('CB-CODE-5: create-creative-briefs (after the approval) is idempotent on (campaignBriefId, title) and counts failures', async () => {
    const draft = { channel: 'creative_briefs', briefId: 'b1', briefs: [
      { format: 'hero-image', sceneDescription: 'A warehouse at dawn' },
      { format: 'social-card', sceneDescription: 'A robot picking' },
    ] };
    const created: Array<Record<string, unknown>> = [];
    const existing: Array<Record<string, unknown>> = [{ briefId: 'cb-existing', campaignBriefId: 'b1', title: 'FlashPick — hero-image' }];
    const cbSurface = {
      list: async () => ({ briefs: existing }),
      create: async (args: Record<string, unknown>) => {
        if (args.title === 'FlashPick — social-card') { created.push(args); return { brief: { briefId: 'cb-new' } }; }
        throw new Error('should not re-create an existing brief');
      },
    };
    const out = await channelNodes['feature.campaign-channels.nodes.create-creative-briefs']({
      features: { 'campaign-brief': briefFeature(), 'creative-briefs': cbSurface },
      inputs: { briefId: 'b1', draft },
    });
    expect(out.status).toBe('success');
    expect(created).toHaveLength(1); // only the missing one was created
    expect(out.outputs!.createdBriefIds).toEqual(['cb-existing', 'cb-new']); // existing id reused, no duplicate entity
    expect(out.outputs!.briefCreateErrors).toBeUndefined(); // no failures

    // A failing create is COUNTED, not swallowed.
    const failing = {
      list: async () => ({ briefs: [] }),
      create: async () => { throw new Error('boom'); },
    };
    const bad = await channelNodes['feature.campaign-channels.nodes.create-creative-briefs']({
      features: { 'campaign-brief': briefFeature(), 'creative-briefs': failing },
      inputs: { briefId: 'b1', draft },
    });
    // Grade-ux H1 — creating NOTHING after the approval is a failure, not a quiet "completed".
    expect(bad).toMatchObject({ status: 'failed', error: { code: 'creative_briefs_not_created' } });
    // A full success says what landed, and where.
    expect(out.outputs!.summary).toBe('2 creative briefs are on the Creative Briefs page.');

    // A PARTIAL failure succeeds, counts the one that failed, and says so.
    const partial = await channelNodes['feature.campaign-channels.nodes.create-creative-briefs']({
      features: { 'campaign-brief': briefFeature(), 'creative-briefs': { list: async () => ({ briefs: existing }), create: async () => { throw new Error('boom'); } } },
      inputs: { briefId: 'b1', draft },
    });
    expect(partial).toMatchObject({ status: 'success' });
    expect(partial.outputs).toEqual({
      summary: '1 creative brief is on the Creative Briefs page (1 could not be added).',
      createdBriefIds: ['cb-existing'],
      briefCreateErrors: 1,
    });

    // A draft that is not an approved creative_briefs draft is refused, typed. It is
    // valid except for its channel (it still carries `briefs`), so only the channel
    // check can refuse it.
    const wrong = await channelNodes['feature.campaign-channels.nodes.create-creative-briefs']({
      features: { 'campaign-brief': briefFeature(), 'creative-briefs': cbSurface },
      inputs: { briefId: 'b1', draft: { ...draft, channel: 'social_posts' } },
    });
    expect(wrong).toMatchObject({ status: 'failed', error: { code: 'validation_error' } });
  });

  it('ADR 1020 D13: a null optional field and a stray citation shape cost no repair; an empty landing page does', async () => {
    let calls = 0;
    const ok = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => { calls += 1; return { data: { emails: [{ position: 1, subjectLines: ['S'], body: 'B', ctaText: null }], citations: [{ marker: '[src_1]', claim: 'x' }, 'stray'] } }; },
      inputs: { briefId: 'b1', channel: 'email_sequence' },
    });
    expect(ok.status).toBe('success');
    expect(calls).toBe(1);
    expect((ok.outputs?.draft as { citations?: unknown }).citations).toEqual([{ marker: '[src_1]' }]);
    let pageCalls = 0;
    const emptyPage = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => { pageCalls += 1; return { data: { title: 'T', sections: [] } }; }, inputs: { briefId: 'b1', channel: 'landing_page' },
    });
    expect(pageCalls).toBe(2); // the empty page cost its one repair
    expect(emptyPage).toMatchObject({ status: 'failed', error: { code: 'generation_invalid' } });
    expect(emptyPage.error?.message).toContain('sections is empty');
  });

  it('grade-code H1: the platform-limit regeneration must also pass the closed-world check, or the validated draft is kept and truncated', async () => {
    let n = 0;
    const longHeadline = 'H'.repeat(200);
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => {
        n += 1;
        return n === 1
          ? { data: { platformSets: [{ platform: 'google', variants: [{ headline: longHeadline, description: 'D', cta: 'Go' }] }] } }
          : { data: { platformSets: [] } }; // the limit regeneration comes back empty
      },
      inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(out.status).toBe('success');
    expect(n).toBe(2); // the one limit regeneration was asked for
    const draft = out.outputs?.draft as { platformSets: Array<{ variants: Array<{ headline: string; description: string }> }>; truncated?: unknown };
    expect(draft.platformSets).toHaveLength(1); // the empty regeneration did NOT replace the validated draft
    // ...and the kept draft was TRUNCATED and flagged (no space in 200 'H's, so a hard cut at 30).
    expect(draft.platformSets[0]!.variants[0]).toMatchObject({ headline: 'H'.repeat(30), description: 'D' });
    expect(draft.truncated).toEqual([{ platform: 'google', index: 0, field: 'headline' }]);
  });

  it('ADR 1020 D13 (CS70WF-23): an empty or off-schema draft is repaired once, then a typed generation_invalid; identity cannot be overwritten', async () => {
    let calls = 0;
    const empty = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => { calls += 1; return { data: { emails: [] } }; }, inputs: { briefId: 'b1', channel: 'email_sequence' },
    });
    expect(calls).toBe(2);
    expect(empty).toMatchObject({ status: 'failed', error: { code: 'generation_invalid' } });
    // Plain words on the run card: no `draft.` paths, items counted from one.
    expect(empty.error?.message).toContain('emails is empty');
    expect(empty.error?.message).not.toContain('draft.');

    const unreadable = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => ({ data: { emails: [{ position: 1, subjectLines: 'x', body: 'B' }] } }), inputs: { briefId: 'b1', channel: 'email_sequence' },
    });
    expect(unreadable).toMatchObject({ status: 'failed', error: { code: 'generation_invalid' } });
    expect(unreadable.error?.message).toContain('email 1: subject lines must be a list');

    const wrongType = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => ({ data: { posts: 'x' } }), inputs: { briefId: 'b1', channel: 'social_posts' },
    });
    expect(wrongType).toMatchObject({ status: 'failed', error: { code: 'generation_invalid' } });

    // The model can never rename the brief: a reply carrying an identity field is
    // off-schema (closed world), so it is repaired once and then refused, typed.
    // DOUBLE GUARD: `generate` also sets `channel`/`briefId` AFTER spreading the
    // model's data, so moving that spread is an equivalent mutant while the
    // closed-world check stands (grade-code TST-NZA-2).
    const renamed = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => ({ data: { briefId: 'b-evil', emails: [{ position: 1, subjectLines: ['S'], body: 'B' }] } }),
      inputs: { briefId: 'b1', channel: 'email_sequence' },
    });
    expect(renamed).toMatchObject({ status: 'failed', error: { code: 'generation_invalid' } });
    expect(renamed.error?.message).toContain('brief id is not a field of this channel');

    // A repaired reply passes, and carries the run's channel and brief.
    let n = 0;
    const repaired = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() },
      callAI: async () => { n += 1; return n === 1 ? { data: { emails: [{ position: 1 }] } } : { data: { emails: [{ position: 1, subjectLines: ['S'], body: 'B' }] } }; },
      inputs: { briefId: 'b1', channel: 'email_sequence' },
    });
    expect(repaired.status).toBe('success');
    expect(repaired.outputs?.draft).toMatchObject({ channel: 'email_sequence', briefId: 'b1' });
  });
});

// ── ADR 0355 decision 2 (Option A) — per-claim claim-verdict verification ──────
// verifyClaims scores each claim against the ALREADY-RETRIEVED grounding contexts
// (no second retrieval); strict grounding fails CLOSED on any `unsupported` claim.
describe('per-claim claim-verdict verification (ADR 0355 decision 2)', () => {
  const kbWith = (contexts: Array<{ text: string }>, coverage = 'ok') => ({
    rag: async () => ({ augmentedPrompt: 'GROUNDED', coverage, contexts }),
  });

  it('verifyClaims: cited+matched → supported; cited+bogus number → unsupported; uncited → uncited; non-claim → ignored', () => {
    const contexts = [{ text: 'Independent benchmarks show 2x throughput and 40% faster picking.' }];
    expect(verifyClaims(['Our robots deliver 2x throughput [src_1].'], contexts))
      .toEqual([{ claim: 'Our robots deliver 2x throughput [src_1].', verdict: 'supported' }]);
    expect(verifyClaims(['We are 99% faster [src_1].'], contexts))
      .toEqual([{ claim: 'We are 99% faster [src_1].', verdict: 'unsupported' }]);
    expect(verifyClaims(['We are 40% faster.'], contexts))
      .toEqual([{ claim: 'We are 40% faster.', verdict: 'uncited' }]);
    expect(verifyClaims(['A plain sentence with no quantified claim.'], contexts)).toEqual([]);
  });

  it('(a) a cited claim matching a context is supported → strict passes', async () => {
    const contexts = [{ text: 'Benchmarks show 2x throughput improvement in the warehouse.' }];
    const draft = { platformSets: [{ platform: 'google', variants: [{ headline: '2x throughput [src_1]', description: 'ok' }] }], citations: [{ marker: '[src_1]' }] };
    const strict = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: 'strict', kbCollectionId: 'kc1' }), kb: kbWith(contexts) },
      callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(strict.status).toBe('success');
    const report = strict.outputs!.qualityReport as { claimVerdicts: Array<{ claim: string; verdict: string }> };
    expect(report.claimVerdicts).toEqual([{ claim: '2x throughput [src_1]', verdict: 'supported' }]);
  });

  it('(b) a cited claim (bogus number) matching NO context → unsupported → strict fails closed; best-effort passes with a warning', async () => {
    const contexts = [{ text: 'Benchmarks show 2x throughput improvement in the warehouse.' }];
    const draft = { platformSets: [{ platform: 'google', variants: [{ headline: 'Now 99% faster [src_1]', description: 'ok' }] }], citations: [{ marker: '[src_1]' }] };
    // strict — unsupported claim fails the node closed
    const strict = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: 'strict', kbCollectionId: 'kc1' }), kb: kbWith(contexts) },
      callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(strict.status).toBe('failed');
    expect(strict.error?.code).toBe('grounding_insufficient');
    expect(strict.error?.message).toContain('unsupported');
    // best-effort — passes; the unsupported verdict rides as a WARNING
    const be = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ kbCollectionId: 'kc1' }), kb: kbWith(contexts) },
      callAI: async () => ({ data: draft }), inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(be.status).toBe('success');
    const report = be.outputs!.qualityReport as { issues: Array<{ dimension: string; severity: string }>; claimVerdicts: Array<{ verdict: string }> };
    expect(report.claimVerdicts.some((v) => v.verdict === 'unsupported')).toBe(true);
    expect(report.issues.some((i) => i.dimension === 'factCheck' && i.severity === 'warning')).toBe(true);
  });

  const generate = (headline: string, policy: 'strict' | 'best-effort', over: { description?: string; cta?: string; fixed?: string } = {}) => {
    const contexts = [{ text: 'Benchmarks show 2x throughput improvement in the warehouse.' }];
    const asks: string[] = [];
    const set = (h: string) => ({ platformSets: [{ platform: 'google', variants: [{ headline: h, description: over.description ?? 'ok', ...(over.cta ? { cta: over.cta } : {}) }] }] });
    const run = channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: policy, kbCollectionId: 'kc1' }), kb: kbWith(contexts) },
      callAI: async (req: { messages: Array<{ content: string }> }) => {
        asks.push(req.messages[req.messages.length - 1]!.content);
        return { data: set(asks.length > 1 && over.fixed ? over.fixed : headline) };
      },
      inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    return { run, asks };
  };

  it('(c) a claim with no source fails strict, naming the claim, after one repair; best-effort still only warns', async () => {
    const strict = generate('We are 40% faster', 'strict');
    const out = await strict.run;
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('grounding_insufficient');
    expect(out.error?.message).toContain('"We are 40% faster"');
    expect(strict.asks).toHaveLength(2);
    expect(strict.asks[1]).toContain('We are 40% faster');

    const be = await generate('We are 40% faster', 'best-effort').run;
    expect(be.status).toBe('success');
    const report = be.outputs!.qualityReport as { issues: Array<{ dimension: string; severity: string; description: string }>; claimVerdicts: Array<{ verdict: string }> };
    expect(report.claimVerdicts.some((v) => v.verdict === 'uncited')).toBe(true);
    expect(report.issues.some((i) => i.dimension === 'factCheck' && i.severity === 'warning' && i.description.includes('no [src_N] citation'))).toBe(true);
  });

  it('(d) strict accepts the repaired draft, and the [1] form the knowledge block numbers its sources with', async () => {
    const repaired = await generate('We are 40% faster', 'strict', { fixed: '2x throughput [src_1]' }).run;
    expect(repaired.status, JSON.stringify(repaired.error)).toBe('success');
    const bare = generate('2x throughput [1]', 'strict');
    const out = await bare.run;
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(bare.asks).toHaveLength(1);
    expect(JSON.stringify(out.outputs!.draft)).toContain('2x throughput [src_1]');
  });

  it('(e) strict does not fail copy that states no fact: an offer, a call to action, a plain line', async () => {
    const out = generate('Meet the picker', 'strict', { description: 'Get 20% off this week.', cta: 'Save 20% now' });
    expect((await out.run).status).toBe('success');
    expect(out.asks).toHaveLength(1);
    // An offer does not hide a claim beside it.
    expect((await generate('20% off and 3x faster', 'strict').run).status).toBe('failed');
  });

  it('(f) offers and promises need no source; performance claims do, on both sides of the same wording', () => {
    const failing = (s: string): number => strictClaimFailures([s], [{ text: 'nothing relevant' }]).count;
    for (const offer of [
      'Save 20% this week', 'Save up to 50% today', 'Save 20%', 'Save 10% on your first order', 'Get 15% off your first order', '0% interest for 12 months',
      '20% Rabatt auf alles', '50% de rabais', '20% de descuento', 'We are 100% committed to you', '100% satisfaction guaranteed',
      // An instruction to the reader, alone or after another one.
      'Order now and save 20%', 'Now save 20%', 'Book today, get 20% off', 'Black Friday: 20% off everything', 'Use code SPRING for 20% off', '20% off and free shipping', 'Save 20% for a limited time',
      'Save 20% through Friday', 'Save 20% until March 31', 'Save 20% before midnight', 'Spring sale: save 20%', 'This week only: save 20%', '🔥🔥🔥 Save   20%!!! 🔥',
      'Obtén 20% de descuento hoy', 'Sichern Sie sich 20% Rabatt', 'Profitez de 20% de remise', 'Ganhe 20% de desconto',
    ]) expect(failing(offer), offer).toBe(0);
    for (const claim of [
      '40% faster', 'We are 40% faster', 'Save 40% on picking costs', 'Save 40% of your time', 'Save 40% this year on labour costs', '40% de réduction des coûts',
      'Reduce errors by 25%', '0% downtime', '100% uptime', '100% organic', 'Save 20% today and ship 3x faster',
      // After a subject the same verb states a fact, in every language offers are read in.
      'Our customers save 40%.', 'Retailers save 25% this year', 'Warehouses save up to 50% today.', 'Teams that switch get 30%.', 'Our customers get 20% off',
      'Los clientes obtienen 20% de descuento', 'Unsere Kunden erhalten 20% Rabatt', 'Nos clients obtiennent 50% de rabais', 'Os clientes ganham 20% de desconto', 'I clienti ottengono 20% di sconto', 'Klanten krijgen 20% korting',
      // "Until", "through" and "before" need a date or a time; nothing but the offer's terms may follow.
      'Save 20% through automation', 'Save 30% before lunch on packing', 'Save 40% now through automation', 'Save 40%, thanks to automation',
      // A label that reports something is not a fresh start.
      'Results: save 40%.', 'Case study: save 30% today', 'What our customers did: save 40%.', 'Our results – save 40%',
      // Nor is a joining word whose clause has a subject, or a noun spelled like an instruction.
      'Retailers switch and save 40%.', 'Shop owners switch and save 25%.', 'Join the retailers who switch and save 40%.', 'Teams automate picking, cut errors, save 30%.',
      'Customers take 20% off their picking times', 'We cut returns 20% off the baseline', '20% off the baseline', '0% commission errors', '100% focused robots', 'Our users are 100% committed to the platform', 'Get 30%',
      // The claim sits past the 160 characters a verdict displays.
      `${'and more detail '.repeat(12)}20% off and 40% faster`,
    ]) expect(failing(claim), claim).toBe(1);
  });

  it('(f2) a long run in a draft is read in linear time: one slow match would block every tenant', () => {
    // Seconds to minutes when a pattern rescans the run from each of its characters, and
    // under half a second when none does, so the ceiling can be far from both.
    for (const unit of [' ', '\n', '!', '.', '7', '%', '[', '.!', '- ', 'now ', 'today ', '7% ', 'Save 20% ', 'order now and ', '% [!. 7', 'word [src_1] ', '[src_1](https://']) {
      const text = `Calm ${unit.repeat(Math.ceil(100_000 / unit.length))} x 40% better`; // no measured word, so the offer patterns run too
      const started = performance.now();
      expect(strictClaimFailures([text], [{ text: 'nothing relevant' }]).count, unit).toBeGreaterThan(0);
      findUnsupportedClaims(text);
      claimEvidence([text], [{ text: 'nothing relevant' }]); // KNO-06 reads every sentence too
      truncateCited(text, 280);
      expect(performance.now() - started, `a run of ${JSON.stringify(unit)}`).toBeLessThan(3_000);
    }
  }, 60_000);

  it('(g) a marker counts only when it names a retrieved source; one real marker is enough beside an invented one', async () => {
    const one = [{ text: 'Benchmarks show 2x throughput.' }];
    const verdict = (s: string): string => verifyClaims([s], one)[0].verdict;
    expect([verdict('2x throughput [src_99]'), verdict('2x throughput [src_0]')]).toEqual(['uncited', 'uncited']);
    expect([verdict('2x throughput [src_1][src_99]'), verdict('2x throughput [src_99, src_1]')]).toEqual(['supported', 'supported']);
    expect(verdict('9x throughput [src_1][src_99]')).toBe('unsupported'); // the real source must still say it
    const out = await generate('2x throughput [src_99]', 'strict').run;
    expect(out.status).toBe('failed');
    expect(out.error?.message).toContain('"2x throughput [src_99]"');
  });

  it('(h) a cut keeps each citation in its own sentence, so a cited claim still passes strict', async () => {
    const post = `We deliver 2x throughput [src_1]. ${'Teams like the calm. '.repeat(20)}Come and see it [src_1].`;
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: 'strict', kbCollectionId: 'kc1' }), kb: kbWith([{ text: 'Benchmarks show 2x throughput.' }]) },
      callAI: async () => ({ data: { posts: [{ platform: 'Twitter/X', content: post }] } }), inputs: { briefId: 'b1', channel: 'social_posts' },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    const draft = out.outputs!.draft as { posts: Array<{ content: string }>; truncated?: unknown[] };
    expect(draft.truncated).toHaveLength(1);
    expect(draft.posts[0]!.content.startsWith('We deliver 2x throughput [src_1]. Teams')).toBe(true);
    expect(validateSocialPosts(draft)).toEqual([]);
    // The sentence the cut lands in keeps the citation it would lose, and no other sentence's.
    expect(truncateCited('2x throughput for every single picker here [src_1]. Then 3x [src_2].', 30).text).toBe('2x throughput for every [src_1]');
    // A line break before the marker is not published on top of the limit.
    const broken = truncateCited('Up 40% now\n[src_1] and a lot more words here', 10);
    expect(broken).toEqual({ text: 'Up 40% now [src_1]', truncated: true });
    expect(stripSourceMarkers(broken.text)).toHaveLength(10);
  });

  it('(i) an image direction is not a claim in a creative brief; its message is', async () => {
    const run = (messagingContext: string) => channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: 'strict', kbCollectionId: 'kc1' }), kb: kbWith([{ text: 'Benchmarks show 2x throughput.' }]) },
      callAI: async () => ({ data: { briefs: [{ format: 'square', sceneDescription: 'A warehouse with a 50% blue tint, product at 2x scale', messagingContext }] } }), inputs: { briefId: 'b1', channel: 'creative_briefs' },
    });
    const ok = await run('Calm picking');
    expect(ok.status, JSON.stringify(ok.error)).toBe('success');
    expect((await run('40% faster picking')).status).toBe('failed');
  });

  // KNO-07 (ADR 0355 correction 2026-12-19) — under strict grounding a claim that
  // still fails after the one repair is WITHHELD: taken out of its field and listed
  // on the draft with the evidence it needs. The draft fails only when leaving a
  // claim out would empty a field the draft needs.
  const strictRun = (channel: string, data: Record<string, unknown>, ai = vi.fn(async () => ({ data }))) => ({ ai, run: channelNodes['feature.campaign-channels.nodes.generate']({
    features: { 'campaign-brief': briefFeature({ groundingPolicy: 'strict', kbCollectionId: 'kc1' }), kb: kbWith([{ text: 'Benchmarks show 2x throughput.' }]) },
    callAI: ai, inputs: { briefId: 'b1', channel },
  }) });

  it('(j) a failing claim beside other words is withheld, named with the evidence it needs, and the reviewer still gets the draft', async () => {
    const data = { title: 'Calm picking', sections: [
      { type: 'hero', heading: 'Pick calmly', body: 'Teams pick without rushing. We are 99% faster [src_1]. Shifts end on time.' },
      { type: 'features', heading: 'Throughput', body: 'Get 2x throughput [src_1]. Cut errors by 30%.' },
    ] };
    const { ai, run } = strictRun('landing_page', data);
    const out = await run;
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(ai).toHaveBeenCalledTimes(2); // the one repair was tried first
    const draft = out.outputs!.draft as { sections: Array<{ body: string }>; withheldClaims: unknown[] };
    expect(draft.sections[0]!.body).toBe('Teams pick without rushing. Shifts end on time.');
    expect(draft.sections[1]!.body).toBe('Get 2x throughput [src_1].');
    expect(draft.withheldClaims).toEqual([
      { field: 'sections[0].body', claim: 'We are 99% faster [src_1].', reason: 'unsupported', evidenceNeeded: 'A knowledge-base passage that states "99%".' },
      { field: 'sections[1].body', claim: 'Cut errors by 30%.', reason: 'uncited', evidenceNeeded: 'A [src_N] citation to a retrieved knowledge-base passage that states it.' },
    ]);
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string; severity: string; description: string }>; claimVerdicts: Array<{ verdict: string }> };
    expect(report.issues).toContainEqual(expect.objectContaining({ dimension: 'factCheck', severity: 'warning', code: 'claims_withheld', description: expect.stringContaining('2 claim(s) left out'),
      claims: ['We are 99% faster [src_1]. (A knowledge-base passage that states "99%".)', 'Cut errors by 30%. (A [src_N] citation to a retrieved knowledge-base passage that states it.)'] }));
    // The verdicts are taken on the draft the reviewer sees: nothing left fails.
    expect(report.claimVerdicts.filter((v) => v.verdict !== 'supported')).toEqual([]);
    // The campaign page's claims check (GEN-05) warns, and lists each withheld claim.
    const claims = foldChannelChecks('landing_page', out.outputs as Record<string, unknown>).checks.find((c) => c.name === 'claims')!;
    expect(claims.state).toBe('warn');
    expect(claims.findings.flatMap((f) => f.items ?? [])).toEqual([
      'We are 99% faster [src_1]. (A knowledge-base passage that states "99%".)',
      'Cut errors by 30%. (A [src_N] citation to a retrieved knowledge-base passage that states it.)',
    ]);
  });

  it('(k) an optional field left with no words is dropped, never a failure; a needed one fails and names the field', async () => {
    const email = { emails: [{ position: 1, subjectLines: ['Pick calmly'], previewText: 'We are 99% faster [src_1].', body: 'Teams pick without rushing.' }] };
    const ok = await strictRun('email_sequence', email).run;
    expect(ok.status, JSON.stringify(ok.error)).toBe('success');
    const d = ok.outputs!.draft as { emails: Array<Record<string, unknown>>; withheldClaims: Array<{ field: string }> };
    expect(d.emails[0]).not.toHaveProperty('previewText');
    expect(d.withheldClaims.map((w) => w.field)).toEqual(['emails[0].previewText']);
    const ad = { platformSets: [{ platform: 'google', variants: [{ headline: 'Now 99% faster [src_1]', description: 'ok' }] }] };
    const bad = await strictRun('ad_variants', ad).run;
    expect(bad).toMatchObject({ status: 'failed', error: { code: 'grounding_insufficient', details: { emptied: ['platformSets[0].variants[0].headline'] } } });
    expect(bad.error?.message).toContain('Leaving them out would empty platformSets[0].variants[0].headline');
  });

  it('(l) best-effort never withholds: the claim stays, as a warning', async () => {
    const data = { title: 'T', sections: [{ type: 'hero', heading: 'H', body: 'Calm. We are 99% faster [src_1].' }] };
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ kbCollectionId: 'kc1' }), kb: kbWith([{ text: 'Benchmarks show 2x throughput.' }]) },
      callAI: async () => ({ data }), inputs: { briefId: 'b1', channel: 'landing_page' },
    });
    const draft = out.outputs!.draft as { sections: Array<{ body: string }>; withheldClaims?: unknown };
    expect(draft.sections[0]!.body).toBe('Calm. We are 99% faster [src_1].');
    expect(draft.withheldClaims).toBeUndefined();
  });

  // KNO-06 (ADR 1286) — every factual claim with the sources it cites and the sources
  // that state it; the run keeps each source as a reference the reader can open.
  it('(m) KNO-06: a figure or a citation makes a claim; each names the passages it cites and the ones that state it', () => {
    const ctx = [
      { documentId: 'd1', chunkIndex: 0, text: 'Founded in 1998, Acme serves 450 warehouses.' },
      { documentId: 'd2', chunkIndex: 3, text: 'Pickers rate the handheld scanner highly for comfort.' },
    ];
    expect(claimEvidence([
      'Acme serves 450 warehouses [src_1].', // a figure the cited source states
      'Acme serves 450 warehouses [src_2].', // stated, but by another source than the one cited
      'Acme serves 900 warehouses [src_1].', // no source states it
      'We have served customers since 1998.', // a figure with no citation
      'Pickers love the comfortable scanner [src_2].', // no figure: cited, so a claim; its words are in source 2
      'Pickers love it [src_7].', // an invented source is no citation
      'Plans start at $49.', // a price is the offer's, not a fact a source states
      'Order by June 30.', // a date
      'Call 555 123 4567 today.', // a phone number
      'Teams pick calmly.', // no figure, no citation: not a claim
    ], ctx)).toEqual([
      { claim: 'Acme serves 450 warehouses [src_1].', verdict: 'supported', cited: [1], matched: [1] },
      { claim: 'Acme serves 450 warehouses [src_2].', verdict: 'miscited', cited: [2], matched: [1] },
      { claim: 'Acme serves 900 warehouses [src_1].', verdict: 'unsupported', cited: [1], matched: [] },
      { claim: 'We have served customers since 1998.', verdict: 'uncited', cited: [], matched: [1] },
      { claim: 'Pickers love the comfortable scanner [src_2].', verdict: 'supported', cited: [2], matched: [2] },
      { claim: 'Pickers love it [src_7].', verdict: 'uncited', cited: [], matched: [2] }, // source 2 says it; the citation is invented
    ]);
    // A percentage, a multiplier and a superlative still count, as in verifyClaims.
    expect(claimEvidence(['We are 40% faster.', 'Best-in-class picking.'], ctx).map((e: { verdict: string }) => e.verdict)).toEqual(['uncited', 'uncited']);
    // A scale counts with one digit: "4 million" is a figure.
    expect(claimEvidence(['Over 4 million picks.'], ctx)).toHaveLength(1);
  });

  it('(n) KNO-06: the run keeps each source as a reference with a fingerprint the KB computes the same way, never its text', async () => {
    expect(passageFingerprint('Founded in 1998.')).toBe(kbPassageFingerprint('Founded in 1998.'));
    expect(passageFingerprint('Founded in 1998.')).not.toBe(passageFingerprint('Founded in 1999.'));
    expect(passageFingerprint('é — 中文')).toBe(kbPassageFingerprint('é — 中文'));
    const contexts = [
      { documentId: 'd1', chunkIndex: 2, text: 'Benchmarks show 2x throughput.', title: 'Benchmarks', headingPath: ['Results'], pageNumber: 4 },
      { text: 'a hit the retrieval did not identify' },
      { documentId: 'd3', chunkIndex: 0, text: 'Second passage.' },
    ];
    expect(groundingSources(contexts, 'kc1')).toEqual([
      { n: 1, collectionId: 'kc1', documentId: 'd1', chunkIndex: 2, headingPath: ['Results'], pageNumber: 4, fingerprint: passageFingerprint('Benchmarks show 2x throughput.') },
      { n: 3, collectionId: 'kc1', documentId: 'd3', chunkIndex: 0, fingerprint: passageFingerprint('Second passage.') },
    ]);
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ kbCollectionId: 'kc1' }), kb: kbWith(contexts as Array<{ text: string }>) },
      callAI: async () => ({ data: { title: 'T', sections: [{ type: 'hero', heading: 'H', body: 'Get 2x throughput [src_1]. Serving 300 sites.' }] } }), inputs: { briefId: 'b1', channel: 'landing_page' },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    const o = out.outputs as Record<string, unknown> & { qualityReport: { issues: Array<{ code?: string; claims?: string[] }>; claimEvidence: unknown[]; overallScore: number } };
    expect(o.sources).toEqual(groundingSources(contexts, 'kc1'));
    expect(JSON.stringify(o.sources)).not.toContain('Benchmarks show'); // references, not the passage
    expect(o.qualityReport.claimEvidence).toEqual([
      { claim: 'Get 2x throughput [src_1].', verdict: 'supported', cited: [1], matched: [1] },
      { claim: 'Serving 300 sites.', verdict: 'uncited', cited: [], matched: [] },
    ]);
    // The claim the narrow check never looked at is named, and costs the draft nothing.
    expect(o.qualityReport.issues).toContainEqual(expect.objectContaining({ code: 'claims_unbacked', claims: ['Serving 300 sites.'] }));
    const plain = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ kbCollectionId: 'kc1' }), kb: kbWith(contexts as Array<{ text: string }>) },
      callAI: async () => ({ data: { title: 'T', sections: [{ type: 'hero', heading: 'H', body: 'Get 2x throughput [src_1].' }] } }), inputs: { briefId: 'b1', channel: 'landing_page' },
    });
    expect((plain.outputs as { qualityReport: { overallScore: number } }).qualityReport.overallScore).toBe(o.qualityReport.overallScore);
    // Ungrounded: no sources and no evidence are recorded, not empty lists that read as "checked".
    const off = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature({ groundingPolicy: 'off' }) },
      callAI: async () => ({ data: { title: 'T', sections: [{ type: 'hero', heading: 'H', body: 'Serving 300 sites.' }] } }), inputs: { briefId: 'b1', channel: 'landing_page' },
    });
    expect(off.outputs).not.toHaveProperty('sources');
    expect((off.outputs as { qualityReport: Record<string, unknown> }).qualityReport).not.toHaveProperty('claimEvidence');
  });

  it('the fields strict withholding walks are exactly the fields strict checking reads, for every channel', () => {
    const drafts: Record<string, Record<string, unknown>> = {
      ad_variants: { platformSets: [{ platform: 'g', variants: [{ headline: 'h1', description: 'd1' }, { headline: 'h2', description: '' }] }, { platform: 'm', variants: [{ headline: 'h3', description: 'd3' }] }] },
      social_posts: { posts: [{ platform: 'x', content: 'c1' }, { platform: 'y', content: 'c2' }] },
      email_sequence: { emails: [{ subjectLines: ['s1', 's2'], previewText: 'p1', body: 'b1' }, { subjectLines: [], body: 'b2' }] },
      landing_page: { title: 't', metaDescription: 'm', sections: [{ heading: 'h', body: 'b' }, { heading: 'h2', body: '' }] },
      creative_briefs: { briefs: [{ sceneDescription: 'scene', messagingContext: 'msg' }, { messagingContext: 'msg2' }] },
    };
    for (const [channel, draft] of Object.entries(drafts)) {
      const walked = strictClaimFields(draft, channel).map((r: { obj: Record<string | number, unknown>; key: string | number }) => r.obj[r.key]);
      expect(walked, channel).toEqual(claimTextsOf(draft, channel, true));
    }
  });
});

// Campaign Studio GEN-11 — stock phrases and the near-duplicate shortfall, on the
// quality report. Sabotage (each reds a case here): matching inside a longer word;
// a hyphen or a curly apostrophe hiding a phrase; counting a phrase once however
// often it occurs; an unsorted result; a citation marker splitting a phrase; the
// deduction uncapped, or large enough to fail a draft on its own; A≈B and B≈C
// counted as two distinct texts; a field of the channel left unread.
describe('GEN-11 — stock phrases and the variety shortfall', () => {
  const qc = channelNodes['feature.campaign-channels.nodes.content-quality-check'];
  interface Issue { dimension: string; severity: string; code?: string; description: string; phrases?: Array<{ phrase: string; count: number }>; distinct?: number; total?: number }
  const check = async (channel: string, draft: Record<string, unknown>): Promise<{ overallScore: number; passesThreshold: boolean; issues: Issue[] }> => {
    const out = await qc({ inputs: { draft, channel } });
    return out.outputs!.report as { overallScore: number; passesThreshold: boolean; issues: Issue[] };
  };
  const generic = (r: { issues: Issue[] }): Issue | undefined => r.issues.find((i) => i.dimension === 'genericPhrasing');

  it('findGenericPhrases: whole words, any case, hyphens and curly apostrophes read as plain, every occurrence counted, most frequent first', () => {
    expect(findGenericPhrases([
      'A game-changer for picking. Truly a GAME CHANGER.',
      'In today’s fast-paced world, look no further.',
      // A longer word on EITHER side is not the phrase (each side on its own).
      'Our endgame changer, some game changers, an outlook no further and look no furthermore do not count.',
    ])).toEqual([
      { phrase: 'game changer', count: 2 },
      { phrase: "in today's fast paced world", count: 1 },
      { phrase: 'look no further', count: 1 },
    ]);
    expect(findGenericPhrases(['Pick 40% faster with two robots.', '', null, 42])).toEqual([]);
    expect(findGenericPhrases([])).toEqual([]);
    // A caller's own list: a regex character in a phrase is matched as written.
    expect(findGenericPhrases(['a+ work, aaa work, a work'], ['a+ work'])).toEqual([{ phrase: 'a+ work', count: 1 }]);
  });

  it('the list is lower case, plain, trimmed and free of repeats, so a phrase can be found and is counted once', () => {
    expect(GENERIC_PHRASES.length).toBeGreaterThanOrEqual(30);
    expect(new Set(GENERIC_PHRASES).size).toBe(GENERIC_PHRASES.length);
    for (const p of GENERIC_PHRASES) {
      expect(p, p).toBe(p.toLowerCase().trim());
      expect(p, p).toMatch(/^[a-z' ]+$/);
      expect(findGenericPhrases([`Well, ${p}.`]).map((h) => h.phrase), p).toContain(p);
    }
  });

  it('distinctTextCount groups near-duplicates transitively and ignores a pair outside the list', () => {
    expect(distinctTextCount(4, [])).toBe(4);
    expect(distinctTextCount(4, [{ a: 0, b: 1, similarity: 0.9 }])).toBe(3);
    expect(distinctTextCount(4, [{ a: 0, b: 1, similarity: 0.9 }, { a: 1, b: 2, similarity: 0.9 }, { a: 0, b: 2, similarity: 0.9 }])).toBe(2);
    expect(distinctTextCount(4, [{ a: 0, b: 1, similarity: 0.9 }, { a: 2, b: 3, similarity: 0.9 }])).toBe(2);
    expect(distinctTextCount(2, [{ a: 0, b: 7, similarity: 0.9 }, { a: -1, b: 1, similarity: 0.9 }])).toBe(2);
    expect(distinctTextCount(0, [])).toBe(0);
  });

  it('the report names each stock phrase with its count and takes 2 points a phrase', async () => {
    const clean = await check('email_sequence', { emails: [{ position: 1, subjectLines: ['Pick faster'], body: 'Two robots. One aisle.' }], citations: [{ docId: 'd', marker: 'src_1' }] });
    expect(generic(clean)).toBeUndefined();
    expect(clean.overallScore).toBe(100);
    const r = await check('email_sequence', {
      emails: [{ position: 1, subjectLines: ['A game-changer for your warehouse'], previewText: 'Look no further', body: 'This game [src_1] changer is cutting-edge.' }],
      citations: [{ docId: 'd', marker: 'src_1' }],
    });
    expect(generic(r)).toEqual({
      dimension: 'genericPhrasing', severity: 'warning', code: 'generic_phrasing',
      phrases: [{ phrase: 'game changer', count: 2 }, { phrase: 'cutting edge', count: 1 }, { phrase: 'look no further', count: 1 }],
      description: '3 stock phrase(s) that read as generic: "game changer", "cutting edge", "look no further". Replace each with something specific to this product.',
    });
    expect(r.overallScore).toBe(94);
    expect(r.passesThreshold).toBe(true);
  });

  it('every copy field of the channel is read: a landing page title, an ad description, a post, a creative brief scene', async () => {
    const brief = await check('creative_briefs', { briefs: [{ sceneDescription: 'A rich tapestry of colour', messagingContext: 'Plain.' }], citations: [{ docId: 'd', marker: 'src_1' }] });
    expect(generic(brief)?.phrases).toEqual([{ phrase: 'rich tapestry', count: 1 }]);
    const page = await check('landing_page', { title: 'A paradigm shift', metaDescription: 'm', sections: [{ heading: 'h', body: 'Plain body.' }], citations: [{ docId: 'd', marker: 'src_1' }] });
    expect(generic(page)?.phrases).toEqual([{ phrase: 'paradigm shift', count: 1 }]);
    const ad = await check('ad_variants', { platformSets: [{ platform: 'google', variants: [{ headline: 'Pick faster', description: 'State-of-the-art robots' }] }], citations: [{ docId: 'd', marker: 'src_1' }] });
    expect(generic(ad)?.phrases).toEqual([{ phrase: 'state of the art', count: 1 }]);
    const post = await check('social_posts', { posts: [{ platform: 'linkedin', content: 'We’ve got you covered.' }], citations: [{ docId: 'd', marker: 'src_1' }] });
    expect(generic(post)?.phrases).toEqual([{ phrase: "we've got you covered", count: 1 }]);
  });

  it('the deduction stops at 10 points, the list at 8 and the sentence at 5, so stock phrases alone never fail a draft', async () => {
    const nine = GENERIC_PHRASES.slice(0, 9);
    const r = await check('social_posts', { posts: [{ platform: 'linkedin', content: nine.join('. ') }], citations: [{ docId: 'd', marker: 'src_1' }] });
    const issue = generic(r)!;
    expect(issue.phrases).toEqual(nine.slice(0, 8).map((phrase) => ({ phrase, count: 1 })));
    expect(issue.description).toBe(`9 stock phrase(s) that read as generic: ${nine.slice(0, 5).map((p) => `"${p}"`).join(', ')}, and more. Replace each with something specific to this product.`);
    expect(r.overallScore).toBe(90);
    expect(r.passesThreshold).toBe(true);
  });

  it('near-duplicates say how many variants are really distinct', async () => {
    const r = await check('email_sequence', {
      emails: [{ position: 1, subjectLines: ['Pick faster with two robots', 'Pick faster with two robots!', 'Pick faster with two robots.', 'Ship every order the same day'], body: 'Body.' }],
      citations: [{ docId: 'd', marker: 'src_1' }],
    });
    const variety = r.issues.find((i) => i.dimension === 'variety')!;
    expect([variety.distinct, variety.total]).toEqual([2, 4]);
    expect(variety.description).toBe('3 near-duplicate variant pair(s): only 2 of 4 variants are distinct — regenerate for variety.');
  });
});

// CMP-05 (ADR 1273) — offer terms. `offer` is the host's projection (presentOffer):
// the amounts it allows are the presented major-unit strings, never a pack-side conversion.
describe('CMP-05 — offer terms in the copy', () => {
  const offer = {
    promise: 'Twice as fast', guarantee: '', riskReversal: '', bonuses: [{ name: 'Kit' }],
    price: { amountMinor: 12500, currency: 'KWD', note: 'Launch price, 20% off list; bundle total 15.000 KWD' },
    pricePresentation: { currency: 'KWD', major: '12.500' }, bonusValuePresentation: [null],
  };
  const codes = (texts: string[], o: Record<string, unknown> = offer) =>
    Object.fromEntries((offerTermIssues(texts, o) as Array<{ code: string; found: string[] }>).map((i) => [i.code, i.found]));

  it('allows the presented price, an amount and a discount the offer itself states', () => {
    expect(codes(['Only 12.500 KWD', 'Bundle 15.000 KWD', 'Launch price: 20% off'])).toEqual({});
  });
  it('names a price, a discount, a push and a guarantee the offer does not hold', () => {
    expect(codes(['Was 19.000 KWD', 'Now 30% off', 'Hurry, only 3 left!', 'Risk-free for 30 days'])).toEqual({
      offer_price_not_in_offer: ['19.000 KWD'],
      offer_discount_not_in_offer: ['30% off'],
      offer_urgency_not_in_offer: ['hurry', 'only 3 left'],
      offer_guarantee_not_in_offer: ['risk-free'],
    });
  });
  it('a push or a guarantee the offer sets is its own', () => {
    expect(codes(['Hurry, ends tonight', 'Money-back guarantee'], { ...offer, urgency: { note: 'Ends Friday' }, guarantee: '30-day money-back' })).toEqual({});
  });
});
