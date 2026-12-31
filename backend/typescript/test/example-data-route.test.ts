/**
 * SEED-RS-2 — example-data route wiring (ADR 0292).
 *
 * Locks the streaming + gating wiring the unit tests can't reach:
 *   - `POST /example-data/run` with `Accept: application/x-ndjson` STREAMS one
 *     `{type:'step'}` line per seeder then a `{type:'summary'}` line;
 *   - the same route WITHOUT that Accept returns the aggregate JSON;
 *   - `POST /example-data/provision-demo` is superadmin-gated (403 `forbidden`
 *     with the requireSuperadmin message for an authenticated non-superadmin).
 *
 * Tracker: TST-DBA-1. Red when: the per-step `write({type:'step'})` is dropped,
 * the summary line reports `success:false`, `wantsStream` answers true without
 * the ndjson Accept, or `requireSuperadmin` is removed from provision-demo
 * (probes w70g2-edr-step / -summary / -json / -superadmin).
 *
 * ADR 1377 item 27 — the second suite loads ALL example data with every feature on, removes it
 * and loads it again, and asks the publish check about every page and template the app ships.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createApp } from '../src/index.js';
import type { RunResult, StepResult } from '../src/host/exampleDataSeeders.js';
import { createOrg, listOrgs } from '../src/host/accessControlService.js';
import { AGENCY_OPS_DEMO_CLIENTS } from '../src/features/campaign-ops/demoAgencyOpsSeed.js';
import { blockersToday, createPage, listPages, resolveSharedRefs, updateContentLanguageSettings, type Page } from '../src/features/cms/cmsService.js';
import { processScheduledPublishes } from '../src/features/cms/publishSweep.js';
import { PAGE_TEMPLATES } from '../src/features/cms/pageTemplates.js';
import { dressed, SECTION_LOOKS, type SectionLook } from '../src/features/cms/sectionLooks.js';
import { FUNNEL_TEMPLATE_IDS, stepSections, TEMPLATE_STEPS } from '../src/features/funnels/templates.js';
import { TEMPLATE_COPY, TEMPLATE_LOCALES } from '../src/features/funnels/templateCopy.js';
import { ensureComparisonPage } from '../src/host/comparisonPage.js';
import { ensureFeaturesPage } from '../src/host/featuresPage.js';
import { ensureMarketingContentPages, MARKETING_CONTENT_PAGE_SPECS } from '../src/host/marketingContentPages.js';
import { ensureMarketingLegalPages } from '../src/host/marketingLegalPages.js';
import { ensureSystemSite, SYSTEM_SITE_ORG, SYSTEM_SITE_TENANT } from '../src/host/systemSite.js';
import { ensureSystemSiteBlog, LAUNCH_POST_PAGE_ID } from '../src/host/systemSiteBlog.js';
import { DOCS, ensureSystemSiteDocs } from '../src/host/systemSiteDocs.js';
import { OpenwopError } from '../src/types.js';

type StreamLine = ({ type: 'step' } & StepResult) | { type: 'summary'; success: boolean; summary: RunResult['summary'] };

describe('example-data routes (streaming + provision gate)', () => {
  let server: http.Server;
  let BASE: string;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    // Cookie auth ON so a bearer-less request is an authenticated NON-superadmin
    // (exercises the provision-demo 403 gate), and no superadmin allowlist.
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    delete process.env.OPENWOP_FEATURE_TOGGLES_DEV_OPEN;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
    });
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
  });

  const runPath = '/host/openwop-app/example-data/run';
  const provisionPath = '/host/openwop-app/example-data/provision-demo';

  it('streams NDJSON (step lines + a summary) when Accept: application/x-ndjson', async () => {
    const res = await fetch(`${BASE}${runPath}`, {
      method: 'POST',
      headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ steps: ['demo-people'], expectedTenantId: 'default' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    const lines: StreamLine[] = (await res.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as StreamLine);
    const step = lines.find((l): l is { type: 'step' } & StepResult => l.type === 'step' && l.step === 'demo-people');
    expect(step).toBeDefined();
    expect(['created', 'skipped']).toContain(step?.action);
    const summary = lines.find((l): l is Extract<StreamLine, { type: 'summary' }> => l.type === 'summary');
    expect(summary?.success).toBe(true);
    expect(summary?.summary.total).toBe(1); // one step selected → one step run
  });

  it('returns aggregate JSON (not a stream) without the ndjson Accept', async () => {
    const res = await fetch(`${BASE}${runPath}`, {
      method: 'POST',
      headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' },
      body: JSON.stringify({ steps: ['demo-people'], expectedTenantId: 'default' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as RunResult;
    expect(body.results.map((r) => r.step)).toEqual(['demo-people']);
    expect(body.summary.total).toBe(1);
  });

  it('provision-demo denies an authenticated non-superadmin (403)', async () => {
    const res = await fetch(`${BASE}${provisionPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' }, // no bearer ⇒ anon cookie session
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('forbidden');
    expect(body.message).toContain('Demo-tenant provisioning requires a superadmin principal');
  });
});

/** What each page of the marketing example is meant to end as. */
const MARKETING_EXAMPLE = {
  about: 'published', blog: 'published', contact: 'draft, with a time', home: 'published', shop: 'published', wholesale: 'in_review',
};
/** Shipped pages that must NOT be ready: a person finishes them first. Each with its reason. */
const FOR_A_PERSON_TO_FINISH: Record<string, string> = {
  [LAUNCH_POST_PAGE_ID]: 'the launch post is seeded as a draft with notes only its author can answer; it is never published by the app',
};
/**
 * Not asked here, and why:
 * - playbooks: the app ships none; one is what an agency wrote itself, applied as a draft.
 * - the sections the picker starts with: words from the frontend's catalogs, asked in four
 *   languages by `publishChecks.test.ts` ("starts complete in shape, and cannot go live unedited").
 * - pages written by AI or a workflow, imported pages: not content the app ships; drafts.
 * - search titles and descriptions: the publish check does not read them.
 */

describe('all example data, with every feature on (ADR 1377 item 27)', () => {
  let server: http.Server;
  let BASE: string;
  const TENANT = 'default';
  const post = async (path: string, body: Record<string, unknown> = {}): Promise<RunResult> => {
    const res = await fetch(`${BASE}/host/openwop-app/example-data/${path}`, {
      method: 'POST', headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, expectedTenantId: TENANT }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    return JSON.parse(text) as RunResult;
  };
  const failed = (r: RunResult): string[] => r.results.filter((x) => x.action === 'error').map((x) => `${x.step}: ${x.message}`);
  const allPages = async (): Promise<Page[]> => (await Promise.all((await listOrgs(TENANT)).map((o) => listPages(TENANT, o.orgId)))).flat();
  const marketing = async (): Promise<Page[]> => (await allPages()).filter((p) => p.createdBy === 'demo:content-marketing');
  const asMeant = async (): Promise<void> => {
    expect(Object.fromEntries((await marketing()).map((p) => [p.slug, `${p.status}${p.scheduledPublishAt ? ', with a time' : ''}`]))).toEqual(MARKETING_EXAMPLE);
    const agency = (await allPages()).filter((p) => p.createdBy === 'demo:agency-ops');
    expect(agency.map((p) => p.status)).toEqual(AGENCY_OPS_DEMO_CLIENTS.map(() => 'published'));
    const home = (await marketing()).find((p) => p.slug === 'home');
    // The premise: the media step went first, so there IS a picture for the check to ask about.
    expect(home?.sections[0]?.data).toMatchObject({ imageToken: expect.any(String), alt: expect.stringMatching(/\w/) });
  };

  let first: RunResult;
  const before = process.env.OPENWOP_SUPERADMIN_TENANTS;
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SUPERADMIN_TENANTS = TENANT;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
    });
    first = await post('provision-demo'); // turns every example's feature on, then loads all of it
  }, 600_000);
  afterAll(async () => {
    if (before === undefined) delete process.env.OPENWOP_SUPERADMIN_TENANTS; else process.env.OPENWOP_SUPERADMIN_TENANTS = before;
    await new Promise<void>((res) => server.close(() => res()));
  });

  // Sabotage: take the description off the seeded hero picture (as it was).
  it('no step fails, and every page ends as it is meant to', async () => {
    expect(first.results.length).toBeGreaterThan(30);
    expect(failed(first)).toEqual([]);
    await asMeant();
  });

  it('removed and loaded again, it ends the same; loaded twice, nothing changes', async () => {
    expect(failed(await post('clear'))).toEqual([]);
    expect((await allPages()).filter((p) => p.createdBy.startsWith('demo:'))).toEqual([]);
    // A person takes longer than this test: a canvas made again within 30 seconds of the first
    // one, under the same key, reads as the first request still at work (`canvasSurface.ts`).
    const real = Date.now;
    const later = vi.spyOn(Date, 'now').mockImplementation(() => real() + 60_000);
    try { expect(failed(await post('run'))).toEqual([]); } finally { later.mockRestore(); }
    await asMeant();
    const ids = (await marketing()).map((p) => p.pageId).sort();
    expect(failed(await post('run'))).toEqual([]);
    expect((await marketing()).map((p) => p.pageId).sort()).toEqual(ids);
    await asMeant();
  }, 600_000);

  // Sabotage: a `[TODO: …]` in one language of a built-in page; a picture without a description
  // in a seed; a heading of 201 characters; drop the exception for the launch post; take the
  // description off one of its pictures; a note in one language of a funnel template.
  it('the publish check passes every page the app ships, and every template fits its fields', async () => {
    const ORG = (await createOrg({ tenantId: TENANT, name: 'Shipped content', createdBy: 'user:test' })).orgId;
    await updateContentLanguageSettings(TENANT, ORG, { baseLocale: 'en', supportedLocales: ['es', 'fr', 'pt-BR'] }, 'user:test');
    /** As a person would make this page today: nothing kept that is too long, and nothing live before. */
    let n = 0;
    const asked = async (sections: unknown[], baseLocale = 'en'): Promise<Array<{ rule: string; [k: string]: unknown }>> => {
      try {
        const page = await createPage({ tenantId: TENANT, orgId: ORG, title: 'Shipped', slug: `shipped-${n++}`, sections, baseLocale, createdBy: 'user:test' });
        return (await blockersToday(page)).map((b) => ({ ...b }));
      } catch (err) {
        if (!(err instanceof OpenwopError)) throw err;
        return [{ rule: 'not_accepted', message: err.message, ...err.details }];
      }
    };

    await Promise.all([ensureSystemSite(), ensureFeaturesPage(), ensureComparisonPage(), ensureMarketingContentPages(), ensureMarketingLegalPages(), ensureSystemSiteDocs(), ensureSystemSiteBlog()]);
    const builtIn = await listPages(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG);
    expect(builtIn.map((p) => p.slug)).toEqual(expect.arrayContaining(['home', 'features', 'compare', 'about', 'support', 'contact', ...DOCS.map((d) => d.slug)]));
    const example = (await allPages()).filter((p) => p.createdBy.startsWith('demo:'));
    expect(example.length).toBe(Object.keys(MARKETING_EXAMPLE).length + AGENCY_OPS_DEMO_CLIENTS.length);

    const found: Record<string, unknown> = {};
    const languages = new Set<string>();
    for (const page of [...builtIn, ...example]) {
      const { sections } = await resolveSharedRefs(page);
      for (const s of sections) for (const l of Object.keys(s.localizations ?? {})) languages.add(l);
      const wrong = await asked(sections);
      if (FOR_A_PERSON_TO_FINISH[page.pageId]) {
        expect(wrong.length, `${page.pageId} is ready: take it off the list`).toBeGreaterThan(0);
        expect(page.status, page.pageId).toBe('draft');
        for (const w of wrong) { expect(w, page.pageId).toMatchObject({ rule: 'todo' }); expect(w, 'a picture without a description is the app\'s to finish').not.toHaveProperty('words'); }
      } else if (wrong.length > 0) found[page.pageId] = wrong;
    }
    for (const spec of MARKETING_CONTENT_PAGE_SPECS) { // one of them is only seeded on a demo host
      const wrong = await asked(spec.sections);
      if (wrong.length > 0) found[`marketing ${spec.slug}`] = wrong;
    }
    // A funnel template marks its gaps with plain brackets, not with a note, so none may be refused.
    for (const locale of TEMPLATE_LOCALES) for (const id of FUNNEL_TEMPLATE_IDS) for (const [i, kind] of TEMPLATE_STEPS[id].entries()) {
      const wrong = await asked(stepSections(kind, TEMPLATE_COPY[locale][id][i]!, 'form:any'), locale);
      if (wrong.length > 0) found[`funnel ${locale} ${id} ${kind}`] = wrong;
    }
    expect(found).toEqual({});
    expect([...languages].sort()).toEqual(['es', 'fr', 'pt-BR']);

    // A page template and a look are for a person to finish: notes to replace and pictures to
    // describe are what they are made of. Being refused for anything else would be a fault.
    const alt = '[TODO: Say what the picture shows.]'; // a look holds no words: whoever uses it brings them
    const words = { alt, heading: 'Heading', text: 'Text', label: 'Go', url: '/', formId: 'form:any', columns: ['One', 'Two', 'Three'].map((title) => ({ title, alt })), plans: [{ name: 'One' }], items: [{ q: 'Q', a: 'A', quote: 'Q', name: 'N' }], rows: [{ label: 'R', cells: ['a', 'b'] }] };
    const looks = Object.entries(SECTION_LOOKS).flatMap(([group, of]) => (Object.entries(of) as Array<[string, SectionLook]>).map(([name, look]) => ({ name: `look ${group}/${name}`, sections: [dressed(look, words)] })));
    for (const t of [...PAGE_TEMPLATES.map((x) => ({ name: `template ${x.templateId}`, sections: x.sections })), ...looks]) {
      const other = (await asked([...t.sections])).filter((w) => w.rule !== 'todo');
      if (other.length > 0) found[t.name] = other;
    }
    expect(found).toEqual({});
  }, 300_000);

  // Last: it moves the example on in time. Nobody watches this happen.
  it('the example page with a time goes live when its time comes', async () => {
    await processScheduledPublishes(Date.now() + 8 * 86_400_000);
    expect((await marketing()).find((p) => p.slug === 'contact')?.status).toBe('published');
  });
});
