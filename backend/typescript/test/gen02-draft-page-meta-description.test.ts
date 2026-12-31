/**
 * unique-kill: backend/typescript/src/features/publishing/publishingService.ts — a generated search description written over a person's search settings on replay, or onto a page that is in review or live
 *
 * Campaign Studio GEN-02 — a generated landing page keeps its search description.
 *
 * The landing page draft carries a `metaDescription`; the publish node used to
 * drop it, so the draft page had none. Real app, memory storage: the real cms
 * run surface, the real publishing store, and the real pack node with a
 * recording page surface.
 *
 *   1. given with a new draft page, it is stored on the page's search settings
 *      and is what the public projection would serve; the result says `set`;
 *   2. it only fills an empty slot: a replay keeps the first value, and a
 *      person's later settings (even a cleared form) are never replaced;
 *   3. a page past draft is never touched;
 *   4. nothing given → nothing written and nothing claimed; over-long is capped;
 *      a credential-shaped description is refused and reported as `failed`
 *      while the page still exists;
 *   5. with no writer registered the answer is `unavailable`, not a silent drop;
 *   6. the pack node passes the description without source markers, omits it
 *      when the draft has none, and its page id does not depend on it.
 *
 * Sabotages, each run and each red: existing settings overwritten (2); a page
 * past draft written (3); the description dropped by the surface (1-4); a refused
 * description failing the page (4) or claimed as set (4); the node dropping it
 * (6), keeping source markers (6) or adding it to the page id key (6); the writer
 * not registered (1-4); blank claimed as set (4); the page's org not checked (3).
 * Not covered: a real channel run that publishes a landing page.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import * as cmsService from '../src/features/cms/cmsService.js';
import { buildCmsSurface } from '../src/features/cms/surface.js';
import { getSeo, putSeo, seedDraftPageDescription } from '../src/features/publishing/publishingService.js';
import { findCredentialShape } from '../src/host/redactSecrets.js';
import { publishLandingPage } from '../../../packs/feature.campaign-channels.nodes/index.mjs';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
});

let n = 0;
const tenant = (): string => `org:gen02-${Date.now()}-${n++}`;
const ORG = 'org-a';
const SECTIONS = [{ type: 'hero', data: { heading: 'Refills in a day' } }];
type Made = { pageId: string; status: string; metaDescription?: string };
const make = (tenantId: string, args: Record<string, unknown>): Promise<Made> =>
  buildCmsSurface({ tenantId, runId: 'run-gen02' }).createDraftPage!({ orgId: ORG, title: 'Launch', sections: SECTIONS, ...args }) as Promise<Made>;

describe('GEN-02 — a draft page keeps its generated search description', () => {
  it('1. given with a new draft page, it is stored and the result says set', async () => {
    const t = tenant();
    const made = await make(t, { pageId: 'page:one', metaDescription: '  Order by noon\n and it ships   today. ' });
    expect(made).toMatchObject({ pageId: 'page:one', status: 'draft', metaDescription: 'set' });
    const seo = await getSeo(t, ORG, 'page:one');
    expect(seo).toMatchObject({ metaDescription: 'Order by noon and it ships today.', noindex: false, updatedBy: 'run-gen02' });
    expect(seo?.metaTitle).toBeUndefined();
  });

  // ADR 1377 item 27. Sabotage: hold the run's draft to the limits; leave `longTexts` out.
  it('a run\'s page with one long alt text is stored whole, and the result names it', async () => {
    const t = tenant();
    const alt = 'a'.repeat(207);
    const made = await make(t, { pageId: 'page:long', sections: [...SECTIONS, { type: 'image', data: { token: 'tok-1', alt } }] });
    expect(made).toMatchObject({ status: 'draft', longTexts: [{ field: 'alt', length: 207, max: 200 }] });
    expect((await cmsService.getPage(t, ORG, 'page:long'))?.sections[1]?.data.alt).toBe(alt);
    expect(await make(t, { pageId: 'page:short' })).not.toHaveProperty('longTexts');
  });

  it('2. it only fills an empty slot: a replay keeps the first value; a person\'s settings are never replaced', async () => {
    const t = tenant();
    await make(t, { pageId: 'page:two', metaDescription: 'First description.' });
    expect((await make(t, { pageId: 'page:two', metaDescription: 'Second description.' })).metaDescription).toBe('kept');
    expect((await getSeo(t, ORG, 'page:two'))?.metaDescription).toBe('First description.');
    // A person edits the settings, then a fork replays the node.
    await putSeo(t, ORG, 'page:two', 'u-editor', { metaTitle: 'Their title', metaDescription: 'Their words.' });
    expect((await make(t, { pageId: 'page:two', metaDescription: 'Third description.' })).metaDescription).toBe('kept');
    expect(await getSeo(t, ORG, 'page:two')).toMatchObject({ metaTitle: 'Their title', metaDescription: 'Their words.', updatedBy: 'u-editor' });
    // A person cleared the form: the empty settings are still theirs.
    await putSeo(t, ORG, 'page:two', 'u-editor', {});
    expect((await make(t, { pageId: 'page:two', metaDescription: 'Fourth description.' })).metaDescription).toBe('kept');
    expect((await getSeo(t, ORG, 'page:two'))?.metaDescription).toBeUndefined();
  });

  it('2b. two writers at once: one sets it, the other keeps what is there', async () => {
    const t = tenant();
    await make(t, { pageId: 'page:race' });
    const said = await Promise.all(['First.', 'Second.'].map((d) => seedDraftPageDescription(t, ORG, 'page:race', 'run', d)));
    expect([...said].sort()).toEqual(['kept', 'set']);
    expect((await getSeo(t, ORG, 'page:race'))?.metaDescription).toBe(said[0] === 'set' ? 'First.' : 'Second.');
  });

  it('3. a page past draft is never touched', async () => {
    const t = tenant();
    await make(t, { pageId: 'page:three' });
    await cmsService.transitionPage(t, ORG, 'page:three', 'publish', 'u-editor');
    const again = await make(t, { pageId: 'page:three', metaDescription: 'Too late.' });
    expect(again).toMatchObject({ status: 'published', metaDescription: 'kept' });
    expect(await getSeo(t, ORG, 'page:three')).toBeNull();
    expect(await seedDraftPageDescription(t, ORG, 'page:three', 'run', 'Too late.')).toBe('kept');
    await expect(seedDraftPageDescription(t, ORG, 'page:missing', 'run', 'x')).rejects.toMatchObject({ code: 'not_found' });
    // Another org's page id reads as missing: nothing is written across orgs.
    await expect(seedDraftPageDescription(t, 'org-b', 'page:three', 'run', 'x')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('4. nothing given → nothing written or claimed; over-long is capped; a credential shape is refused and reported', async () => {
    const t = tenant();
    const plain = await make(t, { pageId: 'page:four' });
    expect('metaDescription' in plain).toBe(false);
    // Blank is said as `none`, not claimed as stored.
    expect((await make(t, { pageId: 'page:four-b', metaDescription: '   ' })).metaDescription).toBe('none');
    expect(await getSeo(t, ORG, 'page:four')).toBeNull();
    expect(await getSeo(t, ORG, 'page:four-b')).toBeNull();
    expect(await seedDraftPageDescription(t, ORG, 'page:four', 'run', ' \n ')).toBe('none');
    expect(await getSeo(t, ORG, 'page:four')).toBeNull();
    expect((await make(t, { pageId: 'page:four-c', metaDescription: 'word '.repeat(200) })).metaDescription).toBe('set');
    expect((await getSeo(t, ORG, 'page:four-c'))?.metaDescription?.length).toBe(320);
    const secret = `Use ${'ghp_'}${'a1B2'.repeat(9)} to sign in.`;
    expect(findCredentialShape(secret), 'precondition: the store refuses this shape').not.toBeNull();
    const refused = await make(t, { pageId: 'page:four-d', metaDescription: secret });
    expect(refused).toMatchObject({ pageId: 'page:four-d', status: 'draft', metaDescription: 'failed' });
    expect((await cmsService.getPage(t, ORG, 'page:four-d'))?.status).toBe('draft');
    expect(await getSeo(t, ORG, 'page:four-d')).toBeNull();
  });

  it('5. with no writer registered the answer is unavailable', async () => {
    vi.resetModules();
    const fresh = await import('../src/host/draftPageDescription.js');
    expect(await fresh.writeDraftPageDescription({ tenantId: 't', orgId: 'o', pageId: 'p', actor: 'a', description: 'd' })).toBe('unavailable');
  });

  it('6. the pack node passes it without source markers, omits it when absent, and its page id does not depend on it', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const cms = { createDraftPage: async (a: Record<string, unknown>) => { calls.push(a); return { pageId: a.pageId, status: 'draft', title: a.title, ...(a.metaDescription ? { metaDescription: 'set' } : {}) }; } };
    const draft = { channel: 'landing_page', title: 'Refills in a day', sections: [{ type: 'hero', heading: 'Refills in a day', body: 'Order by noon.' }] };
    const run = (d: Record<string, unknown>) => publishLandingPage({ features: { cms }, nodeId: 'publish', inputs: { draft: d, orgId: ORG, briefId: 'b-1' } }) as Promise<{ status: string; outputs: { page: Record<string, unknown> } }>;
    const withIt = await run({ ...draft, metaDescription: 'Ships the same day [src_1], every\n day [src_2, 3].' });
    expect(withIt).toMatchObject({ status: 'success', outputs: { page: { metaDescription: 'set' } } });
    expect(calls[0]!.metaDescription).toBe('Ships the same day, every day.');
    const without = await run(draft);
    expect(without.status).toBe('success');
    expect('metaDescription' in calls[1]!).toBe(false);
    expect('metaDescription' in (await run({ ...draft, metaDescription: ' [src_1] ' })).outputs.page).toBe(false);
    expect('metaDescription' in calls[2]!).toBe(false);
    expect(calls[0]!.pageId).toBe(calls[1]!.pageId);
    expect(String(calls[0]!.pageId)).toMatch(/^page:publish:b-1:/);
  });
});
