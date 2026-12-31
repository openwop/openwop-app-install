/**
 * feature.cms.nodes — the CMS feature node pack over `ctx.features.cms` (ADR
 * 0064 Phase 3 / RFC 0103). Proves `get-page` reads a published page resolved
 * for a target locale (exact → family → base) over the feature surface, that
 * `translate-section` drafts an overlay via the run-scoped provider, and the
 * capability-missing backstops. Drives the node functions directly against a ctx
 * built from the real host bundle — the get-page path reads the seeded
 * SYSTEM-SITE home (host:site / host-site / home), whose hero carries es/pt-BR
 * overlays, so locale resolution is observable end-to-end.
 *
 * Sabotage-witnessed (grade-tests wave 16, w16g4-n-*): serving an undeclared locale, ignoring
 * the requested locale, or ignoring a withheld (`draft`) locale in the surface/localizePage
 * reds the three get-page cases; a wrapper that reports refusals as success (or fails on
 * everything) reds the CMS2-B4 trio; dropping the repair gate, the error-fed assistant turn,
 * the empty-input short-circuit or the callAI capability check reds its case; a prompt that
 * does not name the target language reds the translate case.
 * CEILING: boots `createApp` — the get-page path reads the seeded system site through the
 * registered host surface bundle, which only app boot composes.
 */

import { registerPageCheckRunner } from '../src/host/pageCheckPort.js';
import { runPageChecks } from '../src/features/publishing/pageChecks.js';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createComponent, publishComponent, updateComponent } from '../src/features/cms/componentService.js';
import { listApprovals } from '../src/host/approvalService.js';
import { buildHostSurfaceBundle } from '../src/host/inMemorySurfaces.js';
import { DEFAULT_HERO_HEADINGS, SYSTEM_SITE_ORG, SYSTEM_SITE_SLUG, SYSTEM_SITE_TENANT } from '../src/host/systemSite.js';
import {
  createPage, getContentLanguageSettings, getPage, transitionPage, getPublishedBySlug, localizePage, setLocalePublishState, updateContentLanguageSettings,
} from '../src/features/cms/cmsService.js';

interface NodeSection { sectionId: string; sectionType: string; data: Record<string, unknown>; localizations?: unknown }
interface NodeResult {
  status: 'success' | 'failed';
  outputs: {
    page?: { sections: NodeSection[] } | null;
    locale?: string | null;
    overlay?: Record<string, unknown>;
    targetLocale?: string;
    updated?: boolean;
    pages?: { pageId: string; title: string }[]; pageIds?: string[]; found?: number; truncated?: boolean;
    clear?: boolean; toFix?: number; unknown?: number; version?: number; results?: { id: string; level: string }[];
    pageId?: string; draftOf?: string; created?: boolean; added?: boolean; sectionId?: string;
    titleResult?: string; releaseId?: string; state?: string; release?: { name: string; state: string } | null; components?: { ref: string; name: string; data: Record<string, unknown> }[]; descriptionResult?: string;
  };
  error?: { code: string };
}
type NodeFn = (ctx: unknown) => Promise<NodeResult>;
interface CmsPack { getPage: NodeFn; translateSection: NodeFn; updateSectionDraft: NodeFn; submitPage: NodeFn; findPages: NodeFn; openLiveDraft: NodeFn; addSection: NodeFn; setPageSeo: NodeFn; createRelease: NodeFn; addToRelease: NodeFn; getRelease: NodeFn; submitRelease: NodeFn; listComponents: NodeFn; runPageChecks: NodeFn; nodes: Record<string, NodeFn> }
interface AiCall { messages: Array<{ role: string; content: string }> }
let pack: CmsPack;
let server: http.Server;

// hero overlays seeded in host/systemSite.ts (assert real locale resolution).
const PT_HEADING = DEFAULT_HERO_HEADINGS['pt-BR'];
const EN_HEADING = DEFAULT_HERO_HEADINGS.en;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', res); });
  // @ts-expect-error — untyped .mjs pack module (loaded the way the runtime does)
  pack = await import('../../../packs/feature.cms.nodes/index.mjs');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const ctxFor = (inputs: Record<string, unknown>, callAI?: unknown) => ({
  inputs,
  features: buildHostSurfaceBundle({ tenantId: SYSTEM_SITE_TENANT }).features,
  ...(callAI ? { callAI } : {}),
});

const heroHeading = (page: NodeResult['outputs']['page']): unknown =>
  page?.sections.find((s) => s.sectionType === 'hero')?.data.heading;

describe('feature.cms.nodes', () => {
  // UX_UPGRADE-content R2 (CMS2-B2) — this test USED TO assert that asking for
  // `pt-BR` returned `locale:'pt-BR'` and the Portuguese hero, and it passed
  // because the surface hand-rolled its resolution with a bare `resolveSection`
  // instead of `localizePage`. It was pinning a DIVERGENCE: the system-site org
  // has never declared `supportedLocales` (default `[]`), so a real visitor
  // sending `Accept-Language: pt-BR` gets the ENGLISH page. The AI lane was the
  // only consumer being served the Portuguese — and being told, in the field a
  // model trusts, that `pt-BR` was the locale it got.
  //
  // CORRECTED (review CMS2-R4): the surface-vs-`localizePage` comparison below
  // is DOCUMENTATION, not the check. Since the fix IS `localizePage(hit.page,
  // …)` with the same inputs, both sides move together — a bug inside
  // `localizePage` is invisible to it. The discriminating assertion is the
  // absolute `toBe('en')` pin, which an earlier version of this comment
  // dismissed as "weaker". Keep both: the pin discriminates, the comparison
  // states the invariant the pin exists to protect.
  it('get-page agrees with the delivery lane for an UNDECLARED locale', async () => {
    const page = await getPublishedBySlug(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, SYSTEM_SITE_SLUG);
    const settings = await getContentLanguageSettings(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG);
    expect(settings.supportedLocales).not.toContain('pt-BR'); // the precondition this test rests on
    const delivered = localizePage(page!.page, 'pt-BR', settings);

    const out = await pack.getPage(ctxFor({ orgId: SYSTEM_SITE_ORG, slug: SYSTEM_SITE_SLUG, locale: 'pt-BR' }));
    expect(out.status).toBe('success');
    // The locale the model is told it got is the one actually negotiated…
    expect(out.outputs.locale).toBe(delivered.locale);
    // …and the body is the one a visitor asking for pt-BR would be served.
    expect(heroHeading(out.outputs.page)).toBe(
      delivered.page.sections.find((s) => s.type === 'hero')?.data.heading,
    );
    expect(out.outputs.locale).toBe('en');
    // The surface never leaks the per-locale overlays.
    expect(out.outputs.page?.sections.length).toBeGreaterThan(0);
    for (const s of out.outputs.page?.sections ?? []) expect(s.localizations).toBeUndefined();
  });

  it('…and serves the pt-BR overlay once the org DECLARES pt-BR', async () => {
    // The other polarity: without this, the assertion above is satisfied by a
    // surface that can never return a non-base locale at all.
    await updateContentLanguageSettings(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, { supportedLocales: ['pt-BR'] }, 'test');
    try {
      const out = await pack.getPage(ctxFor({ orgId: SYSTEM_SITE_ORG, slug: SYSTEM_SITE_SLUG, locale: 'pt-BR' }));
      expect(out.outputs.locale).toBe('pt-BR');
      expect(heroHeading(out.outputs.page)).toBe(PT_HEADING);
    } finally {
      await updateContentLanguageSettings(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, { supportedLocales: [] }, 'test');
    }
  });

  it('withholds a locale held at `draft` — the AI lane is not a bypass', async () => {
    // CMS2-B2 proper: ADR 0205 D2 tells an admin the locale is held back from
    // DELIVERY. It was held back from visitors and served to models.
    await updateContentLanguageSettings(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, { supportedLocales: ['pt-BR'] }, 'test');
    try {
      const page = await getPublishedBySlug(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, SYSTEM_SITE_SLUG);
      await setLocalePublishState(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page!.page.pageId, 'pt-BR', 'draft', 'test');
      const out = await pack.getPage(ctxFor({ orgId: SYSTEM_SITE_ORG, slug: SYSTEM_SITE_SLUG, locale: 'pt-BR' }));
      expect(out.outputs.locale).toBe('en');
      expect(heroHeading(out.outputs.page)).toBe(EN_HEADING);
    } finally {
      const page = await getPublishedBySlug(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, SYSTEM_SITE_SLUG);
      if (page) await setLocalePublishState(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page.page.pageId, 'pt-BR', 'published', 'test');
      await updateContentLanguageSettings(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, { supportedLocales: [] }, 'test');
    }
  });

  it('get-page falls back to base when no locale is requested', async () => {
    const out = await pack.getPage(ctxFor({ orgId: SYSTEM_SITE_ORG, slug: SYSTEM_SITE_SLUG }));
    expect(out.status).toBe('success');
    expect(heroHeading(out.outputs.page)).toBe(EN_HEADING);
  });

  it('get-page returns a null page for an unknown slug', async () => {
    const out = await pack.getPage(ctxFor({ orgId: SYSTEM_SITE_ORG, slug: 'does-not-exist' }));
    expect(out.status).toBe('success');
    expect(out.outputs.page).toBeNull();
  });

  it('translate-section drafts an overlay from base data via the run-scoped provider', async () => {
    const calls: AiCall[] = [];
    const callAI = async (req: AiCall) => {
      calls.push(req);
      return { content: '```json\n{"heading":"Olá mundo","ctaLabel":"Começar"}\n```' };
    };
    const out = await pack.translateSection(ctxFor(
      { data: { heading: 'Hello world', ctaLabel: 'Get started' }, targetLocale: 'pt-BR' },
      callAI,
    ));
    expect(out.status).toBe('success');
    expect(out.outputs.targetLocale).toBe('pt-BR');
    expect(out.outputs.overlay).toEqual({ heading: 'Olá mundo', ctaLabel: 'Começar' });
    // The prompt names the target language and carries the base JSON.
    const prompt = calls[0]!.messages[0]!.content;
    expect(prompt).toContain('Hello world');
    // The prompt NAMES the target language (Intl display name — `Brazilian Portuguese` or
    // `Portuguese (Brazil)` depending on ICU) next to the tag, not just the tag.
    expect(prompt).toMatch(/Portuguese.*\(pt-BR\)/);
  });

  it('translate-section fails closed without a targetLocale', async () => {
    const out = await pack.translateSection(ctxFor({ data: { heading: 'x' } }, async () => ({ content: '{}' })));
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('validation_error');
  });

  // ── CMS2-B4: a REFUSAL is not a success ──────────────────────────────────
  // The surface answers `{updated:false, reason}` / `{submitted:false, reason}`
  // for a page or section that isn't there. Both wrappers used to hand that
  // straight back under `status:'success'`, with `reason` not even declared in
  // pack.json's outputs — so a chain could not branch on it even deliberately.
  // The CHAT lane already returned a tool error for exactly this; the node lane
  // was left behind, and a run's terminal output claimed a translation had been
  // written and submitted for review when nothing had been written and no
  // approval row existed.

  it('update-section-draft FAILS on a refusal instead of reporting success', async () => {
    const out = await pack.updateSectionDraft(ctxFor({
      orgId: SYSTEM_SITE_ORG, pageId: 'page:does-not-exist', sectionId: 's1', data: { heading: 'x' },
    }));
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('not_found');
    // The reason rides the ERROR CODE, asserted above — NOT `outputs`, which
    // `tarballLoader` discards on a non-success return. The first version of
    // this test asserted `outputs.updated === false` and passed only because it
    // calls the raw pack function rather than the registered NodeModule: green
    // against an artifact no chain ever runs.
  });

  // ADR 1377 item 27. Sabotage: drop `toCheck` from the step's result.
  it('store-draft-pages names the texts it kept past a limit and the items it had no room for', async () => {
    const items = Array.from({ length: 32 }, (_, i) => ({ q: `Q${i}`, a: 'A' }));
    const out = await pack.nodes['feature.cms.nodes.store-draft-pages']!({ runId: 'run-1377', nodeId: 'step', ...ctxFor({
      orgId: SYSTEM_SITE_ORG, pages: [{ key: 'a', title: 'Fits', sections: [{ type: 'richText', data: { text: 'T' } }] }, { key: 'b', title: 'Questions', sections: [{ type: 'faq', data: { heading: 'x'.repeat(201), items } }] }],
    }) });
    expect(out.status).toBe('success');
    expect((out.outputs as { toCheck?: unknown }).toCheck).toEqual([expect.objectContaining({
      title: 'Questions', longTexts: [{ field: 'heading', length: 201, max: 200 }], itemsLeftOut: [expect.objectContaining({ field: 'items', count: 32, max: 20 })],
    })]);
  });

  // ADR 1377 item 27. Sabotage: let the refusal of one translation end the step.
  it('store-translations names a translation that is too long and stores the others', async () => {
    const page = await createPage({
      tenantId: SYSTEM_SITE_TENANT, orgId: SYSTEM_SITE_ORG, title: 'Two languages', createdBy: 'test',
      sections: [{ type: 'hero', data: { heading: 'base' } }],
    });
    const sectionId = page.sections[0]!.sectionId;
    const toggle = getToggleDefault('cms-localization')!;
    await saveConfig({ ...toggle, status: 'on' }, 'test');
    onTestFinished(async () => { await saveConfig({ ...toggle, status: 'off' }, 'test'); });
    const out = await pack.nodes['feature.cms.nodes.store-translations']!(ctxFor({
      orgId: SYSTEM_SITE_ORG, pageId: page.pageId, translations: [{ locale: 'es', sectionId, data: { heading: 'x'.repeat(201) } }, { locale: 'fr', sectionId, data: { heading: 'Bonjour' } }],
    }));
    expect(out).toMatchObject({ status: 'success', outputs: { translated: [{ locale: 'fr', sections: 1 }], failed: [{ locale: 'es', sectionId, reason: 'too_long' }], complete: false } });
  });

  it('submit-page FAILS on a refusal instead of reporting a review that never queued', async () => {
    const out = await pack.submitPage(ctxFor({ orgId: SYSTEM_SITE_ORG, pageId: 'page:does-not-exist' }));
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('not_found');
  });

  it('update-section-draft still SUCCEEDS on a real write (the negative control)', async () => {
    // Without this the two arms above are satisfied by a wrapper that fails on
    // everything. Uses a fresh draft page so the write genuinely lands.
    const page = await createPage({
      tenantId: SYSTEM_SITE_TENANT, orgId: SYSTEM_SITE_ORG, title: 'Node write control',
      sections: [{ type: 'hero', data: { heading: 'base' } }], createdBy: 'test',
    });
    const out = await pack.updateSectionDraft(ctxFor({
      orgId: SYSTEM_SITE_ORG, pageId: page.pageId, sectionId: page.sections[0]!.sectionId, data: { heading: 'patched' },
    }));
    expect(out.status).toBe('success');
    expect(out.outputs.updated).toBe(true);
  });

  // ADR 1369 D1 — the steps the content chains are built from.
  const draftPage = (title: string, tags: string[] = []) => createPage({
    tenantId: SYSTEM_SITE_TENANT, orgId: SYSTEM_SITE_ORG, title, tags,
    sections: [{ type: 'hero', data: { heading: 'base' } }], createdBy: 'test',
  });
  const inRun = (inputs: Record<string, unknown>) => ({ ...ctxFor({ orgId: SYSTEM_SITE_ORG, ...inputs }), runId: 'run-1369', nodeId: 'step' });

  it('find-pages filters by tag and status, and says when more matched', async () => {
    const a = await draftPage('Find A', ['find-me']);
    const b = await draftPage('Find B', ['find-me']);
    const all = await pack.findPages(inRun({ tag: 'find-me', status: 'draft' }));
    expect(new Set(all.outputs.pageIds)).toEqual(new Set([a.pageId, b.pageId]));
    expect(all.outputs.truncated).toBe(false);
    const one = await pack.findPages(inRun({ tag: 'find-me', limit: 1 }));
    expect(one.outputs).toMatchObject({ found: 2, truncated: true });
    expect(one.outputs.pages).toHaveLength(1);
    expect((await pack.findPages(inRun({ tag: 'find-me', notEditedInDays: 1 }))).outputs.found).toBe(0);
    expect((await pack.findPages(inRun({ tag: 'find-me', status: 'published' }))).outputs.found).toBe(0);
  });

  it('add-section adds once however often it is delivered, and never touches a live page', async () => {
    const page = await draftPage('Add');
    const input = { pageId: page.pageId, type: 'cta', data: { heading: 'More', label: 'Go', url: '/go' } };
    const first = await pack.addSection(inRun(input));
    expect(first.status, JSON.stringify(first)).toBe('success');
    const again = await pack.addSection(inRun(input));
    expect(again.outputs.sectionId).toBe(first.outputs.sectionId);
    const stored = await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page.pageId);
    expect(stored?.sections.map((s) => s.type)).toEqual(['hero', 'cta']);
    expect((await pack.addSection(inRun({ ...input, key: 'x', afterSectionId: 'sec:none' }))).error?.code).toBe('section_not_found');
    expect((await pack.addSection(inRun({ ...input, pageId: 'page:none' }))).error?.code).toBe('not_found');
    await transitionPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page.pageId, 'publish', 'test');
    await expect(pack.addSection(inRun({ ...input, key: 'live' }))).rejects.toThrow(/DRAFT/);
  });

  it('open-live-draft gives one draft per live page, and set-page-seo refuses that draft', async () => {
    const page = await draftPage('Live');
    await transitionPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page.pageId, 'publish', 'test');
    const opened = await pack.openLiveDraft(inRun({ pageId: page.pageId }));
    expect(opened.outputs).toMatchObject({ draftOf: page.pageId, created: true });
    expect((await pack.openLiveDraft(inRun({ pageId: page.pageId }))).outputs).toMatchObject({ pageId: opened.outputs.pageId, created: false });
    await expect(pack.setPageSeo(inRun({ pageId: opened.outputs.pageId, title: 'T' }))).rejects.toMatchObject({ code: 'conflict' });
    await expect(pack.setPageSeo(inRun({ pageId: page.pageId, title: 'T' }))).rejects.toMatchObject({ code: 'conflict' });
  });

  it('set-page-seo keeps what is there unless told to replace it, and says which', async () => {
    const page = await draftPage('Seo');
    expect((await pack.setPageSeo(inRun({ pageId: page.pageId, title: 'First' }))).outputs).toEqual({ titleResult: 'set', descriptionResult: 'none' });
    expect((await pack.setPageSeo(inRun({ pageId: page.pageId, title: 'Second', description: 'About' }))).outputs).toEqual({ titleResult: 'kept', descriptionResult: 'set' });
    expect((await pack.setPageSeo(inRun({ pageId: page.pageId, title: 'Second', replace: true }))).outputs.titleResult).toBe('set');
    expect((await pack.setPageSeo(inRun({ pageId: page.pageId }))).error?.code).toBe('validation_error');
  });

  // ADR 1366 P6. Sabotage: drop `needReleases` from one method; make up a new id each time.
  it('a run prepares a release and sends it for one review; it can never publish it', async () => {
    const a = await draftPage('Release A');
    const b = await draftPage('Release B');
    await expect(pack.createRelease(inRun({ name: 'Off' }))).rejects.toMatchObject({ code: 'host_capability_disabled' });
    const toggle = getToggleDefault('cms-site-releases')!;
    await saveConfig({ ...toggle, status: 'on' }, 'test');
    try {
      const made = await pack.createRelease(inRun({ name: 'Autumn' }));
      const releaseId = made.outputs.releaseId;
      expect((await pack.createRelease(inRun({ name: 'Autumn' }))).outputs.releaseId).toBe(releaseId);
      const added = await pack.addToRelease(inRun({ releaseId, pageIds: [a.pageId, b.pageId] }));
      expect(added.outputs).toMatchObject({ state: 'draft', items: [{ kind: 'new-page' }, { kind: 'new-page' }], problems: [] });
      expect((await pack.submitRelease(inRun({ releaseId }))).outputs.state).toBe('in_review');
      expect((await pack.submitRelease(inRun({ releaseId }))).outputs.state, 'delivered twice').toBe('in_review');
      expect((await pack.getRelease(inRun({ releaseId }))).outputs.release).toMatchObject({ name: 'Autumn', state: 'in_review' });
      const review = (await listApprovals(SYSTEM_SITE_TENANT, 'pending')).filter((x) => x.releaseId === releaseId);
      expect(review).toHaveLength(1);
      expect(review[0]!.submitters ?? [], 'a run is not a person').toEqual([]);
      expect((await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, a.pageId))?.status).toBe('draft');
      expect(Object.keys(pack.nodes).filter((k) => /publish/.test(k))).toEqual([]);
    } finally { await saveConfig({ ...toggle, status: 'off' }, 'test'); }
  });

  // Sabotage: `clear` ignores `unknown`; `clear` ignores `fix`; a failed run reads as no findings; the read keeps its result.
  it('run-page-checks says what stands in the way, and never calls an unmade check a pass', async () => {
    const page = await draftPage('Checked');
    const first = await pack.runPageChecks(inRun({ pageId: page.pageId }));
    expect(first.status).toBe('success');
    expect(first.outputs.results!.length).toBeGreaterThan(0);
    expect((await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page.pageId))?.checks, 'a read keeps nothing on the page').toBeUndefined();
    await expect(pack.runPageChecks(inRun({ pageId: 'page-gone' }))).rejects.toMatchObject({ code: 'not_found' });

    const answers = async (levels: string[]): Promise<NodeResult> => {
      registerPageCheckRunner(async () => ({ version: 3, at: 'now', results: levels.map((level, n) => ({ id: `c${n}`, level: level as 'ok', key: 'k' })) }));
      return pack.runPageChecks(inRun({ pageId: page.pageId }));
    };
    try {
      expect((await answers(['ok', 'warn'])).outputs).toMatchObject({ clear: true, toFix: 0, unknown: 0, version: 3 });
      expect((await answers(['ok', 'unknown'])).outputs).toMatchObject({ clear: false, unknown: 1 });
      expect((await answers(['ok', 'fix'])).outputs).toMatchObject({ clear: false, toFix: 1 });
      registerPageCheckRunner(async () => { throw new Error('down'); });
      expect(await pack.runPageChecks(inRun({ pageId: page.pageId }))).toMatchObject({ status: 'failed', error: { code: 'page_not_checked' } });
    } finally { registerPageCheckRunner(runPageChecks); }
  });

  // ADR 1365. Sabotage: list the design still being edited; list retired ones; drop the toggle check.
  it('a run finds the published components and places one with its own words', async () => {
    const title = (label: string) => ({ tree: { id: 'box', part: 'box', children: [{ id: 'title', part: 'heading', field: 'title' }] }, fields: [{ key: 'title', label, kind: 'text' }], variants: [] });
    const by = { userId: 'u-1', mayDesign: async () => true };
    const make = (name: string) => createComponent(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, { name, design: title('Title') }, by);
    const card = await make('Card');
    await make('Never published');
    const old = await make('Old');
    const live = await publishComponent(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, card.componentId, card.revision, by);
    await updateComponent(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, card.componentId, { design: title('Still being edited') }, live.revision, by);
    const oldLive = await publishComponent(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, old.componentId, old.revision, by);
    await updateComponent(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, old.componentId, { retired: true }, oldLive.revision, by);
    await expect(pack.listComponents(inRun({}))).rejects.toMatchObject({ code: 'host_capability_disabled' });
    const toggle = getToggleDefault('cms-components')!;
    await saveConfig({ ...toggle, status: 'on' }, 'test');
    try {
      const found = (await pack.listComponents(inRun({}))).outputs.components!;
      expect(found.map((c) => c.name)).toEqual(['Card']);
      expect(found[0]).toMatchObject({ ref: card.componentId, version: 1, fields: [{ key: 'title', label: 'Title' }] });
      const page = await draftPage('Built by a run');
      const data = { ...found[0]!.data, items: [{ texts: [{ key: 'title', text: 'From the run' }] }] };
      expect((await pack.addSection(inRun({ pageId: page.pageId, type: 'component', data }))).status).toBe('success');
      expect((await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, page.pageId))?.sections.at(-1)).toMatchObject({ type: 'component', data });
    } finally { await saveConfig({ ...toggle, status: 'off' }, 'test'); }
  });

  it('throws host_capability_missing when ctx.features.cms is absent', async () => {
    await expect(pack.getPage({ inputs: { slug: 'home' }, features: {} }))
      .rejects.toMatchObject({ code: 'host_capability_missing', capability: 'host.sample.cms' });
  });

  it('throws host_capability_missing (aiProviders) when ctx.callAI is absent', async () => {
    await expect(pack.translateSection({ inputs: { data: {}, targetLocale: 'pt-BR' }, features: {} }))
      .rejects.toMatchObject({ code: 'host_capability_missing', capability: 'host.aiProviders' });
  });
});

// ── ADR 0592 §7 (CMSLWF-4): invalid model output is a TYPED failure with ONE
// bounded error-fed repair — never success-with-empty. The old node returned
// `status:'success'` with `overlay:{}` for garbage, and the failure surfaced
// one node LATE as the store node's `empty` (misattributed locus).
describe('translate-section — typed failure + one bounded repair (ADR 0592 §7)', () => {
  it('repairs once on garbage, then succeeds when the repair lands', async () => {
    const calls: AiCall[] = [];
    const callAI = async (req: AiCall) => {
      calls.push(req);
      return calls.length === 1
        ? { content: 'I would be happy to translate that for you!' }
        : { content: '{"heading":"Olá"}' };
    };
    const out = await pack.translateSection(ctxFor({ data: { heading: 'Hi' }, targetLocale: 'pt-BR' }, callAI));
    expect(out.status).toBe('success');
    expect(out.outputs.overlay).toEqual({ heading: 'Olá' });
    expect(calls.length).toBe(2);
    // The repair message is ERROR-FED: it carries the bad completion back.
    const repairMessages = calls[1]!.messages;
    expect(repairMessages.some((m) => m.role === 'assistant' && /happy to translate/.test(m.content))).toBe(true);
  });

  it('fails TYPED (invalid_model_output) when the repair also returns garbage — exactly two calls, then honest failure', async () => {
    const calls: unknown[] = [];
    const callAI = async (req: unknown) => { calls.push(req); return { content: 'still not JSON' }; };
    const out = await pack.translateSection(ctxFor({ data: { heading: 'Hi' }, targetLocale: 'pt-BR' }, callAI));
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('invalid_model_output');
    expect(calls.length).toBe(2); // initial + ONE repair, bounded
  });

  it('empty INPUT data returns an empty overlay without any provider call (nothing to translate ≠ failure)', async () => {
    const calls: unknown[] = [];
    const callAI = async (req: unknown) => { calls.push(req); return { content: '{}' }; };
    const out = await pack.translateSection(ctxFor({ data: {}, targetLocale: 'pt-BR' }, callAI));
    expect(out.status).toBe('success');
    expect(out.outputs.overlay).toEqual({});
    expect(calls.length).toBe(0);
  });
});
