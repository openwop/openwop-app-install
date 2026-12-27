/**
 * ADR 0407 D3 — server-side entity prerender via the core content-section
 * registry. Pins the HONESTY invariant (no cloaking): the crawler resolver
 * returns EXACTLY what the anonymous public read returns — published +
 * publicRead types, LIVE rows only — so a draft or non-public entity can NEVER
 * appear in prerendered HTML. Plus: sectionHtml renders resolved items, chrome
 * fallback when unresolved, and the core registry is feature-pure.
 *
 * TST-DAA-4. Red when (sabotage-witnessed, wave 70): `readPublicEntities` stops
 * excluding drafts (`excludeDrafts`); the public gate stops requiring
 * `publicRead`; a publishing module imports `../entities/` directly.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { listPagesOf, resolveContentSection, __clearContentSectionResolvers } from '../src/host/contentDataSources.js';
import { sectionHtml } from '../src/features/publishing/sectionHtml.js';
import type { Section } from '../src/features/cms/cmsService.js';
import {
  createEntityType, updateEntityType, createEntity, getEntityType, publicRecordsStep,
} from '../src/host/contentKernel/entitiesService.js';
import { __grantorTokensForTest, resyncPublicAssetGrantor } from '../src/host/assetGrants.js';
import { publicAssetTokensForRecord, registerEntityAssetGrantProvider, registerEntityContentResolvers, readPublicEntities } from '../src/features/entities/publicRead.js';
import { createOrg } from '../src/host/accessControlService.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { prerenderPage, prerenderPageCached } from '../src/features/publishing/prerenderService.js';

const T = 'tenant-d3';
const ON = { status: 'on' as const, bucketUnit: 'tenant' as const };

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  registerToggleDefault({ id: 'entities', salt: 'entities', ...ON });
  registerToggleDefault({ id: 'entities-localization', salt: 'entities-localization-v1', status: 'off', bucketUnit: 'tenant' });
  await saveConfig({ id: 'entities', salt: 'entities', ...ON }, 'test');

  await createEntityType({
    tenantId: T, name: 'event', displayName: 'Event',
    fields: [
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'venue', label: 'Venue', type: 'string', required: false },
      { key: 'story', label: 'Story', type: 'longText', required: false },
    ],
    createdBy: 'u1',
  });
  await updateEntityType({ tenantId: T, name: 'event', patch: { status: 'published' }, actor: 'u1' });
  await updateEntityType({ tenantId: T, name: 'event', patch: { publicRead: true }, actor: 'u1' });
  await createEntity({ tenantId: T, typeName: 'event', entityId: 'ev-live', values: { name: 'Live Roast Fest', venue: 'The Roastery', story: 'First **words**.\n\n- One\n- <b>Two</b>' }, createdBy: 'u1' });
  await createEntity({ tenantId: T, typeName: 'event', entityId: 'ev-draft', values: { name: 'SECRET Draft Event' }, status: 'draft', createdBy: 'u1' });

  registerEntityContentResolvers();
});

const listSection = (): Section => ({
  sectionId: 'sec-el', type: 'entityList',
  data: { heading: 'Upcoming events', tenantId: T, typeName: 'event', titleField: 'name', bodyField: 'venue', limit: 10 },
});

describe('ADR 0407 D3 — server-side entity resolution (no cloaking)', () => {
  it('resolves LIVE rows only — a draft entity is never returned', async () => {
    const resolved = await resolveContentSection('entityList', listSection().data as Record<string, unknown>, { pageTenantId: T });
    expect(resolved).not.toBeNull();
    const titles = (resolved?.items ?? []).map((i) => i.title);
    expect(titles).toContain('Live Roast Fest');
    expect(titles).not.toContain('SECRET Draft Event');
    // Parity: the resolver output matches the anonymous public read exactly.
    const publicRead = await readPublicEntities({ tenantId: T, typeName: 'event', limit: 10 });
    expect(publicRead.entities.map((e) => String(e.values.name))).toEqual(titles);
  });

  it('a NON-public type resolves to null (nothing leaks to a crawler)', async () => {
    await createEntityType({ tenantId: T, name: 'secret', displayName: 'Secret', fields: [{ key: 'name', label: 'Name', type: 'string', required: true }], createdBy: 'u1' });
    await updateEntityType({ tenantId: T, name: 'secret', patch: { status: 'published' }, actor: 'u1' }); // published but NOT publicRead
    await createEntity({ tenantId: T, typeName: 'secret', entityId: 's1', values: { name: 'Top Secret' }, createdBy: 'u1' });
    const resolved = await resolveContentSection('entityList', { tenantId: T, typeName: 'secret', titleField: 'name', limit: 10 }, { pageTenantId: T });
    // The gate 404s, the (non-essential) resolver catch degrades to chrome: null, never the row.
    expect(resolved).toBeNull();
  });

  it('sectionHtml renders resolved items into semantic HTML, escaping content', async () => {
    const resolved = await resolveContentSection('entityList', listSection().data as Record<string, unknown>, { pageTenantId: T });
    expect(resolved).not.toBeNull();
    const html = sectionHtml(listSection(), { assetBase: 'https://app.test', resolvedSections: { 'sec-el': resolved ?? { items: [] } } });
    expect(html).toContain('<ul>');
    expect(html).toContain('<h3>Live Roast Fest</h3>');
    expect(html).toContain('<p>The Roastery</p>');
    expect(html).not.toContain('SECRET Draft Event');
  });

  it('a long text is paragraphs on the record and its first words in a list (ADR 1367 D2)', async () => {
    const list = { ...listSection().data, bodyField: 'story' };
    const detail: Section = { sectionId: 'd', type: 'entityDetail', data: { tenantId: T, typeName: 'event', entityId: 'ev-live', titleField: 'name', bodyField: 'story' } };
    expect((await resolveContentSection('entityList', list, { pageTenantId: T }))?.items[0]).toEqual({ title: 'Live Roast Fest', body: 'First words.' });
    const resolved = await resolveContentSection('entityDetail', detail.data as Record<string, unknown>, { pageTenantId: T });
    const html = sectionHtml(detail, { assetBase: 'https://app.test', resolvedSections: { d: resolved ?? { items: [] } } });
    expect(html).toContain('<p>First <strong>words</strong>.</p>\n<ul><li>One</li><li>&lt;b&gt;Two&lt;/b&gt;</li></ul>');
  });

  it('sectionHtml falls back to chrome when a section is unresolved (existing degradation)', () => {
    const html = sectionHtml(listSection(), { assetBase: 'https://app.test' });
    expect(html).toBe('<section>\n<h2 id="upcoming-events">Upcoming events</h2>\n</section>'); // R2-D10 — stable anchor ids
  });
});

describe('ADR 0407 D3 — end-to-end prerender (real crawler HTML)', () => {
  it('the prerendered page HTML contains the LIVE entity title + a JSON-LD ItemList, never the draft', async () => {
    const org = await createOrg({ tenantId: T, createdBy: 'u1', name: 'Solstice' });
    const page = await createPage({
      tenantId: T, orgId: org.orgId, title: 'Events', slug: 'events', createdBy: 'u1',
      sections: [
        { type: 'hero', data: { heading: 'Our events' } },
        { type: 'entityList', data: { heading: 'Upcoming', tenantId: T, typeName: 'event', titleField: 'name', bodyField: 'venue', limit: 10 } },
      ],
    });
    await transitionPage(T, org.orgId, page.pageId, 'publish', 'u1');

    const result = await prerenderPage(org.orgId, 'events', 'https://app.test', null);
    expect(result).not.toBeNull();
    const html = result?.html ?? '';
    // Server-rendered entity content (the SEO payoff) — live only.
    expect(html).toContain('<h3>Live Roast Fest</h3>');
    expect(html).toContain('The Roastery');
    expect(html).not.toContain('SECRET Draft Event');
    // JSON-LD ItemList for the collection.
    expect(html).toContain('"@type":"ItemList"');
    expect(html).toContain('"name":"Live Roast Fest"');
  });
});

// ADR 1367 D3. Red when: a filter is ignored or compared as text, the page number is not
// read, an unsafe link is drawn, a draft's picture is granted, or the pages stop being links.
describe('ADR 1367 D3 — lists people would choose', () => {
  const section = (data: Record<string, unknown>): Section => ({
    sectionId: 'sec:talks', type: 'entityList',
    data: { tenantId: T, typeName: 'talk', titleField: 'name', sortKey: 'name', sortDir: 'asc', ...data },
  });
  const draw = async (data: Record<string, unknown>, ctx: { listPage?: number; locale?: string } = {}): Promise<string> => {
    const s = section(data);
    const r = await resolveContentSection('entityList', s.data as Record<string, unknown>, { pageTenantId: T, ...ctx });
    return sectionHtml(s, { assetBase: 'https://app.test', ...(r ? { resolvedSections: { 'sec:talks': r } } : {}) }) ?? 'null';
  };
  beforeAll(async () => {
    await createEntityType({ tenantId: T, name: 'talk', displayName: 'Talk', createdBy: 'u1', fields: [
      { key: 'name', label: 'Name', type: 'string', required: true }, { key: 'day', label: 'Day', type: 'date', required: false },
      { key: 'seats', label: 'Seats', type: 'number', required: false }, { key: 'open', label: 'Open', type: 'boolean', required: false },
      { key: 'photo', label: 'Photo', type: 'media', required: false }, { key: 'url', label: 'Link', type: 'string', required: false },
    ] });
    await updateEntityType({ tenantId: T, name: 'talk', patch: { status: 'published', publicRead: true }, actor: 'u1' });
    const rows: Array<Record<string, unknown>> = [
      { name: 'Ants', day: '2027-03-04', seats: 1200, open: true, photo: 'tok-a', url: '/talks/ants' },
      { name: 'Bees', seats: 3, open: true, url: 'javascript:alert(1)' }, { name: 'Cats', seats: 3, open: false },
    ];
    for (const [i, values] of rows.entries()) await createEntity({ tenantId: T, typeName: 'talk', entityId: `t${i}`, values, createdBy: 'u1' });
    await createEntity({ tenantId: T, typeName: 'talk', entityId: 'hidden', values: { name: 'Draft', photo: 'tok-draft' }, status: 'draft', createdBy: 'u1' });
  });

  it('shows the picture, the details in the reader\'s language, and a link only when it is safe', async () => {
    const html = await draw({ layout: 'rows', imageField: 'photo', linkField: 'url', metaFields: ['day', 'seats', 'photo'] }, { locale: 'fr' });
    expect(html).toContain('<h3><a href="/talks/ants">Ants</a></h3>');
    expect(html).toMatch(/<img src="[^"]*tok-a[^"]*" alt="" loading="lazy">/);
    expect(html).toMatch(/<li>Day: 4 mars 2027<\/li><li>Seats: 1.200<\/li><\/ul>/);
    expect(html).toContain('<h3>Bees</h3>');
    expect(html).not.toContain('javascript');
    const { items } = (await resolveContentSection('entityList', section({ linkField: 'url' }).data as Record<string, unknown>, { pageTenantId: T })) ?? { items: [] };
    expect(items.map((i) => i.href), 'structured data carries the link too').toEqual(['/talks/ants', undefined, undefined]);
    const table = await draw({ layout: 'table', metaFields: ['seats', 'open'] });
    expect(table).toContain('<tr><th scope="col">Name</th><th scope="col">Seats</th><th scope="col">Open</th></tr>');
    expect(table).toContain('<tr><th scope="row">Cats</th><td>3</td><td>No</td></tr>');
  });

  it('one record on its own shows the same picture and details', async () => {
    const s: Section = { sectionId: 'one', type: 'entityDetail', data: { tenantId: T, typeName: 'talk', entityId: 't0', titleField: 'name', imageField: 'photo', metaFields: ['day', 'open', 'photo'] } };
    const r = await resolveContentSection('entityDetail', s.data as Record<string, unknown>, { pageTenantId: T, locale: 'fr' });
    const html = sectionHtml(s, { assetBase: 'https://app.test', resolvedSections: { one: r ?? { items: [] } } });
    expect(html).toMatch(/<img src="[^"]*tok-a[^"]*" alt="" loading="lazy">\n<h3>Ants<\/h3>/);
    expect(html).toContain('<ul data-owp-meta=""><li>Day: 4 mars 2027</li><li>Open: Oui</li></ul>');
    expect(await resolveContentSection('entityDetail', { ...s.data, entityId: 'hidden' } as Record<string, unknown>, { pageTenantId: T }), 'a draft').toBeNull();
  });

  it('joins filters by "and", each in its field\'s own kind', async () => {
    const names = (html: string): string[] => [...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1] ?? '');
    expect(names(await draw({ filters: [{ key: 'seats', value: '3' }] }))).toEqual(['Bees', 'Cats']);
    expect(names(await draw({ filterKey: 'seats', filterValue: '3', filters: [{ key: 'open', value: 'true' }] }))).toEqual(['Bees']);
  });

  it('page two is a link, and past the end says so', async () => {
    const paged = { limit: 2, paged: true };
    const one = await draw(paged);
    expect(one).toContain('<a rel="next" href="?sec%3Atalks_page=2#list-sec:talks">Next</a>');
    expect(one).not.toContain('Cats');
    const two = await draw(paged, { listPage: 2 });
    expect(two).toContain('Cats');
    expect(two).toContain('<a rel="prev" href="?#list-sec:talks">Previous</a>');
    expect(two).not.toContain('rel="next"');
    expect(await draw(paged, { listPage: 9 })).toContain('<p>Nothing more</p>');
    expect(await draw({ limit: 2 }, { listPage: 2 }), 'a list that is not in pages ignores the number').toContain('Ants');
    expect(listPagesOf('/p/x?sec%3Atalks_page=2&sec%3Ab_page=1&sec%3Ac_page=9999&utm_page=x')).toEqual({ 'sec:talks': 2 });
  });

  it('an empty list shows the author\'s words, or is not there', async () => {
    const none = { filters: [{ key: 'name', value: 'Nobody' }], heading: 'Talks' };
    expect(await draw({ ...none, emptyText: 'Back <soon>.' })).toContain('<p>Back &lt;soon&gt;.</p>');
    expect(await draw({ ...none, hideEmpty: true })).toBe('');
  });

  it('a page draws the page of the list its address asks for, and never stores it', async () => {
    const org = await createOrg({ tenantId: T, createdBy: 'u1', name: 'Talks Ltd' });
    const { sectionId: _drop, ...body } = section({ limit: 2, paged: true });
    const page = await createPage({ tenantId: T, orgId: org.orgId, title: 'Talks', slug: 'talks', createdBy: 'u1', sections: [body] });
    await transitionPage(T, org.orgId, page.pageId, 'publish', 'u1');
    const id = page.sections[0]?.sectionId ?? '';
    const html = async (pages?: Record<string, number>): Promise<string> => (await prerenderPageCached(org.orgId, 'talks', 'https://app.test', null, undefined, undefined, undefined, pages))?.html ?? '';
    expect(await html({ [id]: 2 })).toContain('<h3>Cats</h3>');
    expect(await html()).toContain('<h3>Ants</h3>');
    expect(await html({ [id]: 2 })).not.toContain('<h3>Ants</h3>');
  });

  it('a live record\'s picture may be read by anyone; a draft\'s, or a closed type\'s, may not', async () => {
    const key = (id: string): Promise<string[]> => publicAssetTokensForRecord(T, { typeName: 'talk', entityId: id });
    expect(await key('t0')).toEqual(['tok-a']);
    expect(await key('hidden')).toEqual([]);
    registerEntityAssetGrantProvider();
    process.env.OPENWOP_ASSET_ACCESS = 'report';
    try {
      const typeId = (await getEntityType(T, undefined, 'talk'))?.typeId ?? '';
      const seen: string[] = [];
      for (let next: string | undefined = '', i = 0; next !== undefined && i < 50; i += 1) {
        const step = await publicRecordsStep(next);
        seen.push(...step.items.map((x) => x.id)); next = step.next;
      }
      expect(seen.sort()).toEqual(['hidden', 't0', 't1', 't2'].map((id) => `${typeId}|${id}`));
      const sync = async (): Promise<string[] | null> => {
        await resyncPublicAssetGrantor('entity-record', T, `${typeId}|t0`);
        return __grantorTokensForTest('entity-record', `${typeId}|t0`);
      };
      expect(await sync()).toEqual(['tok-a']);
      await updateEntityType({ tenantId: T, name: 'talk', patch: { publicRead: false }, actor: 'u1' });
      expect(await sync()).toBeNull();
    } finally { delete process.env.OPENWOP_ASSET_ACCESS; }
  });
});

describe('core-purity (ADR 0407 D3 boundary)', () => {
  it('host/contentDataSources imports nothing from features/', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'host', 'contentDataSources.ts');
    for (const line of readFileSync(file, 'utf8').split('\n').filter((l) => /^\s*import\b/.test(l))) {
      expect(line, line.trim()).not.toMatch(/features\//);
    }
  });

  it('publishing (sectionHtml/prerenderService) never imports entities directly', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'features', 'publishing');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      for (const line of readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => /^\s*import\b/.test(l))) {
        expect(line, `${f}: ${line.trim()}`).not.toMatch(/\.\.\/entities\//);
      }
    }
  });
});
