/**
 * ADR 1366 — the rows of a site release, and what visitors see while one goes live.
 *
 * `cmsService.ts` imports this file, so it takes types from there and nothing else.
 * The switch itself is `releaseSwitch.ts`.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { readSwitchedRelease } from '../../host/siteState.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import type { ReleaseLook } from '../../host/siteLookRelease.js';
import { eraseAcceptedBy } from './agentEdits.js';
import type { Page, PageStatus, Section } from './cmsService.js';

const log = createLogger('cms.release');

export type ReleaseState = 'draft' | 'in_review' | 'approved' | 'scheduled' | 'switching' | 'live' | 'undone' | 'failed';
/** `page`: changes to a live page, from its draft. `new-page`: a page that is not live yet.
 *  `unpublish`: a live page that comes down. */
export const RELEASE_ITEM_KINDS = ['page', 'new-page', 'unpublish'] as const;
export type ReleaseItemKind = (typeof RELEASE_ITEM_KINDS)[number];
export interface ReleaseItem { kind: ReleaseItemKind; pageId: string; title: string }

/** ADR 1369 — what a workflow says about the release it prepared, for the reviewer. */
export interface ReleaseAbout {
  changes: Array<{ pageId: string; title: string; reason: string; toFix?: number; warnings?: number; unknown?: number }>;
  /** Pages that were meant to be in it. `reason` is a code. */
  leftOut: Array<{ pageId: string; title: string; reason: string }>;
}

export interface SiteRelease {
  releaseId: string;
  tenantId: string;
  orgId: string;
  name: string;
  version: number;
  state: ReleaseState;
  items: ReleaseItem[];
  /** P5 — the site's look goes live with the pages. */
  look?: ReleaseLook;
  about?: ReleaseAbout;
  /** Over every frozen item. Set when the content is frozen: on submit, or at the switch. */
  contentHash?: string;
  scheduledAt?: string;
  /** Where a switch that could not finish goes back to. */
  returnTo?: ReleaseState;
  /** The release this one takes back. */
  undoOf?: string;
  /** Why the last attempt to go live, or the review, ended without it. */
  note?: string;
  /** The content a reviewer approved. With the approval gate on, only that can go live. */
  approvedHash?: string;
  liveAt?: string;
  createdBy: string;
  updatedBy: string;
  submittedBy?: string;
  publishedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PageContent { title: string; sections: Section[] }

/** One page of a release. Two rows: the content that goes live, and (written when the page
 *  is locked) the content it replaces, so an undo has the last live words. A page may be
 *  close to the row size limit on its own, so the two never share a row. */
export interface FrozenItem {
  itemId: string;
  releaseId: string;
  tenantId: string;
  orgId: string;
  kind: ReleaseItemKind;
  pageId: string;
  /** The version of the page the release was built on. */
  baseVersion: number;
  /** The draft the content came from, and its version. Absent on a new page and an undo. */
  draftId?: string;
  draftVersion?: number;
  content: PageContent;
  /** On the row of replaced content: what the page's state was. */
  replacedStatus?: PageStatus;
  /** The page version this release left behind. An undo asks before it replaces a later one. */
  settledVersion?: number;
  /** The person who built, froze or launched it. Goes into the page's own history. */
  by: string;
  at: string;
}

/** How the site's look is named where pages are named by their id. */
export const SITE_STYLE_ITEM = 'site-style';
export const MAX_RELEASE_ITEMS = 50;
export const MAX_RELEASES = 200;
/** While a release is in one of these, its pages go live with it and not on their own. */
export const OPEN_STATES: ReadonlySet<ReleaseState> = new Set(['draft', 'in_review', 'approved', 'scheduled', 'switching', 'failed']);

export const releases = new DurableCollection<SiteRelease>('cms:release', (r) => r.releaseId, undefined, (r) => r.tenantId);
declareCollection('cms:release', {
  owner: 'cms', description: 'A set of page changes that go live together: its name, state, items, schedule and the people who made, sent and launched it', tenantKey: 'field',
  pii: ['createdBy', 'updatedBy', 'submittedBy', 'publishedBy'], erasure: 'eraser', eraser: 'eraseCmsSubject',
  retention: { kind: 'permanent', reason: 'the record of what went live and when; removed with its organisation' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['releaseId', 'tenantId', 'orgId', 'name', 'version', 'state', 'items', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt'],
    properties: {
      releaseId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1 },
      version: { type: 'integer', minimum: 0 },
      state: { enum: ['draft', 'in_review', 'approved', 'scheduled', 'switching', 'live', 'undone', 'failed'] },
      items: { type: 'array', maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['kind', 'pageId', 'title'], properties: { kind: { enum: ['page', 'new-page', 'unpublish'] }, pageId: { type: 'string', minLength: 1 }, title: { type: 'string' } } } },
      look: { type: 'object' },
      about: { type: 'object', additionalProperties: false, required: ['changes', 'leftOut'], properties: { changes: { type: 'array', maxItems: 50 }, leftOut: { type: 'array', maxItems: 50 } } },
      contentHash: { type: 'string', minLength: 1 },
      approvedHash: { type: 'string', minLength: 1 },
      scheduledAt: { type: 'string', minLength: 1 },
      returnTo: { enum: ['draft', 'in_review', 'approved', 'scheduled', 'switching', 'live', 'undone', 'failed'] },
      undoOf: { type: 'string', minLength: 1 },
      note: { type: 'string' },
      liveAt: { type: 'string', minLength: 1 },
      createdBy: { type: 'string', minLength: 1 },
      updatedBy: { type: 'string', minLength: 1 },
      submittedBy: { type: 'string', minLength: 1 },
      publishedBy: { type: 'string', minLength: 1 },
      createdAt: { type: 'string', minLength: 1 },
      updatedAt: { type: 'string', minLength: 1 },
    },
  },
});
export const itemKey = (releaseId: string, pageId: string): string => `${releaseId}/${encodeURIComponent(pageId)}`;
export const frozenItems = new DurableCollection<FrozenItem>('cms:releaseitem', (f) => f.itemId, undefined, (f) => f.tenantId);
declareCollection('cms:releaseitem', {
  owner: 'cms', description: 'One page of a release as it was reviewed, and as it was before', tenantKey: 'field',
  pii: ['by'], erasure: 'eraser', eraser: 'eraseCmsSubject',
  retention: { kind: 'permanent', reason: 'kept so a release can be undone; the sweep removes it 90 days after the release ended' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['itemId', 'releaseId', 'tenantId', 'orgId', 'kind', 'pageId', 'baseVersion', 'content', 'by', 'at'],
    properties: {
      itemId: { type: 'string', minLength: 1 },
      releaseId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      kind: { enum: ['page', 'new-page', 'unpublish'] },
      pageId: { type: 'string', minLength: 1 },
      baseVersion: { type: 'integer', minimum: 0 },
      draftId: { type: 'string', minLength: 1 },
      draftVersion: { type: 'integer', minimum: 0 },
      content: { type: 'object', required: ['title', 'sections'], properties: { title: { type: 'string' }, sections: { type: 'array' } } },
      replacedStatus: { type: 'string', minLength: 1 },
      settledVersion: { type: 'integer', minimum: 0 },
      by: { type: 'string', minLength: 1 },
      at: { type: 'string', minLength: 1 },
    },
  },
});

/** When the sweep must look at a release again: at its launch time, to finish a launch that
 *  stopped, or to remove the kept content of one that ended. The sweep reads only these. */
export interface ReleaseTimer { releaseId: string; tenantId: string; orgId: string; at: string }
export const releaseTimers = new DurableCollection<ReleaseTimer>('cms:releasetimer', (t) => t.releaseId);
declareCollection('cms:releasetimer', {
  owner: 'cms', description: 'When a release needs attention next: its launch time, a stopped launch to finish, or kept content to remove', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'removed by the sweep once there is nothing left to do' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['releaseId', 'tenantId', 'orgId', 'at'],
    properties: {
      releaseId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      at: { type: 'string', minLength: 1 },
    },
  },
});

export async function dueTimers(nowMs: number): Promise<ReleaseTimer[]> {
  const due: ReleaseTimer[] = [];
  let afterId: string | undefined;
  for (;;) {
    const page = await releaseTimers.listByPrefixPage('', { ...(afterId !== undefined ? { afterId } : {}), limit: 500 });
    due.push(...page.items.filter((t) => Date.parse(t.at) <= nowMs));
    if (page.lastId === undefined) return due;
    afterId = page.lastId;
  }
}

export async function getRelease(tenantId: string, orgId: string, releaseId: string): Promise<SiteRelease | null> {
  const r = await releases.get(releaseId);
  return r && r.tenantId === tenantId && r.orgId === orgId ? r : null;
}
export async function listReleases(tenantId: string, orgId: string): Promise<SiteRelease[]> {
  return (await releases.listForTenantIndexed(tenantId)).filter((r) => r.orgId === orgId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}
export const replacedKey = (releaseId: string, pageId: string): string => `${itemKey(releaseId, pageId)}/replaced`;
export async function replacedOf(release: Pick<SiteRelease, 'releaseId' | 'items'>): Promise<FrozenItem[]> {
  const rows = await Promise.all(release.items.map((i) => frozenItems.get(replacedKey(release.releaseId, i.pageId))));
  return rows.filter((f): f is FrozenItem => f !== null && f !== undefined);
}
export async function deleteFrozen(release: Pick<SiteRelease, 'releaseId' | 'items'>): Promise<void> {
  for (const i of release.items) {
    await frozenItems.delete(itemKey(release.releaseId, i.pageId));
    await frozenItems.delete(replacedKey(release.releaseId, i.pageId));
  }
}
export async function frozenOf(release: Pick<SiteRelease, 'releaseId' | 'items'>): Promise<FrozenItem[]> {
  const rows = await Promise.all(release.items.map((i) => frozenItems.get(itemKey(release.releaseId, i.pageId))));
  return rows.filter((f): f is FrozenItem => f !== null && f !== undefined);
}

/** The version a page has once the item is stored: a new one when its words changed. */
export function versionAfter(replaced: PageContent, item: Pick<FrozenItem, 'kind' | 'content' | 'baseVersion'>): number {
  const same = JSON.stringify([replaced.title, replaced.sections]) === JSON.stringify([item.content.title, item.content.sections]);
  return item.kind === 'unpublish' || (item.kind === 'new-page' && same) ? item.baseVersion : item.baseVersion + 1;
}

/** The page row a frozen item makes. One function for what visitors are shown during a
 *  switch and for what is then stored, so the two cannot differ. */
export function pageAfter(page: Page, item: Pick<FrozenItem, 'kind' | 'content' | 'by' | 'at' | 'baseVersion'>): Page {
  const next: Page = { ...page, updatedBy: item.by, updatedAt: item.at };
  delete next.release;
  delete next.scheduledPublishAt;
  delete next.scheduledPublishVersion;
  delete next.scheduledPublishBy;
  if (item.kind === 'unpublish') {
    delete next.scheduledUnpublishAt;
    return { ...next, status: 'draft' };
  }
  const version = versionAfter(page, item);
  return {
    ...next, title: item.content.title, sections: item.content.sections, status: 'published', version, publishedVersion: version,
    ...(item.kind === 'new-page' ? { publishedAt: item.at } : {}),
  };
}

/**
 * ADR 1366 D2 — pages as a visitor sees them. Locks are on the page rows, so a site with
 * no launch under way pays no extra read. A locked page shows its new content from the one
 * write that names its release on the site row. That name is never cleared, so a reader who
 * fetched the pages just before the last one was stored still answers with the new site.
 *
 * When the site row cannot be read, the stored pages are served. For the seconds of a switch
 * that may be old content. It is never a draft.
 */
export async function pagesForVisitors(orgId: string, pages: Page[]): Promise<Page[]> {
  if (!pages.some((p) => p.release?.locked)) return pages;
  try {
    const active = await readSwitchedRelease(orgId);
    if (!active) return pages;
    return await Promise.all(pages.map(async (p) => {
      if (!p.release?.locked || p.release.releaseId !== active) return p;
      const item = await frozenItems.get(itemKey(active, p.pageId));
      return item ? pageAfter(p, item) : p;
    }));
  } catch (err) {
    log.error('cms_release_read_failed', { orgId, error: err instanceof Error ? err.message : String(err) });
    return pages;
  }
}

/** Refuse a write to a page that a release is putting live this second. A lock left behind by
 *  a launch that ended holds nothing. */
export async function assertNotSwitching(page: Page): Promise<void> {
  if (!page.release?.locked) return;
  const r = await getRelease(page.tenantId, page.orgId, page.release.releaseId);
  if (r?.state !== 'switching') return;
  throw new OpenwopError('conflict', 'A release with this page is going live. Try again in a moment.', 409, { reason: 'release_switching', pageId: page.pageId, releaseId: r.releaseId });
}

/** From being sent for review until it is live, a release's pages are what someone approved
 *  or timed. */
const COMMITTED_STATES: ReadonlySet<ReleaseState> = new Set(['in_review', 'approved', 'scheduled', 'switching']);
export async function committedReleases(tenantId: string, orgId: string): Promise<SiteRelease[]> {
  return (await listReleases(tenantId, orgId)).filter((r) => COMMITTED_STATES.has(r.state));
}
/** The open release that holds this page, or null. A mark left behind by a release that
 *  ended or was deleted holds nothing. */
export async function openReleaseOf(page: Page): Promise<SiteRelease | null> {
  if (!page.release) return null;
  const r = await getRelease(page.tenantId, page.orgId, page.release.releaseId);
  return r && OPEN_STATES.has(r.state) && r.items.some((i) => i.pageId === page.pageId) ? r : null;
}
/** ADR 1366 D1 — a page in an open release goes live with it, not on its own. */
export async function assertNotInRelease(page: Page): Promise<void> {
  const r = await openReleaseOf(page);
  if (r) {
    throw new OpenwopError('conflict', `This page is part of the release “${r.name}” and goes live with it. Take it out of the release to publish it alone.`, 409, {
      reason: 'in_release', pageId: page.pageId, releaseId: r.releaseId, releaseName: r.name,
    });
  }
}

type Hit = (v: unknown) => boolean;
export async function eraseReleaseSubject(tenantId: string, hit: Hit, sentinel: string): Promise<number> {
  let touched = 0;
  const redact = <T extends object>(row: T, keys: ReadonlyArray<keyof T>): T | null => {
    const found = keys.filter((k) => hit(row[k]));
    return found.length > 0 ? { ...row, ...Object.fromEntries(found.map((k) => [k, sentinel])) } : null;
  };
  // The frozen words keep who accepted a suggestion (ADR 1368 D4). `hashItems` leaves those
  // marks out, so an approved release can still go live after this.
  const redactFrozen = (f: FrozenItem): FrozenItem | null => {
    const marks = eraseAcceptedBy(f.content.sections, hit, sentinel);
    const named = redact(f, ['by']);
    return marks ? { ...(named ?? f), content: { ...f.content, sections: marks } } : named;
  };
  for (const r of await releases.listForTenantIndexed(tenantId)) {
    const next = redact(r, ['createdBy', 'updatedBy', 'submittedBy', 'publishedBy']);
    if (next) { await swapWithRetry(releases, r, r.releaseId, (cur) => redact(cur, ['createdBy', 'updatedBy', 'submittedBy', 'publishedBy'])); touched += 1; }
  }
  for (const f of await frozenItems.listForTenantIndexed(tenantId)) {
    if (redactFrozen(f)) { await swapWithRetry(frozenItems, f, f.itemId, redactFrozen); touched += 1; }
  }
  return touched;
}
async function swapWithRetry<T extends object>(rows: DurableCollection<T>, first: T, id: string, change: (cur: T) => T | null): Promise<void> {
  let cur: T | null = first;
  for (let i = 0; i < 4 && cur; i += 1) {
    const next = change(cur);
    if (!next || (await rows.compareAndSwap(cur, next))) return;
    cur = (await rows.get(id)) ?? null;
  }
  if (cur) throw new Error(`cms release erasure: row ${id} kept changing under the rewrite`);
}
export async function releasesOfSubject(tenantId: string, hit: Hit): Promise<SiteRelease[]> {
  return (await releases.listForTenantIndexed(tenantId)).filter((r) => [r.createdBy, r.updatedBy, r.submittedBy, r.publishedBy].some(hit));
}

export async function deleteReleasesForOrg(tenantId: string, orgId: string): Promise<number> {
  let n = 0;
  for (const f of await frozenItems.listForTenantIndexed(tenantId)) if (f.orgId === orgId && (await frozenItems.delete(f.itemId))) n += 1;
  for (const r of await releases.listForTenantIndexed(tenantId)) {
    if (r.orgId !== orgId) continue;
    if (await releaseTimers.delete(r.releaseId)) n += 1;
    if (await releases.delete(r.releaseId)) n += 1;
  }
  // A timer whose release is already gone (a delete that stopped between the two
  // rows) still names the org: remove it too, or the sweep keeps waking for it.
  let afterId: string | undefined;
  for (;;) {
    const page = await releaseTimers.listByPrefixPage('', { ...(afterId !== undefined ? { afterId } : {}), limit: 500 });
    for (const t of page.items) if (t.tenantId === tenantId && t.orgId === orgId && (await releaseTimers.delete(t.releaseId))) n += 1;
    if (page.lastId === undefined) return n;
    afterId = page.lastId;
  }
}
