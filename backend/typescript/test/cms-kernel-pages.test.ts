/**
 * ADR 0408 Phase C — pages in the content kernel: the cms.page system type
 * (minted, guarded, code-owned), the façade round-trip, the convergence
 * payoff (generic entity query sees pages), the id-preserving migration, and
 * the one-directional dependency guard (entities never imports cms).
 *
 * Sabotage-witnessed (/grade-tests w16): dropping `assertNotSystemWrite`'s
 * `type.system` check, the migration's skip-if-present read, the
 * published→absent kernel-status derivation, or the `kind` scalar each reds the
 * named case; adding any `../cms/` import to `features/entities` reds the
 * boundary case.
 */
import { saveDesignPolicy } from '../src/host/designPolicy.js';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { initHostExtPersistence, DurableCollection } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import {
  createPage, createSharedSection, deletePage, getPage, listPages, listVersions, openLiveDraft, publishLiveDraft, restoreVersion, transitionPage, migratePagesToKernel, updatePage, updateSharedSection, CMS_PAGE_TYPE,
} from '../src/features/cms/cmsService.js';
import {
  createEntity, deleteEntityType, getEntityType, getSystemEntity, queryEntities, updateEntityType,
} from '../src/host/contentKernel/entitiesService.js';

const T = 'tenant-kernel';
const ORG = 'org-kernel';

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  // Removing a page loads its features on first use; here, so that no case pays for it.
  const first = await createPage({ tenantId: T, orgId: 'org-first', title: 'First', createdBy: 'u1' });
  await deletePage(T, 'org-first', first.pageId);
}, 120_000);

describe('cms.page in the content kernel (ADR 0408 Phase C)', () => {
  it('a created page IS a kernel row: system type minted, scalars queryable, blocks in ext', async () => {
    const page = await createPage({
      tenantId: T, orgId: ORG, title: 'Hello Kernel', slug: 'hello-kernel', createdBy: 'u1',
      sections: [{ type: 'richText', data: { heading: 'Hi', text: 'Body' } }],
    });
    const type = await getEntityType(T, undefined, CMS_PAGE_TYPE);
    expect(type?.system).toBe(true);
    expect(type?.status).toBe('published');
    expect(type?.publicRead).toBeUndefined(); // never public by default

    const row = await getSystemEntity(T, CMS_PAGE_TYPE, page.pageId);
    expect(row?.entityId).toBe(page.pageId); // id-preserving
    expect(row?.orgId).toBe(ORG); // top-level orgId → the RI-7 org-delete guard sees the row
    expect(row?.values.title).toBe('Hello Kernel');
    expect(row?.values.workflow_status).toBe('draft');
    expect(row?.status).toBe('draft'); // kernel entry status derives from workflow
    expect(Array.isArray((row?.ext as { blocks?: unknown[] }).blocks)).toBe(true);

    // Publish flips the derived kernel status to live (absent).
    await transitionPage(T, ORG, page.pageId, 'submit', 'u1');
    await transitionPage(T, ORG, page.pageId, 'approve', 'u1');
    const live = await getSystemEntity(T, CMS_PAGE_TYPE, page.pageId);
    expect(live?.values.workflow_status).toBe('published');
    expect(live?.status).toBeUndefined();
  });

  it('the convergence payoff: generic entity query sees pages (no page-specific kernel code)', async () => {
    await createPage({
      tenantId: T, orgId: ORG, title: 'A Post', slug: 'a-post', createdBy: 'u1', kind: 'post',
      sections: [{ type: 'richText', data: { text: 'post body' } }],
    });
    const result = await queryEntities({
      tenantId: T, typeName: CMS_PAGE_TYPE,
      filters: [{ key: 'kind', op: 'eq', value: 'post' }],
    });
    expect(result.entities.length).toBe(1);
    expect(result.entities[0]?.values.title).toBe('A Post');
  });

  it('system guards: generic writes + type-admin mutations are blocked', async () => {
    // Mint `cms.page` in T through the façade HERE: relying on an earlier case to have
    // minted it made all three refusals fail as not_found / null / false under shuffle.
    await createPage({ tenantId: T, orgId: ORG, title: 'Guard seed', slug: 'guard-seed', createdBy: 'u1' });
    await expect(createEntity({ tenantId: T, typeName: CMS_PAGE_TYPE, values: { title: 'x' }, createdBy: 'u1' }))
      .rejects.toThrow(/system type/);
    await expect(updateEntityType({ tenantId: T, name: CMS_PAGE_TYPE, patch: { status: 'draft' }, actor: 'u1' }))
      .rejects.toThrow(/code-owned/);
    await expect(deleteEntityType({ tenantId: T, name: CMS_PAGE_TYPE })).rejects.toThrow(/system type/);
  });

  it('migrates legacy cms:page rows id-preservingly and idempotently', async () => {
    // Seed a LEGACY row exactly as the pre-kernel store held it.
    // ADR 1377 item 27: its lede is past today's limit of 280, and is kept whole. Sabotage: hold stored rows to the limit in `cmsText.ts`.
    const lede = 'x'.repeat(290);
    const legacyPage = {
      pageId: 'page-legacy-1', tenantId: 'tenant-legacy', orgId: 'org-legacy',
      title: 'Old Faithful', slug: 'old-faithful', status: 'published' as const,
      sections: [{ sectionId: 's1', type: 'richText', data: { text: 'vintage', lede } }],
      version: 3, createdBy: 'u0', updatedBy: 'u0',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    };
    // Typed as the legacy row itself (not laundered into `Page`): the pre-kernel store
    // held exactly these fields.
    const legacy = new DurableCollection<typeof legacyPage>('cms:page', (p) => p.pageId);
    await legacy.put(legacyPage);

    const told = warnings();
    const first = await migratePagesToKernel();
    expect(told()).toMatchObject([{ page: 'old-faithful', pageId: 'page-legacy-1', texts: [{ field: 'lede', length: 290, max: 280 }] }]);
    expect(first.migrated).toBe(1); // the legacy collection holds exactly this row
    const again = await migratePagesToKernel();
    expect(again.migrated).toBe(0); // idempotent

    const migrated = await getPage('tenant-legacy', 'org-legacy', 'page-legacy-1');
    expect(migrated?.title).toBe('Old Faithful');
    expect(migrated?.version).toBe(3); // domain metadata round-trips via ext.page
    expect(migrated?.sections[0]?.data.text).toBe('vintage');
    expect(migrated?.sections[0]?.data.lede).toBe(lede);
    expect((await listPages('tenant-legacy', 'org-legacy')).length).toBe(1);
  });
});

/** The `cms_long_text_kept` lines written from here on. */
function warnings(what = 'cms_long_text_kept'): () => Array<Record<string, unknown>> {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stdout.write);
  onTestFinished(() => { spy.mockRestore(); });
  return () => lines.filter((l) => l.includes(what)).map((l) => JSON.parse(l) as Record<string, unknown>);
}

// ADR 1377 item 27 — a limit can be newer than the words. Sabotage: drop the `keeping` rule in
// `cmsText.ts`; let it pass every text; compare the words without their field; look at this page
// only in `keepingStored`; hold a seed to the limits; drop the `translating` rule.
describe('text that was stored before its limit (ADR 1377)', () => {
  const alt = `${'A diagram. '.repeat(19)}`.slice(0, 207).trim().padEnd(207, 'x');
  const blurb = 'b'.repeat(900);
  const refused = (field: string): object => ({ code: 'validation_error', details: expect.objectContaining({ field, reason: 'too_long' }) as unknown });
  let n = 0;
  /** A page as an installation's own seed stores it: a long alt text, a plan with a long line. */
  const seed = async () => {
    const org = `org-long-${n++}`;
    const page = await createPage({
      tenantId: T, orgId: org, title: 'Launch', slug: 'launch', createdBy: 'system', longText: 'keep',
      sections: [{ type: 'image', data: { token: 'tok-1', alt } }, { type: 'pricing', data: { plans: [{ name: 'Pilot', blurb }] } }, { type: 'richText', data: { heading: 'Hi', text: 'Body' } }],
    });
    return { org, page };
  };
  type Data = Record<string, unknown>;
  const withData = (page: { sections: Array<{ data: Data }> }, at: number, data: Data): unknown[] => page.sections.map((s, i) => (i === at ? { ...s, data: { ...s.data, ...data } } : s));

  it('a seed keeps every word, and one line in the log names the page, the fields and the lengths', async () => {
    const told = warnings();
    const { page } = await seed();
    expect(page.sections[0]!.data.alt).toBe(alt);
    expect((page.sections[1]!.data.plans as Array<{ blurb: string }>)[0]!.blurb).toBe(blurb);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatchObject({ level: 'warn', page: 'launch', pageId: page.pageId, texts: [{ field: 'alt', length: 207, max: 200 }, { field: 'blurb', length: 900 }] });
    expect(JSON.stringify(told())).not.toContain('A diagram.');
  });

  it('an old page saves an edit elsewhere, publishes, restores, and takes changes from its draft', async () => {
    const { org, page } = await seed();
    const edited = await updatePage(T, org, page.pageId, { title: 'Launch day', sections: withData(page, 2, { heading: 'Hello' }) }, 'u1');
    expect([edited!.sections[0]!.data.alt, edited!.sections[2]!.data.heading]).toEqual([alt, 'Hello']);
    await transitionPage(T, org, page.pageId, 'publish', 'u1');
    const { draft } = await openLiveDraft(T, org, page.pageId, 'u1');
    await updatePage(T, org, draft.pageId, { sections: withData(draft, 2, { heading: 'Hello again' }) }, 'u1');
    expect((await publishLiveDraft(T, org, draft.pageId, 'u1'))!.sections[0]!.data.alt).toBe(alt);
    const [version] = await listVersions(T, org, page.pageId);
    expect((await restoreVersion(T, org, page.pageId, version!.versionId, 'u1'))!.sections[0]!.data.alt).toBe(alt);
  });

  it('the same field changed is refused, and so are its words in another field', async () => {
    const { org, page } = await seed();
    await expect(updatePage(T, org, page.pageId, { sections: withData(page, 0, { alt: `${alt}!` }) }, 'u1')).rejects.toMatchObject(refused('sections[0].alt'));
    await expect(updatePage(T, org, page.pageId, { sections: withData(page, 2, { heading: blurb }) }, 'u1')).rejects.toMatchObject(refused('sections[2].heading'));
    // Which one of a list, by the section's name. Sabotage: name the field alone in `tooLongAt`.
    await expect(updatePage(T, org, page.pageId, { sections: withData(page, 1, { heading: 'Our prices', plans: [{ name: 'Pilot' }, { name: 'Solo', blurb: `${blurb}!` }] }) }, 'u1')).rejects.toMatchObject({ details: { field: 'sections[1].plans[1].blurb', path: 'plans/1/blurb', section: 'Our prices', length: 901 } });
    await expect(updatePage(T, org, page.pageId, { title: 'x'.repeat(161) }, 'u1')).rejects.toMatchObject(refused('title'));
    expect((await getPage(T, org, page.pageId))?.version).toBe(page.version);
  });

  it('it can be copied to another page and to a shared section, which then takes an edit', async () => {
    const { org, page } = await seed();
    const copy = await createPage({ tenantId: T, orgId: org, title: 'Copy', createdBy: 'u1' });
    expect((await updatePage(T, org, copy.pageId, { sections: page.sections }, 'u1'))!.sections[0]!.data.alt).toBe(alt);
    const shared = await createSharedSection(T, org, { name: 'Diagram', type: 'image', data: page.sections[0]!.data }, 'u1');
    expect((await updateSharedSection(T, org, shared.sharedSectionId, { data: { ...shared.data, caption: 'New' } }, 'u1'))!.data).toMatchObject({ alt, caption: 'New' });
    await expect(updateSharedSection(T, org, shared.sharedSectionId, { data: { ...shared.data, alt: `${alt}!` } }, 'u1')).rejects.toMatchObject(refused('alt'));
    // Another workspace does not hold these words.
    await expect(createPage({ tenantId: T, orgId: 'org-other', title: 'Copy', createdBy: 'u1', sections: page.sections })).rejects.toMatchObject(refused('sections[0].alt'));
  });

  // Sabotage: judge lengths in the design lock's `plain` (`keepDesign`).
  it('with the look kept for designers, others still copy, restore and seed a page with a long text', async () => {
    const { org, page } = await seed();
    await saveDesignPolicy(T, org, { designersOnly: true, lockStructure: false }, 'u1');
    const writer = { mayDesign: async () => false };
    const twice = [...page.sections, { type: 'image', data: page.sections[0]!.data }];
    expect((await updatePage(T, org, page.pageId, { sections: twice }, 'u2', writer))!.sections[3]!.data.alt).toBe(alt);
    await transitionPage(T, org, page.pageId, 'publish', 'u1');
    await transitionPage(T, org, page.pageId, 'unpublish', 'u1');
    await updatePage(T, org, page.pageId, { sections: [page.sections[2]] }, 'u2', writer);
    const [version] = await listVersions(T, org, page.pageId);
    expect((await restoreVersion(T, org, page.pageId, version!.versionId, 'u2', undefined, writer))!.sections[0]!.data.alt).toBe(alt);
    const made = await createPage({ tenantId: T, orgId: org, title: 'By a run', createdBy: 'run-1', longText: 'keep', sections: [{ type: 'richText', data: { heading: 'h'.repeat(230), text: 'Body' } }, { type: 'richText', data: { text: 'Second' } }] });
    expect(made.sections.map((s) => String(s.data.heading ?? '').length)).toEqual([230, 0]);
  });

  // Sabotage: `items.length = max` for every list that stays (cmsText.ts); compare the count and not the items.
  it('a list stored longer than its limit stays whole and saves while it is unchanged, on a page and in a shared section', async () => {
    const org = `org-old-list-${n++}`;
    const items = Array.from({ length: 22 }, (_, i) => ({ q: `Q${i}`, a: 'A' }));
    const at = '2026-01-01T00:00:00.000Z';
    const row = { tenantId: T, orgId: org, version: 1, createdBy: 'u0', updatedBy: 'u0', createdAt: at, updatedAt: at };
    const old = { ...row, pageId: `page-old-${org}`, title: 'Old', slug: 'old', status: 'draft' as const, sections: [{ sectionId: 'sec:faq', type: 'faq', data: { items } }, { sectionId: 'sec:hi', type: 'richText', data: { heading: 'Hi', text: 'T' } }] };
    await new DurableCollection<typeof old>('cms:page', (p) => p.pageId).put(old);
    await migratePagesToKernel();
    const page = (await getPage(T, org, old.pageId))!;
    const renamed = items.map((x, i) => (i === 21 ? { ...x, q: 'New' } : x));
    const tooMany = (field: string): object => ({ code: 'validation_error', details: { field, path: 'items', reason: 'too_many', count: 22, max: 20 } });
    const edited = await updatePage(T, org, page.pageId, { sections: withData(page, 1, { heading: 'Hello' }) }, 'u1');
    expect([edited!.sections[0]!.data.items, edited!.sections[1]!.data.heading]).toEqual([items, 'Hello']);
    await transitionPage(T, org, page.pageId, 'publish', 'u1');
    expect((await getPage(T, org, page.pageId))!.sections[0]!.data.items).toEqual(items);
    await expect(updatePage(T, org, page.pageId, { sections: withData(page, 0, { items: renamed }) }, 'u1')).rejects.toMatchObject(tooMany('sections[0].items'));
    const shared = { ...row, sharedSectionId: `shsec:${org}`, name: 'Questions', type: 'faq', data: { items } };
    await new DurableCollection<typeof shared>('cms:sharedsection', (s) => s.sharedSectionId).put(shared);
    const change = (data: Data): ReturnType<typeof updateSharedSection> => updateSharedSection(T, org, shared.sharedSectionId, { data: { ...shared.data, ...data } }, 'u1');
    expect((await change({ heading: 'Ask us' }))!.data).toEqual({ heading: 'Ask us', items });
    await expect(change({ items: renamed })).rejects.toMatchObject(tooMany('items'));
  });

  // Sabotage: drop `listsFit` from `validateSection`; refuse in keep mode; forget `leftOut` in
  // `createPage`; keep the note when the section has changed.
  it('a list over its limit is refused; a seed keeps what fits, and says how much it left out', async () => {
    const items = (count: number): Data[] => Array.from({ length: count }, (_, i) => ({ q: `Q${i}`, a: 'A' }));
    const many = (field: string, count: number, max: number): object => ({ code: 'validation_error', details: { field, reason: 'too_many', count, max } });
    const org = `org-lists-${n++}`;
    const input = { tenantId: T, orgId: org, title: 'Questions', createdBy: 'u1' };
    await expect(createPage({ ...input, sections: [{ type: 'faq', data: { items: items(33) } }] })).rejects.toMatchObject(many('sections[0].items', 33, 20));
    await expect(createPage({ ...input, sections: Array.from({ length: 51 }, () => ({ type: 'richText', data: { text: 'T' } })) })).rejects.toMatchObject(many('sections', 51, 50));
    await expect(createPage({ ...input, sections: [], tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })).rejects.toMatchObject(many('tags', 13, 12));
    // In a translation the refusal names the language.
    await expect(createPage({ ...input, sections: [{ type: 'faq', data: { items: items(2) }, localizations: { es: { items: items(22) } } }] })).rejects.toMatchObject({ details: { field: 'sections[0].items', reason: 'too_many', locale: 'es' } });
    const told = warnings('cms_list_items_left_out');
    const page = await createPage({ ...input, longText: 'keep', sections: [{ type: 'faq', data: { items: items(33) } }, { type: 'richText', data: { text: 'T' } }] });
    const note = { sectionId: page.sections[0]!.sectionId, field: 'items', count: 33, max: 20 };
    expect((page.sections[0]!.data.items as unknown[]).length).toBe(20);
    expect(page.leftOut).toEqual([note]);
    expect(told()).toMatchObject([{ page: page.slug, lists: [note] }]);
    expect((await updatePage(T, org, page.pageId, { sections: withData(page, 1, { heading: 'New' }) }, 'u1'))!.leftOut).toEqual([note]);
    expect((await updatePage(T, org, page.pageId, { sections: withData(page, 0, { items: items(19) }) }, 'u1'))!.leftOut).toBeUndefined();
  });

  it('it can be translated: the translation of a long text may be long, one of a short text may not', async () => {
    const { org, page } = await seed();
    const es = (at: number, data: Data): unknown[] => page.sections.map((s, i) => (i === at ? { ...s, localizations: { es: data } } : s));
    const long = 'u'.repeat(215);
    expect((await updatePage(T, org, page.pageId, { sections: es(0, { alt: long }) }, 'u1'))!.sections[0]!.localizations!.es!.alt).toBe(long);
    await expect(updatePage(T, org, page.pageId, { sections: es(2, { heading: long }) }, 'u1')).rejects.toMatchObject({ details: { field: 'sections[2].heading', locale: 'es', section: 'Hi' } });
  });
});

describe('one-directional dependency (ADR 0408 boundary)', () => {
  it('the kernel (features/entities) never imports the façade (features/cms)', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'features', 'entities');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const line of src.split('\n').filter((l) => /^\s*import\b/.test(l))) {
        expect(line, `${f}: ${line.trim()}`).not.toMatch(/features\/cms|\.\.\/cms\//);
      }
    }
  });
});
