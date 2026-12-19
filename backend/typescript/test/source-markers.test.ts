/**
 * ADR 0355 (correction 2026-12-15): `[src_N]` source markers are for the review. One
 * function removes them where campaign content is published or sent; drafts keep them.
 * The sends are pinned beside their adapters (`adr0955-p1-sms-stop`,
 * `adr0953-p1-social-adapter`, `ads-adapter-dryrun`).
 *
 * Red when: a publish node hands its raw draft on; the published page read or the email
 * render stops stripping (both cover content stored before this change); the matcher
 * eats ordinary brackets.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nodes as pack } from '../../../packs/feature.campaign-channels.nodes/index.mjs';
import type { Storage } from '../src/storage/storage.js';
import { openStorage } from '../src/storage/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { canonicalizeSourceMarkers, citeBeforeStop, stripSourceMarkers } from '../src/host/contentRules/sourceMarkers.js';
import { buildCmsSurface } from '../src/features/cms/surface.js';
import { buildEmailSurface } from '../src/features/email/surface.js';
import { createPage, getPage, getPublishedBySlug, listPages, transitionPage } from '../src/features/cms/cmsService.js';
import { createTemplate, listTemplates, renderTemplate } from '../src/features/email/emailService.js';

const T = 't-markers';
const ORG = 'o1';
let storage: Storage;
beforeAll(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });
afterAll(async () => { await storage.close(); __resetHostExtPersistence(); });

describe('the marker matcher', () => {
  it('removes every marker form with the space it leaves, and nothing else', () => {
    for (const [from, to] of [
      ['We are 2x faster [src_1].', 'We are 2x faster.'],
      ['[src_1] We win', 'We win'],
      ['Up 40% [src_1][src_2], again', 'Up 40%, again'],
      ['Up 40% [src_1, src_2] today', 'Up 40% today'],
      ['See [src_1](https://example.test/a) now', 'See now'],
      ['Line one [src_3]\nLine two', 'Line one\nLine two'],
    ] as const) expect(stripSourceMarkers(from)).toBe(to);
    for (const plain of ['buf[src0] = 1', 'copy [src 2] here', 'dst[SRC-1]', '[beta] feature', 'Reply [1] to book', '[Learn more](https://example.test)', 'arr[src]', '  two  spaces  ']) expect(stripSourceMarkers(plain)).toBe(plain);
  });
  it('reads [N] as a citation only when that source exists', () => {
    expect(canonicalizeSourceMarkers('2x [1], see [9]', 3)).toBe('2x [src_1], see [9]');
    expect(canonicalizeSourceMarkers('2x [1]', 0)).toBe('2x [1]');
    // The spellings a model uses are normalized in its draft, so the exits can match one form.
    expect(canonicalizeSourceMarkers('2x [src 1], 3x [SRC-2; 3]', 3)).toBe('2x [src_1], 3x [src_2][src_3]');
  });
});

describe('publishing an approved draft', () => {
  it('the page and the emails it creates carry no marker', async () => {
    const page = await pack['feature.campaign-channels.nodes.publish-landing-page']({
      features: { cms: buildCmsSurface({ tenantId: T }) }, runId: 'r1', nodeId: 'n1',
      inputs: { orgId: ORG, draft: { briefId: 'b1', title: 'Pick faster [src_1]', sections: [{ heading: 'Twice as fast [src_1]', body: 'Up 40% [src_2]. [Beta]', ctaText: 'Go' }] } },
    });
    expect(page.status, JSON.stringify(page.error)).toBe('success');
    const stored = JSON.stringify(await listPages(T, ORG));
    expect(stored).not.toContain('src_');
    expect(stored).toContain('Up 40%. [Beta]');

    const email = await pack['feature.campaign-channels.nodes.publish-email-sequence']({
      features: { email: buildEmailSurface({ tenantId: T }) }, runId: 'r1', nodeId: 'n2',
      inputs: { orgId: ORG, draft: { briefId: 'b1', emails: [{ position: 1, subjectLines: ['Twice as fast [src_1]'], body: 'Up 40% [src_2].', sendDelayDays: 0 }] } },
    });
    expect(email.status, JSON.stringify(email.error)).toBe('success');
    const templates = JSON.stringify(await listTemplates(T, ORG));
    expect(templates).toContain('Up 40%.');
    expect(templates).not.toContain('src_');
  });
});

describe('a long page', () => {
  it('is read in linear time, whatever it repeats: the strip runs on every page served', () => {
    for (const unit of [' ', '!', '.', '7', '%', '[', '.!', '[src_1', '[src_1, ', '[src_1] ', '[src_1](https://', '[ src 1 ', '[1, ']) {
      const text = `a ${unit.repeat(Math.ceil(400_000 / unit.length))} b [src_1]`;
      const started = performance.now();
      stripSourceMarkers(text);
      citeBeforeStop(text);
      canonicalizeSourceMarkers(text, 3);
      // About 0.2 s at worst; seconds to minutes when a pattern rescans the run.
      expect(performance.now() - started, `a run of ${JSON.stringify(unit)}`).toBeLessThan(3_000);
    }
  }, 60_000);
});

describe('content stored before this change', () => {
  it('a live page is served without markers; the editor still shows them', async () => {
    const page = await createPage({ tenantId: T, orgId: ORG, title: 'Old page [src_1]', slug: 'old-page', createdBy: 'u1', sections: [{ type: 'richText', data: { text: 'Up 40% [src_1].' } }] });
    await transitionPage(T, ORG, page.pageId, 'publish', 'u1');
    const served = await getPublishedBySlug(T, ORG, 'old-page');
    expect(served?.page.title).toBe('Old page');
    expect(JSON.stringify(served?.page.sections)).toContain('Up 40%.');
    expect(JSON.stringify(await getPage(T, ORG, page.pageId))).toContain('[src_1]');
  });

  it('an email is rendered without markers, and a contact name is left alone', async () => {
    const t = await createTemplate({ tenantId: T, orgId: ORG, name: 'Old', subject: 'Up 40% [src_1]', body: 'Hi {{contact.name}}, 2x faster [src_2].', createdBy: 'u1' });
    expect(renderTemplate(t, { name: 'Ada [src_9]' })).toMatchObject({ subject: 'Up 40%', body: expect.stringContaining('Hi Ada [src_9], 2x faster.') });
  });
});
