/**
 * CMS content-publish approval handler (ADR 0066).
 *
 * The decide side of the interrupt-backed editorial gate. Submitting a page for
 * review queues a `kind: 'content-publish'` PendingApproval
 * (host/approvalService.ts) UNCONDITIONALLY — this header used to say "when the
 * `cms-approval-gate` toggle is ON", which the chat-first-port C1 change made
 * false and nobody updated (ADR 0593 / CMSAWF-4: same generator, four
 * instances). The toggle gates only the direct-publish BYPASS. A
 * reviewer resolves it from the SAME ApprovalsInbox the assistant/run proposals
 * use; the core approvals routes call this handler for content-publish rows so
 * the inbox claim/reject path and the CMS publish flow share ONE
 * implementation.
 *
 * Direction: feature → core only. Core owns the handler HOOK
 * (`registerContentApprovalHandler`); the CMS feature registers this at boot.
 * Authority is unchanged from the direct routes — `host:members:manage` in the
 * page's org — and is enforced HERE (the generic approvals route is tenant-
 * scoped; content approval adds the org + role dimension + IDOR).
 *
 * @see ../../host/approvalService.ts — the durable queue + the handler hook
 * @see ../../../docs/adr/0066-cms-interrupt-backed-editorial-approval.md
 */

import { OpenwopError } from '../../types.js';
import {
  createContentApprovalOnce,
  getApproval,
  findPendingContentApprovalForPage,
  repinContentApproval,
  resolveApproval,
  reopenApproval,
  registerContentApprovalHandler,
  type PendingApproval,
} from '../../host/approvalService.js';
import { createHash } from 'node:crypto';
import { resolveOne } from '../../host/featureToggles/service.js';
import type { PlanExemptScope } from '../../host/operatorPlanExemption.js';
import { getOrg, hasDistinctScopeHolder, resolveEffectiveAccess } from '../../host/accessControlService.js';
import { approvalRecipients } from '../../host/approvalAudience.js';
import { canonicalDecider } from '../../host/delegatedSubject.js';
import { selfApprovalRefusal, selfApprovalVerdict, type SelfApprovalVerdict } from '../../host/approvalSelfCheck.js';
import type { DeciderIdentity } from '../../host/approvalIdentity.js';
import { hasContentSectionResolver } from '../../host/contentDataSources.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { createLogger } from '../../observability/logger.js';
import { assertLiveUnmoved, assertNoPublishBlockers, assertResolvedPageFits, deliverableSectionsForPage, getContentLanguageSettings, getPage, pagesHeldByRelease, pageTranslationStatus, publishLiveDraft, resolveSharedRefs, transitionPage, type Page } from './cmsService.js';
import { SYSTEM_SITE_ORG, SYSTEM_SITE_TENANT } from '../../host/systemSite.js';
import { autonomyToggleOn, findRule, resolveEffectivePolicy } from '../../host/autonomyPolicy/index.js';

const log = createLogger('cms.contentApproval');

/**
 * ADR 0593 CORRECTION (adversarial review F1/F2) — THE live-content rule.
 *
 * Three sibling gates guard "state that reaches a published page but never moves
 * `page.version`": the shared-section write, the per-page SEO write, and the
 * per-locale publish flip. They shipped as three hand-written copies of one
 * rule, and TWO of them covered only half of it — the SEO gate refused on
 * `published` but not `in_review` (so a canonical URL could be rewritten under a
 * reviewer), and the locale flip was not gated at all (so releasing a withheld
 * machine-drafted overlay on a live page published it instantly).
 *
 * That is the CMSA-1 shape reproduced INSIDE the fix that enumerated its class —
 * the "my fix reintroduces the family it closes" lesson, at the level of the
 * ARMS rather than the members. So the rule gets one owner, and each site states
 * only WHICH page it is asking about.
 *
 * `in_review` is in the set deliberately: the approval pin's closed world is
 * `page.version`, which NONE of these three writes move, so a resubmit cannot
 * make the pin catch up on any of them.
 */
const GATED_LIVE_EDIT_STATES = ['published', 'in_review'] as const;

/** The page, when a live-content edit to it must be refused, or null — the ONE
 *  composition of (gate ON) × (not the reserved system site) × (page state, or a release
 *  that will put it live). */
export async function refuseLiveEdit<T extends LiveEditPage>(tenantId: string, orgId: string, page: T, exemption?: PlanExemptScope): Promise<(T & LiveEditPage) | null> {
  return (await blockingLiveEditPages(tenantId, orgId, [page], exemption))[0] ?? null;
}
/** `heldBy`: the release in review, approved or timed that launches this page (ADR 1366 D5). */
export interface LiveEditPage { pageId: string; title: string; status: string; heldBy?: string }

/** The PAGE-INDEPENDENT half of the rule: is this org's editorial gate in force
 *  at all? Split out so a fan-out over N pages resolves the toggle ONCE.
 *
 *  It was one `resolveOne` — i.e. one durable store read — PER CANDIDATE PAGE,
 *  and `MAX.perOrgPages` is 2000. Worse than the cost: a toggle flip mid-loop
 *  produced a PARTIALLY gated verdict, which is the CMSA-4 shape ("a decision
 *  taken from a toggle read in an earlier request is not a decision") reduced
 *  from per-request to per-ROW. One read, one decision, whole answer. */
export async function liveEditGateActive(tenantId: string, orgId: string, exemption?: PlanExemptScope): Promise<boolean> {
  // The reserved system site has no org members, no approvers and no route to
  // one; gating it makes the marketing site unrecoverable (the CMS2-B1
  // correction). Same exemption at every site, for the same reason.
  if (tenantId === SYSTEM_SITE_TENANT || orgId === SYSTEM_SITE_ORG) return false;
  return isApprovalGateOn(tenantId, orgId, exemption);
}

/** The PAGE half of the rule. */
export function isGatedLiveEditState(status: string): boolean {
  return (GATED_LIVE_EDIT_STATES as readonly string[]).includes(status);
}

/**
 * ADR 0593 §C2 (CMSA-10) — the SAME rule, fanned out over a page SET.
 *
 * A settings-level write (the org's `supportedLocales`) is not about one page:
 * it can release content across every live page at once. Both fan-out sites had
 * hand-written the identical `for (…) if (await refuseLiveEdit(…)) push(…)`
 * loop, which is how this feature's root cause started (three hand-written
 * copies of one predicate, two shipped with half the rule). One owner for the
 * fan-out too, so a later reader cannot get the composition subtly different.
 *
 * The CALLER decides which pages are candidates — i.e. which pages this write
 * would actually change for a reader. That question differs per lane (a shared
 * ref, an added locale) and is not the gate's to answer; the gate answers only
 * "is this page one the org's editorial gate protects right now".
 */
export async function blockingLiveEditPages<T extends LiveEditPage>(
  tenantId: string,
  orgId: string,
  candidates: readonly T[],
  exemption?: PlanExemptScope,
): Promise<Array<T & LiveEditPage>> {
  if (candidates.length === 0) return [];
  if (!(await liveEditGateActive(tenantId, orgId, exemption))) return []; // ONE toggle read
  if (candidates.every((p) => isGatedLiveEditState(p.status))) return [...candidates];
  // ADR 1366 D5 — a page in a release keeps the status `draft` through its review, its
  // approval and its launch time. One read for the whole set.
  const held = await pagesHeldByRelease(tenantId, orgId);
  return candidates.flatMap((p) => {
    if (isGatedLiveEditState(p.status)) return [p];
    const heldBy = p.heldBy ?? held.get(p.pageId);
    return heldBy === undefined ? [] : [{ ...p, heldBy }];
  });
}

/**
 * The refusal itself — and the reason it is a function rather than a string: the
 * REMEDY DIFFERS BY STATE, and the first version named a verb this product does
 * not ship. It told the editor to "withdraw them from review"; `grep -rn
 * withdraw` over the CMS backend and frontend returns exactly one hit — that
 * message. `unpublish` is `{from:['published','archived']}`, so it 409s for an
 * `in_review` page. A refusal that prescribes a nonexistent exit is the
 * gate-with-no-exit shape this same batch closes on the page lane.
 *
 * Both real remedies are admin-tier (`unpublish` and `reject` alike), so the
 * message names the verb AND who holds it, rather than implying self-service.
 */
export function liveEditRefusal(
  what: string,
  pages: readonly LiveEditPage[],
  details: Record<string, unknown>,
): OpenwopError {
  const live = pages.filter((p) => p.status === 'published');
  const reviewing = pages.filter((p) => p.status === 'in_review');
  const parts: string[] = [];
  if (live.length > 0) {
    parts.push(`live on ${live.map((p) => `"${p.title}"`).join(', ')} — an admin must unpublish ${live.length === 1 ? 'it' : 'them'} first`);
  }
  if (reviewing.length > 0) {
    parts.push(`under review on ${reviewing.map((p) => `"${p.title}"`).join(', ')} — a reviewer must approve or reject ${reviewing.length === 1 ? 'it' : 'them'} first`);
  }
  for (const name of new Set(pages.flatMap((p) => (p.heldBy !== undefined && p.status !== 'published' && p.status !== 'in_review' ? [p.heldBy] : [])))) {
    parts.push(`part of the release "${name}", which was sent for review or is waiting to go live — change the release again first, and send it back for review after`);
  }
  return new OpenwopError(
    'conflict',
    `Publishing is gated on approval — ${what} is ${parts.join('; and ')}.`,
    409,
    { gate: 'cms-approval-gate', ...details },
  );
}

/**
 * ADR 0593 (CMSA-D1) — THE `cms-approval-gate` predicate. It had four
 * independent read sites (the routes' local `approvalGateOn`, the publish sweep,
 * the experiment promote lane, and `queueContentApprovalIfGated` below); they
 * agreed by luck, and `CMSA-4` was the first drift. Adding the shared-section
 * gate would have made a fifth. One owner, every lane calls it.
 *
 * Campaign Studio GOV-02 (user decision 2026-12-19, ADR 0942 addition) — the
 * gate is also in force for ONE org when that client's own autonomy policy says
 * publishing needs approval. `orgId` is required so no lane can keep asking the
 * workspace-only question and skip the client's rule.
 */
export async function isApprovalGateOn(tenantId: string, orgId: string, exemption?: PlanExemptScope): Promise<boolean> {
  const gate = await resolveOne('cms-approval-gate', { tenantId });
  if (gate?.enabled) return true;
  if (tenantId === SYSTEM_SITE_TENANT || orgId === SYSTEM_SITE_ORG) return false;
  return clientPolicyGatesPublish(tenantId, orgId, exemption);
}

/**
 * GOV-02 — does this CLIENT's autonomy policy require approval to publish a page?
 *
 * - Only a policy the client CHOSE counts (`source: 'client'`). An org with no
 *   binding (a workspace's own org, a solo user) gets the fallback preset, which
 *   would gate everything; that is not a client saying so, so it does not gate.
 * - A client binding whose policy cannot be read (`dangling`) gates: the client
 *   had a policy, and an unreadable one must not loosen it (fail closed, as ADR
 *   0942 treats a malformed stamp).
 * - The rule's DEFAULT outcome decides. `approve` and `blocked` gate (for a
 *   person, the review is the way through a class agents may not do alone);
 *   `auto` and `notify-after` do not. A class with no rule at all gates, as
 *   `evaluatePolicy` treats it (`no_rule` ⇒ approve).
 * - Risk escalations are NOT evaluated. They read facts about a RUN (spend,
 *   audience size, first destination), and `evaluatePolicy` escalates on a
 *   MISSING fact (fail closed, right for a run). A person's publish has none of
 *   them, so evaluating would gate every preset, including `guarded@1`, which
 *   every new Campaign Studio client gets: that is not the client saying so.
 * - The policy applies only while the tenant's autonomy feature is on.
 *   CC-GATE-3 (post-merge review of #7143): a route passes the request's ADR 1108
 *   exemption (`planExemptScopeOfRequest`), so for the listed operator in a
 *   workspace whose plan lacks the feature, a person is gated exactly when the
 *   same operator's agents are (their runs pass `planExemptScopeOfRun`). A lane
 *   with no request and no run (the publish sweep) still reads the plan.
 */
export async function clientPolicyGatesPublish(tenantId: string, orgId: string, exemption?: PlanExemptScope): Promise<boolean> {
  if (!(await autonomyToggleOn(tenantId, exemption))) return false;
  const effective = await resolveEffectivePolicy(tenantId, orgId);
  if (effective.source !== 'client') return effective.dangling;
  const { rule } = findRule(effective.policy, 'content.publish', undefined);
  if (!rule) return true;
  return rule.default.outcome === 'approve' || rule.default.outcome === 'blocked';
}

/**
 * Resolve a content-publish approval: enforce org RBAC + IDOR, flip the approval
 * (CAS), then transition the page (`approve` → published, `reject` → draft).
 * Returns null when the approval is missing/cross-tenant or not a content
 * approval (the route maps that to 404). Throws `forbidden_scope` (403) when the
 * decider lacks `host:members:manage` in the page's org; on the reserved system
 * site a superadmin decides instead (MyndHyve B2).
 */
async function decideContentPublish(
  tenantId: string,
  approvalId: string,
  outcome: 'approved' | 'rejected',
  opts: { decider: DeciderIdentity | undefined; note?: string; isSuperadmin?: boolean; exemption?: PlanExemptScope },
): Promise<{ approval: PendingApproval; changed: boolean } | null> {
  const approval = await getApproval(approvalId);
  if (!approval || approval.tenantId !== tenantId || approval.kind !== 'content-publish') return null;

  const orgId = approval.orgId ?? '';
  const pageId = approval.pageId ?? '';
  const decider = opts.decider;
  const decidedBy = decider?.ref;
  if (!decider || !decidedBy) {
    throw new OpenwopError('forbidden_scope', 'A signed-in member is required to decide an approval.', 403, {});
  }

  // IDOR + org-role authority (mirrors `requireOrgScope(req, 'host:members:manage')`,
  // which the generic approvals route cannot apply — it is tenant-scoped).
  const org = await getOrg(orgId);
  if (!org || org.tenantId !== tenantId) {
    // Uniform not-found: never leak a cross-tenant/org approval's existence.
    return null;
  }
  // MyndHyve B2 — the reserved system-site org has no members, so no one could
  // hold `host:members:manage` there and its reviews were undecidable (403). Its
  // authority is host-level: the superadmin that `requireCmsScope` admits to edit
  // it (ADR 0027) decides its reviews too. Narrow on purpose: the reserved
  // tenant AND org, and only for a superadmin; every real org is unchanged.
  const systemSiteAuthority = opts.isSuperadmin === true
    && tenantId === SYSTEM_SITE_TENANT && orgId === SYSTEM_SITE_ORG;
  const access = systemSiteAuthority ? null : await resolveEffectiveAccess(tenantId, { subject: decidedBy, orgId });
  if (access && !access.scopes.includes('host:content:publish')) {
    throw new OpenwopError('forbidden_scope', 'Missing required scope: host:content:publish', 403, {
      requiredScope: 'host:content:publish',
    });
  }

  // ADR 1366 D5 — a release: the same authority, a different subject.
  if (approval.contentSubject === 'release') {
    if (!releaseDecider) throw new OpenwopError('host_capability_missing', 'Site releases are not part of this build.', 503, {});
    return releaseDecider(approval, outcome, decider, { ...(opts.note !== undefined ? { note: opts.note } : {}), ...(opts.exemption ? { exemption: opts.exemption } : {}) });
  }

  // ADR 0593 D2 (CMSA-2 / CMSAWF-1) — SUBJECT RE-READ, the terminal backstop.
  //
  // A pending row used to outlive its page with NO exit. Three producers strand
  // one (`deletePage`, `restoreVersion`, the gate-OFF experiment promote), and
  // then BOTH decide arms CAS-resolved, failed the transition, compensated with
  // `reopenApproval` and 404/409'd — forever. Every attempt appended a
  // GOVERNANCE_DECISION entry to the tamper-evident chain and then compensated,
  // so retries polluted it durably, and the inbox card was UNCLEARABLE (the
  // documented DLR2-B3/B4 shape, cured for dealers by
  // `closePendingDealerRegistrationApprovals`).
  //
  // A guard that cannot identify its subject must REFUSE — and must not leave an
  // unclearable card. So: if the page is gone, or has left `in_review` by some
  // other lane, terminally resolve the row and say why. Exactly ONE chain entry
  // is written (the closure); the next attempt hits the pre-existing
  // "already rejected" 409 in `loadPending` and writes nothing.
  //
  // ORDER MATTERS. This sits AFTER the org/IDOR check above: before it, "this
  // page was deleted" would leak to a non-manager who guessed an approvalId,
  // where today they get a uniform null. And it sits BEFORE the CAS, so it can
  // never be confused with the `changed: false` losing-concurrent-decide branch.
  //
  // ATTRIBUTION: the closure passes NO `decidedBy`. Recording the operator who
  // clicked as having "rejected" content that no longer exists would put a
  // human's name on a decision the system made; the note names the cause and the
  // absent actor says the system did it (the dealer cure's shape).
  //
  // …and it must not swallow a LOSING CONCURRENT DECIDE. `loadPending` 409s a
  // non-pending row before the dispatch reaches here, but the row can flip in
  // the window between the two reads: without this guard the loser would be
  // told "the page is now `published`, this review was closed automatically",
  // which is true but attributes to the SYSTEM what another reviewer did. The
  // CAS below would have written nothing either way; what changes is that the
  // 409 now says "already approved", which is what actually happened.
  if (approval.status !== 'pending') return { approval, changed: false };

  const live = await getPage(tenantId, orgId, pageId);
  if (!live) {
    await resolveApproval(approvalId, { status: 'rejected', note: 'Closed automatically — the page was deleted.' });
    throw new OpenwopError(
      'conflict',
      'This review was closed automatically: the page it was about no longer exists.',
      409,
      { reason: 'review_closed', subject: 'deleted', pageId },
    );
  }
  if (live.status !== 'in_review') {
    await resolveApproval(approvalId, {
      status: 'rejected',
      note: `Closed automatically — the page is \`${live.status}\` and is no longer under review.`,
    });
    throw new OpenwopError(
      'conflict',
      `This review was closed automatically: the page is now \`${live.status}\` and is no longer under review.`,
      409,
      { reason: 'review_closed', subject: 'not_in_review', status: live.status, pageId },
    );
  }

  // UX_UPGRADE-content R2 (CMS2-M1) — APPROVE WHAT YOU SAW. The inbox card is
  // rendered from `pageTitle` + `proposal`, both frozen at submit; the page
  // itself is not. An admin may PATCH an `in_review` page (routes.ts re-authorizes
  // to `host:members:manage` and allows it), so between submit and decide the
  // body, the CTA links and the outbound URLs can all change — and
  // `transitionPage('approve')` re-checked only `from:['in_review']` before
  // stamping `publishedVersion` to whatever the page was NOW. The reviewer's
  // name went on content they never read.
  //
  // Checked BEFORE the CAS resolve, so a stale review neither consumes the
  // approval nor needs compensating: the row stays pending and the submitter
  // must resubmit. A REJECT is always allowed — refusing content you did not see
  // is never the unsafe direction, and blocking it would trap the page in review.
  if (outcome === 'approved') {
    if (typeof approval.pageVersion !== 'number') {
      // ADR 0593 (CMSA-7 ⇄ CMSLWF-5) — an UNPINNED row. This used to fall
      // through and publish whatever the page contained at decide time: a guard
      // that cannot identify its subject was silently passing it. The original
      // rationale (a fail-closed default would strand every queued approval on
      // deploy) is right about STRANDING, not about falling through — so the
      // refusal comes with its own exit: pin the row to the live version HERE,
      // so the immediate retry is a real version-checked decision instead of a
      // blind one. One explicit round-trip, never a dead end.
      await repinContentApproval(approvalId, { pageVersion: live.version });
      throw new OpenwopError(
        'conflict',
        'This review was queued before page versions were pinned, so it cannot say which content you are approving. It has been pinned to the current version — re-read the page and decide again.',
        409,
        { reason: 'unpinned_review', currentVersion: live.version, pageId },
      );
    }
    if (live.version !== approval.pageVersion) {
      throw new OpenwopError(
        'conflict',
        'This page changed after it was submitted for review. Re-open it, read the current version, and submit it again.',
        409,
        { reason: 'stale_review', approvedVersion: approval.pageVersion, currentVersion: live.version },
      );
    }
    // ADR 0836 D9 — the publish blockers, BEFORE the CAS resolve, for the same
    // reason as the pin above: `transitionPage('approve')` would refuse anyway,
    // but only after the row was resolved, then reopened. Checked here the row
    // simply stays pending.
    assertNoPublishBlockers(live);
    // ADR 1112 Phase E — and the resolved size, for the same reason: refused here, the row stays pending.
    await assertResolvedPageFits(live);
    // ADR 1356 correction — the page this draft publishes into moved since it was
    // opened. Refused here, the row stays pending: the reviewer sends it back and the
    // author chooses. (`publishLiveDraft` checks again, against the row it writes.)
    if (live.draftOf) {
      const target = await getPage(tenantId, orgId, live.draftOf);
      if (target) assertLiveUnmoved(live, target);
    }
    // ADR 0859 D4 — separation of duties, BEFORE the CAS so a refusal consumes
    // nothing. Every decide lane (the page header, `/approvals/:id/claim`, `/reviews`,
    // the inbox) reaches this handler through `KIND_DISPATCH`, so this is the one place.
    await assertNotSelfApproval(tenantId, orgId, decider, approval, opts.exemption);
  }

  // CAS flip pending→resolved; `changed` gates the page transition so a losing
  // concurrent decide neither double-publishes nor double-rejects (only the CAS
  // winner transitions). We resolve BEFORE transitioning to keep that gate, then
  // COMPENSATE (re-open) if the transition can't happen — so a failed decide
  // never consumes the approval, and the row never claims "approved" while the
  // page stayed unpublished (review finding HIGH-1 / LOW-4).
  const lock = await resolveApproval(approvalId, {
    status: outcome,
    decidedBy,
    ...(opts.note !== undefined ? { note: opts.note } : {}),
  });
  if (!lock) return null;
  if (!lock.changed) return { approval: lock.approval, changed: false };

  // Single owner of the status transition — the existing publish path (snapshots
  // the published version). `from:['in_review']` THROWS 409 for a stale page;
  // a deleted page returns null. Either way, restore the approval to pending.
  // The subject re-read above makes both branches unreachable in practice; they
  // stay as defence-in-depth for the window between that read and this write.
  //
  // ADR 0593 D3 (CMSA-3 / CMSAWF-3) — that window is exactly the defect: the pin
  // was CHECK-THEN-ACT. An admin PATCH of the in_review page (legal, admin tier)
  // landing between the version compare above and `transitionPage`'s own blind
  // read-modify-write published content the reviewer never saw, under their
  // name. `expectedVersion` turns the pin into a PRECONDITION carried into the
  // write — a 409 the compensation below already knows how to handle.
  let page;
  try {
    // ADR 1356 — approving a DRAFT OF A LIVE PAGE publishes its changes into that
    // page (one write, the page stays live), pinned to the version the reviewer
    // read, exactly like the transition below. Reject is unchanged: the draft goes
    // back to draft.
    page = outcome === 'approved' && live.draftOf
      ? await publishLiveDraft(tenantId, orgId, pageId, decidedBy,
        typeof approval.pageVersion === 'number' ? { expectedVersion: approval.pageVersion } : undefined)
      : await transitionPage(
        tenantId, orgId, pageId, outcome === 'approved' ? 'approve' : 'reject', decidedBy,
        // Approve only: a REJECT must never be version-blocked (see above).
        outcome === 'approved' && typeof approval.pageVersion === 'number'
          ? { expectedVersion: approval.pageVersion }
          : undefined,
      );
  } catch (err) {
    await reopenApproval(approvalId);
    throw err;
  }
  if (!page) {
    await reopenApproval(approvalId);
    return null; // page deleted between submit and decide → 404 (approval stays pending)
  }
  // ADR 0859 D3 — the decision landed (row resolved AND page transitioned): tell the
  // submitters. After the compensation branches, so a decide that was undone says nothing.
  // The page the transition returned: for an approved draft of a live page that is the
  // LIVE page, because the draft the review was about is gone.
  await notifyReviewDecided(lock.approval, outcome, decidedBy, page.pageId);
  return { approval: lock.approval, changed: true };
}

/** ADR 1366 — `releaseService` imports this file, so it hands its half in at boot. */
type ReleaseDecider = (approval: PendingApproval, outcome: 'approved' | 'rejected', decider: DeciderIdentity, opts: { note?: string; exemption?: PlanExemptScope }) => Promise<{ approval: PendingApproval; changed: boolean } | null>;
let releaseDecider: ReleaseDecider | null = null;
export function registerReleaseDecider(fn: ReleaseDecider): void { releaseDecider = fn; }
export function releasePath(orgId: string, releaseId: string): string {
  return `/cms/releases/${encodeURIComponent(orgId)}/${encodeURIComponent(releaseId)}`;
}
/** Where a reviewer, or the person who asked, reads what the review is about. */
function reviewPath(a: PendingApproval, pageId: string | undefined): string | undefined {
  if (!a.orgId) return undefined;
  if (a.contentSubject === 'release') return a.releaseId ? releasePath(a.orgId, a.releaseId) : undefined;
  return pageId ? `/cms/p/${encodeURIComponent(a.orgId)}/${encodeURIComponent(pageId)}` : undefined;
}

/** Register the content-publish decision handler on the core approvals hook
 *  (called from the CMS feature at boot). */
export function registerContentApprovalGate(): void {
  registerContentApprovalHandler(decideContentPublish);
}

/*
 * `queueContentApprovalIfGated` was RETIRED in ADR 0593 (CMSA-4 / CMSAWF-2).
 * It was the pre-C1 composition (queue only while the toggle is ON) and its last
 * caller — the experiment-promote lane — had already read the toggle four lines
 * earlier, so the second read was a predicate copy with a flip window: a toggle
 * flipped in between left the page `in_review` with NO approval row on the inbox
 * lane. Post-C1, a submit ALWAYS queues. Use `queueContentApproval`; the toggle
 * question is `isApprovalGateOn` and it belongs to the publish-BYPASS lanes only.
 */

/**
 * ADR 0859 D3 — what each caller of `queueContentApproval` must STATE rather than
 * have inferred (review H3: it has five callers, and the decide route's lazy backfill
 * would otherwise have made the deciding manager the "submitter" and paged the org
 * mid-decide).
 *  - `submittedBy` — the human waiting on this review (route: the user; run surface:
 *    the run's subject; promote: the promoting admin). Absent ⇒ nobody recorded.
 *  - `notify` — tell the org's managers a NEW review is waiting. False for the
 *    backfill (it runs inside a decide) and the demo seed.
 */
export interface QueueContentApprovalOpts {
  submittedBy?: string;
  /** A member who CAUSED an actorless run that submitted (separation of duties only —
   *  never notified; see `PendingApproval.submitterCauses`). */
  causedBy?: string;
  notify: boolean;
}

/**
 * ADR 0066 + chat-first-port C1 — queue the `content-publish` approval on a
 * submit-for-review, UNCONDITIONALLY (regardless of the `cms-approval-gate`
 * toggle). This is the ONE decision path: the in_review → approve/reject decision
 * is ALWAYS the shared approval row, resolved through the shared decision core
 * (the CMS `approve`/`reject` header buttons resolve THIS row — never a bespoke
 * page transition). The toggle now gates only whether a DIRECT publish bypass is
 * allowed (OFF ⇒ an admin may publish a draft directly; ON ⇒ publish must go
 * through the review). Idempotent — one open approval per page.
 */
export async function queueContentApproval(
  tenantId: string,
  orgId: string,
  // ADR 0593 CORRECTION (review F8) — the full page is REQUIRED (it was a narrowed
  // shape with optional `sections`, and `[]` means DELETE THE FIELD on a repin).
  // ADR 0859 needs `createdAt` + `reviewCycle` for the row id too.
  page: Page,
  proposal: string | undefined,
  opts: QueueContentApprovalOpts,
): Promise<void> {
  // ADR 0593 D4 (CMSAU-4) — DERIVE the machine-draft disclosure from the durable
  // per-section `aiDrafted` stamps (ADR 0592 §3) rather than from this submit's
  // sweep output, so it survives the reject → fix → resubmit loop instead of
  // silently emptying on the second pass. Recomputed on every repin, so it also
  // clears honestly once a human has replaced the drafts.
  const aiDraftedLocales = [
    ...new Set(page.sections.flatMap((s) => Object.keys(s.aiDrafted ?? {}))),
  ].sort();
  const liveReferenceSections = await liveReferenceSectionsOf(page);
  const outdatedTranslationLocales = await outdatedTranslationLocalesOf(tenantId, orgId, page);
  const text = proposal ?? `Publish CMS page "${page.title}"`;
  const submitters = opts.submittedBy ? [opts.submittedBy] : [];
  const submitterCauses = opts.causedBy ? [opts.causedBy] : [];
  // CMS2-M1 fold-in — a RESUBMIT re-pins the open row rather than being dropped.
  // This used to `return` on any pending row, which was correct while the row
  // carried only a title; with a version pin it is what made an edited
  // in-review page unapprovable forever (the pin could never catch up). Still
  // exactly one open approval per page — the idempotency this guard exists for
  // is preserved; what changes is that the open row now tracks the content it
  // claims to be about.
  const repin = (approvalId: string) => repinContentApproval(approvalId, {
    pageTitle: page.title,
    pageVersion: page.version,
    aiDraftedLocales,
    liveReferenceSections,
    outdatedTranslationLocales,
    proposal: text,
    submitters,
    submitterCauses,
  });
  const pending = await findPendingContentApprovalForPage(tenantId, page.pageId);
  if (pending) {
    await repin(pending.approvalId);
    return;
  }
  // Typed WITHOUT `policy` (code grade CMSA2CD-4): a quorum policy on this kind would
  // make `evaluateQuorum` live and unwitnessed, and the source-scan ratchet cannot see
  // into a literal built here and spread at the call. The type can.
  const input: Omit<Parameters<typeof createContentApprovalOnce>[0], 'policy' | 'approvalId'> & { policy?: never } = {
    tenantId,
    orgId,
    pageId: page.pageId,
    pageTitle: page.title,
    // CMS2-M1 — freeze WHAT is being approved, not just its name. See the
    // staleness check in `decideContentPublish`.
    pageVersion: page.version,
    ...(aiDraftedLocales.length > 0 ? { aiDraftedLocales } : {}),
    ...(liveReferenceSections.length > 0 ? { liveReferenceSections } : {}),
    ...(outdatedTranslationLocales.length > 0 ? { outdatedTranslationLocales } : {}),
    ...(submitters.length > 0 ? { submitters } : {}),
    ...(submitterCauses.length > 0 ? { submitterCauses } : {}),
    proposal: text,
  };
  // ADR 0859 D2 (`CMSA2WF-2`) — the scan above is check-then-act: two submits on one
  // page both found nothing and both created. With a review cycle the row's id is
  // DETERMINISTIC and the create is a storage CAS, so the second submit gets the
  // first one's row back and repins it. A legacy page (no cycle yet) keeps the old
  // path until its next draft → submit.
  const approvalId = typeof page.reviewCycle === 'number' ? reviewApprovalId(tenantId, page) : undefined;
  let created = await createContentApprovalOnce({ ...input, ...(approvalId ? { approvalId } : {}) });
  if (!created.created) {
    const row = created.approval;
    if (row.kind === 'content-publish' && row.tenantId === tenantId && row.pageId === page.pageId && row.status === 'pending') {
      await repin(row.approvalId); // lost the race — the winner's row is this review
      return;
    }
    // The id is held by a decided row or by something that is not this page's
    // review (review M1/M2: never repin a row we cannot identify as ours). A fresh
    // random id keeps the page decidable; the log says why.
    log.warn('cms_review_id_taken', { tenantId, pageId: page.pageId, approvalId, heldBy: row.kind, status: row.status });
    created = await createContentApprovalOnce(input);
  }
  if (opts.notify) await notifyReviewRequested(created.approval, opts.submittedBy);
}

/** ADR 0859 D2 — the review row's id for this page's current submission. JSON, not a
 *  `:` join (tenant ids and node-chosen page ids both contain `:`); `createdAt`
 *  because a deleted page re-created at the same id restarts its cycle. */
export function reviewApprovalId(tenantId: string, page: Pick<Page, 'pageId' | 'createdAt' | 'reviewCycle'>): string {
  const h = createHash('sha256').update(JSON.stringify([tenantId, page.pageId, page.createdAt, page.reviewCycle ?? 0])).digest('hex');
  return `appr:cms:${h.slice(0, 40)}`;
}

/**
 * ADR 0859 D5 (ADR 0594 D1) — the sections whose content is resolved LIVE at read
 * time, which an approval therefore does not freeze. "Live" is defined by the
 * content-section resolver registry rather than a list here, so a section type a
 * feature adds later is disclosed without touching this code. Over the DELIVERABLE
 * union with shared refs resolved: a shared section renders the shared row's type,
 * so an `entityList` kept in a shared section would otherwise go undisclosed.
 */
export async function liveReferenceSectionsOf(page: Page): Promise<Array<{ sectionId: string; type: string }>> {
  const delivered = await resolveSharedRefs({ ...page, sections: await deliverableSectionsForPage(page) });
  const seen = new Set<string>();
  const out: Array<{ sectionId: string; type: string }> = [];
  for (const s of delivered.sections) {
    if (!hasContentSectionResolver(s.type) || seen.has(s.sectionId)) continue;
    seen.add(s.sectionId);
    out.push({ sectionId: s.sectionId, type: s.type });
  }
  return out;
}

/**
 * ADR 0861 D6 addendum (ADR 0859 OQ-1) — the configured locales with at least one
 * outdated section translation. NO second computation: `pageTranslationStatus` is
 * the function behind `GET …/translation-status`, the read the editor's status line
 * and section chips render. Information for the reviewer only — nothing decides on it.
 */
export async function outdatedTranslationLocalesOf(tenantId: string, orgId: string, page: Page): Promise<string[]> {
  const { supportedLocales } = await getContentLanguageSettings(tenantId, orgId);
  if (supportedLocales.length === 0) return [];
  const { counts } = await pageTranslationStatus(page, supportedLocales);
  return supportedLocales.filter((l) => (counts[l]?.outdated ?? 0) > 0);
}

/**
 * ADR 0859 D3 — tell the org's managers a NEW review is waiting. ADDRESSED ONLY,
 * through the audience owner (`approvalRecipients`, ADR 0672 D1): the it.24 defect
 * was exactly an unaddressed approval notice reaching every device in the tenant. If
 * the owner names nobody, nobody is told here — the SLA rung owns the redacted
 * fallback. The submitter is not told about their own submission. Best-effort and
 * after the durable write: a notice that fails is logged, never thrown.
 */
export async function notifyReviewRequested(approval: PendingApproval, submittedBy: string | undefined): Promise<void> {
  try {
    const { addressed, refs } = await approvalRecipients(approval.tenantId, approval);
    if (!addressed) return;
    const submitter = submittedBy ? await canonicalDecider(approval.tenantId, submittedBy) : null;
    for (const ref of refs) {
      if (submitter !== null && ref === submitter) continue;
      await getNotificationEmitter().emit({
        tenantId: approval.tenantId,
        recipientUserId: ref,
        type: 'approval.content-review-requested',
        priority: 'normal',
        title: `Review requested: ${approval.pageTitle ?? 'a page'}`,
        message: approval.contentSubject === 'release' ? 'A release was submitted for review and is waiting for an approver.' : 'A page was submitted for review and is waiting for an approver.',
        // The PAGE, not the inbox: the reviewer reads what they are deciding, and the
        // editor carries Approve / Reject for a manager (UX grade CMSA2UX-2 — the
        // inbox deep link landed on the notification, not on the review).
        ...(reviewPath(approval, approval.pageId) ? { actionUrl: reviewPath(approval, approval.pageId) as string } : {}),
        metadata: { approvalId: approval.approvalId, kind: 'content-publish', pageId: approval.pageId ?? '' },
      });
    }
  } catch (err) {
    log.warn('cms_review_requested_notify_failed', { tenantId: approval.tenantId, approvalId: approval.approvalId, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * ADR 0859 D3 — tell the people who submitted this review what happened. Only for a
 * decision a PERSON made (the system closures say nothing — nobody decided). Only to
 * submitters who can still write in the org (review L5: someone removed from the org
 * must not keep receiving its titles), and never to the decider themselves. The
 * reject REASON is not in the notice: notices fan out to push, and the reason is
 * written for the author, behind the page's own `workspace:write` review read.
 */
export async function notifyReviewDecided(approval: PendingApproval, outcome: 'approved' | 'rejected', decidedBy: string, pageId: string): Promise<void> {
  try {
    const decider = await canonicalDecider(approval.tenantId, decidedBy);
    const orgId = approval.orgId ?? '';
    for (const sub of approval.submitters ?? []) {
      const who = await canonicalDecider(approval.tenantId, sub);
      if (who === null || who === decider) continue;
      const access = await resolveEffectiveAccess(approval.tenantId, { subject: who, orgId });
      if (!access.scopes.includes('workspace:write')) continue;
      await getNotificationEmitter().emit({
        tenantId: approval.tenantId,
        recipientUserId: who,
        type: 'approval.content-review-decided',
        priority: 'normal',
        title: approval.contentSubject === 'release'
          ? `${outcome === 'approved' ? 'Approved' : 'Changes requested'}: ${approval.pageTitle ?? 'your release'}`
          : outcome === 'approved'
          ? `Approved and published: ${approval.pageTitle ?? 'your page'}`
          : `Changes requested: ${approval.pageTitle ?? 'your page'}`,
        message: approval.contentSubject === 'release'
          ? (outcome === 'approved' ? 'Your release was approved. Open it to see when it goes live.' : 'A reviewer sent your release back. Open it to read why.')
          : outcome === 'approved'
          ? 'Your page was approved and is now live.'
          : 'A reviewer sent your page back. Open it to read why.',
        ...(reviewPath(approval, pageId) ? { actionUrl: reviewPath(approval, pageId) as string } : {}),
        metadata: { approvalId: approval.approvalId, kind: 'content-publish', pageId, outcome },
      });
    }
  } catch (err) {
    log.warn('cms_review_decided_notify_failed', { tenantId: approval.tenantId, approvalId: approval.approvalId, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * ADR 0859 D4 — the submitter may not approve their own submission while someone else
 * in the org can (ADR 0845 D5, the sibling `strategy-activation` gate, verbatim). Only
 * while the editorial gate is in force: with it OFF an admin may publish directly, so
 * refusing their self-approval would only push them to the bypass. A sole approver is
 * never locked out (a one-admin workspace is the default state). A row with no recorded
 * submitter — pre-ADR rows, the lazy backfill, an actorless run with no cause — is
 * allowed and logged (the strategy precedent; refusing would count every manager as
 * "distinct" and strand the page). An identity that cannot be canonicalised (an
 * unresolvable delegated key) is treated as the submitter: fail closed.
 *
 * What it does NOT promise: that the approver did not WRITE the content. It compares
 * submitters, not editors (ADR 0859 § Deferred).
 *
 * The ONE predicate: the decide handler refuses on it, and the page's review read
 * reports it so the editor can show "waiting for another approver" instead of
 * offering an Approve button that would 403.
 */
export async function selfApprovalBlocked(tenantId: string, orgId: string, decider: DeciderIdentity, approval: PendingApproval, exemption?: PlanExemptScope): Promise<boolean> {
  return (await selfApproval(tenantId, orgId, decider, approval, exemption)) !== 'allowed';
}

async function selfApproval(tenantId: string, orgId: string, decider: DeciderIdentity, approval: PendingApproval, exemption?: PlanExemptScope): Promise<SelfApprovalVerdict> {
  if (approval.kind !== 'content-publish' || approval.status !== 'pending') return 'allowed';
  // CC-GATE-3 (#7180 review) — the DECIDER's scope: a listed operator gated on
  // their own publish is gated on approving their own submission too.
  if (!(await liveEditGateActive(tenantId, orgId, exemption))) return 'allowed';
  // ADR 0905 D3 — the identity comparison is hoisted to `host/approvalSelfCheck.ts` so
  // `email-campaign-send` runs the same one. Causes count here and nowhere else (they
  // narrow; they are never notified).
  return selfApprovalVerdict({
    tenantId, approvalId: approval.approvalId, decider, logTag: 'cms_review',
    submitters: [...(approval.submitters ?? []), ...(approval.submitterCauses ?? [])],
    otherApproverExists: (self, exclude) => hasDistinctScopeHolder(tenantId, 'host:content:publish', self, { orgId, alsoExclude: exclude }),
  });
}

/** The refusal form of `selfApprovalBlocked` — what the decide handler enforces. */
export async function assertNotSelfApproval(tenantId: string, orgId: string, decider: DeciderIdentity, approval: PendingApproval, exemption?: PlanExemptScope): Promise<void> {
  const verdict = await selfApproval(tenantId, orgId, decider, approval, exemption);
  if (verdict !== 'allowed') {
    // Observable (code grade CMSA2CD-11): a refused self-approval writes no decision,
    // so without this line repeated attempts would be invisible.
    log.info('cms_review_self_approval_refused', { tenantId, approvalId: approval.approvalId, submitters: (approval.submitters?.length ?? 0) + (approval.submitterCauses?.length ?? 0) });
    throw selfApprovalRefusal(verdict, `You submitted this ${approval.contentSubject === 'release' ? 'release' : 'page'} for review, so someone else in the organization has to approve it.`);
  }
}
