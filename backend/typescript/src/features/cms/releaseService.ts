/**
 * ADR 1366 — site releases: page changes that are prepared, reviewed, timed, launched and
 * undone as one. The launch itself is `releaseSwitch.ts`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createContentApprovalOnce, deleteReleaseApprovalsForOrg, isReleaseReview, rejectPendingApprovalForRelease, resolveApproval, type PendingApproval } from '../../host/approvalService.js';
import { onOrgDeleted } from '../../host/accessControlService.js';
import { emitHostEvent } from '../../host/hostEventDispatcher.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { abandonSwitch } from '../../host/siteState.js';
import { registerSiteLookHolder, type BrandEditCheck } from '../../host/siteBrand.js';
import { freezeLook, holdLook, isFrozenLook, letGoOfLook, liveLookOf, lookDraftEdited, LOOKING, NO_PERSON, undoLook, type FrozenLook } from '../../host/siteLookRelease.js';
import { cleanString } from '../../host/boundedStrings.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { createLogger } from '../../observability/logger.js';
import type { PlanExemptScope } from '../../host/operatorPlanExemption.js';
import { OpenwopError } from '../../types.js';
import type { DeciderIdentity } from '../../host/approvalIdentity.js';
import { assertNotSelfApproval, liveEditGateActive, notifyReviewDecided, notifyReviewRequested, registerReleaseDecider, releasePath } from './contentApproval.js';
import { getPage, liveDraftIdFor, markForRelease, type Page } from './cmsService.js';
import {
  changeRelease, checkRelease, freezeRelease, giveUp, hashItems, KEEP_CONTENT_MS, launchRelease, releaseBlocked, releaseProblems, setTimer, settleRelease, type ReleaseProblem,
} from './releaseSwitch.js';
import {
  deleteFrozen, deleteReleasesForOrg, dueTimers, frozenItems, frozenOf, getRelease, itemKey, listReleases, MAX_RELEASE_ITEMS, MAX_RELEASES, openReleaseOf, OPEN_STATES, releases, releaseTimers, replacedOf, SITE_STYLE_ITEM,
  type FrozenItem, type ReleaseAbout, type ReleaseItem, type ReleaseItemKind, type ReleaseState, type SiteRelease,
} from './releaseStore.js';

const log = createLogger('cms.release');
const nowIso = (): string => new Date().toISOString();
export const RELEASE_TIMER_ACTOR = 'system:cms-scheduler';

function notFound(releaseId: string): OpenwopError {
  return new OpenwopError('not_found', 'Release not found.', 404, { releaseId });
}
function wrongState(r: SiteRelease): OpenwopError {
  return new OpenwopError('conflict', `This cannot be done while the release is “${r.state.replace('_', ' ')}”.`, 409, { reason: 'release_state', releaseId: r.releaseId, state: r.state });
}
async function load(tenantId: string, orgId: string, releaseId: string, states: ReadonlyArray<ReleaseState>): Promise<SiteRelease> {
  const r = await getRelease(tenantId, orgId, releaseId);
  if (!r) throw notFound(releaseId);
  if (!states.includes(r.state)) throw wrongState(r);
  return r;
}
function cleanName(raw: string): string {
  const name = cleanString(raw, 120);
  if (!name) throw new OpenwopError('validation_error', 'Give the release a name.', 400, { field: 'name' });
  return name;
}

/** Audit rows carry ids, names and counts. Never page content. */
function record(action: string, r: SiteRelease, actor: string, extra: Record<string, unknown> = {}): void {
  const at = nowIso();
  const payload = { tenantId: r.tenantId, orgId: r.orgId, releaseId: r.releaseId, name: r.name, state: r.state, items: r.items.length, ...(r.look ? { siteStyles: true } : {}), actor, at, ...extra };
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: at, principalId: actor, action: `cms.release.${action}`, resource: r.releaseId, outcome: 'success', payload })
      .catch((err: unknown) => log.warn('cms_release_audit_failed', { action, releaseId: r.releaseId, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
  const type = action === 'submitted' ? 'host.cms.release.submitted' : action === 'published' ? 'host.cms.release.published' : null;
  if (type) void emitHostEvent({ type, tenantId: r.tenantId, payload });
}

// ── Building one ────────────────────────────────────────────────────────────

/** `releaseId` is given by a workflow, from its run, so that a replay finds the same one. */
export async function createRelease(tenantId: string, orgId: string, input: { name: string; releaseId?: string; about?: ReleaseAbout }, actor: string): Promise<SiteRelease> {
  const name = cleanName(input.name);
  if (input.releaseId) {
    const prior = await releases.get(input.releaseId);
    if (prior) {
      if (prior.tenantId !== tenantId || prior.orgId !== orgId) throw notFound(input.releaseId);
      return prior;
    }
  }
  if ((await listReleases(tenantId, orgId)).length >= MAX_RELEASES) {
    throw new OpenwopError('validation_error', `This organisation has the maximum of ${MAX_RELEASES} releases. Delete one that never went live.`, 409, { max: MAX_RELEASES });
  }
  const at = nowIso();
  const r: SiteRelease = { releaseId: input.releaseId ?? `rel-${randomUUID()}`, tenantId, orgId, name, version: 1, state: 'draft', items: [], ...(input.about ? { about: input.about } : {}), createdBy: actor, updatedBy: actor, createdAt: at, updatedAt: at };
  if (!(await releases.compareAndSwap(null, r))) {
    const winner = await getRelease(tenantId, orgId, r.releaseId);
    if (!winner) throw notFound(r.releaseId);
    return winner;
  }
  record('created', r, actor);
  return r;
}

export async function renameRelease(tenantId: string, orgId: string, releaseId: string, name: string, actor: string): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft']);
  const next = await changeRelease(r, { name: cleanName(name) }, actor);
  record('changed', next, actor, { field: 'name' });
  return next;
}

export async function addToRelease(tenantId: string, orgId: string, releaseId: string, input: { pageId: string; kind?: ReleaseItemKind }, actor: string): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft']);
  let page = await getPage(tenantId, orgId, input.pageId);
  // The draft of a live page stands for the page its changes go into.
  if (page?.draftOf) page = await getPage(tenantId, orgId, page.draftOf);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: input.pageId });
  const kind: ReleaseItemKind = input.kind ?? (page.status === 'published' ? 'page' : 'new-page');
  await assertCanAdd(page, kind);
  const holder = await openReleaseOf(page);
  if (holder && holder.releaseId !== releaseId) {
    throw new OpenwopError('conflict', `This page is already in the release “${holder.name}”.`, 409, { reason: 'in_release', pageId: page.pageId, releaseId: holder.releaseId, releaseName: holder.name });
  }
  const item: ReleaseItem = { kind, pageId: page.pageId, title: page.title };
  const others = r.items.filter((i) => i.pageId !== item.pageId);
  if (others.length >= MAX_RELEASE_ITEMS) throw new OpenwopError('validation_error', `A release holds at most ${MAX_RELEASE_ITEMS} pages.`, 409, { max: MAX_RELEASE_ITEMS });
  if (page.release?.releaseId !== releaseId || page.release.locked) await markForRelease(page, { releaseId });
  const next = await changeRelease(r, { items: [...others, item] }, actor);
  record('changed', next, actor, { added: item.pageId, kind });
  return next;
}

/** P5 — the site's look goes live with these pages. Its draft can still be edited. */
export async function addLookToRelease(tenantId: string, orgId: string, releaseId: string, actor: string, mayEditBrand: BrandEditCheck): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft']);
  const now = await freezeLook(tenantId, orgId, releaseId, mayEditBrand);
  if (typeof now === 'string') throw new OpenwopError('conflict', LOOK_REFUSED[now], 409, { reason: now, pageId: SITE_STYLE_ITEM });
  if (r.look) return r;
  await holdLook(tenantId, orgId, releaseId);
  const next = await changeRelease(r, { look: {} }, actor);
  record('changed', next, actor, { added: SITE_STYLE_ITEM });
  return next;
}
const LOOK_REFUSED: Record<Extract<Awaited<ReturnType<typeof freezeLook>>, string>, string> = {
  style_no_changes: 'The site styles have no unpublished changes. Save some first.',
  style_moved: 'Another look went live since these styles were saved. Look at them again first.',
  style_brand_gone: 'The brand these styles use is gone. Choose another.',
  style_brand_changed: 'The brand these styles use was changed.',
  style_brand_locked: 'These styles change the colours of a locked brand. Ask someone who may edit it.',
  other_release: 'The site styles are already in another release.',
};

async function assertCanAdd(page: Page, kind: ReleaseItemKind): Promise<void> {
  const refuse = (message: string, reason: string): never => { throw new OpenwopError('conflict', message, 409, { reason, pageId: page.pageId, status: page.status }); };
  if (kind === 'new-page') {
    if (page.status === 'in_review') refuse('This page is in review on its own. Send it back first.', 'page_in_review');
    if (page.status !== 'draft') refuse('Only a page that is not live yet can be added as a new page.', 'not_a_draft');
    if (page.scheduledPublishAt) refuse('This page has its own publish time. Cancel that first.', 'page_scheduled');
    return;
  }
  if (page.status !== 'published') refuse('This page is not live.', 'not_live');
  if (kind === 'page') {
    const draft = await getPage(page.tenantId, page.orgId, liveDraftIdFor(page.pageId));
    if (!draft) refuse('This live page has no draft changes yet. Edit it as a draft first.', 'no_changes');
    if (draft?.status === 'in_review') refuse('These changes are in review on their own. Send them back first.', 'page_in_review');
  }
}

export async function removeFromRelease(tenantId: string, orgId: string, releaseId: string, pageId: string, actor: string): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft']);
  if (pageId === SITE_STYLE_ITEM) {
    if (!r.look) return r;
    const next = await changeRelease(r, {}, actor, ['look']);
    await letGoOfLook(tenantId, orgId, releaseId);
    record('changed', next, actor, { removed: pageId });
    return next;
  }
  if (!r.items.some((i) => i.pageId === pageId)) return r;
  const next = await changeRelease(r, { items: r.items.filter((i) => i.pageId !== pageId) }, actor);
  await deleteFrozen({ releaseId, items: r.items.filter((i) => i.pageId === pageId) });
  await unmark(next, [pageId]);
  record('changed', next, actor, { removed: pageId });
  return next;
}
/** Take the mark off pages that left. A mark that stays behind holds nothing. */
async function unmark(r: SiteRelease, pageIds: string[]): Promise<void> {
  for (const id of pageIds) {
    try {
      const page = await getPage(r.tenantId, r.orgId, id);
      if (page?.release?.releaseId === r.releaseId) await markForRelease(page, null);
    } catch (err) {
      log.warn('cms_release_unmark_failed', { releaseId: r.releaseId, pageId: id, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** A release that went live is a record and stays. An undo cannot be edited, so it can be
 *  dropped at any point before it goes live. */
export async function deleteRelease(tenantId: string, orgId: string, releaseId: string, actor: string, assertMayLaunch?: () => Promise<unknown>): Promise<void> {
  const r = await load(tenantId, orgId, releaseId, ['draft', 'failed', 'in_review', 'approved', 'scheduled']);
  if (!r.undoOf && r.state !== 'draft' && r.state !== 'failed') throw wrongState(r);
  await assertMayStop(r, assertMayLaunch);
  if (!(await releases.compareAndDelete(r))) throw new OpenwopError('conflict', 'This release was changed by someone else. Reload it and try again.', 409, { reason: 'release_changed', releaseId });
  await deleteFrozen(r);
  await releaseTimers.delete(releaseId);
  await unmark(r, r.items.map((i) => i.pageId));
  if (r.look) await letGoOfLook(tenantId, orgId, releaseId).catch((err: unknown) => log.warn('cms_release_unmark_failed', { releaseId, pageId: SITE_STYLE_ITEM, error: err instanceof Error ? err.message : String(err) }));
  // Its preview links stop here, instead of staying in the list pointing at nothing.
  const { purgeLinksForResource } = await import('../sharing/sharingService.js');
  await purgeLinksForResource(tenantId, 'cms_release', releaseId);
  if (r.undoOf) await rejectPendingApprovalForRelease(tenantId, releaseId, 'Closed automatically — the undo was deleted.');
  record('deleted', r, actor);
}

// ── Review ──────────────────────────────────────────────────────────────────

const approvalIdOf = (r: SiteRelease): string => `appr:cms-release:${createHash('sha256').update(JSON.stringify([r.releaseId, r.contentHash, r.version])).digest('hex').slice(0, 40)}`;

/** Freeze the content and ask for one approval of all of it. `at` asks for a launch time. */
export async function submitRelease(tenantId: string, orgId: string, releaseId: string, actor: string, opts: { at?: string; byRun?: { causedBy?: string }; mayEditBrand?: BrandEditCheck } = {}): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft']);
  assertNotEmpty(r);
  const at = opts.at === undefined ? undefined : futureTime(opts.at);
  const { contentHash, look } = await freezeRelease(r, actor, opts.mayEditBrand ?? NO_PERSON);
  const next = await changeRelease(r, { state: 'in_review', contentHash, ...(look ? { look } : {}), submittedBy: actor, ...(at ? { scheduledAt: at } : {}) }, actor, at ? ['approvedHash', 'note'] : ['approvedHash', 'note', 'scheduledAt']);
  await queueApproval(next, actor, opts.byRun);
  record('submitted', next, actor, { contentHash });
  return next;
}
/** `byRun`: nobody is acting. The member who caused the run is recorded, because they may
 *  not approve it, but the run itself is no person to tell or to refuse. */
async function queueApproval(r: SiteRelease, actor: string, byRun?: { causedBy?: string }): Promise<void> {
  const { approval } = await createContentApprovalOnce({
    approvalId: approvalIdOf(r), tenantId: r.tenantId, orgId: r.orgId, contentSubject: 'release', releaseId: r.releaseId, contentHash: r.contentHash ?? '',
    pageTitle: r.name, submitters: byRun ? [] : [actor], ...(byRun?.causedBy ? { submitterCauses: [byRun.causedBy] } : {}),
    proposal: `Publish the release "${r.name}": ${r.items.length} page${r.items.length === 1 ? '' : 's'}${r.look ? ' and the site styles' : ''}${r.scheduledAt ? ` on ${r.scheduledAt}` : ' at once'}.`,
  });
  await notifyReviewRequested(approval, byRun ? undefined : actor);
}
function assertNotEmpty(r: SiteRelease): void {
  if (r.items.length === 0 && !r.look) throw new OpenwopError('validation_error', 'Add a page to this release first.', 409, { reason: 'release_empty', releaseId: r.releaseId });
}
function futureTime(raw: string): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new OpenwopError('validation_error', '`at` must be a date and time.', 400, { field: 'at' });
  if (ms <= Date.now()) throw new OpenwopError('validation_error', '`at` must be in the future.', 400, { field: 'at' });
  return new Date(ms).toISOString();
}

/** Draft pages edited since they were frozen: the reviewer would approve words that are no
 *  longer the newest. (A new page is its own draft, so its version says it.) */
async function editedSinceFrozen(items: FrozenItem[]): Promise<ReleaseProblem[]> {
  const out: ReleaseProblem[] = [];
  for (const f of items) {
    if (!f.draftId) continue;
    const draft = await getPage(f.tenantId, f.orgId, f.draftId);
    if (!draft || draft.version !== f.draftVersion) out.push({ pageId: f.pageId, title: f.content.title, reason: 'changed' });
  }
  return out;
}

/** The one approval of a release, reached from every place a review is decided. The caller
 *  (`decideContentPublish`) has checked the workspace, the organisation and the right. */
export async function decideRelease(approval: PendingApproval, outcome: 'approved' | 'rejected', decider: DeciderIdentity, opts: { note?: string; exemption?: PlanExemptScope }): Promise<{ approval: PendingApproval; changed: boolean } | null> {
  const { tenantId, approvalId } = approval;
  const decidedBy = decider.ref;
  const orgId = approval.orgId ?? '';
  if (approval.status !== 'pending') return { approval, changed: false };
  const r = await getRelease(tenantId, orgId, approval.releaseId ?? '');
  if (!r || r.state !== 'in_review' || r.contentHash !== approval.contentHash) {
    await resolveApproval(approvalId, { status: 'rejected', note: 'Closed automatically — the release is no longer under this review.' });
    throw new OpenwopError('conflict', 'This review was closed automatically: the release was changed, sent back or deleted.', 409, { reason: 'review_closed', releaseId: approval.releaseId });
  }
  if (outcome === 'approved') {
    const { items, problems } = await checkRelease(r);
    if (hashItems(items, isFrozenLook(r.look) ? r.look : undefined) !== r.contentHash) throw new OpenwopError('conflict', 'The content of this release does not match what was sent for review. Send it back and submit it again.', 409, { reason: 'stale_review', releaseId: r.releaseId });
    const styles: ReleaseProblem[] = isFrozenLook(r.look) && (await lookDraftEdited(tenantId, orgId, r.look)) ? [{ pageId: SITE_STYLE_ITEM, title: 'Site styles', reason: 'changed' }] : [];
    const all = [...problems, ...[...(await editedSinceFrozen(items)), ...styles].filter((e) => !problems.some((p) => p.pageId === e.pageId))];
    if (all.length > 0) {
      throw new OpenwopError('conflict', `Changed since it was sent for review: ${all.map((p) => `“${p.title}”`).join(', ')}. Send the release back and submit it again.`, 409, { reason: 'stale_review', releaseId: r.releaseId, problems: all });
    }
    await assertNotSelfApproval(tenantId, orgId, decider, approval, opts.exemption);
  }
  const lock = await resolveApproval(approvalId, { status: outcome, decidedBy, ...(opts.note !== undefined ? { note: opts.note } : {}) });
  if (!lock) return null;
  if (!lock.changed) return { approval: lock.approval, changed: false };
  await notifyReviewDecided(lock.approval, outcome, decidedBy, '');
  if (outcome === 'rejected') {
    if (r.undoOf) {
      // An undo has no draft to go back to: it is refused, and can only be deleted.
      const refused = await changeRelease(r, { state: 'failed', ...(opts.note ? { note: opts.note } : {}) }, decidedBy, ['scheduledAt']);
      record('returned', refused, decidedBy);
    } else await backToDraft(r, decidedBy, opts.note);
    return { approval: lock.approval, changed: true };
  }
  const approved = await changeRelease(r, { state: 'approved', approvedHash: r.contentHash }, decidedBy);
  record('approved', approved, decidedBy, { contentHash: r.contentHash });
  try {
    if (approved.scheduledAt && Date.parse(approved.scheduledAt) > Date.now()) await schedule(approved, approved.scheduledAt, decidedBy);
    else await goLive(approved, decidedBy);
  } catch (err) {
    // The decision stands. The release stays approved and says why it is not live.
    const cur = await getRelease(tenantId, orgId, r.releaseId);
    if (cur?.state === 'approved') await changeRelease(cur, { note: err instanceof Error ? err.message : String(err) }, decidedBy);
  }
  return { approval: lock.approval, changed: true };
}
export function registerReleaseApprovals(): void { registerReleaseDecider(decideRelease); }

async function backToDraft(r: SiteRelease, actor: string, note?: string): Promise<SiteRelease> {
  const next = await changeRelease(r, { state: 'draft', ...(note ? { note } : {}), ...(r.look ? { look: {} } : {}) }, actor, note ? ['contentHash', 'approvedHash', 'scheduledAt', 'publishedBy'] : ['contentHash', 'approvedHash', 'scheduledAt', 'publishedBy', 'note']);
  await deleteFrozen(r);
  await releaseTimers.delete(r.releaseId);
  record('returned', next, actor);
  return next;
}
/** Stopping a launch that was approved or timed is the decision of someone who may launch.
 *  Taking back what is still in review is not: nobody has decided on it yet. */
async function assertMayStop(r: SiteRelease, assertMayLaunch?: () => Promise<unknown>): Promise<void> {
  if (assertMayLaunch && (r.state === 'approved' || r.state === 'scheduled')) await assertMayLaunch();
}
/** Change it again: its approval and its launch time are gone. */
export async function reopenRelease(tenantId: string, orgId: string, releaseId: string, actor: string, assertMayLaunch?: () => Promise<unknown>): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['in_review', 'approved', 'scheduled', 'failed']);
  if (r.undoOf) throw new OpenwopError('conflict', 'An undo cannot be edited. Delete it, or let it go live.', 409, { reason: 'release_is_undo', releaseId });
  await assertMayStop(r, assertMayLaunch);
  const next = await backToDraft(r, actor);
  await rejectPendingApprovalForRelease(tenantId, releaseId, 'Closed automatically — the release was sent back for changes.');
  return next;
}

// ── Going live ──────────────────────────────────────────────────────────────

/** With the approval gate on, only the content someone approved can go live. */
async function assertApproved(r: SiteRelease, exemption?: PlanExemptScope): Promise<void> {
  if (r.approvedHash !== undefined && r.approvedHash === r.contentHash) return;
  if (!(await liveEditGateActive(r.tenantId, r.orgId, exemption))) return;
  throw new OpenwopError('conflict', 'Publishing needs approval here. Send this release for review.', 409, { reason: 'approval_needed', gate: 'cms-approval-gate', releaseId: r.releaseId });
}
async function frozenForLaunch(r: SiteRelease, actor: string, mayEditBrand: BrandEditCheck): Promise<SiteRelease> {
  if (r.state !== 'draft' || r.undoOf) return r;
  assertNotEmpty(r);
  const { contentHash, look } = await freezeRelease(r, actor, mayEditBrand);
  return changeRelease(r, { contentHash, ...(look ? { look } : {}) }, actor);
}
async function goLive(r: SiteRelease, actor: string): Promise<SiteRelease> {
  const live = await launchRelease(r, actor);
  record('published', live, actor, { contentHash: live.contentHash });
  if (live.undoOf && live.state === 'live') await markUndone(live, actor);
  return live;
}
export async function publishRelease(tenantId: string, orgId: string, releaseId: string, actor: string, exemption?: PlanExemptScope, mayEditBrand: BrandEditCheck = NO_PERSON): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft', 'approved', 'scheduled']);
  await assertApproved(r, exemption);
  return goLive(await frozenForLaunch(r, actor, mayEditBrand), actor);
}

async function schedule(r: SiteRelease, at: string, actor: string): Promise<SiteRelease> {
  await setTimer(r, Date.parse(at));
  const next = await changeRelease(r, { state: 'scheduled', scheduledAt: at, publishedBy: actor }, actor, ['note']);
  record('scheduled', next, actor, { scheduledAt: at });
  return next;
}
export async function scheduleRelease(tenantId: string, orgId: string, releaseId: string, at: string, actor: string, exemption?: PlanExemptScope, mayEditBrand: BrandEditCheck = NO_PERSON): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['draft', 'approved', 'scheduled']);
  const time = futureTime(at);
  await assertApproved(r, exemption);
  const ready = await frozenForLaunch(r, actor, mayEditBrand);
  const { problems } = await checkRelease(ready);
  if (problems.length > 0) throw releaseBlocked(ready, problems);
  return schedule(ready, time, actor);
}

/** What its own page shows beside the stored row. */
export async function readRelease(r: SiteRelease): Promise<{ problems: ReleaseProblem[]; editedSince: Array<{ pageId: string; title: string }>; canUndo: boolean; canAddStyles: boolean }> {
  const before = ['draft', 'in_review', 'approved', 'scheduled', 'failed'].includes(r.state);
  const canUndo = r.state === 'live' && !r.undoOf && (await replacedOf(r)).length === r.items.length;
  return { problems: before ? await releaseProblems(r) : [], editedSince: canUndo ? await editedSinceLive(r) : [], canUndo,
    canAddStyles: r.state === 'draft' && !r.undoOf && !r.look && typeof (await freezeLook(r.tenantId, r.orgId, r.releaseId, LOOKING)) !== 'string',
  };
}

// ── Undo ────────────────────────────────────────────────────────────────────

/** Which pages were changed after this release put them live. */
export async function editedSinceLive(r: SiteRelease): Promise<Array<{ pageId: string; title: string }>> {
  const out: Array<{ pageId: string; title: string }> = [];
  for (const f of await frozenOf(r)) {
    const page = await getPage(r.tenantId, r.orgId, f.pageId);
    const asLeft = page && page.version === f.settledVersion && page.status === (f.kind === 'unpublish' ? 'draft' : 'published');
    if (!asLeft) out.push({ pageId: f.pageId, title: page?.title ?? f.content.title });
  }
  if (isFrozenLook(r.look) && (await liveLookOf(r.tenantId, r.orgId)).version !== r.look.baseVersion + 1) out.push({ pageId: SITE_STYLE_ITEM, title: 'Site styles' });
  return out;
}

/**
 * D3 — a release that puts back what this one replaced. Pages edited since are named, and
 * the person chooses: leave them as they are, or replace them too.
 */
export async function undoRelease(tenantId: string, orgId: string, releaseId: string, actor: string, opts: { edited?: 'leave' | 'replace'; exemption?: PlanExemptScope; mayEditBrand?: BrandEditCheck } = {}): Promise<SiteRelease> {
  const r = await load(tenantId, orgId, releaseId, ['live']);
  const edited = await editedSinceLive(r);
  if (edited.length > 0 && !opts.edited) {
    throw new OpenwopError('conflict', `Changed since this release went live: ${edited.map((p) => `“${p.title}”`).join(', ')}. Leave them as they are, or replace them too.`, 409, { reason: 'edited_since', releaseId, edited });
  }
  const before = await replacedOf(r);
  if (before.length < r.items.length) throw new OpenwopError('conflict', 'The content this release replaced is no longer kept. Restore the pages from their history.', 409, { reason: 'undo_expired', releaseId });
  const skip = new Set(opts.edited === 'leave' ? edited.map((p) => p.pageId) : []);
  const at = nowIso();
  const undoId = `rel-${randomUUID()}`;
  const items: FrozenItem[] = [];
  for (const b of before) {
    const page = skip.has(b.pageId) ? null : await getPage(tenantId, orgId, b.pageId);
    if (!page) continue;
    const wasLive = b.replacedStatus === 'published';
    const kind: ReleaseItemKind | null = wasLive ? (page.status === 'published' ? 'page' : page.status === 'draft' ? 'new-page' : null) : page.status === 'published' ? 'unpublish' : null;
    if (!kind) continue;
    items.push({ itemId: itemKey(undoId, b.pageId), releaseId: undoId, tenantId, orgId, kind, pageId: b.pageId, baseVersion: page.version, content: kind === 'unpublish' ? { title: page.title, sections: page.sections } : b.content, by: actor, at });
  }
  let look: FrozenLook | undefined;
  if (r.look?.replaced && !skip.has(SITE_STYLE_ITEM)) {
    const back = await undoLook(tenantId, orgId, r.look.replaced, opts.mayEditBrand ?? NO_PERSON);
    if (typeof back === 'string') throw new OpenwopError('conflict', LOOK_REFUSED[back], 409, { reason: back, releaseId, pageId: SITE_STYLE_ITEM });
    look = back;
  }
  if (items.length === 0 && !look) throw new OpenwopError('conflict', 'There is nothing left to undo.', 409, { reason: 'nothing_to_undo', releaseId });
  for (const f of items) {
    const page = await getPage(tenantId, orgId, f.pageId);
    const holder = page ? await openReleaseOf(page) : null;
    if (holder) throw new OpenwopError('conflict', `“${f.content.title}” is in the release “${holder.name}”. Take it out of that release first.`, 409, { reason: 'in_release', pageId: f.pageId, releaseId: holder.releaseId, releaseName: holder.name });
  }
  for (const f of items) await frozenItems.put(f);
  const undo: SiteRelease = {
    releaseId: undoId, tenantId, orgId, name: cleanString(`Undo: ${r.name}`, 120), version: 1, state: 'draft', undoOf: releaseId, contentHash: hashItems(items, look), ...(look ? { look } : {}),
    items: items.map((f) => ({ kind: f.kind, pageId: f.pageId, title: f.content.title })), createdBy: actor, updatedBy: actor, createdAt: at, updatedAt: at,
  };
  await releases.compareAndSwap(null, undo);
  record('created', undo, actor, { undoOf: releaseId });
  if (await liveEditGateActive(tenantId, orgId, opts.exemption)) {
    const sent = await changeRelease(undo, { state: 'in_review', submittedBy: actor }, actor);
    await queueApproval(sent, actor);
    record('submitted', sent, actor, { undoOf: releaseId });
    return sent;
  }
  try {
    return await goLive(undo, actor);
  } catch (err) {
    // An undo that could not start is not something to keep: nothing changed.
    const cur = await getRelease(tenantId, orgId, undoId);
    if (cur?.state === 'draft') await deleteRelease(tenantId, orgId, undoId, actor);
    throw err;
  }
}
async function markUndone(undo: SiteRelease, actor: string): Promise<void> {
  const r = undo.undoOf ? await getRelease(undo.tenantId, undo.orgId, undo.undoOf) : null;
  if (r?.state !== 'live') return;
  const next = await changeRelease(r, { state: 'undone' }, actor);
  record('undone', next, actor, { by: undo.releaseId });
}

// ── The sweep ───────────────────────────────────────────────────────────────

const RETRY_CLAIM_MS = 10 * 60_000;
/** Launch what is due, finish what stopped, remove what is no longer kept. */
export async function processReleases(nowMs: number = Date.now()): Promise<void> {
  for (const t of await dueTimers(nowMs)) {
    try {
      // One claim per ten minutes past the time, so a server that stops right after its claim
      // delays a timed launch and does not lose it. Two launches cannot both start: the state swap decides.
      const claim = await hostExtStorage().claimOnce(`cms-release:${t.releaseId}:${t.at}:${Math.floor((nowMs - Date.parse(t.at)) / RETRY_CLAIM_MS)}`, new Date(nowMs).toISOString());
      const r = await getRelease(t.tenantId, t.orgId, t.releaseId);
      // This list may be older than a launch that began since: that moved the timer first.
      const timer = await releaseTimers.get(t.releaseId);
      if (!timer || Date.parse(timer.at) > nowMs) continue;
      // A claim whose server stopped must not strand a launch, so finishing takes no claim: it is safe to repeat.
      if (r?.state === 'switching') await finish(r);
      else if (!claim.claimed) continue;
      else if (r?.state === 'scheduled') await launchDue(r);
      else if (r && (r.state === 'live' || r.state === 'undone') && Date.parse(r.liveAt ?? r.updatedAt) + KEEP_CONTENT_MS <= nowMs) { await deleteFrozen(r); await releaseTimers.delete(t.releaseId); }
      else await releaseTimers.delete(t.releaseId);
    } catch (err) {
      log.warn('cms_release_sweep_failed', { releaseId: t.releaseId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
async function finish(r: SiteRelease): Promise<void> {
  const actor = r.publishedBy ?? RELEASE_TIMER_ACTOR;
  if ((await abandonSwitch(r.tenantId, r.orgId, r.releaseId)) === 'switched') {
    const live = await settleRelease(r, actor);
    record('settled', live, RELEASE_TIMER_ACTOR);
    if (live.undoOf && live.state === 'live') await markUndone(live, actor);
  } else {
    await giveUp(r, RELEASE_TIMER_ACTOR, 'The launch stopped before anything changed. Try again.');
  }
}
/** A timed release that cannot go live changes nothing and tells the people behind it. */
async function launchDue(r: SiteRelease): Promise<void> {
  try {
    await assertApproved(r);
    await goLive(r, r.publishedBy ?? RELEASE_TIMER_ACTOR);
  } catch (err) {
    const cur = await getRelease(r.tenantId, r.orgId, r.releaseId);
    if (cur?.state !== 'scheduled') return;
    const note = err instanceof Error ? err.message : String(err);
    const failed = await changeRelease(cur, { state: 'failed', note }, RELEASE_TIMER_ACTOR);
    await releaseTimers.delete(r.releaseId);
    record('failed', failed, RELEASE_TIMER_ACTOR, { reason: err instanceof OpenwopError && typeof err.details?.reason === 'string' ? err.details.reason : 'error' });
    for (const who of new Set([r.submittedBy, r.publishedBy, r.createdBy])) {
      if (!who || who.startsWith('system:')) continue;
      try {
        await getNotificationEmitter().emit({
          tenantId: r.tenantId, recipientUserId: who, type: 'cms.release-failed', priority: 'high',
          title: `Not launched: ${r.name}`, message: 'The timed launch was stopped. Your site is unchanged. Open the release to see why.',
          actionUrl: releasePath(r.orgId, r.releaseId), metadata: { releaseId: r.releaseId },
        });
      } catch (e) {
        log.warn('cms_release_failed_notify_failed', { releaseId: r.releaseId, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}

/** P5 — while a release with the look is open, the look goes live with it and not alone. */
export function registerReleaseLookHolder(): void {
  registerSiteLookHolder(async (tenantId, orgId, releaseId) => {
    const r = await getRelease(tenantId, orgId, releaseId);
    return r?.look && OPEN_STATES.has(r.state) ? { releaseId, name: r.name } : null;
  });
}

/** A release, its frozen pages, its timer, its reviews and its preview links go with their organisation. */
export function registerReleaseOrgDeletedHook(): void {
  onOrgDeleted('cms.releases', async (d) => {
    const { purgeLinksForOrg } = await import('../sharing/sharingService.js');
    return (await deleteReleaseApprovalsForOrg(d.tenantId, d.orgId)) + (await purgeLinksForOrg(d.tenantId, d.orgId, 'cms_release')) + (await deleteReleasesForOrg(d.tenantId, d.orgId));
  }, {
    collections: ['cms:release', 'cms:releaseitem', 'cms:releasetimer'],
    sharedRows: { approval: isReleaseReview, 'sharing:link': (l) => (l as { resourceType?: unknown } | null)?.resourceType === 'cms_release' },
  });
}
