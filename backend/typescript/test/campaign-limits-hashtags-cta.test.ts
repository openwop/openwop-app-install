/**
 * Campaign Studio GEN-03 — platform limits count what is actually published:
 *  - a social post's length is its text PLUS the hashtag line published under it;
 *  - a post that is over only because of its hashtags loses tags from the end and its
 *    text is untouched; the text is cut only when no tag is left;
 *  - the count and the published document are built by the same function;
 *  - an ad's button text is capped on every platform set, known platform or not;
 *  - the generate node enforces both (regenerate once, then fit and flag), and the
 *    quality report has no surviving limit error.
 *
 * Sabotage witness (packs/feature.campaign-channels.nodes/platformLimits.mjs): leaving
 * the tag line out of `postLength` reds the first, second and node cases; dropping the
 * button check in `adFindings` reds the two button cases.
 *
 * SOC-01 (2026-12-18) — a link counts the way the network counts it: X counts every
 * link as 23 characters. Sabotages, each red: links counted as written (the short-link,
 * long-link and fit cases); the fixed length applied on every network; the finding not
 * saying how many links were counted; the node not telling `fitPost` the platform; a cut leaving
 * part of a link; trailing punctuation counted as part of the link.
 *
 * GEN-02 (ADR 1347 D9) — an SMS draft is checked against the host's own SMS rules
 * (`checkSms` → host/smsText.ts `smsBodyProblem`), on the text without citation
 * markers, with ONE error-fed repair, else a typed `sms_body_invalid`. Sabotages, each
 * red: skip the check in generate (the no-STOP draft succeeds); count the markers (the
 * marker case reads two segments); allow a second repair (calls is 3); treat a missing
 * check answer as a pass; let a fourth text through the closed-world check.
 */
import { describe, expect, it } from 'vitest';
import {
  AD_FIELD_SCHEMA_MAX, SOCIAL_LIMITS, validateAdVariants, validateSocialPosts, socialPostRecommendations, hashtagLine, fitPost,
} from '../../../packs/feature.campaign-channels.nodes/platformLimits.mjs';
import { SOCIAL_LINK_LENGTH } from '../../../packs/feature.campaign-channels.nodes/contentRules.generated.mjs';
import { contentQualityCheck } from '../../../packs/feature.campaign-channels.nodes/index.mjs';
import { channelSpec } from '../src/host/contentRules/channelSpecs.js';
import { nodes as channelNodes } from '../../../packs/feature.campaign-channels.nodes/index.mjs';
import { buildEmailSurface } from '../src/features/email/surface.js';

const briefFeature = () => ({
  assembleContext: async () => ({ found: true, brief: { id: 'b1', orgId: 'o1', productName: 'FlashPick' }, contextText: 'CONTEXT', valid: true, enabledChannels: ['landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts'], kernel: { headline: 'H', primaryCta: 'C', proofPoints: [] } }),
  getKernel: async () => ({ found: true, kernel: { headline: 'H', primaryCta: 'C', proofPoints: [] } }),
});
const sentence = (n: number): string => 'Pick faster with fewer steps. '.repeat(20).slice(0, n - 1).trimEnd().padEnd(n - 1, 'a') + '.';

describe('a social post is counted with its hashtags', () => {
  it('text within the cap plus hashtags over it is a finding that says how long the tag line is', () => {
    const content = sentence(270);
    expect(content).toHaveLength(270);
    expect(validateSocialPosts({ posts: [{ platform: 'X', content }] })).toEqual([]);
    // 270 + a line break + "#warehouse #robots" (18) = 289.
    expect(validateSocialPosts({ posts: [{ platform: 'X', content, hashtags: ['warehouse', '#robots'] }] }))
      .toEqual([{ platform: 'x', index: 0, field: 'content', length: 289, limit: 280, hashtags: 18 }]);
    // Exactly at the cap is fine: 261 + 1 + 18 = 280.
    expect(validateSocialPosts({ posts: [{ platform: 'X', content: sentence(261), hashtags: ['warehouse', '#robots'] }] })).toEqual([]);
    // Empty and blank tags publish nothing, so they count nothing.
    expect(validateSocialPosts({ posts: [{ platform: 'X', content: sentence(280), hashtags: ['', '  '] }] })).toEqual([]);
    // The recommended length counts the same way.
    expect(socialPostRecommendations({ posts: [{ platform: 'Facebook', content: sentence(470), hashtags: ['warehouse'] }] }))
      .toEqual([{ platform: 'facebook', index: 0, field: 'content', length: 481, limit: 477, hashtags: 10 }]);
  });

  it('fitting drops hashtags from the end first and leaves the text alone', () => {
    const content = sentence(262);
    const post = { platform: 'X', content, hashtags: ['one', 'two', 'three', 'four'] };
    expect(fitPost(post, SOCIAL_LIMITS.x)).toEqual(['hashtags']);
    expect(post).toEqual({ platform: 'X', content, hashtags: ['one', 'two', 'three'] }); // 262 + 1 + 15 = 278
    expect(validateSocialPosts({ posts: [post] })).toEqual([]);
    expect(fitPost(post, SOCIAL_LIMITS.x)).toEqual([]); // already fits: nothing more is taken
  });

  it('the text is cut only when no hashtag is left, and the result fits', () => {
    const post: { platform: string; content: string; hashtags?: string[] } = { platform: 'X', content: 'Pick faster with fewer steps. '.repeat(12), hashtags: ['one', 'two'] };
    expect(fitPost(post, SOCIAL_LIMITS.x)).toEqual(['hashtags', 'content']);
    expect(post).not.toHaveProperty('hashtags');
    expect(post.content.length).toBeLessThanOrEqual(280);
    expect(post.content.startsWith('Pick faster with fewer steps. Pick faster')).toBe(true);
    expect(validateSocialPosts({ posts: [post] })).toEqual([]);
  });

  it('the tag line that is counted is the one that is published', async () => {
    expect(hashtagLine({ hashtags: [' warehouse ', '#robots', '', 7] })).toBe('#warehouse #robots #7');
    expect(hashtagLine({})).toBe('');
    let written = '';
    const out = await channelNodes['feature.campaign-channels.nodes.publish-social-posts']({
      features: { documents: { createDraftDocument: async (a: { content: string }) => { written = a.content; return { document: { id: 'd1' }, version: { id: 'v1' } }; } } },
      inputs: { orgId: 'o1', title: 'Calendar', draft: { channel: 'social_posts', posts: [{ platform: 'X', content: 'Hello there.', hashtags: [' warehouse ', '#robots'] }, { platform: 'X', content: 'No tags here.', hashtags: [' '] }] } },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(written).toBe('# Social Calendar\n\n## X\n\nHello there.\n#warehouse #robots\n\nNo tags here.');
  });
});

describe('an ad button is capped on every platform set', () => {
  it('over the field maximum is a finding, on a known platform and on an unknown one', () => {
    const cap = AD_FIELD_SCHEMA_MAX.cta;
    const long = 'Start your free thirty day trial today';
    expect(long.length).toBeGreaterThan(cap);
    expect(validateAdVariants({ platformSets: [
      { platform: 'Google Ads', variants: [{ headline: 'ok', description: 'ok', cta: 'Start now' }, { headline: 'ok', description: 'ok', cta: long }] },
      { platform: 'Billboard', variants: [{ headline: 'ok', cta: long }] },
    ] })).toEqual([
      { platform: 'google', set: 0, index: 1, field: 'cta', length: long.length, limit: cap },
      { platform: 'billboard', set: 1, index: 0, field: 'cta', length: long.length, limit: cap },
    ]);
    expect(validateAdVariants({ platformSets: [{ platform: 'Meta', variants: [{ headline: 'ok', cta: 'x'.repeat(cap) }] }] })).toEqual([]);
  });
});

describe('the generate node enforces both', () => {
  it('a post over the cap only by its hashtags: one regeneration, then tags dropped and flagged, text intact', async () => {
    const content = sentence(270);
    const over = { posts: [{ platform: 'Twitter/X', content, hashtags: ['warehouse', 'robots', 'picking'] }] };
    let calls = 0;
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => { calls += 1; return { data: structuredClone(over) }; }, inputs: { briefId: 'b1', channel: 'social_posts' },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(calls).toBe(2);
    const draft = out.outputs!.draft as { posts: Array<{ content: string; hashtags?: string[] }>; truncated?: unknown };
    expect(draft.posts[0]!.content).toBe(content);
    expect(draft.posts[0]).not.toHaveProperty('hashtags'); // 270 + 1 + "#warehouse" (10) = 281: even one tag is over
    expect(draft.truncated).toEqual([{ platform: 'x', index: 0, field: 'hashtags' }]);
    expect(validateSocialPosts(draft)).toEqual([]);
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string; severity: string }> };
    expect(report.issues.filter((x) => x.dimension === 'charLimit' && x.severity === 'error')).toEqual([]);
  });

  it('SOC-01 — a post within 280 as written but over it on X (a short link): regenerated, then cut by the X count and flagged', async () => {
    const link = 'https://a.co/x';
    const over = { posts: [{ platform: 'X', content: `${link} ${sentence(262)}` }] };
    expect(over.posts[0]!.content).toHaveLength(277); // 23 + 1 + 262 = 286 on X
    let calls = 0;
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => { calls += 1; return { data: structuredClone(over) }; }, inputs: { briefId: 'b1', channel: 'social_posts' },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(calls).toBe(2);
    const draft = out.outputs!.draft as { posts: Array<{ content: string }>; truncated?: unknown };
    expect(draft.truncated).toEqual([{ platform: 'x', index: 0, field: 'content' }]);
    expect(draft.posts[0]!.content.startsWith(`${link} Pick faster`)).toBe(true);
    expect(validateSocialPosts(draft)).toEqual([]);
    const report = out.outputs!.qualityReport as { issues: Array<{ dimension: string; severity: string }> };
    expect(report.issues.filter((x) => x.dimension === 'charLimit' && x.severity === 'error')).toEqual([]);
  });

  it('an over-long ad button: one regeneration, then cut and flagged', async () => {
    const over = { platformSets: [{ platform: 'Meta', variants: [{ headline: 'Pick faster', description: 'Fewer steps.', cta: 'Start your free thirty day trial today' }] }] };
    let calls = 0;
    const out = await channelNodes['feature.campaign-channels.nodes.generate']({
      features: { 'campaign-brief': briefFeature() }, callAI: async () => { calls += 1; return { data: structuredClone(over) }; }, inputs: { briefId: 'b1', channel: 'ad_variants' },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(calls).toBe(2);
    const draft = out.outputs!.draft as { platformSets: Array<{ variants: Array<{ cta: string }> }>; truncated?: unknown };
    expect(draft.platformSets[0]!.variants[0]!.cta).toBe('Start your free thirty day');
    expect(draft.truncated).toEqual([{ platform: 'meta', index: 0, field: 'cta' }]);
    expect(validateAdVariants(draft)).toEqual([]);
  });
});

describe('GEN-02 (ADR 1347 D9) — SMS texts pass the host\'s SMS rules before anyone approves them', () => {
  const generate = channelNodes['feature.campaign-channels.nodes.generate'];
  const email = () => buildEmailSurface({ tenantId: 't1', runId: 'run-sms' });
  const ok = 'FlashPick: pick 40% faster. Reply STOP to opt out.';
  const noStop = 'FlashPick: pick 40% faster today.';
  const run = (replies: unknown[], features: Record<string, unknown> = { email: email() }) => {
    let calls = 0;
    const p = generate({
      features: { 'campaign-brief': briefFeature(), ...features },
      callAI: async () => { const r = replies[Math.min(calls, replies.length - 1)]; calls += 1; return { data: structuredClone(r) }; },
      inputs: { briefId: 'b1', channel: 'sms' },
    });
    return p.then((out) => ({ out, calls }));
  };

  it('compliant texts pass with no repair, each with its segment count', async () => {
    const { out, calls } = await run([{ messages: [{ body: ok, angle: 'speed' }, { body: `${'FlashPick picks faster. '.repeat(7)}Reply STOP to opt out.` }] }]);
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(calls).toBe(1);
    const draft = out.outputs!.draft as { messages: Array<{ body: string; segments?: number }> };
    expect(draft.messages.map((m) => m.segments)).toEqual([1, 2]);
  });

  it('a text without STOP gets one repair that names it, then passes', async () => {
    const asked: string[] = [];
    let calls = 0;
    const out = await generate({
      features: { 'campaign-brief': briefFeature(), email: email() },
      callAI: async (req: { messages: Array<{ content: string }> }) => {
        calls += 1; asked.push(req.messages[req.messages.length - 1]!.content);
        return { data: { messages: [{ body: calls === 1 ? noStop : ok }] } };
      },
      inputs: { briefId: 'b1', channel: 'sms' },
    });
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect(calls).toBe(2);
    expect(asked[1]).toMatch(/text 1: .*STOP/);
    expect((out.outputs!.draft as { messages: Array<{ body: string }> }).messages[0]!.body).toBe(ok);
  });

  it('still failing after the one repair is a typed failure, never a draft for approval', async () => {
    const { out, calls } = await run([{ messages: [{ body: noStop }] }]);
    expect(calls).toBe(2);
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('sms_body_invalid');
    expect(out.error?.message).toMatch(/text 1: .*STOP/);
  });

  it('citation markers are not counted: 160 characters as sent is one segment', async () => {
    const body = `${'x'.repeat(160 - ' Reply STOP'.length)} Reply STOP`;
    expect(body).toHaveLength(160);
    // The marker sits between two words, where a citation goes; inside a word the
    // stripper rightly leaves a word break, which is a real character.
    const cited = body.replace(' Reply STOP', ' [src_1] Reply STOP');
    expect(cited).not.toBe(body);
    const { out } = await run([{ messages: [{ body: cited }] }]);
    expect(out.status, JSON.stringify(out.error)).toBe('success');
    expect((out.outputs!.draft as { messages: Array<{ segments?: number }> }).messages[0]!.segments).toBe(1);
  });

  it('a missing check is a failure, never a pass', async () => {
    const { out } = await run([{ messages: [{ body: ok }] }], {});
    expect(out.error?.code).toBe('host_capability_missing');
    const { out: blank } = await run([{ messages: [{ body: ok }] }], { email: { checkSms: async () => ({ results: [] }) } });
    expect(blank.error?.code).toBe('sms_body_invalid');
  });

  it('a fourth text is outside the closed world', async () => {
    const four = { messages: Array.from({ length: 4 }, () => ({ body: ok })) };
    const { out } = await run([four]);
    expect(out.status).toBe('failed');
    expect(JSON.stringify(out.error)).toMatch(/at most 3/);
  });
});

describe('SOC-01 — a link is counted the way the network counts it', () => {
  const SHORT = 'https://a.co/x'; // 14 written, 23 on X
  const LONG = `https://example.com/${'p'.repeat(100)}`; // 120 written, 23 on X

  it('the fixed link length comes from the sourced table, for X and its alias only', () => {
    expect(SOCIAL_LINK_LENGTH).toEqual({ x: 23, twitter: 23 });
    expect(channelSpec('x.post')?.text?.content).toMatchObject({ hardMax: 280, linkLength: 23, source: { type: 'official' } });
  });

  it('a short link costs more than it looks: within 280 as written, over it on X', () => {
    const content = `${sentence(260)} ${SHORT}`;
    expect(content).toHaveLength(275);
    // 260 + a space + 23 = 284.
    expect(validateSocialPosts({ posts: [{ platform: 'X', content }] })).toEqual([{ platform: 'x', index: 0, field: 'content', length: 284, limit: 280, links: 1 }]);
    // Two links: 240 + 1 + 23 + 1 + 23 = 288.
    expect(validateSocialPosts({ posts: [{ platform: 'Twitter', content: `${sentence(240)} ${SHORT} ${SHORT}` }] }))
      .toEqual([{ platform: 'x', index: 0, field: 'content', length: 288, limit: 280, links: 2 }]);
    // Exactly at the cap: 256 + 1 + 23 = 280.
    expect(validateSocialPosts({ posts: [{ platform: 'X', content: `${sentence(256)} ${SHORT}` }] })).toEqual([]);
    // The full stop after a link is text, not link: 250 + 5 ("See: ") ... counted one by one.
    const dotted = `${sentence(255)} ${SHORT}.`;
    expect(validateSocialPosts({ posts: [{ platform: 'X', content: dotted }] })).toEqual([]); // 255 + 1 + 23 + 1 = 280
    expect(validateSocialPosts({ posts: [{ platform: 'X', content: `${sentence(256)} ${SHORT}.` }] })).toMatchObject([{ length: 281, links: 1 }]);
  });

  it('a long link costs less than it looks: over 280 as written, within it on X', () => {
    const content = `${sentence(200)} ${LONG}`;
    expect(content).toHaveLength(321);
    expect(validateSocialPosts({ posts: [{ platform: 'X', content }] })).toEqual([]); // 200 + 1 + 23 = 224
  });

  it('a network with no such rule counts a link as written, and says nothing about links', () => {
    const content = `${sentence(2190)} ${SHORT}`; // 2205 > 2200
    expect(validateSocialPosts({ posts: [{ platform: 'Instagram', content }] })).toEqual([{ platform: 'instagram', index: 0, field: 'content', length: 2205, limit: 2200 }]);
    expect(validateSocialPosts({ posts: [{ platform: 'LinkedIn', content: `${sentence(200)} ${LONG}` }] })).toEqual([]);
  });

  it('the quality report says the links were counted as the network counts them', async () => {
    const out = await contentQualityCheck({ inputs: { channel: 'social_posts', draft: { channel: 'social_posts', posts: [{ platform: 'X', content: `${sentence(260)} ${SHORT}` }] } } }) as unknown as { outputs: { report: { issues: Array<{ dimension: string; description: string }> } } };
    const limit = out.outputs.report.issues.filter((x) => x.dimension === 'charLimit').map((x) => x.description);
    expect(limit).toEqual(['x content[0] is 284 chars (limit 280), counting each of its 1 link(s) as the network does.']);
  });

  it('fitting a post on X uses the same count, drops hashtags first, and never leaves part of a link', () => {
    // Over only because of the tag line once the link is counted at 23: tags go, text stays.
    const tagged = { platform: 'X', content: `${sentence(250)} ${SHORT}`, hashtags: ['robots', 'warehouse'] };
    expect(validateSocialPosts({ posts: [tagged] })).toMatchObject([{ length: 293, links: 1 }]); // 274 + 1 + 18
    expect(fitPost(tagged, 280, 'x')).toEqual(['hashtags']);
    expect(tagged.content).toBe(`${sentence(250)} ${SHORT}`);
    expect(validateSocialPosts({ posts: [tagged] })).toEqual([]);
    // Over with no tags: the text is cut until the X count fits.
    const post = { platform: 'X', content: `${SHORT} ${sentence(270)}` };
    expect(validateSocialPosts({ posts: [post] })).toMatchObject([{ length: 294 }]);
    expect(fitPost(post, 280, 'x')).toEqual(['content']);
    expect(validateSocialPosts({ posts: [post] })).toEqual([]);
    expect(post.content.startsWith(`${SHORT} Pick faster`)).toBe(true);
    // Without the platform the old plain count would call this post fine (285 written > 280 is cut, but to 280 written = 289 on X).
    const plain = { platform: 'X', content: `${SHORT} ${sentence(270)}` };
    fitPost(plain, 280);
    expect(validateSocialPosts({ posts: [plain] })).not.toEqual([]);
    // A cut that lands inside a link drops the link whole, on any network.
    const cutLink = { platform: 'LinkedIn', content: `${sentence(60)} ${LONG} and more words after it` };
    expect(fitPost(cutLink, 100, 'linkedin')).toEqual(['content']);
    expect(cutLink.content).toBe(sentence(60));
    // A link that fits whole is kept whole.
    const keptLink = { platform: 'LinkedIn', content: `${sentence(60)} ${SHORT} and then many more words that go past the limit for sure` };
    fitPost(keptLink, 90, 'linkedin');
    expect(keptLink.content.includes(SHORT)).toBe(true);
    expect(keptLink.content.length).toBeLessThanOrEqual(90);
  });
});
