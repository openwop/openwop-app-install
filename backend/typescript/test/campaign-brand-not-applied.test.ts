/**
 * Campaign Studio BRD-04 (part) — a brief that names a brand never drafts without it
 * silently. The generate node says, on the draft and in the quality report:
 *  - `brand_voice_not_applied` with the reason, when the brand's voice was not in the
 *    prompt: the Brand feature is off, the brand is not found for this client, or
 *    loading it threw;
 *  - `brand_not_checked`, when the finished draft was not checked against the rules.
 * A brand that loads and checks leaves no flag, and so does a brief with no brand.
 *
 * Sabotage witness (packs/feature.campaign-channels.nodes/index.mjs): returning null
 * from `brandNotApplied` reds every "says so" case; swallowing the resolveVoice throw
 * without setting the reason reds the load-failed case.
 */
import { describe, expect, it } from 'vitest';
import { nodes as channelNodes, brandNotApplied } from '../../../packs/feature.campaign-channels.nodes/index.mjs';

const briefFeature = (brandId?: string) => ({
  assembleContext: async () => ({ found: true, brief: { id: 'b1', orgId: 'o1', productName: 'FlashPick', ...(brandId ? { brandId } : {}) }, contextText: 'CONTEXT', valid: true, enabledChannels: ['landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts'], kernel: { headline: 'H', primaryCta: 'C', proofPoints: [] } }),
  getKernel: async () => ({ found: true, kernel: { headline: 'H', primaryCta: 'C', proofPoints: [] } }),
});
const DRAFT = { posts: [{ platform: 'LinkedIn', content: 'Pick faster with fewer steps.' }] };
interface Issue { dimension: string; severity: string; code?: string; reason?: string; description: string }
interface Out { status: string; error?: unknown; outputs?: { draft: { brandNotApplied?: unknown }; qualityReport: { issues: Issue[]; overallScore: number; passesThreshold: boolean }; complianceReport: unknown } }

async function generate(brand: unknown, brandId: string | null = 'brand-1'): Promise<{ out: Out; prompts: string[] }> {
  const prompts: string[] = [];
  const out = await channelNodes['feature.campaign-channels.nodes.generate']({
    features: { 'campaign-brief': briefFeature(brandId ?? undefined), ...(brand ? { brand } : {}) },
    callAI: async (req: { systemPrompt?: string; messages?: Array<{ content: string }> }) => { prompts.push(`${req.systemPrompt ?? ''}\n${(req.messages ?? []).map((m) => m.content).join('\n')}`); return { data: structuredClone(DRAFT) }; },
    inputs: { briefId: 'b1', channel: 'social_posts' },
  }) as Out;
  return { out, prompts };
}
const brandIssues = (out: Out): Issue[] => out.outputs!.qualityReport.issues.filter((x) => x.dimension === 'brand');
const GOOD = {
  resolveVoice: async () => ({ voice: 'VOICE: plain and direct. Never say "revolutionary".' }),
  checkComplianceDeterministic: async () => ({ report: { score: 96, violations: [] } }),
};

describe('a brief that names a brand', () => {
  it('a brand that loads and checks: its voice is in the prompt and nothing is flagged', async () => {
    const { out, prompts } = await generate(GOOD);
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(prompts[0]).toContain('Never say "revolutionary"');
    expect(out.outputs!.draft).not.toHaveProperty('brandNotApplied');
    expect(brandIssues(out)).toEqual([]);
    expect(out.outputs!.complianceReport).toEqual({ score: 96, violations: [] });
  });

  it('the Brand feature is off: says so, for the voice and for the check', async () => {
    const { out } = await generate(undefined);
    expect(out.status).toBe('success');
    expect(out.outputs!.draft.brandNotApplied).toEqual({ voice: 'brand_feature_off', checked: false });
    expect(brandIssues(out).map((x) => [x.severity, x.code, x.reason])).toEqual([['warning', 'brand_voice_not_applied', 'brand_feature_off'], ['warning', 'brand_not_checked', undefined]]);
    expect(brandIssues(out)[0]!.description).toContain('the Brand feature is not available to this run');
  });

  it('the brand is not found for this client: says so', async () => {
    const { out } = await generate({ resolveVoice: async () => ({ voice: null }), checkComplianceDeterministic: async () => ({ report: null }) });
    expect(out.outputs!.draft.brandNotApplied).toEqual({ voice: 'brand_not_found', checked: false });
    expect(brandIssues(out)[0]).toMatchObject({ code: 'brand_voice_not_applied', reason: 'brand_not_found' });
  });

  it('loading the brand throws: the draft is still written, and says the voice is missing', async () => {
    const { out } = await generate({ resolveVoice: async () => { throw new Error('storage down'); }, checkComplianceDeterministic: GOOD.checkComplianceDeterministic });
    expect(out.status).toBe('success');
    expect(out.outputs!.draft.brandNotApplied).toEqual({ voice: 'brand_load_failed', checked: true });
    expect(brandIssues(out).map((x) => x.code)).toEqual(['brand_voice_not_applied']);
    expect(JSON.stringify(out.outputs)).not.toContain('storage down');
  });

  it('the voice loads but the check throws: says the draft was not checked', async () => {
    const before = (await generate(GOOD)).out.outputs!.qualityReport.overallScore;
    const { out } = await generate({ resolveVoice: GOOD.resolveVoice, checkComplianceDeterministic: async () => { throw new Error('boom'); } });
    expect(out.outputs!.draft.brandNotApplied).toEqual({ checked: false });
    expect(brandIssues(out).map((x) => x.code)).toEqual(['brand_not_checked']);
    expect(out.outputs!.qualityReport.overallScore).toBe(before - 10);
  });

  it('a brand with nothing to add is not a gap; a brief with no brand is never flagged', async () => {
    const empty = await generate({ resolveVoice: async () => ({ voice: '' }), checkComplianceDeterministic: GOOD.checkComplianceDeterministic });
    expect(empty.out.outputs!.draft).not.toHaveProperty('brandNotApplied');
    const none = await generate(undefined, null);
    expect(none.out.status).toBe('success');
    expect(none.out.outputs!.draft).not.toHaveProperty('brandNotApplied');
    expect(brandIssues(none.out)).toEqual([]);
    expect(brandNotApplied({}, 'brand_load_failed', null)).toBeNull();
    expect(brandNotApplied({ brandId: 'b' }, null, { score: 1 })).toBeNull();
  });
});
