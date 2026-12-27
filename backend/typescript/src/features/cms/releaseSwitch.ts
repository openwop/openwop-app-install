/**
 * ADR 1366 D2 — put a release live: check, lock, switch, settle.
 *
 * Storage swaps one row at a time, so nothing here is one transaction. What makes the
 * launch whole is the order: every page is locked first, then ONE write names the release
 * on the site's own row, and from that write visitors are shown the frozen content of every
 * locked page (`pagesForVisitors`). Before it, nothing has changed. After it, the launch is
 * only ever finished, never taken back.
 */
import { createHash } from 'node:crypto';
import { abandonSwitch, readSwitchFence, siteSettled, switchSite } from '../../host/siteState.js';
import { checkLook, freezeLook, isFrozenLook, liveLookOf, lockLook, LOOKING, settleLook, unlockLook, type FrozenLook, type LookProblem } from '../../host/siteLookRelease.js';
import type { BrandEditCheck } from '../../host/siteBrand.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import {
  assertLiveUnmoved, assertNoPublishBlockers, assertResolvedPageFits, canonicalJson, getPage, listPages, liveDraftIdFor, markForRelease, settleReleasePage, unlockPage, type Page,
} from './cmsService.js';
import {
  frozenItems, frozenOf, getRelease, itemKey, openReleaseOf, releases, releaseTimers, replacedKey, replacedOf, SITE_STYLE_ITEM, versionAfter,
  type FrozenItem, type PageContent, type ReleaseItem, type SiteRelease,
} from './releaseStore.js';

const log = createLogger('cms.releaseSwitch');
const nowIso = (): string => new Date().toISOString();

/** A launch is a few seconds. One that is still `switching` after this is finished, or
 *  given up, by the sweep. */
export const STALLED_AFTER_MS = 2 * 60_000;
/** Kept content is removed this long after a release ended. */
export const KEEP_CONTENT_MS = 90 * 24 * 3_600_000;

/** Why one page of a release cannot go live. The editor words it. */
export type ReleaseProblemReason =
  | 'page_gone' | 'not_live' | 'not_a_draft' | 'no_changes' | 'draft_in_review' | 'live_moved' | 'changed' | 'slug_taken' | 'other_release' | 'publish_blocked' | 'too_large' | 'busy' | 'not_frozen' | LookProblem;
export interface ReleaseProblem { pageId: string; title: string; reason: ReleaseProblemReason }

export function releaseBlocked(release: Pick<SiteRelease, 'releaseId'>, problems: ReleaseProblem[]): OpenwopError {
  return new OpenwopError('conflict', `This release cannot go live yet: ${problems.map((p) => `“${p.title}”`).join(', ')}. Nothing has changed.`, 409, { reason: 'release_blocked', releaseId: release.releaseId, problems });
}

/** One compare-and-swap on the release row; a lost race is the caller's 409. */
export async function changeRelease(cur: SiteRelease, change: Partial<SiteRelease>, by: string, drop: Array<keyof SiteRelease> = []): Promise<SiteRelease> {
  const next: SiteRelease = { ...cur, ...change, version: cur.version + 1, updatedBy: by, updatedAt: nowIso() };
  for (const k of drop) delete next[k];
  if (!(await releases.compareAndSwap(cur, next))) {
    throw new OpenwopError('conflict', 'This release was changed by someone else. Reload it and try again.', 409, { reason: 'release_changed', releaseId: cur.releaseId });
  }
  return next;
}
export async function setTimer(r: SiteRelease, atMs: number): Promise<void> {
  await releaseTimers.put({ releaseId: r.releaseId, tenantId: r.tenantId, orgId: r.orgId, at: new Date(atMs).toISOString() });
}

// ── The frozen content ──────────────────────────────────────────────────────

/** Whether this page can be shown to visitors. */
async function contentProblem(page: Page): Promise<ReleaseProblemReason | null> {
  try { assertNoPublishBlockers(page); } catch { return 'publish_blocked'; }
  try { await assertResolvedPageFits(page); } catch { return 'too_large'; }
  return null;
}
async function heldElsewhere(page: Page, releaseId: string): Promise<boolean> {
  const holder = await openReleaseOf(page);
  return holder !== null && holder.releaseId !== releaseId;
}

/** Read one page as it would go live now. */
export async function freezeItem(r: SiteRelease, item: ReleaseItem, by: string): Promise<FrozenItem | ReleaseProblemReason> {
  const page = await getPage(r.tenantId, r.orgId, item.pageId);
  if (!page) return 'page_gone';
  if (await heldElsewhere(page, r.releaseId)) return 'other_release';
  const base = { itemId: itemKey(r.releaseId, page.pageId), releaseId: r.releaseId, tenantId: r.tenantId, orgId: r.orgId, kind: item.kind, pageId: page.pageId, baseVersion: page.version, by, at: nowIso() };
  if (item.kind === 'new-page') {
    if (page.draftOf || page.status !== 'draft') return 'not_a_draft';
    return (await contentProblem(page)) ?? { ...base, content: { title: page.title, sections: page.sections } };
  }
  if (page.status !== 'published') return 'not_live';
  if (item.kind === 'unpublish') return { ...base, content: { title: page.title, sections: page.sections } };
  const draft = await getPage(r.tenantId, r.orgId, liveDraftIdFor(page.pageId));
  if (!draft) return 'no_changes';
  if (draft.status !== 'draft') return 'draft_in_review';
  try { assertLiveUnmoved(draft, page); } catch { return 'live_moved'; }
  const content = { title: draft.title, sections: draft.sections };
  return (await contentProblem({ ...page, ...content })) ?? { ...base, draftId: draft.pageId, draftVersion: draft.version, content };
}

const lookProblem = (reason: ReleaseProblemReason): ReleaseProblem => ({ pageId: SITE_STYLE_ITEM, title: 'Site styles', reason });

/** Freeze every page of the release, and its look, or none. */
export async function freezeRelease(r: SiteRelease, by: string, mayEditBrand: BrandEditCheck): Promise<{ items: FrozenItem[]; look?: FrozenLook; contentHash: string }> {
  const items: FrozenItem[] = [];
  const problems: ReleaseProblem[] = [];
  for (const item of r.items) {
    const f = await freezeItem(r, item, by);
    if (typeof f === 'string') problems.push({ pageId: item.pageId, title: item.title, reason: f });
    else items.push(f);
  }
  const look = r.look ? await freezeLook(r.tenantId, r.orgId, r.releaseId, mayEditBrand) : undefined;
  if (typeof look === 'string') problems.push(lookProblem(look));
  if (problems.length > 0 || typeof look === 'string') throw releaseBlocked(r, problems);
  for (const f of items) await frozenItems.put(f);
  return { items, ...(look ? { look } : {}), contentHash: hashItems(items, look) };
}

/** What is in the way now, without writing anything: the release's own page shows this. */
export async function releaseProblems(r: SiteRelease): Promise<ReleaseProblem[]> {
  if (r.state !== 'draft') return (await checkRelease(r)).problems;
  const out: ReleaseProblem[] = [];
  for (const item of r.items) {
    const f = await freezeItem(r, item, r.updatedBy);
    if (typeof f === 'string') out.push({ pageId: item.pageId, title: item.title, reason: f });
  }
  const look = r.look ? await freezeLook(r.tenantId, r.orgId, r.releaseId, LOOKING) : null;
  if (typeof look === 'string') out.push(lookProblem(look));
  return out;
}
/** The words this page will have, or had when the release was frozen. */
export async function previewContentOf(r: SiteRelease, pageId: string): Promise<(PageContent & { frozen: boolean }) | null> {
  const item = r.items.find((i) => i.pageId === pageId);
  if (!item) return null;
  const kept = r.state === 'draft' ? null : await frozenItems.get(itemKey(r.releaseId, pageId));
  if (kept) return { ...kept.content, frozen: true };
  const page = (item.kind === 'page' ? await getPage(r.tenantId, r.orgId, liveDraftIdFor(pageId)) : null) ?? (await getPage(r.tenantId, r.orgId, pageId));
  return page ? { title: page.title, sections: page.sections, frozen: false } : null;
}

/** What a reviewer approves: which pages, over which versions, with which words, and which
 *  look over which. Not who wrote or accepted them: erasing a person must not undo an
 *  approval (`agentEdits`, ADR 1368 D4). */
export function hashItems(items: FrozenItem[], look?: FrozenLook): string {
  const rows: unknown[] = JSON.parse(JSON.stringify([...items].sort((a, b) => (a.pageId < b.pageId ? -1 : 1)).map((f) => [f.kind, f.pageId, f.baseVersion, f.content.title, f.content.sections.map(({ agentEdits: _marks, ...s }) => s)])));
  if (look) rows.push([SITE_STYLE_ITEM, look.baseVersion, JSON.parse(JSON.stringify(look.next))]);
  return createHash('sha256').update(canonicalJson(rows)).digest('hex');
}

/** Step 1. Every page is read again. Nothing is written. */
export async function checkRelease(r: SiteRelease): Promise<{ items: FrozenItem[]; problems: ReleaseProblem[] }> {
  const items = await frozenOf(r);
  const problems: ReleaseProblem[] = [];
  const byId = new Map(items.map((f) => [f.pageId, f]));
  const all = await listPages(r.tenantId, r.orgId);
  const leaving = new Set(r.items.filter((i) => i.kind === 'unpublish').map((i) => i.pageId));
  for (const item of r.items) {
    const add = (reason: ReleaseProblemReason): void => { problems.push({ pageId: item.pageId, title: item.title, reason }); };
    const f = byId.get(item.pageId);
    const page = await getPage(r.tenantId, r.orgId, item.pageId);
    if (!f) { add('not_frozen'); continue; }
    if (!page) { add('page_gone'); continue; }
    if (await heldElsewhere(page, r.releaseId)) { add('other_release'); continue; }
    if (item.kind === 'new-page' ? page.status !== 'draft' : page.status !== 'published') { add(item.kind === 'new-page' ? 'not_a_draft' : 'not_live'); continue; }
    if (page.version !== f.baseVersion) { add('changed'); continue; }
    if (item.kind === 'unpublish') continue;
    if (item.kind === 'new-page' && all.some((p) => p.pageId !== page.pageId && p.slug === page.slug && p.status === 'published' && !leaving.has(p.pageId))) { add('slug_taken'); continue; }
    const bad = await contentProblem({ ...page, ...f.content });
    if (bad) add(bad);
  }
  if (r.look) {
    const bad = isFrozenLook(r.look) ? await checkLook(r.tenantId, r.orgId, r.releaseId, r.look) : 'not_frozen';
    if (bad) problems.push(lookProblem(bad));
  }
  return { items, problems };
}

// ── The launch ──────────────────────────────────────────────────────────────

/**
 * Steps 1 to 4. The caller has decided that this person, or this timer, may launch it and
 * that its content is frozen. Throws with nothing changed, or returns a release that is
 * `live`, or `switching` when visitors already see it and the sweep must store the rest.
 */
export async function launchRelease(r: SiteRelease, by: string): Promise<SiteRelease> {
  const { items, problems } = await checkRelease(r);
  if (problems.length > 0) throw releaseBlocked(r, problems);
  // What launches is what was frozen, and so what was approved.
  if (hashItems(items, isFrozenLook(r.look) ? r.look : undefined) !== r.contentHash) throw new OpenwopError('conflict', 'The content of this release is not what was prepared for launch. Open it for changes and send it again.', 409, { releaseId: r.releaseId, reason: 'content_changed' });
  const at = nowIso();
  const fence = await readSwitchFence(r.orgId);
  await setTimer(r, Date.now() + STALLED_AFTER_MS);
  // The look visitors have now is kept on the release, for the undo. The lock below holds it to the version that was checked.
  const { version: _v, ...replaced } = r.look ? await liveLookOf(r.tenantId, r.orgId) : { version: 0, brandId: null, style: {} };
  const going = await changeRelease(r, { state: 'switching', returnTo: r.state, publishedBy: by, ...(r.look ? { look: { ...r.look, replaced } } : {}) }, by, ['note']);
  try {
    for (const f of items) await lockItem(going, f, by, at);
    if (isFrozenLook(going.look)) await lockLook(r.tenantId, r.orgId, r.releaseId, going.look);
    await switchSite(r.tenantId, r.orgId, r.releaseId, fence);
  } catch (err) {
    // The write may have landed even though it reported a failure: ask, never assume.
    if ((await abandonSwitch(r.tenantId, r.orgId, r.releaseId)) === 'abandoned') {
      await giveUp(going, by);
      throw err;
    }
  }
  try {
    return await settleRelease(going, by);
  } catch (err) {
    log.error('cms_release_settle_failed', { releaseId: r.releaseId, orgId: r.orgId, error: err instanceof Error ? err.message : String(err) });
    return going;
  }
}

async function lockItem(r: SiteRelease, f: FrozenItem, by: string, at: string): Promise<void> {
  const page = await getPage(r.tenantId, r.orgId, f.pageId);
  if (!page || page.version !== f.baseVersion) throw releaseBlocked(r, [{ pageId: f.pageId, title: r.items.find((i) => i.pageId === f.pageId)?.title ?? f.content.title, reason: page ? 'changed' : 'page_gone' }]);
  // Its state too: taking a page down moves no version, and must not be undone by a launch.
  if (page.status !== (f.kind === 'new-page' ? 'draft' : 'published')) throw releaseBlocked(r, [{ pageId: f.pageId, title: page.title, reason: f.kind === 'new-page' ? 'not_a_draft' : 'not_live' }]);
  await frozenItems.put({ ...f, by, at });
  await frozenItems.put({ ...f, itemId: replacedKey(r.releaseId, f.pageId), content: { title: page.title, sections: page.sections }, replacedStatus: page.status, by, at });
  await markForRelease(page, { releaseId: r.releaseId, locked: true });
}

/** Nothing switched: take the locks off and put the release back where it was. */
export async function giveUp(r: SiteRelease, by: string, note?: string): Promise<SiteRelease> {
  for (const i of r.items) await unlockPage(r.tenantId, r.orgId, i.pageId, r.releaseId);
  if (r.look) await unlockLook(r.tenantId, r.orgId, r.releaseId);
  const cur = await getRelease(r.tenantId, r.orgId, r.releaseId);
  if (!cur || cur.state !== 'switching') return cur ?? r;
  const back = await changeRelease(cur, { state: cur.returnTo ?? 'draft', ...(note ? { note } : {}) }, by, ['returnTo', 'publishedBy']);
  if (back.state === 'scheduled' && back.scheduledAt) await setTimer(back, Math.max(Date.parse(back.scheduledAt), Date.now())); // a new time, so a new claim
  else await releaseTimers.delete(r.releaseId);
  return back;
}

/** Step 4. Store every page in its own row, then say the site is settled. Repeatable. */
export async function settleRelease(r: SiteRelease, by: string): Promise<SiteRelease> {
  const replaced = new Map((await replacedOf(r)).map((f) => [f.pageId, f]));
  for (const f of await frozenOf(r)) {
    const before = replaced.get(f.pageId);
    if (f.settledVersion !== undefined || !before) continue;
    await settleReleasePage(f, before.content);
    await frozenItems.put({ ...f, settledVersion: versionAfter(before.content, f) });
  }
  if (isFrozenLook(r.look)) await settleLook(r.tenantId, r.orgId, r.releaseId, r.look, by);
  await siteSettled(r.tenantId, r.orgId, r.releaseId);
  const cur = (await getRelease(r.tenantId, r.orgId, r.releaseId)) ?? r;
  if (cur.state !== 'switching') return cur;
  const live = await changeRelease(cur, { state: 'live', liveAt: nowIso() }, by, ['returnTo', 'note']);
  await setTimer(live, Date.now() + KEEP_CONTENT_MS);
  return live;
}
