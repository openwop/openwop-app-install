/**
 * ADR 1112 Phase E (2026-11-13): the resolved page limit on the lanes that do not go through
 * `transitionPage`. DG-1112-5 checked a publish and an edit of a published page; three other
 * lanes put shared-section content in front of readers.
 *
 * Pins:
 *  - an approval decide over the limit is refused BEFORE the resolve CAS: the row stays
 *    pending and never carries a `decidedBy` (a resolve-then-reopen would leave one);
 *  - a variant snapshot whose shared sections resolve over the limit cannot start an
 *    experiment and is not promotable (a running variant is served resolved);
 *  - a shared-section edit that would take a published page over the limit is refused and
 *    names the page; the same edit is allowed when only drafts use the section.
 *
 * Sabotage, each restored, each red: drop the pre-CAS check in `contentApproval.ts`; drop
 * `assertVariantReady` from `startExperiment`; drop the published-page loop in
 * `updateSharedSection`.
 */
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { setNotificationBackend } from '../src/notifications/emitter.js';
import { initHostExtPersistence, DurableCollection } from '../src/host/hostExtPersistence.js';
import { updateContentLanguageSettings } from '../src/host/contentLocales.js';
import { openStorage } from '../src/storage/index.js';
import { createMember, createOrg, deleteMember } from '../src/host/accessControlService.js';
import { __delegationLookupForTests, registerDelegationLookup } from '../src/host/delegatedSubject.js';
import { RUN_LIMITS_METADATA_KEY, withRunLimits } from '../src/host/runLimits.js';
import { listChain } from '../src/host/auditChainService.js';
import { preparePagePromotion, eraseCmsSubject, exportCmsSubject } from '../src/features/cms/cmsService.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import * as dispatcher from '../src/host/hostEventDispatcher.js';
import { OpenwopError } from '../src/types.js';
import { getApproval, listApprovals, findLatestContentApprovalForPage, getContentApprovalHandler } from '../src/host/approvalService.js';
import type { Storage } from '../src/storage/storage.js';
import { assertLanguagesReady, blockersToday, createPage, createSharedSection, deletePage, getPage, getPublishedBySlug, getVersion, listVersions, liveDraftIdFor, openLiveDraft, restoreVersion, publishLiveDraft, migratePagesToKernel, setLocalePublishState, setScheduledPublish, setScheduledUnpublish, transitionPage, updatePage, updateSharedSection, type Section } from '../src/features/cms/cmsService.js';
import { createComponent, publishComponent } from '../src/features/cms/componentService.js';
import { processScheduledPublishes } from '../src/features/cms/publishSweep.js';
import { addToRelease, createRelease, processReleases, publishRelease } from '../src/features/cms/releaseService.js';
import { releaseProblems } from '../src/features/cms/releaseSwitch.js';
import { queueContentApproval, registerContentApprovalGate } from '../src/features/cms/contentApproval.js';
import { heldRollbacks } from '../src/features/cms/heldRollback.js';
import { dismissRollbackNote } from '../src/features/experiments/experimentsService.js';
import { registerCmsExperimentSurface } from '../src/features/cms/experimentSurface.js';
import { finalize as finalizeExperiment, rollback as rollbackExperiment } from '../src/host/experiments/promote.js';
import { getExperimentRow, putExperimentRow } from '../src/host/experiments/store.js';
import { checkArmPromotable, continueHeldRollbacks, createExperiment, finalizePagePromotion, HELD_PER_TICK, promoteExperiment, restorePageBaseline, startExperiment } from '../src/features/cms/pageExperimentsService.js';
import { DEFAULT_SECTIONS, ensureSystemSite, putSeedLive, SYSTEM_SITE_ORG, SYSTEM_SITE_SLUG, SYSTEM_SITE_TENANT } from '../src/host/systemSite.js';
import { ensureFeaturesPage, FEATURE_SECTIONS } from '../src/host/featuresPage.js';
import { COMPARISON_SECTIONS, ensureComparisonPage } from '../src/host/comparisonPage.js';
import { ensureMarketingContentPages, MARKETING_CONTENT_PAGE_SPECS } from '../src/host/marketingContentPages.js';
import { DOCS, ensureSystemSiteDocs } from '../src/host/systemSiteDocs.js';
import { actor } from './helpers/deciderIdentity.js';

type Raw = Record<string, unknown>;
const milestones = Array.from({ length: 12 }, (_, i) => ({ id: `m${i + 1}`, label: `Milestone ${i + 1}`, startWeek: i * 4, weeks: 4, floatDays: 3 }));
const decisions = (n: number): Raw[] => Array.from({ length: n }, (_, i) => ({
  id: `DEC-${String(i).padStart(5, '0')}`,
  title: `What finish and size does item ${i} need for t`.slice(0, 39),
  element: `Kitchen layout and work zones ${i}`.slice(0, 33),
  milestone: `m${(i % 12) + 1}`, lockWeek: (i % 12) * 4 + 2, leadDays: (i % 7) * 7,
}));
const big = (n: number): Raw => ({ startDate: '2027-03-01', milestones, decisions: decisions(n) });
const overlayOf = (base: Raw): Raw => ({
  milestones: (base.milestones as Raw[]).map((m) => ({ ...m, label: `ES ${String(m.label)}` })),
  decisions: (base.decisions as Raw[]).map((x) => ({ ...x, title: `ES ${String(x.title)}`.slice(0, 39) })),
});
/** About 537 kB (adr1112-residue.test.ts): two of these resolve past the 975 kB page limit. */
const heavy = (): { data: Raw; localizations: Raw } => { const b = big(1_500); return { data: b, localizations: { es: overlayOf(b) } }; };
const ref = (id: string, sharedSectionId: string) => ({ sectionId: id, type: 'scheduleSim', ref: { sharedSectionId } });
const T = 'tenant-lanes';
const ORG = 'org-lanes';
const shared = async (name: string, content: { data: Raw; localizations?: Raw }): Promise<string> =>
  (await createSharedSection(T, ORG, { name, type: 'scheduleSim', ...content }, 'u-author')).sharedSectionId;
const tooLarge = (e: unknown): void => {
  expect(e).toBeInstanceOf(OpenwopError);
  expect((e as OpenwopError).details).toMatchObject({ reason: 'publish_blocked', blockers: [{ rule: 'too_large', limit: 975_000 }] });
};

let storage: Storage;
beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  setNotificationBackend(storage);
  await updateContentLanguageSettings(T, ORG, { supportedLocales: ['es', 'fr'] }, 'u-admin');
  registerContentApprovalGate();
  // The decide lane checks the org and the decider's `host:members:manage`.
  await createOrg({ tenantId: T, createdBy: 'u-admin', name: 'Lanes', orgId: ORG, ownerSubject: 'u-admin' });
  // Removing a page loads its features on first use; here, so that no case pays for it.
  const first = await createPage({ tenantId: T, orgId: ORG, title: 'First', createdBy: 'u-admin' });
  await deletePage(T, ORG, first.pageId);
}, 120_000);

describe('ADR 1112 Phase E — resolved size on the lanes beside transitionPage', () => {
  it('an approval decide over the limit is refused before the CAS: the row stays pending, undecided', async () => {
    const [a, b] = [await shared('A', heavy()), await shared('B', heavy())];
    const page = await createPage({ tenantId: T, orgId: ORG, title: 'Two schedules', sections: [ref('sec:a', a), ref('sec:b', b)], createdBy: 'u-author' });
    const submitted = await transitionPage(T, ORG, page.pageId, 'submit', 'u-author');
    await queueContentApproval(T, ORG, submitted!, undefined, { submittedBy: 'u-author', notify: false });
    const row = await findLatestContentApprovalForPage(T, page.pageId);
    expect(row?.status).toBe('pending');
    const decide = getContentApprovalHandler();
    const err = await decide!(T, row!.approvalId, 'approved', { decider: actor('u-admin') }).then(() => null, (e: unknown) => e);
    tooLarge(err);
    const after = await getApproval(row!.approvalId);
    expect(after?.status).toBe('pending');
    expect(after?.decidedBy).toBeUndefined();
    expect((await getPage(T, ORG, page.pageId))?.status).toBe('in_review');
  });

  it('a variant snapshot that resolves over the limit cannot start and is not promotable', async () => {
    const [a, b] = [await shared('VA', heavy()), await shared('VB', heavy())];
    const page = await createPage({ tenantId: T, orgId: ORG, title: 'Experiment page', sections: [ref('sec:a', a)], createdBy: 'u-author' });
    await transitionPage(T, ORG, page.pageId, 'submit', 'u-author');
    await transitionPage(T, ORG, page.pageId, 'publish', 'u-admin');
    // A reviewed capture holding both refs: stored state a running variant could serve.
    const versionId = 'pver:lanes-variant';
    await new DurableCollection<Raw>('cms:pageversion', (v) => v.versionId as string, undefined, (v) => v.tenantId as string).put({
      versionId, tenantId: T, orgId: ORG, pageId: page.pageId, version: 1, origin: 'publish', seq: 1,
      publishedBy: 'u-admin', publishedAt: new Date(Date.UTC(2026, 10, 13)).toISOString(),
      snapshot: { title: 'Experiment page', slug: page.slug, sections: [ref('sec:a', a), ref('sec:b', b)] },
    });
    const exp = await createExperiment({ tenantId: T, orgId: ORG, pageId: page.pageId, name: 'Size', createdBy: 'u-admin',
      variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId, weight: 50 }] });
    tooLarge(await startExperiment(T, ORG, page.pageId, exp.experimentId, 'u-admin').then(() => null, (e: unknown) => e));
    expect(await checkArmPromotable(T, ORG, page.pageId, versionId, 'b')).toEqual({ ok: false, reason: 'publish_blocked' });
  });

  it('a shared-section edit that would take a published page over the limit is refused, naming it', async () => {
    const a = await shared('SA', heavy());
    const small = await shared('SB', { data: big(40) });
    const live = await createPage({ tenantId: T, orgId: ORG, title: 'Live schedules', sections: [ref('sec:a', a), ref('sec:b', small)], createdBy: 'u-author' });
    await transitionPage(T, ORG, live.pageId, 'submit', 'u-author');
    await transitionPage(T, ORG, live.pageId, 'publish', 'u-admin');

    const err = await updateSharedSection(T, ORG, small, heavy(), 'u-author').then(() => null, (e: unknown) => e);
    tooLarge(err);
    expect((err as OpenwopError).details).toMatchObject({ pageId: live.pageId, pageTitle: 'Live schedules' });

    // The same growth with only a draft using the section: allowed (the draft meets the check at publish).
    const draftOnly = await shared('SC', { data: big(40) });
    await createPage({ tenantId: T, orgId: ORG, title: 'Draft', sections: [ref('sec:a', a), ref('sec:c', draftOnly)], createdBy: 'u-author' });
    await expect(updateSharedSection(T, ORG, draftOnly, heavy(), 'u-author')).resolves.toMatchObject({ sharedSectionId: draftOnly });
  });
});

/**
 * ADR 0836 D9 as corrected 2026-12-25 (ADR 1364): a note to the author stops content wherever
 * readers would get it from. Before this the gate read a page's own base text only, so a note in
 * a shared section or in a translation went live.
 *
 * Sabotage, each restored, each red: check the page's own sections instead of the resolved ones;
 * read the base text only; drop `assertSharedEditReady`; block on a component's sample.
 */
describe('a note left for the author reaches no reader, on any road', () => {
  const NOTE = '[TODO: what you do]';
  const hero = (heading: string, localizations?: Raw): Raw => ({ data: { heading }, ...(localizations ? { localizations } : {}) });
  const sharedHero = async (name: string, content: Raw): Promise<string> => (await createSharedSection(T, ORG, { name, type: 'hero', data: content.data, localizations: content.localizations }, 'u-author')).sharedSectionId;
  const block = (over: Raw): Raw => ({ reason: 'publish_blocked', blockers: [expect.objectContaining({ rule: 'todo', ...over })] });
  /** A page from before these rules, live, as it was stored then. */
  const old = async (pageId: string, sections: unknown[], more: Raw = {}): Promise<string> => {
    const before = new DurableCollection<Raw>('cms:page', (v) => v.pageId as string);
    await before.put({
      pageId, tenantId: T, orgId: ORG, title: pageId, slug: pageId, status: 'published', sections, version: 1,
      createdBy: 'u0', updatedBy: 'u0', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...more,
    });
    await migratePagesToKernel();
    await before.delete(pageId); // read once; the next page's move would go through it again
    return pageId;
  };
  const shot = (token: string, more: Raw = {}): Raw => ({ sectionId: `sec:${token}`, type: 'image', data: { token, ...more } });
  /** A version of a page, kept as a test's variant is. */
  const kept = async (pageId: string, sections: unknown[]): Promise<string> => {
    const versionId = `pver:${pageId}-b`;
    await new DurableCollection<Raw>('cms:pageversion', (v) => v.versionId as string, undefined, (v) => v.tenantId as string).put({
      versionId, tenantId: T, orgId: ORG, pageId, version: 1, origin: 'publish', seq: 1, publishedBy: 'u-admin', publishedAt: '2026-01-02T00:00:00.000Z',
      snapshot: { title: 'Winner', slug: pageId, sections },
    });
    return versionId;
  };
  /** What a reader gets from this address after every single write, until the test ends. */
  const watch = (slug: string): string[] => {
    const seen: string[] = [];
    const cas = storage.kvCompareAndSwap.bind(storage);
    const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...a) => {
      const out = await cas(...a);
      const title = (await getPublishedBySlug(T, ORG, slug))?.page.title ?? 'NO PAGE';
      if (seen.at(-1) !== title) seen.push(title);
      return out;
    });
    onTestFinished(() => { spy.mockRestore(); });
    return seen;
  };
  /** Pages need an approval, until the test ends or the answer is called. */
  const gateOn = async (): Promise<() => Promise<unknown>> => {
    const gate = { id: 'cms-approval-gate', label: 'CMS approval', description: 'Review before publish', category: 'Marketing', bucketUnit: 'tenant' as const, salt: 'lanes', status: 'off' as const };
    registerToggleDefault(gate);
    await saveConfig({ ...gate, status: 'on' }, 'operator');
    onTestFinished(async () => { await saveConfig(gate, 'operator'); });
    return () => saveConfig(gate, 'operator');
  };
  const approve = async (pageId: string, who = 'u-admin'): Promise<unknown> => refusal(getContentApprovalHandler()!(T, (await findLatestContentApprovalForPage(T, pageId))!.approvalId, 'approved', { decider: actor(who) }));
  /** Two more people who may approve, until the test ends. */
  const approvers = async (): Promise<void> => {
    for (const subject of ['u-asks', 'u-other']) {
      const member = await createMember({ tenantId: T, orgId: ORG, displayName: subject, subject, roles: ['admin'] });
      onTestFinished(async () => { await deleteMember(member.memberId); });
    }
  };
  const OWN = { reason: 'separation-of-duties' };
  /** The people the page itself still names. */
  const namedOn = async (id: string): Promise<string[]> => Object.values((await getPage(T, ORG, id))!.promotionReceipts ?? {}).flatMap((r) => r.askedBy ?? []);
  /** A running test on a page, whose arm `b` is this version. */
  const testOf = async (pageId: string, versionId: string): Promise<string> => {
    const exp = await createExperiment({ tenantId: T, orgId: ORG, pageId, name: 'Words', createdBy: 'u-admin', variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId, weight: 50 }] });
    await startExperiment(T, ORG, pageId, exp.experimentId, 'u-admin');
    return exp.experimentId;
  };
  /** Each place a note can hide, as the sections of a page and what the refusal must say. */
  const places: Array<[string, () => Promise<{ sections: unknown[]; says: Raw }>]> = [
    ['the page itself', async () => ({ sections: [{ sectionId: 'sec:s', type: 'hero', ...hero(NOTE) }], says: { sectionId: 'sec:s', name: 'hero' } })],
    ['a translation of it', async () => ({ sections: [{ sectionId: 'sec:s', type: 'hero', ...hero('Ready', { es: { heading: NOTE } }) }], says: { sectionId: 'sec:s', name: 'Ready', locale: 'es' } })],
    ['a shared section', async () => { const id = await sharedHero('Opening', hero(NOTE)); return { sections: [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }], says: { sectionId: 'sec:s', name: 'Opening', sharedSectionId: id } }; }],
    ['a translation of a shared section', async () => { const id = await sharedHero('Opening', hero('Ready', { fr: { heading: NOTE } })); return { sections: [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }], says: { name: 'Opening', sharedSectionId: id, locale: 'fr' } }; }],
    ['an unset link in a shared section', async () => { const id = await sharedHero('Opening', { data: { heading: 'Ready', ctaLabel: 'Go', ctaUrl: '/[TODO:link]' } }); return { sections: [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }], says: { sharedSectionId: id } }; }],
  ];
  const draft = async (title: string, sections: unknown[]): Promise<string> => (await createPage({ tenantId: T, orgId: ORG, title, sections, createdBy: 'u-author' })).pageId;
  const live = async (title: string, sections: unknown[]): Promise<string> => { const id = await draft(title, sections); await transitionPage(T, ORG, id, 'publish', 'u-admin'); return id; };
  const refusal = (p: Promise<unknown>): Promise<unknown> => p.then(() => 'went through', (e: unknown) => (e as OpenwopError).details);

  it.each(places)('publishing refuses a note in %s, and says where it is', async (_name, make) => {
    const { sections, says } = await make();
    expect(await refusal(transitionPage(T, ORG, await draft('P', sections), 'publish', 'u-admin'))).toMatchObject(block(says));
  });

  it('approval, the timer, a live edit, a draft of a live page, a release and a test variant all ask', async () => {
    const id = await sharedHero('Opening', hero('Ready', { es: { heading: NOTE } }));
    const sections = [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }] as unknown as Section[];
    const says = block({ sharedSectionId: id, locale: 'es' });

    // The draft of a page that is live, as it is after a review of a change.
    const reviewed = (await openLiveDraft(T, ORG, await live('Reviewed', [{ sectionId: 'sec:s', type: 'hero', ...hero('Ready') }]), 'u-author')).draft.pageId;
    await updatePage(T, ORG, reviewed, { sections }, 'u-author');
    const submitted = await transitionPage(T, ORG, reviewed, 'submit', 'u-author');
    await queueContentApproval(T, ORG, submitted!, undefined, { submittedBy: 'u-author', notify: false });
    const row = await findLatestContentApprovalForPage(T, reviewed);
    expect(await refusal(getContentApprovalHandler()!(T, row!.approvalId, 'approved', { decider: actor('u-admin') }))).toMatchObject(says);
    // Refused before it was decided: publishing would refuse as well, but only after the answer was written.
    const undecided = await getApproval(row!.approvalId);
    expect([undecided?.status, undecided?.decidedBy]).toEqual(['pending', undefined]);

    const timed = await draft('Timed', sections);
    await setScheduledPublish(T, ORG, timed, new Date(Date.now() + 60_000).toISOString(), 'u-admin');
    await processScheduledPublishes(Date.now() + 120_000);
    expect(await getPage(T, ORG, timed)).toMatchObject({ status: 'draft' });
    expect((await getPage(T, ORG, timed))?.scheduledPublishAt, 'the schedule was read and let go').toBeUndefined();

    const page = await live('Live', [{ sectionId: 'sec:s', type: 'hero', ...hero('Ready') }]);
    expect(await refusal(updatePage(T, ORG, page, { sections }, 'u-admin'))).toMatchObject(says);
    const next = (await openLiveDraft(T, ORG, page, 'u-author')).draft;
    await updatePage(T, ORG, next.pageId, { sections }, 'u-author');
    expect(await refusal(publishLiveDraft(T, ORG, next.pageId, 'u-admin'))).toMatchObject(says);

    const release = await createRelease(T, ORG, { name: 'Spring' }, 'u-admin');
    const held = await addToRelease(T, ORG, release.releaseId, { pageId: await draft('New', sections) }, 'u-admin');
    expect(await releaseProblems(held)).toEqual([expect.objectContaining({ reason: 'publish_blocked' })]);

    const versionId = 'pver:notes-variant';
    await new DurableCollection<Raw>('cms:pageversion', (v) => v.versionId as string, undefined, (v) => v.tenantId as string).put({
      versionId, tenantId: T, orgId: ORG, pageId: page, version: 1, origin: 'publish', seq: 1, publishedBy: 'u-admin', publishedAt: new Date(Date.UTC(2026, 10, 13)).toISOString(),
      snapshot: { title: 'Live', slug: 'live', sections },
    });
    const exp = await createExperiment({ tenantId: T, orgId: ORG, pageId: page, name: 'Words', createdBy: 'u-admin', variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId, weight: 50 }] });
    expect(await refusal(startExperiment(T, ORG, page, exp.experimentId, 'u-admin'))).toMatchObject(says);
    expect(await checkArmPromotable(T, ORG, page, versionId, 'b')).toEqual({ ok: false, reason: 'publish_blocked' });
  });

  it('an edit of a shared section on a live page is refused when it brings a note, and can take one out', async () => {
    const id = await sharedHero('Banner', hero('Ready'));
    const pageId = await live('Prices', [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }]);
    expect(await refusal(updateSharedSection(T, ORG, id, { data: { heading: NOTE } }, 'u-author'))).toMatchObject({ ...block({ sharedSectionId: id, name: 'Banner' }), pageId, pageTitle: 'Prices' });
    expect(await refusal(updateSharedSection(T, ORG, id, { localizations: { es: { heading: NOTE } } }, 'u-author'))).toMatchObject(block({ sharedSectionId: id, locale: 'es' }));
    // What went live before this rule: two notes, taken out one at a time.
    const rows = new DurableCollection<Raw>('cms:sharedsection', (v) => v.sharedSectionId as string);
    await rows.put({ ...(await rows.get(id))!, data: { heading: NOTE }, localizations: { es: { heading: '[TODO: título]' } } });
    await expect(updateSharedSection(T, ORG, id, { data: { heading: 'Ready' } }, 'u-author')).resolves.toMatchObject({ data: { heading: 'Ready' } });
    // Two notes in ONE text go one at a time as well; another note in their place does not.
    await rows.put({ ...(await rows.get(id))!, data: { heading: 'Ready', subheading: '[TODO: who] and [TODO: when]' }, localizations: {} });
    await expect(updateSharedSection(T, ORG, id, { data: { heading: 'Ready', subheading: 'Ana and [TODO: when]' } }, 'u-author')).resolves.toMatchObject({ data: { subheading: 'Ana and [TODO: when]' } });
    expect(await refusal(updateSharedSection(T, ORG, id, { data: { heading: 'Ready', subheading: 'Ana and [TODO: where]' } }, 'u-author'))).toMatchObject(block({ sharedSectionId: id }));
  });

  // Sabotage: in `assertReadyForReaders` ask for every note again (F5); count languages the organisation dropped.
  it('a live page with an old note takes other changes; a new note, or the old one twice, does not go in', async () => {
    const at = (heading: string, es: string): unknown[] => [{ sectionId: 'sec:s', type: 'hero', ...hero(heading, { es: { heading: es } }) }];
    const id = await old('old-note', at('Ready', NOTE));
    expect(await refusal(updatePage(T, ORG, id, { tags: ['spring'] }, 'u-admin'))).toBe('went through');
    expect((await getPage(T, ORG, id))?.tags).toEqual(['spring']);
    expect(await refusal(updatePage(T, ORG, id, { sections: at('Ready', `${NOTE} ${NOTE}`) }, 'u-admin'))).toMatchObject(block({ locale: 'es' }));
    expect(await refusal(updatePage(T, ORG, id, { sections: at(NOTE, NOTE) }, 'u-admin'))).toMatchObject(block({ sectionId: 'sec:s' }));
    const gone = await draft('Dropped language', [{ sectionId: 'sec:s', type: 'hero', ...hero('Ready', { de: { heading: NOTE } }) }]);
    expect(await refusal(transitionPage(T, ORG, gone, 'publish', 'u-admin'))).toBe('went through');
  });

  // Sabotage: ask nothing in `setLocalePublishState`; read withheld languages in `publishBlockers`,
  // or in `assertSharedEditReady`.
  it('a language that is withheld stops nothing, and is asked for when it is released', async () => {
    await updateContentLanguageSettings(T, ORG, { supportedLocales: ['es'] }, 'u-admin');
    const id = await sharedHero('Opening', hero('Ready'));
    const pageId = await draft('Two languages', [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }, { sectionId: 'sec:o', type: 'hero', ...hero('Own', { es: { heading: NOTE } }) }]);
    expect(await refusal(transitionPage(T, ORG, pageId, 'publish', 'u-admin'))).toMatchObject(block({ locale: 'es' }));
    await setLocalePublishState(T, ORG, pageId, 'es', 'draft', 'u-admin');
    expect((await transitionPage(T, ORG, pageId, 'publish', 'u-admin'))?.status).toBe('published');
    expect(await refusal(setLocalePublishState(T, ORG, pageId, 'es', 'published', 'u-admin'))).toMatchObject(block({ sectionId: 'sec:o', locale: 'es' }));
    expect((await getPage(T, ORG, pageId))?.localePublishState?.es).toBe('draft');
    // The words of a shared section are held to the same: nobody reads its Spanish yet.
    expect(await refusal(updateSharedSection(T, ORG, id, { localizations: { es: { heading: NOTE } } }, 'u-author'))).toBe('went through');
    const page = (await getPage(T, ORG, pageId))!;
    await updatePage(T, ORG, pageId, { sections: page.sections.map((s) => (s.sectionId === 'sec:o' ? { ...s, localizations: { es: { heading: 'Propio' } } } : s)) }, 'u-admin');
    expect(await refusal(setLocalePublishState(T, ORG, pageId, 'es', 'published', 'u-admin'))).toMatchObject(block({ name: 'Opening', sharedSectionId: id, locale: 'es' }));
    await updateSharedSection(T, ORG, id, { localizations: { es: { heading: 'Listo' } } }, 'u-author');
    expect(await refusal(setLocalePublishState(T, ORG, pageId, 'es', 'published', 'u-admin'))).toBe('went through');
    expect(await refusal(updateSharedSection(T, ORG, id, { localizations: { es: { heading: NOTE } } }, 'u-author'))).toMatchObject(block({ locale: 'es' }));
  });

  // Sabotage: ask whether the stored language itself is offered (`servedTags`), in each of the three; drop the script step.
  it('a note stored under pt reaches a pt-BR reader, so publishing, releasing and a shared edit ask for it', async () => {
    onTestFinished(async () => { await updateContentLanguageSettings(T, ORG, { supportedLocales: ['es'] }, 'u-admin'); });
    await updateContentLanguageSettings(T, ORG, { supportedLocales: ['pt-BR', 'zh-Hant-TW'] }, 'u-admin');
    const own = (localizations: Raw): unknown[] => [{ sectionId: 'sec:o', type: 'hero', ...hero('Own', localizations) }];
    const pt = await draft('Under pt', own({ pt: { heading: NOTE } }));
    expect(await refusal(transitionPage(T, ORG, pt, 'publish', 'u-admin'))).toMatchObject(block({ sectionId: 'sec:o', locale: 'pt' }));
    const script = await draft('Under a script', own({ 'zh-Hant': { heading: NOTE }, zh: { heading: 'Ready' } }));
    expect(await refusal(transitionPage(T, ORG, script, 'publish', 'u-admin'))).toMatchObject(block({ locale: 'zh-Hant' }));
    // Withheld for pt-BR, the page goes live; releasing pt-BR shows what is under pt.
    await setLocalePublishState(T, ORG, pt, 'pt-BR', 'draft', 'u-admin');
    expect((await transitionPage(T, ORG, pt, 'publish', 'u-admin'))?.status).toBe('published');
    expect(await refusal(setLocalePublishState(T, ORG, pt, 'pt-BR', 'published', 'u-admin'))).toMatchObject(block({ sectionId: 'sec:o', locale: 'pt' }));
    // Withholding a script's words shows those of the language.
    const under = await draft('Under the language', own({ 'zh-Hant': { heading: 'Ready' }, zh: { heading: NOTE } }));
    expect((await transitionPage(T, ORG, under, 'publish', 'u-admin'))?.status).toBe('published');
    expect(await setLocalePublishState(T, ORG, under, 'zh-Hant', 'draft', 'u-admin')).toMatchObject({ alsoWithheld: ['zh'], localePublishState: { 'zh-Hant': 'draft', zh: 'draft' } });
    expect((await getPage(T, ORG, under)) as object).not.toHaveProperty('alsoWithheld');
    expect(await refusal(setLocalePublishState(T, ORG, under, 'zh', 'published', 'u-admin'))).toMatchObject(block({ locale: 'zh' }));
    expect((await setLocalePublishState(T, ORG, under, 'zh-Hant', 'published', 'u-admin'))?.localePublishState, 'released again, though only zh-Hant-TW is offered').toEqual({ zh: 'draft' });
    // With words of its own, pt-BR hides the note. Taking them away would show it.
    const both = await draft('Both', own({ 'pt-BR': { heading: 'Pronto' }, pt: { heading: NOTE } }));
    expect((await transitionPage(T, ORG, both, 'publish', 'u-admin'))?.status).toBe('published');
    expect(await refusal(updatePage(T, ORG, both, { sections: own({ pt: { heading: NOTE } }) }, 'u-admin'))).toMatchObject(block({ locale: 'pt' }));
    const id = await sharedHero('Opening', hero('Ready'));
    await live('Shows it', [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }]);
    expect(await refusal(updateSharedSection(T, ORG, id, { localizations: { pt: { heading: NOTE } } }, 'u-author'))).toMatchObject(block({ sharedSectionId: id, locale: 'pt' }));
    expect(await refusal(updateSharedSection(T, ORG, id, { localizations: { de: { heading: NOTE } } }, 'u-author'))).toBe('went through');
  });

  // Sabotage: read the page's own sections only (`deliverableSectionsForPage`), in each of the two; ask for what readers see already;
  // call a page `onlyShared` when some of its notes are.
  it('a language that is released or added asks about the version of a running test and its shared sections too', async () => {
    const at = (localizations: Raw): Raw => ({ sectionId: 'sec:h', type: 'hero', ...hero('Words', localizations) });
    const released = await live('Tested', [at({})]);
    await setLocalePublishState(T, ORG, released, 'es', 'draft', 'u-admin');
    await testOf(released, await kept(released, [at({ es: { heading: NOTE } })]));
    expect(await refusal(setLocalePublishState(T, ORG, released, 'es', 'published', 'u-admin'))).toMatchObject(block({ sectionId: 'sec:h', locale: 'es' }));
    const id = await sharedHero('Offer', hero('Ready', { pt: { heading: NOTE } }));
    const page = await live('Added', [at({})]);
    await testOf(page, await kept(page, [{ sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }]));
    await old('seen-already', [at({ es: { heading: NOTE } })]);
    const now = { baseLocale: 'en', supportedLocales: ['es'] };
    const add = (locale: string): Promise<unknown> => refusal(assertLanguagesReady(T, ORG, now, { ...now, supportedLocales: ['es', locale] }));
    expect(await add('pt-BR')).toMatchObject({ ...block({ sharedSectionId: id, name: 'Offer', locale: 'pt' }), pages: [{ title: 'Added', onlyShared: true }] });
    expect(await add('it')).toBe('went through');
    await setLocalePublishState(T, ORG, page, 'pt-BR', 'draft', 'u-admin');
    expect(await add('pt-BR')).toBe('went through');
    // A page with a note of its own beside the shared one is still fixed on the page.
    await live('Both kinds', [at({ pt: { heading: NOTE } }), { sectionId: 'sec:s', type: 'hero', ref: { sharedSectionId: id } }]);
    expect((await add('pt-BR') as { pages: unknown[] }).pages).toEqual([{ title: 'Both kinds', slug: expect.any(String) }]);
  });

  // Sabotage: take the page down first in `putSeedLive`; let the refusal through; write the marker all the same.
  it('newer seed content that is refused leaves the built-in page live with what it says', async () => {
    const bare: Section = { sectionId: 'sec:bare', type: 'image', data: { token: 'px-seed' } };
    const about = MARKETING_CONTENT_PAGE_SPECS[0]!;
    const seeds: Array<[string, string, Section[], () => Promise<unknown>, string, string]> = [
      ['page:host-site-home', SYSTEM_SITE_SLUG, DEFAULT_SECTIONS, ensureSystemSite, 'system-site-seed', 'seed'],
      ['page:host-site-features', 'features', FEATURE_SECTIONS, ensureFeaturesPage, 'features-page-seed', 'seed'],
      ['page:host-site-comparison', 'compare', COMPARISON_SECTIONS, ensureComparisonPage, 'comparison-page-seed', 'seed'],
      [`page:host-site-${about.slug}`, about.slug, about.sections, ensureMarketingContentPages, 'marketing-content-pages-seed', about.slug],
    ];
    const before = { sectionId: 'sec:b', type: 'hero', data: { heading: 'Before' } };
    // Two help pages: the first is refused, the second is not, and is then left alone.
    const [help, other] = [DOCS[0]!, DOCS[1]!];
    const helpId = (slug: string): string => `page:host-site-docs-${slug}`;
    seeds.push([helpId(help.slug), help.slug, help.sections, ensureSystemSiteDocs, 'systemsite:docs-seed', 'seed']);
    for (const [pageId, slug, sections] of seeds) {
      await createPage({ tenantId: SYSTEM_SITE_TENANT, orgId: SYSTEM_SITE_ORG, pageId, slug, title: 'Before', sections: [before], createdBy: 'system' });
      await transitionPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, pageId, 'publish', 'system');
      sections.push(bare);
      onTestFinished(() => { sections.splice(sections.indexOf(bare), 1); });
    }
    const seen: string[] = [];
    const cas = storage.kvCompareAndSwap.bind(storage);
    const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...a) => {
      const out = await cas(...a);
      for (const [pageId] of seeds) if ((await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, pageId))?.status !== 'published') seen.push(pageId);
      return out;
    });
    onTestFinished(() => { spy.mockRestore(); });
    for (const [pageId, , , ensure, marker, key] of seeds) {
      await ensure();
      expect(await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, pageId), pageId).toMatchObject({ status: 'published', title: 'Before', sections: [{ data: { heading: 'Before' } }] });
      expect(await new DurableCollection<{ id: string }>(marker, (m) => m.id).get(key), `${pageId}: the next start tries again`).toBeNull();
    }
    const written = (await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, helpId(other.slug)))!.version;
    // The next start: the seed runs once per bound storage, so the same one is bound under a new identity.
    onTestFinished(() => { initHostExtPersistence(storage); });
    initHostExtPersistence(Object.create(storage) as Storage);
    const reads = vi.spyOn(storage, 'kvGet');
    await ensureSystemSiteDocs();
    expect(reads.mock.calls.some(([k]) => k.includes(helpId(help.slug))), 'the seed ran again').toBe(true);
    reads.mockRestore();
    expect((await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, helpId(other.slug)))!.version, 'a page that was taken is not written again').toBe(written);
    expect((await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, helpId(help.slug)))!.title).toBe('Before');
    // The same page with content that is finished: one write, and never away.
    expect(await putSeedLive('page:host-site-home', { title: 'Home', sections: [{ ...before, data: { heading: 'Newer' } }] })).toBe(true);
    expect(await getPage(SYSTEM_SITE_TENANT, SYSTEM_SITE_ORG, 'page:host-site-home')).toMatchObject({ status: 'published', title: 'Home', updatedBy: 'system' });
    expect(seen).toEqual([]);
  });

  // Sabotage: drop the picture half of `assertReadyForReaders`; let `pictureBlockers` skip the live
  // ones' test (every old page is then stuck); ignore `decorative`.
  it('a picture nobody has described does not go live; one that is live already stays', async () => {
    const says = (id: string): Raw => ({ reason: 'publish_blocked', blockers: [expect.objectContaining({ words: true, sectionId: id })] });
    for (const [type, data] of [['image', { token: 'p1' }], ['hero', { heading: 'Hi', imageToken: 'p1' }]] as const) {
      const id = await draft('Picture', [{ sectionId: 'sec:p1', type, data }]);
      expect(await refusal(transitionPage(T, ORG, id, 'publish', 'u-admin')), type).toMatchObject(says('sec:p1'));
      await updatePage(T, ORG, id, { sections: [{ sectionId: 'sec:p1', type, data: { ...data, decorative: true } }] }, 'u-author');
      expect(await refusal(transitionPage(T, ORG, id, 'publish', 'u-admin')), type).toBe('went through');
    }
    const id = await old('page-old-picture', [shot('p2')]);
    expect(await refusal(updatePage(T, ORG, id, { title: 'Old page', sections: [shot('p2'), { sectionId: 'sec:h', type: 'hero', ...hero('New words') }] }, 'u-admin'))).toBe('went through');
    expect(await refusal(updatePage(T, ORG, id, { sections: [shot('p2'), shot('p3')] }, 'u-admin'))).toMatchObject(says('sec:p3'));
    const next = (await openLiveDraft(T, ORG, id, 'u-author')).draft;
    expect(await refusal(publishLiveDraft(T, ORG, next.pageId, 'u-admin'))).toBe('went through');
  });

  // Sabotage: judge by today's status in `seenByReaders`; refuse when the version is gone.
  it('a page that was live with such a picture can come back: taken down, archived, restored, or through an approval', async () => {
    const again = async (id: string): Promise<unknown> => refusal(transitionPage(T, ORG, id, 'publish', 'u-admin'));
    const page = async (id: string): Promise<string> => { await old(id, [shot('p2')]); await updatePage(T, ORG, id, { tags: ['x'] }, 'u-admin'); return id; };
    const down = await page('was-live-down');
    await transitionPage(T, ORG, down, 'unpublish', 'u-admin');
    expect(await again(down)).toBe('went through');
    const archived = await page('was-live-archived');
    await transitionPage(T, ORG, archived, 'archive', 'u-admin');
    await transitionPage(T, ORG, archived, 'unpublish', 'u-admin');
    expect(await again(archived)).toBe('went through');
    const back = await page('was-live-restored');
    await restoreVersion(T, ORG, back, (await listVersions(T, ORG, back))[0]!.versionId, 'u-admin');
    expect(await again(back)).toBe('went through');
    const reviewed = await page('was-live-reviewed');
    await transitionPage(T, ORG, reviewed, 'unpublish', 'u-admin');
    const submitted = await transitionPage(T, ORG, reviewed, 'submit', 'u-author');
    await queueContentApproval(T, ORG, submitted!, undefined, { submittedBy: 'u-author', notify: false });
    const row = await findLatestContentApprovalForPage(T, reviewed);
    await getContentApprovalHandler()!(T, row!.approvalId, 'approved', { decider: actor('u-admin') });
    expect((await getPage(T, ORG, reviewed))?.status).toBe('published');
    // Another picture is still asked for, and a version nobody kept cannot be held against the page.
    const more = await page('was-live-more');
    await transitionPage(T, ORG, more, 'unpublish', 'u-admin');
    await updatePage(T, ORG, more, { sections: [shot('p2'), shot('p9')] }, 'u-admin');
    expect(await again(more)).toMatchObject({ reason: 'publish_blocked', blockers: [expect.objectContaining({ words: true, sectionId: 'sec:p9' })] });
    for (const v of await listVersions(T, ORG, more)) await new DurableCollection<Raw>('cms:pageversion', (x) => x.versionId as string, undefined, (x) => x.tenantId as string).delete(v.versionId);
    expect(await again(more)).toBe('went through');
  });

  // Sabotage: restore and publish in two writes again (each lane); drop the picture half of the promotion in `seenByReaders`.
  it.each(['decide', 'by hand'] as const)('a test\'s winner replaces a live page with an old picture, and is rolled back, with a page for readers at every step (%s)', async (lane) => {
    const id = await old(`promoted-${lane.replace(' ', '-')}`, [shot('p2'), { sectionId: 'sec:h', type: 'hero', ...hero('Before', { es: { heading: NOTE } }) }], { title: 'Before' });
    const winner = await kept(id, [shot('p2'), { sectionId: 'sec:h', type: 'hero', ...hero('After', { es: { heading: NOTE } }) }]);
    const seen = watch(id);
    const events: string[] = [];
    const spy = vi.spyOn(dispatcher, 'emitHostEvent').mockImplementation(async (e) => { if (e.payload.pageId === id && e.type.startsWith('host.cms.page.')) events.push(e.type.slice('host.cms.page.'.length)); });
    onTestFinished(() => { spy.mockRestore(); });
    if (lane === 'decide') {
      await finalizePagePromotion(T, ORG, id, winner, 'u-admin', 'Test', 'exp-1');
      expect(await getPage(T, ORG, id)).toMatchObject({ status: 'published', title: 'Winner' });
      await restorePageBaseline(T, ORG, id, null, 'u-admin', 'Test', 'exp-1', winner);
      expect(await getPage(T, ORG, id)).toMatchObject({ status: 'published', title: 'Before' });
      expect(seen).toEqual(['Before', 'Winner', 'Before']);
      expect(events).toEqual(['restored', 'published', 'restored', 'published']);
    } else {
      expect(await promoteExperiment(T, ORG, id, await testOf(id, winner), 'b', 'u-admin')).toMatchObject({ pendingApproval: false, page: { status: 'published', title: 'Winner' } });
      expect([seen.includes('NO PAGE'), seen.at(-1)]).toEqual([false, 'Winner']);
      // One "published", so that a workflow which starts on it runs once.
      expect(events).toEqual(['restored', 'published']);
    }
  });

  // Sabotage: restore and submit the live page itself (each lane); publish the winner without its announcement;
  // let a turned-down winner keep its receipt open; propose without the receipt's name.
  it.each([['decide', 'approved'], ['decide', 'turned down'], ['by hand', 'approved'], ['by hand', 'turned down']] as const)('behind the approval gate a test\'s winner waits while readers keep the live page (%s, %s)', async (lane, answer) => {
    const at = (heading: string): unknown[] => [shot('p2'), { sectionId: 'sec:h', type: 'hero', ...hero(heading, { es: { heading: NOTE } }) }];
    const id = await old(`gated-${lane}-${answer}`.replace(/ /g, '-'), at('Before'), { title: 'Before', version: 3 });
    const winner = await kept(id, at('After'));
    const key = `exp-${id}`;
    const experimentId = lane === 'by hand' ? await testOf(id, winner) : key;
    await gateOn();
    const address = async (): Promise<string> => (await getPublishedBySlug(T, ORG, id))?.page.title ?? 'NO PAGE';
    const seen = watch(id);
    const told: string[] = [];
    const heard = vi.spyOn(dispatcher, 'emitHostEvent').mockImplementation(async (e) => { if (e.payload.pageId === id && e.type.startsWith('host.cms.page.')) told.push(e.type.slice('host.cms.page.'.length)); });
    onTestFinished(() => { heard.mockRestore(); });
    expect(await address()).toBe('Before');
    if (lane === 'decide') expect(await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Test', key)).toMatchObject({ pendingApproval: true });
    else expect(await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author')).toMatchObject({ pendingApproval: true, experiment: { status: 'promoted' }, page: { status: 'in_review', title: 'Winner', draftOf: id } });
    expect([await address(), told]).toEqual(['Before', []]);
    const draft = (await openLiveDraft(T, ORG, id, 'u-admin')).draft;
    const receipt = async (): Promise<unknown> => Object.values((await getPage(T, ORG, id))!.promotionReceipts!)[0];
    if (answer === 'approved') {
      expect(await approve(draft.pageId)).toBe('went through');
      expect(await address()).toBe('Winner');
      expect(told).toEqual(['restored', 'published']); // once, as without the gate
      expect(await receipt()).toMatchObject({ phase: 'finalized', pendingApproval: false });
      const history = await Promise.all((await listVersions(T, ORG, id)).map((v) => getVersion(T, ORG, id, v.versionId)));
      expect(history.some((v) => v?.snapshot.title === 'Before')).toBe(true);
      expect(await getPage(T, ORG, draft.pageId)).toBeNull();
    } else {
      await getContentApprovalHandler()!(T, (await findLatestContentApprovalForPage(T, draft.pageId))!.approvalId, 'rejected', { decider: actor('u-admin') });
      expect([await address(), told]).toEqual(['Before', []]);
      expect(await receipt()).toMatchObject({ phase: 'rolled_back', pendingApproval: false });
      expect(await getPage(T, ORG, draft.pageId)).toMatchObject({ status: 'draft', title: 'Winner' }); // the author can go on with it
    }
    expect(seen).toEqual(answer === 'approved' ? ['Before', 'Winner'] : ['Before']);
  });

  // Sabotage: take the live page down for the old content; leave the winner's draft in review.
  it('behind the approval gate a promotion is taken back with a page for readers at every step', async () => {
    const at = (heading: string): unknown[] => [{ sectionId: 'sec:h', type: 'hero', ...hero(heading) }];
    const id = await old('gated-back', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before', { es: { heading: NOTE } }) }], { title: 'Before' });
    const winner = await kept(id, at('After'));
    await gateOn();
    const seen = watch(id);
    const go = (): Promise<unknown> => finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Test', 'exp-back');
    const waiting = async (): Promise<string> => (await openLiveDraft(T, ORG, id, 'u-admin')).draft.pageId;
    // Still waiting: the request is closed and its draft is gone.
    await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Test', 'exp-early');
    const asked = (await findLatestContentApprovalForPage(T, await waiting()))!;
    await restorePageBaseline(T, ORG, id, null, 'u-author', 'Test', 'exp-early', winner);
    expect((await getApproval(asked.approvalId)) ?? null).toBeNull();
    expect(seen).toEqual(['Before']);
    // Approved: the old content waits in its turn, and its old note is no news.
    await go();
    expect(await approve(await waiting())).toBe('went through');
    await restorePageBaseline(T, ORG, id, null, 'u-author', 'Test', 'exp-back', winner);
    expect(seen).toEqual(['Before', 'Winner']);
    expect(await approve(await waiting())).toBe('went through');
    expect(seen).toEqual(['Before', 'Winner', 'Before']);
  });

  // Sabotage: write the winner over the draft that is there.
  it('a draft with somebody\'s changes is not written over by a promotion', async () => {
    const id = await old('gated-busy', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before' });
    const experimentId = await testOf(id, await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]));
    await gateOn();
    const theirs = (await openLiveDraft(T, ORG, id, 'u-author')).draft;
    await updatePage(T, ORG, theirs.pageId, { title: 'Theirs' }, 'u-author');
    expect(await refusal(promoteExperiment(T, ORG, id, experimentId, 'b', 'u-admin'))).toMatchObject({ reason: 'draft_exists' });
    expect(await getPage(T, ORG, theirs.pageId)).toMatchObject({ title: 'Theirs', status: 'draft' });
    expect(await getPage(T, ORG, id)).toMatchObject({ title: 'Before', status: 'published' });
    await deletePage(T, ORG, theirs.pageId);
    expect(await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-admin')).toMatchObject({ pendingApproval: true });
  });

  /** A test whose winner is live and which rolls back into a page with somebody's draft: the rollback is held. */
  const heldTest = async (name: string) => {
    const id = await old(`held-${name}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
    const experimentId = `exp-held-${name}`;
    registerCmsExperimentSurface();
    await putExperimentRow({ experimentId, tenantId: T, orgId: ORG, name: `Words ${name}`, hypothesis: '', surface: { kind: 'cms.page', ref: id }, unit: 'visitor', design: { type: 'ab' },
      arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: winner, weight: 50 }], mode: 'decide', status: 'running', salt: 's', promotionRunId: 'run-1',
      epochs: [{ epoch: 1, weights: { control: 2, b: 98 }, at: '2026-12-01T00:00:00.000Z', reason: 'ramp', stage: 3 }], promotion: { winner: 'b', holdoutPct: 2 },
      createdBy: 'u-admin', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
    const ctx = { actor: 'system:test', now: '2026-12-02T00:00:00.000Z', runId: 'run-1' };
    await finalizeExperiment(T, ORG, experimentId, ctx);
    const theirs = (await openLiveDraft(T, ORG, id, 'u-author')).draft.pageId;
    await updatePage(T, ORG, theirs, { title: 'Theirs' }, 'u-author');
    const gateOff = await gateOn();
    return {
      id, theirs, gateOff, experimentId,
      rollBack: (by = ctx.actor): Promise<unknown> => refusal(rollbackExperiment(T, ORG, experimentId, { ...ctx, actor: by, reason: 'breach' })),
      told: async () => (await storage.listNotifications({ tenantId: T, limit: 500, includeArchived: true })).filter((n) => n.type === 'cms.rollback-held' && n.message?.includes(`“Words ${name}”`)),
      row: async () => (await getExperimentRow(T, ORG, experimentId))?.promotion,
    };
  };

  // Sabotage: drop the wait in `reconcilePagePromotion`; tell again on every pass; go on while the draft is there;
  // leave the receipt behind when a tag changes (`keepPromotions`).
  it.each(['discarded', 'published', 'released'] as const)('a rollback that a draft stands in the way of is told once, and goes on when that draft is %s', async (then) => {
    const { id, theirs, gateOff, rollBack, told, row } = await heldTest(then);
    const seen = watch(id);
    expect(await rollBack()).toMatchObject({ reason: 'draft_exists' });
    const first = await told();
    expect(first.length).toBeGreaterThan(0);
    expect(new Set(first.map((n) => n.recipientUserId)).size).toBe(first.length);
    expect(first[0]?.actionUrl).toContain(encodeURIComponent(theirs));
    expect((await row())?.rollbackHeld).toMatchObject({ pageId: theirs });
    // More passes, another try and a tag tell nobody again and touch nothing.
    await continueHeldRollbacks();
    await rollBack();
    await updatePage(T, ORG, id, { tags: ['spring'] }, 'u-admin');
    await continueHeldRollbacks();
    expect((await told()).length).toBe(first.length);
    expect(await getPage(T, ORG, theirs)).toMatchObject({ title: 'Theirs', status: 'draft' });
    if (then === 'discarded') await deletePage(T, ORG, theirs);
    else if (then === 'published') await publishLiveDraft(T, ORG, theirs, 'u-admin');
    else {
      await gateOff();
      const release = await createRelease(T, ORG, { name: 'Autumn' }, 'u-admin');
      await addToRelease(T, ORG, release.releaseId, { pageId: id }, 'u-admin');
      await publishRelease(T, ORG, release.releaseId, 'u-admin');
      await processReleases();
    }
    await gateOff(); // it was asked for under review, and stays so
    await continueHeldRollbacks();
    expect((await row())?.rollbackHeld).toBeUndefined();
    expect((await told()).length).toBe(first.length);
    const next = await getPage(T, ORG, liveDraftIdFor(id));
    if (then !== 'discarded') {
      expect([next, (await getPublishedBySlug(T, ORG, id))?.page.title]).toEqual([null, 'Theirs']); // a person's words are not rolled back
      return;
    }
    expect(next).toMatchObject({ status: 'in_review', title: 'Before' });
    expect((await row())?.contentRestoredAt).toBeTruthy();
    expect(new Set(seen)).toEqual(new Set(['Winner']));
    expect(await approve(next!.pageId)).toBe('went through');
    expect(seen.at(-1)).toBe('Before');
  });

  // Sabotage: let the sweep ask in its own name; forget who asked in the receipt; name only the first.
  it('whoever asked for a rollback that waited cannot approve it, and somebody else can', async () => {
    await approvers();
    const { id, theirs, experimentId, rollBack } = await heldTest('asker');
    await rollBack('u-asks');
    await rollBack('u-admin'); // asked for again while it waits
    await deletePage(T, ORG, theirs);
    await continueHeldRollbacks();
    const draftId = liveDraftIdFor(id);
    expect(await findLatestContentApprovalForPage(T, draftId)).toMatchObject({ status: 'pending', submitters: ['u-asks'], submitterCauses: ['u-admin'] });
    expect(await approve(draftId, 'u-asks')).toMatchObject(OWN);
    expect(await approve(draftId, 'u-admin')).toMatchObject(OWN);
    expect(await approve(draftId, 'u-other')).toBe('went through');
    expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Before');
    // The test's own record says whose rollback it was, and that the sweep went on with it.
    expect((await listChain(T)).filter((e) => e.kind === 'experiment.decision' && e.payload.experimentId === experimentId && e.payload.action === 'rollback').map((e) => e.payload))
      .toMatchObject([{ actor: 'u-asks', via: 'system:cms-scheduler', reason: 'draft_gone' }]);
    // The review has the names now; the page keeps none.
    expect(await namedOn(id)).toEqual([]);
  });

  // Sabotage: keep the actor alone, without the people and keys of its run.
  it('the person behind a run with a key cannot approve the rollback that run asked for and that waited', async () => {
    await approvers();
    const before = __delegationLookupForTests();
    registerDelegationLookup(async (k) => (k === 'k1' ? { id: k, issuer: 'u-asks', tenantId: T, declaredScopes: [] } : null));
    onTestFinished(() => { registerDelegationLookup(before ?? (async () => null)); });
    const { id, theirs, rollBack } = await heldTest('keyed');
    await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: { keys: ['apikey:k1'], people: ['u-admin'] } }, () => rollBack('apikey:k1'));
    await deletePage(T, ORG, theirs);
    await continueHeldRollbacks();
    expect(await approve(liveDraftIdFor(id), 'u-admin'), 'who started the run').toMatchObject(OWN);
    expect(await approve(liveDraftIdFor(id), 'u-asks'), 'whose key it is').toMatchObject(OWN);
    expect(await approve(liveDraftIdFor(id), 'u-other')).toBe('went through');
  });

  // Sabotage: skip the receipts in `eraseCmsSubject`; take the entry out instead of marking it.
  it('a rollback that waits goes on when the person who asked is erased, and names them nowhere', async () => {
    await approvers();
    const { id, theirs, rollBack } = await heldTest('erased');
    await rollBack('u-gone');
    const mine = async (): Promise<unknown> => ((await exportCmsSubject(T, 'u-gone')).cmsPagesAttributed as Array<{ pageId: string }> | undefined)?.find((p) => p.pageId === id);
    expect(await mine()).toMatchObject({ askedForPromotion: true });
    await eraseCmsSubject(T, 'u-gone');
    expect(await mine()).toBeUndefined();
    expect(await namedOn(id)).toEqual(['[erased]']);
    await deletePage(T, ORG, theirs);
    await continueHeldRollbacks();
    // As an erased submitter of any review: the entry stays, so it is somebody's request, and it is nobody who can decide.
    expect(await findLatestContentApprovalForPage(T, liveDraftIdFor(id))).toMatchObject({ status: 'pending', submitters: ['[erased]'] });
    expect(await approve(liveDraftIdFor(id), 'u-gone')).not.toBe('went through');
    expect(await approve(liveDraftIdFor(id), 'u-other')).toBe('went through');
  });

  // Sabotage: go on with it in the sweep's name.
  it('a rollback that waits and names nobody, as from before the upgrade, goes no further until a person asks for it', async () => {
    await approvers();
    const { id, theirs, experimentId, rollBack, row } = await heldTest('nobody');
    await rollBack('u-asks');
    expect(await namedOn(id)).toEqual(['u-asks']);
    // As a receipt was stored before it named anybody: a rollback that was under way at the upgrade.
    const [stored, ...more] = (await storage.kvList('hostext:')).filter((r) => r.value.includes(experimentId) && r.value.includes(',"askedBy":["u-asks"]'));
    expect(more).toEqual([]);
    await storage.kvSet(stored!.key, stored!.value.replace(',"askedBy":["u-asks"]', ''));
    expect((await getPage(T, ORG, id))!.promotionReceipts![experimentId]).toMatchObject({ phase: 'rolling_back' });
    expect(await namedOn(id)).toEqual([]);
    await deletePage(T, ORG, theirs);
    await continueHeldRollbacks();
    expect(await getPage(T, ORG, liveDraftIdFor(id)), 'nothing is filed for nobody').toBeNull();
    expect(await findLatestContentApprovalForPage(T, liveDraftIdFor(id))).toBeNull();
    expect((await row())?.rollbackHeld).toBeDefined();
    expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Winner');
    expect(await rollBack('u-asks')).toBe('went through');
    expect(await approve(liveDraftIdFor(id), 'u-asks')).toMatchObject(OWN);
    expect(await approve(liveDraftIdFor(id), 'u-other')).toBe('went through');
  });

  // Sabotage: end the hold whatever the page says; say it on every pass; keep it once the old words are back.
  it('a held rollback does not write over a page that was changed since: it says so once, until the old words are back', async () => {
    const { id, theirs, experimentId, rollBack, told, row } = await heldTest('changed');
    await rollBack();
    expect(await refusal(dismissRollbackNote(T, ORG, experimentId))).toMatchObject({ reason: 'rollback_waits' });
    const before = (await told()).length;
    await updatePage(T, ORG, id, { title: 'Winner, corrected' }, 'u-admin');
    await deletePage(T, ORG, theirs);
    await continueHeldRollbacks();
    const now = await told();
    expect(now.length).toBeGreaterThan(before);
    expect(now.some((n) => n.message?.includes('changed since') && n.actionUrl?.endsWith(encodeURIComponent(id)))).toBe(true);
    expect((await row())?.rollbackHeld).toMatchObject({ pageId: id, changed: true });
    await continueHeldRollbacks();
    expect((await told()).length).toBe(now.length);
    expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Winner, corrected');
    expect(await getPage(T, ORG, liveDraftIdFor(id))).toBeNull();
    // Somebody has seen it: it stays off, and no pass brings it back.
    await dismissRollbackNote(T, ORG, experimentId);
    await continueHeldRollbacks();
    expect((await row())?.rollbackHeld).toBeUndefined();
    expect((await told()).length).toBe(now.length);
    await updatePage(T, ORG, id, { title: 'Before', sections: [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }] }, 'u-admin');
    await continueHeldRollbacks();
    expect((await heldRollbacks.list()).filter((h) => h.pageId === id)).toEqual([]);
  });

  // Sabotage: start every tick from the first row; read the whole store in one tick; keep the mark when nothing is left.
  it('one tick reads one page of the waiting rollbacks, and the next goes on behind it', async () => {
    const wait = (tenantId: string, pageId: string, n: number): Parameters<typeof heldRollbacks.put>[0] => ({ tenantId, orgId: ORG, pageId, experimentId: `x${String(n).padStart(4, '0')}`, draftId: 'none', at: '2026-12-01T00:00:00.000Z' });
    // `!` sorts before every other workspace and `~` after. A page that cannot be read keeps its row.
    const stuck = Array.from({ length: HELD_PER_TICK }, (_, i) => wait('!first', 'page:unreadable', i));
    for (const row of [...stuck, wait('~last', 'page:gone', 0)]) await heldRollbacks.put(row);
    const read = storage.kvGet.bind(storage);
    const spy = vi.spyOn(storage, 'kvGet').mockImplementation(async (key) => { if (key.includes('page:unreadable')) throw new Error('unreadable'); return read(key); });
    onTestFinished(async () => { spy.mockRestore(); for (const row of stuck) await heldRollbacks.delete(`!first/${row.experimentId}`); });
    const waits = async (): Promise<number> => (await heldRollbacks.listByPrefix('~last/')).length;
    await continueHeldRollbacks();
    expect(await waits(), 'behind the first page').toBe(1);
    await continueHeldRollbacks();
    expect(await waits(), 'its page is gone, so it is settled').toBe(0);
    expect((await heldRollbacks.listByPrefix('!first/')).length, 'and the first page waits on').toBe(HELD_PER_TICK);
    await heldRollbacks.put(wait('~last', 'page:gone', 1));
    await continueHeldRollbacks();
    expect(await waits(), 'after the last page the first comes again').toBe(1);
    await continueHeldRollbacks();
    expect(await waits()).toBe(0);
    // Nothing is left behind the mark: the rows there were settled by hand between two ticks.
    await continueHeldRollbacks();
    await heldRollbacks.put(wait('!a', 'page:gone', 0));
    const early = async (): Promise<number> => (await heldRollbacks.listByPrefix('!a/')).length;
    await heldRollbacks.put(wait('~last', 'page:gone', 2));
    await heldRollbacks.delete('~last/x0002');
    await continueHeldRollbacks();
    expect(await early(), 'a tick with nothing left to read').toBe(1);
    await continueHeldRollbacks();
    expect(await early(), 'and the next starts again, so a row in front of the mark is not passed over').toBe(0);
    // A new process has no mark: it starts from the first row and still comes to the last.
    await heldRollbacks.put(wait('!a', 'page:gone', 1));
    await heldRollbacks.put(wait('~last', 'page:gone', 3));
    const again = '../src/features/cms/pageExperimentsService.ts?restarted';
    const { continueHeldRollbacks: afterRestart } = await import(again) as { continueHeldRollbacks: () => Promise<void> };
    await afterRestart();
    expect([await early(), await waits()]).toEqual([0, 1]);
    await afterRestart();
    expect(await waits()).toBe(0);
  });

  // Sabotage: take a hold that exists for one that was told.
  it('a hold that nobody could be told of is told by the next pass', async () => {
    const { rollBack, told, row } = await heldTest('untold');
    const spy = vi.spyOn(storage, 'insertNotification').mockRejectedValue(new Error('server stopped'));
    await rollBack();
    spy.mockRestore();
    expect(await told()).toHaveLength(0);
    await continueHeldRollbacks();
    const n = (await told()).length;
    expect(n).toBeGreaterThan(0);
    await continueHeldRollbacks();
    expect((await told()).length).toBe(n);
    expect((await row())?.rollbackHeld).toBeDefined();
  });

  // Sabotage: leave the mark to the sweep alone.
  it('a held rollback that is asked for again by hand takes its warning away', async () => {
    const { id, theirs, rollBack, row } = await heldTest('by-hand');
    await rollBack();
    await deletePage(T, ORG, theirs);
    expect(await rollBack()).toBe('went through');
    expect(await row()).toMatchObject({ contentRestoredAt: expect.any(String) });
    expect((await row())?.rollbackHeld).toBeUndefined();
    expect(await getPage(T, ORG, liveDraftIdFor(id))).toMatchObject({ status: 'in_review', title: 'Before' });
  });

  /** Runs `act` just before the nth stored read, write or removal of this page or its draft in `work`. False when `work` had fewer. */
  const interrupt = async (id: string, point: number, work: () => Promise<unknown>, act: () => Promise<unknown>): Promise<boolean> => {
    const [get, cas, cad] = [storage.kvGet.bind(storage), storage.kvCompareAndSwap.bind(storage), storage.kvCompareAndDelete.bind(storage)];
    let n = 0;
    let done = false;
    const step = async (key: string): Promise<void> => {
      if (!key.includes(id) && !key.includes(liveDraftIdFor(id))) return;
      n += 1;
      if (n !== point || done) return;
      done = true;
      reads.mockImplementation(get); writes.mockImplementation(cas); removals.mockImplementation(cad);
      await act();
    };
    const reads = vi.spyOn(storage, 'kvGet').mockImplementation(async (...a) => { await step(a[0]); return get(...a); });
    const writes = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...a) => { await step(a[0]); return cas(...a); });
    const removals = vi.spyOn(storage, 'kvCompareAndDelete').mockImplementation(async (...a) => { await step(a[0]); return cad(...a); });
    await work().catch(() => undefined);
    reads.mockRestore(); writes.mockRestore(); removals.mockRestore();
    return done;
  };

  // Sabotage: close the receipt whoever joined since it was read; leave the names out of what a write compares.
  it('somebody who joins a promotion at any point before its review is filed is named in it', async () => {
    await gateOn();
    let joined = 0;
    for (let point = 1; point < 200; point += 1) {
      const id = await old(`joined-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
      const x = `exp-joined-${point}`;
      let asks = false;
      const met = await interrupt(id, point, () => finalizePagePromotion(T, ORG, id, winner, 'u-asks', 'Words', x), async () => {
        asks = (await getPage(T, ORG, id))?.promotionReceipts?.[x]?.phase === 'prepared';
        if (asks) await preparePagePromotion(T, ORG, id, x, winner, 'u-other', 'finalize', ['u-other']);
      });
      if (!met) break;
      if (asks) {
        joined += 1;
        expect(await findLatestContentApprovalForPage(T, liveDraftIdFor(id)), `point ${point}`).toMatchObject({ status: 'pending', submitters: ['u-asks'], submitterCauses: ['u-other'] });
      }
      await deletePage(T, ORG, id);
    }
    expect(joined).toBeGreaterThan(5);
  }, 60_000);

  // Sabotage: drop `read` from the guard of `reconcilePagePromotion`.
  it('a review that is approved at any point of the rollback never leaves the losing version live and the test closed', async () => {
    await gateOn();
    const ends = new Set<string>();
    let points = 0;
    for (let point = 1; point < 400; point += 1) {
      const id = await old(`crossed-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
      const x = `exp-crossed-${point}`;
      await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Words', x);
      const draftId = liveDraftIdFor(id);
      let answer: unknown;
      const met = await interrupt(id, point, () => restorePageBaseline(T, ORG, id, null, 'system:test', 'Words', x, winner), async () => {
        // The rollback may have closed the review, and removed its row, by now.
        answer = await findLatestContentApprovalForPage(T, draftId) ? await approve(draftId) : 'closed';
      });
      if (!met) break;
      const live = (await getPage(T, ORG, id))!;
      const draft = await getPage(T, ORG, draftId);
      ends.add(live.title);
      if (live.title === 'Winner') { // approved first: the old words wait for their own review
        expect(answer, `point ${point}`).toBe('went through');
        expect(live.promotionReceipts![x], `point ${point}`).toMatchObject({ phase: 'rolled_back', pendingApproval: true });
        expect(draft, `point ${point}`).toMatchObject({ status: 'in_review', title: 'Before' });
        expect(await approve(draftId)).toBe('went through');
        expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Before');
      } else {
        expect(live, `point ${point}`).toMatchObject({ title: 'Before', status: 'published' });
        expect(live.promotionReceipts![x], `point ${point}`).toMatchObject({ phase: 'rolled_back', pendingApproval: false });
        expect(draft).toBeNull();
      }
      await deletePage(T, ORG, id);
      points = point;
    }
    expect(points).toBeGreaterThan(5);
    expect(ends).toEqual(new Set(['Winner', 'Before']));
  }, 120_000);

  /** The old words wait for a review of their own, and its approval brings them back. */
  const oldWordsWait = async (id: string, x: string, at: string): Promise<void> => {
    const draftId = liveDraftIdFor(id);
    expect((await getPage(T, ORG, id))?.promotionReceipts?.[x], at).toMatchObject({ phase: 'rolled_back', pendingApproval: true });
    expect(await getPage(T, ORG, draftId), at).toMatchObject({ status: 'in_review', title: 'Before' });
    expect((await listApprovals(T, 'pending')).filter((a) => a.pageId === draftId), at).toHaveLength(1);
    expect(await approve(draftId), at).toBe('went through');
    expect((await getPublishedBySlug(T, ORG, id))?.page.title, at).toBe('Before');
  };

  // Sabotage: take any draft of the receipt for the rollback's own (`current` in `openLiveDraft`); remove whatever has
  // the draft's id (`sameDraft`); close every review of that id with it (`itsReviews`).
  it('a rollback at any point of the approval ends with the old page live, or waiting for its own review', async () => {
    await gateOn();
    const ends = new Set<string>();
    let points = 0;
    for (let point = 1; point < 400; point += 1) {
      const id = await old(`met-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
      const x = `exp-met-${point}`;
      await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Words', x);
      let went: unknown;
      const met = await interrupt(id, point, () => approve(liveDraftIdFor(id)), async () => { went = await refusal(restorePageBaseline(T, ORG, id, null, 'system:test', 'Words', x, winner)); });
      if (!met) break;
      points = point;
      const at = `point ${point}`;
      expect(went, at).toBe('went through');
      const live = (await getPage(T, ORG, id))!;
      ends.add(live.title);
      if (live.title === 'Winner') await oldWordsWait(id, x, at);
      else {
        expect(live, at).toMatchObject({ title: 'Before', status: 'published' });
        expect(live.promotionReceipts![x], at).toMatchObject({ phase: 'rolled_back', pendingApproval: false });
        expect(await getPage(T, ORG, liveDraftIdFor(id)), at).toBeNull();
        expect((await listApprovals(T, 'pending')).filter((q) => q.pageId === liveDraftIdFor(id)), at).toEqual([]);
      }
      await deletePage(T, ORG, id);
    }
    expect(points).toBeGreaterThan(5);
    expect(ends).toEqual(new Set(['Winner', 'Before']));
  }, 120_000);

  it('a rollback does not take a published winner whose draft could not be removed for its own request', async () => {
    const id = await old('draft-kept', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
    await gateOn();
    await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Words', 'exp-kept');
    const spy = vi.spyOn(storage, 'kvCompareAndDelete').mockRejectedValue(new Error('the store is busy'));
    expect(await approve(liveDraftIdFor(id))).toBe('went through');
    spy.mockRestore();
    expect((await getPage(T, ORG, id))?.title).toBe('Winner');
    expect(await getPage(T, ORG, liveDraftIdFor(id))).toMatchObject({ status: 'in_review', title: 'Winner' });
    await restorePageBaseline(T, ORG, id, null, 'system:test', 'Words', 'exp-kept', winner);
    await oldWordsWait(id, 'exp-kept', 'after the removal failed');
  });

  // Sabotage: close every review under the draft's id, not only those the removed draft had.
  it('a review asked for while the used draft is being removed stays open', async () => {
    await gateOn();
    const id = await old('asked-again', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const [one, two] = [await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]), await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('Later') }])];
    const draftId = liveDraftIdFor(id);
    await finalizePagePromotion(T, ORG, id, one, 'u-author', 'Words', 'exp-one');
    const remove = storage.kvCompareAndDelete.bind(storage);
    let asked: unknown;
    const spy = vi.spyOn(storage, 'kvCompareAndDelete').mockImplementation(async (...a) => {
      const gone = await remove(...a);
      if (gone && asked === undefined && !(await getPage(T, ORG, draftId))) { asked = null; asked = await finalizePagePromotion(T, ORG, id, two, 'u-author', 'Words', 'exp-two'); }
      return gone;
    });
    expect(await approve(draftId)).toBe('went through');
    spy.mockRestore();
    expect(asked).toMatchObject({ pendingApproval: true });
    expect((await listApprovals(T, 'pending')).filter((q) => q.pageId === draftId)).toHaveLength(1);
    expect(await approve(draftId)).toBe('went through');
    expect(JSON.stringify((await getPage(T, ORG, id))!.sections)).toContain('Later');
  });

  // Sabotage: submit the draft whatever version it has.
  it('an edit at any point of a promotion does not go live as the winner', async () => {
    await gateOn();
    const answers = new Set<string>();
    let met = true;
    for (let point = 1; met && point < 400; point += 1) {
      const id = await old(`edited-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const experimentId = await testOf(id, await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]));
      const draftId = liveDraftIdFor(id);
      let edited = false;
      let said: unknown;
      met = await interrupt(id, point, async () => { said = await refusal(promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author')); }, async () => {
        if (await getPage(T, ORG, draftId)) { edited = true; await updatePage(T, ORG, draftId, { title: 'Edited' }, 'u-admin'); }
      });
      if (!edited) continue;
      const draft = (await getPage(T, ORG, draftId))!;
      expect(draft.title, `point ${point}`).toBe('Edited');
      if (said === 'went through') {
        answers.add('asked');
        expect(await approve(draftId), `point ${point}`).toMatchObject({ reason: 'stale_review' });
      } else {
        answers.add('refused');
        expect(said, `point ${point}`).toMatchObject({ reason: 'draft_exists' });
        expect(draft).toMatchObject({ status: 'draft' });
        expect(draft.promotes).toBeUndefined();
      }
      expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Before');
      await deletePage(T, ORG, draftId);
      await deletePage(T, ORG, id);
    }
    expect(answers).toEqual(new Set(['asked', 'refused']));
  }, 120_000);

  // Sabotage: take any draft in review for the promotion's own (`closeByHand`).
  it("a promotion that somebody's draft in review refused does not stand in the way of the page's next test", async () => {
    const id = await old('others-review', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
    const experimentId = await testOf(id, winner);
    await gateOn();
    const theirs = (await openLiveDraft(T, ORG, id, 'u-author')).draft.pageId;
    await updatePage(T, ORG, theirs, { title: 'Theirs' }, 'u-author');
    await transitionPage(T, ORG, theirs, 'submit', 'u-author');
    expect(await refusal(promoteExperiment(T, ORG, id, experimentId, 'b', 'u-admin'))).toMatchObject({ reason: 'draft_exists' });
    expect(Object.values((await getPage(T, ORG, id))!.promotionReceipts!).map((r) => r.phase)).toEqual(['rolled_back']);
    await deletePage(T, ORG, theirs);
    await expect(finalizePagePromotion(T, ORG, id, winner, 'u-admin', 'Next', 'exp-next')).resolves.toMatchObject({ pendingApproval: true });
  });

  // Sabotage: delete the draft whatever a person wrote in it.
  it('a waiting winner that a manager has changed is kept as a draft when the test is rolled back', async () => {
    const id = await old('manager-edit', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
    await gateOn();
    await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Words', 'exp-manager');
    const draftId = liveDraftIdFor(id);
    const asked = (await findLatestContentApprovalForPage(T, draftId))!.approvalId;
    await updatePage(T, ORG, draftId, { title: 'Winner, corrected' }, 'u-admin');
    await restorePageBaseline(T, ORG, id, null, 'system:test', 'Words', 'exp-manager', winner);
    const draft = await getPage(T, ORG, draftId);
    expect(draft).toMatchObject({ title: 'Winner, corrected', status: 'draft' });
    expect(draft?.promotes).toBeUndefined();
    expect(await getApproval(asked)).toMatchObject({ status: 'rejected', note: expect.stringContaining('stays as a draft') });
    expect((await getPage(T, ORG, id))?.promotionReceipts?.['exp-manager']).toMatchObject({ phase: 'rolled_back', pendingApproval: false });
  });

  // Sabotage: remove the draft whatever it is by then (`only` in `withdrawProposal`).
  it('a change saved at any point of a rollback is kept as a draft', async () => {
    await gateOn();
    let kepts = 0;
    for (let point = 1; point < 400; point += 1) {
      const id = await old(`late-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
      const x = `exp-late-${point}`;
      await finalizePagePromotion(T, ORG, id, winner, 'u-author', 'Words', x);
      let saved: unknown;
      const met = await interrupt(id, point, () => refusal(restorePageBaseline(T, ORG, id, null, 'system:test', 'Words', x, winner)), async () => { saved = await updatePage(T, ORG, liveDraftIdFor(id), { title: 'Winner, corrected' }, 'u-admin').catch(() => null); });
      if (!met) break;
      const at = `point ${point}`;
      if (saved) {
        kepts += 1;
        const mine = await getPage(T, ORG, liveDraftIdFor(id));
        expect(mine, at).toMatchObject({ title: 'Winner, corrected', status: 'draft' });
        expect(mine?.promotes, at).toBeUndefined();
      }
      expect(await getPage(T, ORG, id), at).toMatchObject({ title: 'Before', status: 'published' });
      expect((await getPage(T, ORG, id))?.promotionReceipts?.[x], at).toMatchObject({ phase: 'rolled_back', pendingApproval: false });
      await deletePage(T, ORG, id);
    }
    expect(kepts).toBeGreaterThan(1);
  }, 120_000);

  // Sabotage: undo what another attempt wrote (close without looking for a waiting draft); let a second receipt start.
  it('two promotions of one winner at once, the second at every point of the first, end as one review', async () => {
    await gateOn();
    let points = 0;
    for (let point = 1; point < 60; point += 1) {
      const id = await old(`twice-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
      const experimentId = await testOf(id, winner);
      const go = (who: string): Promise<unknown> => promoteExperiment(T, ORG, id, experimentId, 'b', who).then((x) => ({ pendingApproval: x?.pendingApproval, page: x?.page?.pageId }), (err: OpenwopError) => ({ status: err.httpStatus, says: err.message }));
      const cas = storage.kvCompareAndSwap.bind(storage);
      let n = 0;
      let second: unknown;
      const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...a) => {
        n += 1;
        if (n === point) { spy.mockImplementation(cas); second = await go('u-admin'); }
        return cas(...a);
      });
      const first = await go('u-author');
      spy.mockRestore();
      if (second === undefined) break; // the first has no write left to interrupt
      points = point;
      const draftId = liveDraftIdFor(id);
      const asked = { pendingApproval: true, page: draftId };
      for (const answer of [first, second]) expect([asked, { status: 409, says: expect.any(String) }], `point ${point}`).toContainEqual(answer);
      expect([first, second], `point ${point}`).toContainEqual(asked);
      expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Before');
      expect(await getPage(T, ORG, draftId), `point ${point}`).toMatchObject({ status: 'in_review', title: 'Winner' });
      expect((await listApprovals(T, 'pending')).filter((x) => x.pageId === draftId)).toHaveLength(1);
      const told: string[] = [];
      const heard = vi.spyOn(dispatcher, 'emitHostEvent').mockImplementation(async (e) => { if (e.payload.pageId === id) told.push(e.type); });
      expect(await approve(draftId), `point ${point}`).toBe('went through');
      heard.mockRestore();
      expect(told.filter((x) => x === 'host.cms.page.published'), `point ${point}`).toHaveLength(1);
      expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Winner');
      expect(Object.values((await getPage(T, ORG, id))!.promotionReceipts!).filter((r) => r.phase === 'finalized')).toMatchObject([{ pendingApproval: false }]);
    }
    expect(points).toBeGreaterThan(5);
  }, 60_000);

  // Sabotage: close whatever still waits to be marked, also when its draft is in review.
  it('a second promotion that fails does not close the first, which already waits for its review', async () => {
    await gateOn();
    let failed = 0;
    for (let point = 1; point < 60; point += 1) {
      const id = await old(`second-fails-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
      const experimentId = await testOf(id, await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]));
      const draftId = liveDraftIdFor(id);
      let said: unknown;
      const met = await interrupt(id, point, async () => { said = await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author').then((x) => x?.pendingApproval, (err: Error) => err.message); }, async () => {
        const receipt = Object.values((await getPage(T, ORG, id))?.promotionReceipts ?? {})[0];
        if (receipt?.phase !== 'prepared' || (await getPage(T, ORG, draftId))?.status !== 'in_review') return;
        const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockRejectedValueOnce(new Error('the store is busy'));
        const second = await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-admin').then(() => '', (err: Error) => err.message);
        spy.mockRestore();
        if (second === 'the store is busy') failed += 1;
      });
      if (!met) break;
      expect(said, `point ${point}`).toBe(true);
      expect(await getPage(T, ORG, draftId), `point ${point}`).toMatchObject({ status: 'in_review', title: 'Winner' });
      // One receipt and one review: the first was not closed and asked for again.
      expect(Object.values((await getPage(T, ORG, id))!.promotionReceipts!).map((r) => r.phase), `point ${point}`).toEqual(['finalized']);
      expect((await listApprovals(T)).filter((q) => q.pageId === draftId).map((q) => q.status), `point ${point}`).toEqual(['pending']);
      await deletePage(T, ORG, id);
    }
    expect(failed).toBeGreaterThan(0);
  }, 60_000);

  // Sabotage: look only for a receipt that still waits.
  it('a winner that was approved before its test was marked is not asked for again', async () => {
    const id = await old('marked-late', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const experimentId = await testOf(id, await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]));
    await gateOn();
    const running = (await getExperimentRow(T, ORG, experimentId))!;
    await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author');
    await putExperimentRow(running); // the server stopped before this was written
    expect(await approve(liveDraftIdFor(id))).toBe('went through');
    await updatePage(T, ORG, id, { tags: ['x'] }, 'u-admin');
    expect(await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author')).toMatchObject({ pendingApproval: false, experiment: { status: 'promoted' }, page: { pageId: id, status: 'published' } });
    expect(await getPage(T, ORG, liveDraftIdFor(id))).toBeNull();
  });

  it('a page that was live only once is asked about its note, through an approval too', async () => {
    const once = await old('once-live', [{ sectionId: 'sec:h', type: 'hero', ...hero('Before', { es: { heading: NOTE } }) }]);
    await updatePage(T, ORG, once, { tags: ['x'] }, 'u-admin');
    await transitionPage(T, ORG, once, 'unpublish', 'u-admin');
    await queueContentApproval(T, ORG, (await transitionPage(T, ORG, once, 'submit', 'u-author'))!, undefined, { submittedBy: 'u-author', notify: false });
    expect(await approve(once)).toMatchObject(block({ sectionId: 'sec:h', locale: 'es' }));
  });

  /** Runs `work` until the store has written the page or its draft at `point`, and nothing after that. */
  const stopAt = async (id: string, point: string, work: () => Promise<unknown>): Promise<void> => {
    const cas = storage.kvCompareAndSwap.bind(storage);
    const set = storage.kvSet.bind(storage);
    let stopped = false;
    const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...a) => {
      if (stopped) throw new Error('server stopped');
      const out = await cas(...a);
      const page = (JSON.parse(a[2]) as { ext?: { page?: { pageId?: string; status?: string; draftOf?: string; promotionReceipts?: Record<string, { phase: string }> } } }).ext?.page;
      if (page?.draftOf === id ? page.status === point : page?.pageId === id && Object.values(page.promotionReceipts ?? {}).some((r) => r.phase === point)) stopped = true;
      return out;
    });
    const plain = vi.spyOn(storage, 'kvSet').mockImplementation(async (...a) => { if (stopped) throw new Error('server stopped'); return set(...a); });
    onTestFinished(() => { spy.mockRestore(); plain.mockRestore(); });
    await expect(work()).rejects.toThrow('server stopped');
    spy.mockRestore();
    plain.mockRestore();
    expect(stopped).toBe(true);
  };

  // Sabotage: name only the person who finishes; forget who asked in the receipt; do not add who goes on with it.
  it.each([
    ['by hand', 'prepared'], ['by hand', 'draft'], ['by hand', 'in_review'],
    ['by a run', 'prepared'], ['by a run', 'draft'], ['by a run', 'in_review'],
    ['back', 'rolling_back'], ['back', 'draft'], ['back', 'in_review'],
  ])('a promotion %s that stopped at "%s" and that another person finishes is approved by neither of them', async (how, point) => {
    await approvers();
    const id = await old(`two-${how.replace(/ /g, '-')}-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before') }], { title: 'Before', version: 3 });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
    const x = `exp-${id}`;
    if (how === 'back') await finalizePagePromotion(T, ORG, id, winner, 'u-other', 'Test', x); // who promoted it may approve the way back
    const experimentId = how === 'by hand' ? await testOf(id, winner) : x;
    await gateOn();
    const ask = (who: string): Promise<unknown> => (how === 'by hand' ? promoteExperiment(T, ORG, id, experimentId, 'b', who)
      : how === 'back' ? restorePageBaseline(T, ORG, id, null, who, 'Test', x, winner) : finalizePagePromotion(T, ORG, id, winner, who, 'Test', x));
    await stopAt(id, point, () => ask('u-asks'));
    await ask('u-admin');
    const draftId = liveDraftIdFor(id);
    expect(await approve(draftId, 'u-asks')).toMatchObject(OWN);
    expect(await approve(draftId, 'u-admin')).toMatchObject(OWN);
    expect(await approve(draftId, 'u-other')).toBe('went through');
    expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe(how === 'back' ? 'Before' : 'Winner');
  });

  // Sabotage: name the receipt by chance alone, so that nobody finds it again.
  it.each(['prepared', 'draft', 'in_review', 'finalized'])('a promotion by hand that a server stop cut short at "%s" goes on when it is asked for again', async (point) => {
    const id = await old(`stopped-${point}`, [{ sectionId: 'sec:h', type: 'hero', ...hero('Before', { es: { heading: NOTE } }) }], { title: 'Before' });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After', { es: { heading: NOTE } }) }]);
    const experimentId = await testOf(id, winner);
    await gateOn();
    await stopAt(id, point, () => promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author'));
    expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Before');
    const seen = watch(id);
    const again = await promoteExperiment(T, ORG, id, experimentId, 'b', 'u-author');
    expect(again).toMatchObject({ pendingApproval: true, page: { status: 'in_review', title: 'Winner', draftOf: id } });
    expect(Object.values((await getPage(T, ORG, id))!.promotionReceipts!)).toHaveLength(1);
    expect(await approve(again!.page!.pageId)).toBe('went through');
    expect((await getPublishedBySlug(T, ORG, id))?.page.title).toBe('Winner');
    expect(seen).not.toContain('NO PAGE');
  });

  // Sabotage: judge the shared section by whether it has changed since; count every shared section as seen.
  it('a page can come back after a shared section on it was only renamed; one added since is asked about', async () => {
    const strip = async (token: string): Promise<string> => (await createSharedSection(T, ORG, { name: token, type: 'image', data: { token } }, 'u-author')).sharedSectionId;
    const [id, other] = [await strip('p2'), await strip('p7')];
    const use = (sharedSectionId: string): Raw => ({ sectionId: `sec:${sharedSectionId}`, type: 'image', ref: { sharedSectionId } });
    const page = await old('shared-picture', [use(id)]);
    await updatePage(T, ORG, page, { tags: ['x'] }, 'u-admin');
    // Saving it asks about its own new picture, for the live pages that show it.
    expect(await refusal(updateSharedSection(T, ORG, id, { data: { token: 'p8' } }, 'u-author'))).toMatchObject({ reason: 'publish_blocked', blockers: [expect.objectContaining({ words: true, sharedSectionId: id })] });
    await transitionPage(T, ORG, page, 'unpublish', 'u-admin');
    await new Promise((r) => { setTimeout(r, 5); }); // a later millisecond than the kept version
    await updateSharedSection(T, ORG, id, { name: 'New name' }, 'u-author');
    expect(await refusal(transitionPage(T, ORG, page, 'publish', 'u-admin'))).toBe('went through');
    await transitionPage(T, ORG, page, 'unpublish', 'u-admin');
    await updatePage(T, ORG, page, { sections: [use(id), use(other)] }, 'u-admin');
    expect(await refusal(transitionPage(T, ORG, page, 'publish', 'u-admin'))).toMatchObject({ reason: 'publish_blocked', blockers: [expect.objectContaining({ words: true, sharedSectionId: other })] });
  });

  // Sabotage: drop the capture of `p` in `writeLiveContent`.
  it('what a live page said stays in History when another content takes its place, also from before live edits were kept', async () => {
    const id = await old('not-kept', [{ sectionId: 'sec:h', type: 'hero', ...hero('Only here') }], { title: 'Only here', version: 3 });
    const winner = await kept(id, [{ sectionId: 'sec:h', type: 'hero', ...hero('After') }]);
    await finalizePagePromotion(T, ORG, id, winner, 'u-admin', 'Test', 'exp-kept');
    const held = (await listVersions(T, ORG, id)).filter((v) => v.snapshot.title === 'Only here');
    expect(held).toHaveLength(1);
    expect((await getVersion(T, ORG, id, held[0]!.versionId))?.snapshot.sections[0]?.data.heading).toBe('Only here');
  });

  // Sabotage: tell nobody in `processScheduledPublishes`; give the notice a random id; answer `blockersToday` with nothing.
  it('a time that cannot be kept is said when it is set, and its person is told once when it comes', async () => {
    const PLANNER = 'user:0a1b2c3d';
    const member = await createMember({ tenantId: T, orgId: ORG, displayName: 'Planner', subject: PLANNER, roles: ['editor'] });
    const toldOf = async (title: string): Promise<Array<string | undefined>> => (await storage.listNotifications({ tenantId: T, limit: 100, includeArchived: true }))
      .filter((x) => x.type === 'cms.schedule-stopped' && x.title.includes(title)).map((x) => x.recipientUserId).sort();
    const id = await draft('Spring sale', [{ sectionId: 'sec:s', type: 'hero', ...hero('Prices', { es: { heading: NOTE } }) }]);
    const at = new Date(Date.now() + 60_000).toISOString();
    const timed = await setScheduledPublish(T, ORG, id, at, PLANNER);
    expect(await blockersToday(timed!)).toEqual([expect.objectContaining({ rule: 'todo', name: 'Prices', locale: 'es' })]);
    await processScheduledPublishes(Date.now() + 120_000);
    await setScheduledPublish(T, ORG, id, at, PLANNER); // the same time again
    await processScheduledPublishes(Date.now() + 120_000);
    const told = (await storage.listNotifications({ tenantId: T, limit: 100, includeArchived: true })).filter((n) => n.type === 'cms.schedule-stopped' && n.title.includes('Spring sale'));
    expect(told.map((n) => n.recipientUserId).sort()).toEqual(['u-admin', PLANNER]);
    expect(told[0]).toMatchObject({ priority: 'high', actionUrl: `/cms/p/${ORG}/${encodeURIComponent(id)}`, metadata: { orgId: ORG } });
    expect(told[0]!.message).toContain('Prices');
    expect(await getPage(T, ORG, id)).toMatchObject({ status: 'draft' });
    expect((await getPage(T, ORG, id))?.scheduledPublishBy).toBeUndefined();
    // A key and a run are nobody to tell, and neither is a person who has left.
    const timedBy = async (title: string, by: string, before?: () => Promise<unknown>): Promise<Array<string | undefined>> => {
      const page = await draft(title, [{ sectionId: 'sec:s', type: 'hero', ...hero(NOTE) }]);
      await setScheduledPublish(T, ORG, page, at, by);
      await before?.();
      await processScheduledPublishes(Date.now() + 120_000);
      return toldOf(title);
    };
    expect(await timedBy('By a key', 'apikey:k1')).toEqual(['u-admin']);
    expect(await timedBy('By a run', 'run:r1')).toEqual(['u-admin']);
    // Its whole window passed while nobody was looking: that is said as well.
    const missed = await draft('Weekend', [{ sectionId: 'sec:s', type: 'hero', ...hero('Ready') }]);
    await setScheduledPublish(T, ORG, missed, at, PLANNER);
    await setScheduledUnpublish(T, ORG, missed, new Date(Date.now() + 90_000).toISOString(), PLANNER);
    await processScheduledPublishes(Date.now() + 120_000);
    expect([(await getPage(T, ORG, missed))?.status, await toldOf('Weekend')]).toEqual(['draft', ['u-admin', PLANNER]]);
    expect(await timedBy('By one who left', PLANNER, () => deleteMember(member.memberId))).toEqual(['u-admin']);
  });

  it('a component: its words count, its samples do not, and a new version changes no live page', async () => {
    const by = { userId: 'u-admin', mayDesign: async () => true };
    const design = { tree: { id: 'root', part: 'stack', children: [{ id: 'h', part: 'heading', field: 'title' }] }, fields: [{ key: 'title', label: 'Title', kind: 'text', sample: NOTE }], variants: [] };
    const made = await createComponent(T, ORG, { name: 'Card', design }, by);
    const first = await publishComponent(T, ORG, made.componentId, made.revision, by);
    const using = (text: string): unknown[] => [{ sectionId: 'sec:s', type: 'component', data: { ref: made.componentId, version: first.version, items: [{ texts: [{ key: 'title', text }] }] } }];
    expect(await refusal(transitionPage(T, ORG, await draft('Card page', using(NOTE)), 'publish', 'u-admin'))).toMatchObject(block({ sectionId: 'sec:s' }));
    const pageId = await live('Card page', using('Ready'));
    expect((await getPage(T, ORG, pageId))?.sections[0]?.data.version).toBe(first.version);
  });
});
