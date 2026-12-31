/**
 * Sharing (ADR 0013). Mints unguessable capability links to a SPECIFIC resource
 * and resolves them on a public, unauthenticated surface. It does NOT copy
 * resource data — a link stores a `(resourceType, resourceId)` reference and a
 * RESOLVER for that type loads a read-only projection at resolve time (so an
 * edited/revoked/deleted resource is reflected live). Resource types are
 * pluggable via a static resolver registry, not special-cased per route.
 *
 * CORRECTED (core-shrink S2, ADR 1241 Wave 0): the registry is no longer
 * static. Each owning feature registers its resolver through
 * `registerShareResolver` (`shareResolverRegistry.ts`) from its own
 * `feature.ts`; sharing owns only `conversation` and `collab_invite`
 * (`coreShareResolvers.ts`). A type with no resolver fails closed exactly like
 * a type whose owning feature is off (uniform 404, no content, no assets).
 *
 * @see docs/adr/0013-sharing.md
 */

import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import { hashToken, isTokenHash, mintToken } from '../../host/capabilityToken.js';
import { OpenwopError } from '../../types.js';
import { cleanOpaqueToken, optionalCleanString } from '../../host/boundedStrings.js';
import { getOrg, assertOrgScope, isSharedWorkspaceTenant, isWorkspaceMember } from '../../host/accessControlService.js';
import { isSessionAuthorityRegistered, resolveSessionSubject } from '../../host/sessionAuthority.js';
import { resolveOne, resolveToggle } from '../../host/featureToggles/service.js';
import type { ToggleSubject } from '../../host/featureToggles/types.js';
import { resolveContactSurvivor } from '../crm/contactsService.js';
import { shareCodeMailReady } from './shareCodeMail.js';
import { clearVerification, isVerified, maskEmail, SESSION_HOURS_DEFAULT, SESSION_HOURS_MAX } from './verificationStore.js';
import { createHash } from 'node:crypto';
import { normalizeEmail } from '../../host/externalCollaborators.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { assetTokensInValue } from '../../host/assetServePath.js';
import { schedulePublicAssetResync } from '../../host/assetGrants.js';
import { registerKvAgeOut } from '../../host/kvAgeOut.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { onCanvasDeleted } from '../../host/canvasLifecycle.js';
import { onConversationDeleted } from '../../host/conversationLifecycle.js';
import { vendorPublicBase } from '../featureRoute.js';
import { BUILTIN_CANVAS_SHARE_TYPES, RESOURCE_TYPES, isShareResourceType, shareResolverFor, registeredShareResourceTypes, shareResourceNotFound, type CanvasShareType, type ResourceType, type ShareCard, type ShareResolver } from './shareResolverRegistry.js';
import './coreShareResolvers.js'; // S2 — registers sharing's own `conversation` + `collab_invite` resolvers

const MAX = {
  label: 160,
  expiresInDays: 3650,
  /** PUB-7 — upper bound on a per-link view cap. */
  maxViews: 1_000_000,
} as const;

// Core-shrink S2 — the resource-type vocabulary lives with the resolver seam;
// re-exported so every existing importer keeps its path.
export type { ResourceType };
export { RESOURCE_TYPES };

export interface ShareLink {
  /** sha256 of the raw token — the ONLY at-rest identifier (ADR 0448 P2).
   *  The raw token is returned once at mint and never stored. */
  tokenHash: string;
  tenantId: string;
  orgId: string;
  resourceType: ResourceType;
  resourceId: string;
  label?: string;
  createdBy: string;
  createdAt: string;
  expiresAt?: string;
  /** PUB-7 — optional per-link view cap; once `viewCount` reaches it the content 404s
   *  (the card/preview path is exempt). Absent ⇒ uncapped. */
  maxViews?: number;
  /** PUB-7 — content views served (the audit signal); incremented on `resolveShared`. */
  viewCount?: number;
  /** R3-SH1 — WHEN the link was last viewed, stamped in the same CAS write the
   *  count rides (no extra write, no extra race). The market's "who/when last
   *  viewed" (Dropbox viewer-info) — the WHO is impossible for anonymous public
   *  viewers by design and deliberately not approximated. */
  lastViewedAt?: string;
  revoked: boolean;
  /** ADR 0887 D5 — when a writer adopted this link after its publisher lost
   *  access (`createdBy` is then the adopter). The previous publisher is NOT
   *  stored: one person-identifier column (`createdBy`) is what DSAR erases. */
  adoptedAt?: string;
  /** Grade fix #5 — when the link was revoked (the retention sweep's 30-day
   *  grace anchors HERE, not createdAt, so a long-lived link's audit trail
   *  isn't purged the moment it's revoked). Absent on pre-fix rows. */
  revokedAt?: string;
  /** WF-SHARE-1 — the single DERIVED instant this link became dead: `revokedAt`
   *  when revoked, else `expiresAt` when the owner set one. It exists because
   *  the sanctioned retention lane (`registerKvAgeOut`) ages out on ONE
   *  timestamp field, and a row with two possible death dates has none it can
   *  read. Absent ⇒ the link is live, or predates this field (backfilled at
   *  boot by `backfillLinkDeadAt`). A row with no `deadAt` is SKIPPED by the
   *  sweep, never deleted on a guess. */
  deadAt?: string;
  /** ADR 1141 D1 — the ONE person this link is for, never in the URL. A contact's
   *  address is resolved at send time (it can change or be erased); an email
   *  recipient's address is kept because it must be, and is declared to the eraser. */
  recipient?: ShareRecipient;
  /** ADR 1141 D4 — sha256 of the normalised address at mint, for erasure matching. */
  recipientEmailHash?: string;
  /** ADR 1141 D1 — present ⇒ a view needs a verified browser session for this link. */
  verify?: { sessionHours: number; lockedAt?: string };
  /** ADR 1141 D5 — the owner's view of verification. Never the code. */
  verification?: { sentCount: number; lastSentAt?: string; verifiedCount: number; lastVerifiedAt?: string; failedAttempts: number };
}

export type ShareRecipient = { kind: 'contact'; contactId: string } | { kind: 'email'; email: string };


// Grade pass 2026-07-07 (DATA finding 9): validate guard — this row backs the
// PUBLIC unauthenticated surface; a corrupt/drifted row must fail closed (null →
// uniform 404), never blind-cast into the resolver.
const links = new DurableCollection<ShareLink>(
  'sharing:link',
  (l) => l.tokenHash,
  (parsed) => {
    const l = parsed as ShareLink | null;
    return l && typeof l.tokenHash === 'string' && typeof l.tenantId === 'string'
      && typeof l.orgId === 'string' && typeof l.resourceType === 'string'
      && typeof l.resourceId === 'string' && typeof l.revoked === 'boolean'
      ? l : null;
  },
  (l) => l.tenantId,
  undefined,
  // WF-SHARE-1 — the frame-view cascade, on the collection's own delete rather
  // than inline in one sweep. The kvAgeOut tick and `purgeLinksForResource` both
  // reclaim through `delete()`, so both cascade identically; the previous
  // arrangement reclaimed them only from the bespoke sweep, so moving that sweep
  // would have made the analytics rows the new orphans.
  //
  // CORRECTED (R2 review, F2) — this used to list "tenant teardown" as a third
  // path that fires the cascade, and it does not. Teardown resolves this
  // namespace's registry entry, which is `legacyLinksView` (last construction
  // wins), and `purgeTenantRows` sends validator-REJECTED rows down its raw
  // `kvDelete` branch — which never calls `delete()` and so never fires this
  // hook. Every new-shape link row is validator-rejected by that view, so
  // teardown reclaims them ALL on the raw branch. The frame-view rows are
  // nevertheless removed, because `sharing:frameview` is its own registered
  // collection and teardown walks the full registry — i.e. the outcome is
  // correct, but by a different mechanism than this comment claimed. Stated so
  // nobody "simplifies" the frameview registration away on the strength of a
  // cascade that never runs there.
  // ADR 1141 D4 — and a deleted link's pending code and verified sessions.
  async (tokenHash) => { await purgeFrameViewsForToken(tokenHash); await clearVerification(tokenHash); },
);
declareCollection('sharing:link', { // ADR 1169 P2
  owner: 'sharing', description: 'A public share link of one resource, keyed by the sha256 of its token (the raw token is never stored): resource type and id, label, the publishing user, expiry, view cap and count, revoke and death instants, an optional bound recipient with its address hash, and verification counters', tenantKey: 'indexed', pii: ['createdBy', 'recipient', 'recipientEmailHash'], erasure: 'eraser', eraser: 'eraseSharingSubject', retention: { kind: 'permanent', reason: 'kept while the link is live; aged out 30 days after it is revoked or expires' }, references: [{ field: 'resourceId', target: 'canvas', onDelete: 'cascade' }],
});
/** ADR 0328 P7 — per-FRAME view analytics for shared decks (and any framed
 *  canvas type later): one row per (link token, frame index), CAS-incremented
 *  from the public viewer. Read back only through the owner-gated management
 *  surface; nothing here is exposed on the public token. */
interface FrameView { tokenHash: string; tenantId: string; frame: number; count: number }
const frameViews = new DurableCollection<FrameView>(
  'sharing:frameview',
  (v) => `${v.tokenHash}:${v.frame}`,
  (parsed) => {
    const v = parsed as FrameView | null;
    return v && typeof v.tokenHash === 'string' && typeof v.tenantId === 'string'
      && Number.isInteger(v.frame) && Number.isInteger(v.count)
      ? v : null;
  },
  (v) => v.tenantId,
);
declareCollection('sharing:frameview', { // ADR 1169 P2
  owner: 'sharing', description: 'The view count of one frame of a shared deck under one link, keyed by the link token hash and frame index', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'deleted with its link' }, references: [{ field: 'tokenHash', target: 'sharing:link', onDelete: 'cascade' }],
});

const log = createLogger('features.sharing');
const nowIsoSharing = (): string => new Date().toISOString();

/**
 * SHARE-1 — the ONE owning-feature gate for this whole feature.
 *
 * ADR 0434 graduated `sharing` off its own toggle, which removed the kill-switch
 * that had covered all twelve resource types; only five resolvers replaced it,
 * while `feature.ts`, `FEATURES.md` and `auth.ts` all kept asserting that every
 * resolver applied one. Seven types (`cms_page`, `kb_collection`, `document`,
 * `conversation`, `prompt`, `commerce_quote`, `commerce_order`) served on the
 * public internet with no toggle check at all, and their backing services do not
 * gate either.
 *
 * MEASURED before fixing, because the honest count is not seven: of those seven,
 * only `document` (`documents`) and the two commerce types (`commerce`) have an
 * owning feature that DECLARES a toggle. `cms`, `kb`, `prompts` and the core
 * conversation store are always-on and declare none, so there is no toggle to
 * consult for four of them — see each resolver's `toggleId: null` reason. The
 * fix is therefore "gate every type that HAS an owning toggle, and say plainly
 * that four types have none", not a claim that all twelve are gated.
 *
 * Subject: the **link's** tenant (`link.tenantId`), never the caller's — the
 * caller on this lane is anonymous, and gating a public resource route on the
 * CALLER's tenant toggle is the org-invitations defect.
 */
/** The resolver→toggle table, for the structural tests that keep it honest
 *  (never routed). Exposed rather than re-parsed from source so the drift guard
 *  reads the SAME values the gate reads. */
//
// CORRECTED (core-shrink S2): the table is the REGISTERED resolvers, so on a
// build without an owning feature its types are simply absent from it.
export function __resolverToggleIds(): Partial<Record<ResourceType, string | null>> {
  return Object.fromEntries(
    registeredShareResourceTypes().map((t) => [t, shareResolverFor(t)!.toggleId]),
  ) as Partial<Record<ResourceType, string | null>>;
}

async function owningFeatureEnabled(resourceType: ResourceType, tenantId: string): Promise<boolean> {
  const resolver = shareResolverFor(resourceType);
  // Core-shrink S2 — no resolver registered (the owning feature is not in this
  // build): fail CLOSED, exactly as if its toggle were off. Never "no toggle ⇒ open".
  if (!resolver) return false;
  const toggleId = resolver.toggleId;
  if (toggleId === null) return true; // no owning toggle exists — recorded at the resolver
  // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
  // Every anonymous share-link entry (resolve, card, frame view, booking manage,
  // e-sign) gates here first, so a paywalled read here 404'd those lanes before
  // their own opt-outs ever ran (ADR 0819 review H1).
  const toggled = await resolveToggle(toggleId, { tenantId });
  return Boolean(toggled?.enabled);
}

/**
 * ADR 0820 G4 — the MINT gate, which is NOT the anonymous-view gate above.
 *
 * `createLink` used to call `owningFeatureEnabled` (the toggle-only, visitor-lane
 * opt-out), so a member whose plan does not include slides / app-builder /
 * documents / creative-briefs could still PUBLISH a public link to one: the
 * mint is an authenticated act by the owner, not a visitor read, and ADR 0419's
 * shopper exemption does not cover it. A member mint now resolves the owning
 * feature through `resolveOne` (toggle + plan). Toggle off stays the uniform 404
 * (SHARE-1); a plan refusal is the 403 the route lane's paywall gives.
 *
 * `visitor` is for the host's OWN mints on behalf of a visitor — a booking-manage
 * link, an e-sign link, an order receipt — created inside a lane that already
 * served that visitor (ADR 0176 money truth / shopper exemption). Those keep the
 * toggle-only gate, so a lapsed plan never strands a buyer's receipt.
 */
export type ShareMintAccess =
  | { lane: 'member'; subject?: ToggleSubject }
  | { lane: 'visitor'; why: string };

/** ADR 0924 D5 — types only their owning feature may mint, on the visitor lane.
 *  A member-lane mint of a client approval link would hand a member a decision
 *  token written under someone else's authority (security review, 2026-10-19). */
//
// CORRECTED 2026-11-24 (security fix): the set held only the two ADR 0924/0957
// types, but EVERY type whose legitimate mint is the visitor lane is a token
// written under someone else's authority, or one that bypasses the route that
// owns it. A member-lane mint of any of them is refused (uniform 404):
//  - sign_request    — the per-signer e-sign token; holding it IS signing as
//                      the external signer (crm/signService.ts).
//  - booking_manage  — the booker's manage token; holding it acts as the booker
//                      (crm/bookingService.ts).
//  - collab_invite   — the invite is minted only by the host:members:manage
//                      invite routes with a 7-day single-use window; a member
//                      mint would re-issue it around that gate and that window.
//  - commerce_order  — the buyer's receipt, minted on payment. It grants no
//                      action, but no member path mints it, and a member mint
//                      would publish a buyer's order on the member's terms.
// `commerce_quote` is NOT here: a member sharing a sent quote is the product
// (commerceClient `createQuoteShareLink`). The frontend's `SYSTEM_TYPES`
// (SharingPage.tsx) must match; `sharing-system-mint-only.test.ts` holds both
// that and every visitor-lane mint site in `src/` to this set.
export const SYSTEM_MINT_ONLY: ReadonlySet<ResourceType> = new Set([
  'campaign_approval', 'client_report', 'sign_request', 'booking_manage', 'collab_invite', 'commerce_order',
]);

async function assertMintAccess(resourceType: ResourceType, tenantId: string, actor: string, resourceId: string, access: ShareMintAccess): Promise<void> {
  if (access.lane !== 'visitor' && SYSTEM_MINT_ONLY.has(resourceType)) throw notFound(resourceId);
  if (access.lane === 'visitor') {
    if (!(await owningFeatureEnabled(resourceType, tenantId))) throw notFound(resourceId);
    return;
  }
  const resolver = shareResolverFor(resourceType);
  if (!resolver) throw notFound(resourceId); // S2 — unregistered type: fail closed (uniform 404)
  const toggleId = resolver.toggleId;
  if (toggleId === null) return; // no owning toggle exists — recorded at the resolver
  const assignment = await resolveOne(toggleId, access.subject ?? { tenantId, userId: actor });
  if (assignment?.enabled) return;
  if (assignment?.blockedBy === 'plan') {
    throw new OpenwopError('forbidden', 'Your plan does not include this feature, so it cannot be shared.', 403, { feature: toggleId, reason: 'plan' });
  }
  throw notFound(resourceId);
}

// ADR 0448 P2 — tokens are HASHED AT REST (the raw token appears exactly once,
// in the mint response). TWO lookup postures (grade fix #1 — the stored hash
// must NEVER be replayable as a credential):
//  - PUBLIC paths hash UNCONDITIONALLY: presenting a leaked tokenHash to
//    /shared/:token double-hashes and misses (the kicktodo posture);
//  - AUTHED management ops (revoke, frame analytics — RBAC-gated) accept
//    raw-or-hash, because the list surface only holds the hash.
const keyOf = (t: string): string => (isTokenHash(t) ? t : hashToken(t));

/** PUB-7 — count one CONTENT view (the audit signal) and enforce the per-link cap.
 *  Atomic compare-and-swap; over the cap → uniform 404 (no increment past the cap). The
 *  card/preview path does NOT call this (an unfurl must not burn a view).
 *
 *  SHARE-4 — on CAS exhaustion the behaviour now SPLITS by whether a cap exists.
 *  It used to fall out of the loop and serve the view uncounted for every link,
 *  which meant "burn after N views" stopped being enforced under exactly the
 *  condition an attacker controls: concurrency. A cap that fails open is not a
 *  cap. So a CAPPED link refuses (503, retryable) and an UNCAPPED link keeps the
 *  best-effort count, where the number really is only analytics. */
async function countShareViewOrThrow(token: string): Promise<void> {
  let capped = false;
  let resourceType = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await links.get(hashToken(token)); // public path — unconditional hash (grade fix #1)
    if (!cur || cur.revoked) throw new OpenwopError('not_found', 'Shared link not found.', 404, {});
    capped = typeof cur.maxViews === 'number';
    resourceType = cur.resourceType;
    const next = (cur.viewCount ?? 0) + 1;
    if (cur.maxViews && next > cur.maxViews) {
      log.info('shared_link_view_cap_reached', { resourceType: cur.resourceType, tenantId: cur.tenantId, orgId: cur.orgId, tokenPrefix: cur.tokenHash.slice(0, 12), maxViews: cur.maxViews });
      throw new OpenwopError('not_found', 'Shared link not found.', 404, {});
    }
    if (await links.compareAndSwap(cur, { ...cur, viewCount: next, lastViewedAt: nowIsoSharing() })) {
      log.info('shared_link_viewed', { resourceType: cur.resourceType, tenantId: cur.tenantId, orgId: cur.orgId, tokenPrefix: cur.tokenHash.slice(0, 12), viewCount: next });
      return;
    }
  }
  if (capped) {
    log.warn('shared_link_view_cap_unenforceable', { resourceType });
    throw new OpenwopError('internal_error', 'Couldn’t record this view right now. Try again in a moment.', 503, { reason: 'view-count-contention', retryAfterSeconds: 1 });
  }
  log.debug('shared_link_view_count_cas_exhausted', { resourceType });
}

/** Grade pass 2026-07-10 (DATA blocker) — the frame-view cascade: rows are
 *  keyed by link token, so every path that DELETES a link must reclaim them
 *  (revoke keeps the link row — the owner's analytics stay readable until the
 *  retention sweep purges the dead link, which cascades here too). */
async function purgeFrameViewsForToken(tokenHash: string): Promise<void> {
  for (const v of await frameViews.listByPrefix(`${tokenHash}:`)) {
    await frameViews.delete(`${v.tokenHash}:${v.frame}`);
  }
}

/** Test affordance — the orphan probe for the cascade tests (never routed). */
export async function _frameViewCountForToken(token: string): Promise<number> {
  return (await frameViews.listByPrefix(`${keyOf(token)}:`)).length;
}

/** ADR 0328 P7 — record one frame view from the PUBLIC viewer. Same
 *  fail-closed posture as resolve (revoked/expired/unknown → uniform 404);
 *  best-effort on CAS contention (analytics never block a reader). */
export async function recordSharedFrameView(token: string, frame: unknown, viewer?: ShareViewer): Promise<void> {
  // Frame indexes are bounded by the largest deck any canvas type allows
  // (slides MAX_SLIDES=100) — a public token must not mint rows past it.
  if (!Number.isInteger(frame) || (frame as number) < 0 || (frame as number) > 99) {
    throw new OpenwopError('validation_error', '`frame` must be an integer frame index.', 400, { field: 'frame' });
  }
  const link = await resolveActiveLink(token, viewer ? { viewer } : {});
  const tokenHash = hashToken(token); // public path — unconditional (grade fix #1)
  const key = `${tokenHash}:${frame}`;
  for (let attempt = 0; attempt < 6; attempt++) {
    const cur = await frameViews.get(key);
    if (!cur) {
      // First view: a plain put — two CONCURRENT first views can collapse to
      // count 1 (no add-if-absent primitive on the collection). Accepted
      // analytics tolerance; every subsequent increment is CAS-exact.
      await frameViews.put({ tokenHash, tenantId: link.tenantId, frame: frame as number, count: 1 });
      return;
    }
    if (await frameViews.compareAndSwap(cur, { ...cur, count: cur.count + 1 })) return;
  }
  log.debug('frame_view_cas_exhausted', { frame });
}

/** Owner-gated per-frame analytics for one link (management surface). */
export async function listFrameViews(tenantId: string, orgId: string, token: string): Promise<{ frame: number; count: number }[]> {
  const tokenHash = keyOf(token);
  const link = await links.get(tokenHash);
  if (!link || link.tenantId !== tenantId || link.orgId !== orgId) {
    throw new OpenwopError('not_found', 'Shared link not found.', 404, {});
  }
  const rows = await frameViews.listByPrefix(`${tokenHash}:`);
  return rows
    .map((v) => ({ frame: v.frame, count: v.count }))
    .sort((a, b) => a.frame - b.frame);
}

// ─── ADR 0887 D1 — the publisher is re-checked on every read ─────────────────
//
// A link is a GRANT its publisher made. The mint checked that they could make it;
// these functions re-check it, for every public lane, against the live facts:
// still present (user not disabled, still in a shared workspace, still holding
// `workspace:write` in the link's org) and still entitled to the resource (the
// resolver's `entitlement`). A live re-check, not a revocation: restoring the
// publisher's access restores the link. ADR 0886 D3 is the precedent.

/** Visitor-lane mints (ADR 0820): the host minted these FOR a visitor (a booking
 *  manage link, an e-sign link, an order receipt). There is no publisher to
 *  re-check, and a buyer's receipt must not die when a staff member leaves.
 *  Every such call site mints as `system:<feature>` (pinned by the ADR 0887
 *  call-site test). `erased` links are already revoked (ADR 0464). */
function isPublisherMint(l: Pick<ShareLink, 'createdBy'>): boolean {
  return !l.createdBy.startsWith('system:') && l.createdBy !== ERASED_ACTOR;
}

/** Architect M1 — only a REFUSAL darkens. A storage blip or a 503 from the session
 *  authority is not "the publisher lost access" (which D5 would let anyone adopt). */
function isRefusal(err: unknown): err is OpenwopError {
  return err instanceof OpenwopError && (err.httpStatus === 403 || err.httpStatus === 404);
}

/** Step 2 — is `subject` still PRESENT in (tenant, org) with the mint's authority?
 *  The three checks a mint request passes (architect H1), not only the last.
 *  Returns the refusal reason, or null. Non-refusal errors propagate. */
async function publisherAbsence(tenantId: string, orgId: string, subject: string): Promise<string | null> {
  if (isSessionAuthorityRegistered()) {
    // "No row" is a seed/test actor this host never registered (the
    // `delegationIssuerIsLive` reading); only a row that says so counts.
    const state = await resolveSessionSubject(subject);
    if (state !== null && state.status !== 'active') return 'publisher-disabled';
  }
  // ADR 0015 — membership IS presence in a shared `ws:` workspace; removal from
  // its root can leave a same-subject row in a sub-org (architect H1).
  if (isSharedWorkspaceTenant(tenantId) && !(await isWorkspaceMember(subject, tenantId))) return 'publisher-left-workspace';
  try {
    // The exact call `requireOrgScope` made at mint.
    await assertOrgScope(tenantId, subject, orgId, 'workspace:write');
  } catch (err) {
    if (isRefusal(err)) return 'publisher-lost-org-write';
    throw err;
  }
  return null;
}

/** Architect H3 — `assertOrgScope` scans roles + groups on every call; the
 *  anonymous lane (and the per-slide frame-view POST) must not pay that per
 *  request. So the verdict is memoized for a STATED bound: a removal or demotion
 *  darkens a link within 30 s on every instance. Process-local, size-bounded. */
const PUBLISHER_VERDICT_TTL_MS = 30_000;
const PUBLISHER_VERDICT_MAX = 5_000;
const publisherVerdicts = new Map<string, { reason: string | null; at: number }>();

/** Steps 2–3 for one link: the reason it is dark because of its publisher, or
 *  null, and whether that answer came from the memo (`cached`, so a report-mode
 *  WARN fires once per bound, not per request).
 *  `fresh` bypasses the memo (D5 adopt must decide on the current truth).
 *  `absence` (D2) shares the presence answer across the rows of ONE list call:
 *  presence depends on the publisher, not the resource, so 200 links by one
 *  person cost one presence check, not 200. */
async function publisherVerdict(
  l: ShareLink,
  opts: { fresh?: boolean; absence?: Map<string, Promise<string | null>> } = {},
): Promise<{ reason: string | null; cached: boolean }> {
  const key = [l.tenantId, l.orgId, l.createdBy, l.resourceType, l.resourceId].join('\u0000');
  const now = Date.now();
  const hit = opts.fresh ? undefined : publisherVerdicts.get(key);
  if (hit && now - hit.at < PUBLISHER_VERDICT_TTL_MS) return { reason: hit.reason, cached: true };
  let absent: Promise<string | null>;
  if (opts.absence) {
    const pk = `${l.tenantId}\u0000${l.orgId}\u0000${l.createdBy}`;
    absent = opts.absence.get(pk) ?? publisherAbsence(l.tenantId, l.orgId, l.createdBy);
    opts.absence.set(pk, absent);
  } else {
    absent = publisherAbsence(l.tenantId, l.orgId, l.createdBy);
  }
  let reason = await absent;
  if (!reason) {
    try {
      const refusal = await resolverOrNotFound(l.resourceType, l.resourceId).entitlement(l.tenantId, l.orgId, l.resourceId, l.createdBy, 'publish');
      if (refusal) reason = 'publisher-lost-resource-access';
    } catch (err) {
      if (!isRefusal(err)) throw err;
      reason = 'publisher-lost-resource-access';
    }
  }
  // Bounded: re-inserting moves a key to the back, and a full map sheds an EXPIRED
  // entry before it sheds the oldest live one (SH2CD-10).
  publisherVerdicts.delete(key);
  if (publisherVerdicts.size >= PUBLISHER_VERDICT_MAX) {
    let victim: string | undefined;
    for (const [k, v] of publisherVerdicts) { if (now - v.at >= PUBLISHER_VERDICT_TTL_MS) { victim = k; break; } }
    publisherVerdicts.delete(victim ?? (publisherVerdicts.keys().next().value as string));
  }
  publisherVerdicts.set(key, { reason, at: now });
  return { reason, cached: false };
}

/** Test affordance — drop the memo (never routed). Tests that want to witness
 *  the 30 s bound advance the clock instead. */
export function __resetPublisherVerdictsForTests(): void { publisherVerdicts.clear(); }
/** Test seam: the mint gate alone (no resource lookup), so a refusal can be told
 *  apart from a missing resource (`sharing-system-mint-only.test.ts`). */
export const __assertMintAccessForTests = (resourceType: ResourceType, tenantId: string, actor: string, resourceId: string, access: ShareMintAccess): Promise<void> =>
  assertMintAccess(resourceType, tenantId, actor, resourceId, access);

/** ADR 0887 (architect H4) — the operator escape hatch: `report` logs the would-be
 *  refusal and serves. Default `enforce`. */
function publisherRecheckEnforced(): boolean {
  return process.env.OPENWOP_SHARE_PUBLISHER_RECHECK !== 'report';
}

// ─── authed management (authorizeOrgScope-gated in routes) ───────────────────

/** ADR 1141 D1 — validate the optional recipient and verification of a new link.
 *  Off unless asked: no `recipient` and no `verify` ⇒ nothing is added. */
async function recipientFields(tenantId: string, orgId: string, rawRecipient: unknown, rawVerify: unknown): Promise<Pick<ShareLink, 'recipient' | 'recipientEmailHash' | 'verify' | 'verification'>> {
  if (rawRecipient === undefined && rawVerify === undefined) return {};
  const fail = (field: string, message: string): never => { throw new OpenwopError('validation_error', message, 400, { field }); };
  let recipient: ShareRecipient | undefined;
  let email: string | undefined;
  if (rawRecipient !== undefined) {
    const r = (rawRecipient ?? {}) as { contactId?: unknown; email?: unknown };
    if (typeof r.contactId === 'string' && r.email === undefined) {
      const contactId = cleanOpaqueToken(r.contactId, 256);
      const contact = contactId ? await resolveContactSurvivor(tenantId, contactId) : null;
      if (!contact) fail('recipient', '`recipient.contactId` is not a contact in this workspace.');
      if (!contact!.email) fail('recipient', 'That contact has no email address on record.');
      recipient = { kind: 'contact', contactId: contact!.contactId };
      email = normalizeEmail(contact!.email);
    } else if (r.email !== undefined && r.contactId === undefined) {
      email = normalizeEmail(r.email);
      recipient = { kind: 'email', email };
    } else {
      fail('recipient', '`recipient` MUST be exactly one of `{ contactId }` or `{ email }`.');
    }
  }
  let verify: ShareLink['verify'];
  if (rawVerify !== undefined && rawVerify !== null && rawVerify !== false) {
    if (!recipient) fail('verify', '`verify` needs a `recipient` to send the code to.');
    const hours = (rawVerify as { sessionHours?: unknown }).sessionHours;
    const sessionHours = hours === undefined ? SESSION_HOURS_DEFAULT : hours;
    if (typeof sessionHours !== 'number' || !Number.isInteger(sessionHours) || sessionHours < 1 || sessionHours > SESSION_HOURS_MAX) {
      fail('verify', `\`verify.sessionHours\` MUST be an integer 1–${SESSION_HOURS_MAX}.`);
    }
    // The owner learns now, not the visitor later: a code that cannot be sent locks
    // the recipient out of their own link.
    if (!(await shareCodeMailReady(tenantId, orgId))) {
      throw new OpenwopError('share_verification_unavailable', 'No sender address or email transport is configured, so a verification code could not be sent.', 422, { field: 'verify' });
    }
    verify = { sessionHours: sessionHours as number };
  }
  return {
    ...(recipient ? { recipient, recipientEmailHash: createHash('sha256').update(email!).digest('hex') } : {}),
    ...(verify ? { verify, verification: { sentCount: 0, verifiedCount: 0, failedAttempts: 0 } } : {}),
  };
}

/** ADR 1141 D3 — the address a code goes to, resolved NOW (a contact's email can
 *  change or be erased). `undefined` when there is none to send to. */
export async function recipientEmailOf(link: Pick<ShareLink, 'tenantId' | 'recipient'>): Promise<string | undefined> {
  const r = link.recipient;
  if (!r) return undefined;
  if (r.kind === 'email') return r.email;
  const contact = await resolveContactSurvivor(link.tenantId, r.contactId);
  return contact?.email ? contact.email : undefined;
}

export async function createLink(
  tenantId: string,
  orgId: string,
  actor: string,
  input: { resourceType?: unknown; resourceId?: unknown; label?: unknown; expiresInDays?: unknown; maxViews?: unknown; recipient?: unknown; verify?: unknown },
  access: ShareMintAccess = { lane: 'member' },
): Promise<ShareLink & { token: string }> {
  const resourceType = input.resourceType;
  if (!isShareResourceType(resourceType)) {
    throw new OpenwopError('validation_error', `\`resourceType\` MUST be one of: ${[...new Set<string>([...RESOURCE_TYPES, ...registeredShareResourceTypes()])].join(', ')}.`, 400, { field: 'resourceType' });
  }
  // A resourceId is an OPAQUE REFERENCE, not free text: the free-text secret
  // scrub would mangle any >=40-char id (it silently redacted `canvas-<uuid>`
  // ids to '[REDACTED:secret-shaped]' — the same failure mode ADR 0206 found
  // with CMS media tokens). Charset-validated + capped instead.
  const resourceId = cleanOpaqueToken(input.resourceId, 256) || undefined;
  if (!resourceId) throw new OpenwopError('validation_error', '`resourceId` is required.', 400, { field: 'resourceId' });

  // Validate cheap input (label, expiry) BEFORE the resource lookup, so a bad
  // expiresInDays 400s rather than masking behind the resolver's 404.
  const now = new Date();
  const expiry = expiryFields(input.expiresInDays, now);
  const label = optionalCleanString(input.label, MAX.label);
  // PUB-7 — optional per-link view cap (positive integer, bounded).
  let maxViews: number | undefined;
  if (input.maxViews !== undefined && input.maxViews !== null) {
    const n = typeof input.maxViews === 'number' ? input.maxViews : NaN;
    if (!Number.isInteger(n) || n <= 0 || n > MAX.maxViews) {
      throw new OpenwopError('validation_error', `\`maxViews\` MUST be an integer 1–${MAX.maxViews}.`, 400, { field: 'maxViews' });
    }
    maxViews = n;
  }

  // ADR 1141 D1 — an optional recipient, and verification that needs one.
  const bound = await recipientFields(tenantId, orgId, input.recipient, input.verify);

  // SHARE-1 — the owning-feature gate at MINT (this replaces the two
  // per-resolver `validate` checks booking/sign used to carry). A tenant with
  // the owning feature OFF cannot mint a public link to it; uniform 404, same
  // shape as a missing resource. ADR 0820 G4: a member mint also needs the plan.
  await assertMintAccess(resourceType, tenantId, actor, resourceId, access);

  // The resource MUST exist in THIS (tenant, org) — cross-org/tenant id 404s — in a
  // mintable status, AND the MINTER must be entitled to publish it (ADR 0887 D1:
  // the one subject predicate the public lane re-runs for the publisher).
  const resolver = resolverOrNotFound(resourceType, resourceId);
  await resolver.validate(tenantId, orgId, resourceId);
  const refusal = await resolver.entitlement(tenantId, orgId, resourceId, actor, 'publish');
  if (refusal) throw refusal;

  // ADR 0448 P2 — the raw token exists exactly HERE and in the return value.
  const minted = mintToken('shr');
  const link: ShareLink = {
    tokenHash: minted.hash,
    tenantId,
    orgId,
    resourceType,
    resourceId,
    ...(label !== undefined ? { label } : {}),
    createdBy: actor,
    createdAt: now.toISOString(),
    ...expiry,
    ...(maxViews !== undefined ? { maxViews } : {}),
    viewCount: 0,
    revoked: false,
    ...bound,
    // WF-SHARE-1 — a link with an expiry is born knowing when it dies, so the
    // age-out lane can read it without a second pass.
    ...(expiry.expiresAt ? { deadAt: expiry.expiresAt } : {}),
  };
  await links.put(link);
  schedulePublicAssetResync('share-link', link.tenantId, link.tokenHash); // ADR 1122 P1b — the link exposes its resource
  // WF-SHARE-1 — no `void sweepDeadLinks()` here any more: retention rides the
  // daemon tick, not an unrelated write on the request path.
  return { ...link, token: minted.raw }; // shown once — never at rest, never re-readable
}

// ── retention (WF-SHARE-1/2 — moved onto the sanctioned lane) ─────────────────
// PREVIOUSLY: a bespoke `sweepDeadLinks()` fire-and-forgotten from `createLink`
// and throttled by a module-global `lastLinkSweepAt`. Three structural problems,
// all of which the lane below removes: a host that stopped MINTING never purged
// (retention was coupled to unrelated product traffic); the throttle was
// per-process and in-memory, so an N-instance fleet swept N times and a restart
// reset it; and `lastLinkSweepAt = 0` meant the first mint in every process
// full-scanned the entire cross-tenant collection on the request path. It was
// also unexported and gated on process state, so no test could drive it — zero
// test references repo-wide (the ADR 0371 "test the DAEMON WIRING" lesson).
//
// NOW: `registerKvAgeOut` (default-ON, swept from the ADR 0371 retention daemon
// tick BEFORE the opt-in gate) ages out on the derived `deadAt` stamp. Semantics
// are preserved exactly — 30 days from death, where death is `revokedAt` for a
// revoked link and `expiresAt` for a lapsed one — and the frame-view cascade the
// old sweep performed inline now rides the collection's own delete hook, so it
// happens no matter WHICH path reclaims the row (the tick, tenant teardown, or a
// resource cascade). `acceptIndexed` is deliberate: this collection carries a
// `tenantOf` index and the sweep deletes THROUGH the collection.
//
// CORRECTED (R2 review, F2) — "so markers cannot strand" was FALSE as written,
// and the mechanism it named was not the one that runs. `hostExtCollectionForPrefix`
// resolves `hostext:sharing:link:` out of a registry deduped by namespace with
// LAST CONSTRUCTION WINS, and `legacyLinksView` (the ADR 0448 P2 migration view,
// further down this file) is constructed AFTER `links`. So the sweep deleted
// through the LEGACY handle, whose validator returns null for a new-shape row —
// and the marker cleanup was conditional on that read succeeding. Every aged-out
// link stranded a `hostextidx:sharing:link:<tenant>:<hash>` marker. Bounded (the
// next `listForTenantIndexed` self-heals it), but real. Fixed at the layer that
// owns it: `DurableCollection.deleteRow` now resolves the row's tenant with the
// FU-DATA-1 raw-JSON fallback instead of gating on its own validator, so ANY
// namespace with two handles cleans up correctly. `sharing-erasure-retention`
// drives the sweep through the REAL registry entry and asserts the marker is gone.
const LINK_PURGE_GRACE_DAYS = 30;
registerKvAgeOut({
  id: 'sharing:link',
  prefix: 'hostext:sharing:link:',
  ttlDays: LINK_PURGE_GRACE_DAYS,
  timestampField: 'deadAt',
  acceptIndexed: true,
});

/** WF-SHARE-1 — the death instant a dead link is aged out from, or undefined
 *  while it is live. ONE derivation, shared by revoke, mint and the backfill. */
function deadAtFor(l: Pick<ShareLink, 'revoked' | 'revokedAt' | 'createdAt' | 'expiresAt'>): string | undefined {
  // Grade fix #5: anchor a revoked link on revokedAt — createdAt purged an old
  // link the moment it was revoked (the opposite of the grace intent).
  if (l.revoked) return l.revokedAt ?? l.createdAt;
  return l.expiresAt;
}

/** Boot backfill for rows written before `deadAt` existed. Bounded and
 *  idempotent BY SHAPE (it writes only rows that both are dead and lack the
 *  stamp), so a clean store is a no-op — the same posture as the ADR 0448 P2
 *  re-key pass it runs beside. Without it, every pre-existing revoked/expired
 *  row would be SKIPPED by the age-out lane forever: a silent retention
 *  regression that would have looked exactly like success. */
export async function backfillLinkDeadAt(): Promise<number> {
  let stamped = 0;
  for (const l of await links.list()) {
    if (l.deadAt) continue;
    const deadAt = deadAtFor(l);
    if (!deadAt) continue; // live link — nothing to stamp
    await links.put({ ...l, deadAt });
    stamped += 1;
  }
  if (stamped > 0) log.info('sharing_deadat_backfilled', { stamped });
  return stamped;
}

/** Purge every link pointing at one resource (grade pass DATA-3) — the cascade
 *  hook a feature calls when it DELETES a shared resource, so dark links don't
 *  linger. Feature-layer callers only (the host must not import features).
 *
 *  SHARE-5, CORRECTED IN R2: this briefly read `listForTenantIndexed`, and that
 *  was the wrong index for this job. `hostExtPersistence` states the doctrine at
 *  `purgeTenantRows`: the tenant index tolerates a missing marker ("delayed, not
 *  lost" — fine for a retention scan), but a purge that MISSES leaves a live
 *  public URL to a deleted resource forever, which is precisely the permanent
 *  orphan WF-SHARE-3/4 exist to remove. So this is back to the complete scan +
 *  exact filter, the same completeness-over-speed trade teardown takes, and for
 *  the same reason. It runs on resource DELETE (rare), not on a hot path.
 *  `keepToken` spares one link: the replacement just minted (an invite sent again). */
export async function purgeLinksForResource(tenantId: string, resourceType: ResourceType, resourceId: string, keepToken?: string): Promise<number> {
  if (!tenantId) return 0; // fail-closed — never a global purge
  let purged = 0;
  const keep = keepToken !== undefined ? keyOf(keepToken) : undefined;
  for (const l of await links.list()) {
    if (l.tenantId === tenantId && l.resourceType === resourceType && l.resourceId === resourceId && l.tokenHash !== keep) {
      // The frame-view cascade rides `links`' own delete hook now (one choke).
      await links.delete(l.tokenHash);
      schedulePublicAssetResync('share-link', l.tenantId, l.tokenHash); // ADR 1122 P1b
      purged += 1;
    }
  }
  return purged;
}

/** The links on one type of resource in a deleted organisation, read as completely as above. */
export async function purgeLinksForOrg(tenantId: string, orgId: string, resourceType: ResourceType): Promise<number> {
  const own = (await links.listForOrg(orgId)).filter((l) => l.tenantId === tenantId && l.resourceType === resourceType);
  for (const l of own) {
    await links.delete(l.tokenHash);
    schedulePublicAssetResync('share-link', l.tenantId, l.tokenHash);
  }
  return own.length;
}

/** ADR 1170 P2 — for a subject export: the links on these resources of one
 *  type in one tenant (the links `purgeLinksForResource` would delete with them),
 *  as plain rows. Read through the tenant index, like the management list. Left
 *  out: `tokenHash` (the link's credential digest), the recipient and its hash
 *  (another person) and the verification state. Read only. */
export async function shareLinksForResourcesExport(tenantId: string, resourceType: ResourceType, resourceIds: ReadonlySet<string>): Promise<Array<Record<string, unknown>>> {
  if (!tenantId || resourceIds.size === 0) return [];
  return (await links.listForTenantIndexed(tenantId))
    .filter((l) => l.tenantId === tenantId && l.resourceType === resourceType && resourceIds.has(l.resourceId))
    .map((l) => ({
      resourceType: l.resourceType, resourceId: l.resourceId, orgId: l.orgId, ...(l.label ? { label: l.label } : {}),
      createdBy: l.createdBy, createdAt: l.createdAt, ...(l.expiresAt ? { expiresAt: l.expiresAt } : {}),
      ...(l.maxViews !== undefined ? { maxViews: l.maxViews } : {}), ...(l.viewCount !== undefined ? { viewCount: l.viewCount } : {}),
      ...(l.lastViewedAt ? { lastViewedAt: l.lastViewedAt } : {}), revoked: l.revoked, ...(l.revokedAt ? { revokedAt: l.revokedAt } : {}),
    }));
}

/** DATA-AB-1 — the retention survive-condition predicate (ADR 0382). Sharing OWNS the
 *  "is this link live" semantics (revoked / expired), so a feature deciding whether to
 *  age-purge a shareable resource asks HERE rather than re-implementing the check: returns
 *  true iff a NON-revoked, NON-expired link references this resource. A resource with a live
 *  public link is "in use externally" and must not be retention-purged. Tenant-scoped scan
 *  (demo-scale; same posture as `purgeLinksForResource`). Read-only. */
export async function hasActiveLinkForResource(tenantId: string, resourceType: ResourceType, resourceId: string): Promise<boolean> {
  if (!tenantId) return false;
  const now = Date.now();
  const isLive = (l: ShareLink): boolean => {
    if (l.tenantId !== tenantId || l.resourceType !== resourceType || l.resourceId !== resourceId) return false;
    if (l.revoked) return false;
    if (l.expiresAt) {
      const exp = Date.parse(l.expiresAt);
      if (Number.isNaN(exp) || exp <= now) return false; // expired / unparseable → not active (matches resolveActiveLink)
    }
    return true;
  };
  // SHARE-5, CORRECTED IN R2 — the FAIL DIRECTION, which the first pass got
  // backwards. This is a retention SURVIVE-condition: `canvasRetention.ts` purges
  // a canvas when it answers false, so a false negative DELETES a resource that
  // still has a live public link. The tenant index is documented as "delayed, not
  // lost", i.e. it may legitimately miss a row — which makes it the wrong sole
  // authority for a destructive decision.
  //
  // But a HIT on the index is authoritative (the row was read and validated), so
  // the shape that is both correct and fast is: indexed slice first, complete
  // scan only when it finds nothing. A shared resource costs the bounded slice;
  // an unshared one costs the full scan the pre-SHARE-5 code paid unconditionally.
  // Never worse than the baseline, strictly better on the hit.
  for (const l of await links.listForTenantIndexed(tenantId)) if (isLive(l)) return true;
  for (const l of await links.list()) if (isLive(l)) return true;
  return false;
}

/** ADR 1141 — the management list is read by every workspace reader, so a recipient's
 *  address is masked there and its hash is never listed. */
function listedRecipient(l: ShareLink): ShareLink {
  const { recipientEmailHash: _hash, ...rest } = l;
  if (rest.recipient?.kind === 'email') return { ...rest, recipient: { kind: 'email', email: maskEmail(rest.recipient.email) } };
  return rest;
}

export type ListedShareLink = ShareLink & { cardTitle?: string; resourceMissing?: boolean; featureDisabled?: boolean; publisherInactive?: boolean; cardRedacted?: boolean; canAdopt?: boolean };

/** `caller` (ADR 0887 D2) is the reader of the list: a row whose resource the
 *  caller may not READ (and did not publish) is listed without its title, and a
 *  dark-by-publisher row says whether THIS caller could adopt it (`canAdopt`), so
 *  the page never offers an action the server will refuse. */
export async function listLinks(tenantId: string, orgId: string, caller: string): Promise<ListedShareLink[]> {
  // SHARE-5 — the tenant's own slice via the secondary index this collection
  // already maintains (`tenantOf`), not a full cross-tenant `list()` scan.
  // This is the ONE read left on the index (R2 SHARE-5 correction): a miss here
  // is a row absent from a management LIST — the "delayed, not lost" case the
  // index contract is written for. The three sites whose miss DESTROYS or
  // OUTLIVES something (`purgeLinksForResource`, `hasActiveLinkForResource`,
  // `eraseSubjectSharing`) do not ride it; see each.
  const rows = (await links.listForTenantIndexed(tenantId))
    .filter((l) => l.orgId === orgId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  // Annotate with the resource's current card title (best-effort — a deleted
  // resource just has no title). N+1 by design: this is an AUTHED, low-volume
  // management list (unlike the public sitemap/feed path, which must not fan out).
  const out: ListedShareLink[] = [];
  // ADR 0887 D2 — one presence answer per publisher per call (SH2CD-1), and the
  // caller's own write in this org asked at most once.
  const absence = new Map<string, Promise<string | null>>();
  let callerWrites: Promise<boolean> | undefined;
  const callerCanWrite = (): Promise<boolean> => (callerWrites ??= assertOrgScope(tenantId, caller, orgId, 'workspace:write').then(() => true, () => false));
  const now = Date.now();
  for (const l of rows) {
    // SHARE-1 parity: the management list must not show a card title for a type
    // whose owning feature is OFF (that was the per-resolver behaviour the one
    // gate replaced). Same subject — the link's tenant.
    const gated = await owningFeatureEnabled(l.resourceType, l.tenantId);
    // A THROW is not an absence. The old `.catch(() => null)` collapsed "the
    // card lookup failed" into "the resource is gone", which is exactly the
    // false claim this annotation now feeds — so the two are kept apart and a
    // failed lookup asserts nothing.
    // ADR 0887 D2 — the title is the resource's, so it follows the resource's read
    // rule, not the list route's `workspace:read`: another member's private prompt
    // or conversation is listed (governance) but not named. A failed read check
    // redacts (fail-closed), it does not claim the resource is gone.
    let redacted = false;
    if (l.createdBy !== caller) {
      try { redacted = (await resolverOrNotFound(l.resourceType, l.resourceId).entitlement(l.tenantId, l.orgId, l.resourceId, caller, 'read')) !== null; }
      catch (err) {
        redacted = true;
        log.warn('share_list_annotation_failed', { annotation: 'redaction', tokenPrefix: l.tokenHash.slice(0, 12), error: err instanceof Error ? err.message : String(err) });
      }
    }
    let card: ShareCard | null = null;
    let cardFailed = false;
    if (gated && !redacted) {
      try { card = await resolverOrNotFound(l.resourceType, l.resourceId).card(l.tenantId, l.orgId, l.resourceId); }
      catch { cardFailed = true; }
    }
    // SHARE-UX-1 — an ORPHANED link (row alive, resource deleted) used to be
    // indistinguishable from a titled one: the owner's list simply fell back to
    // the raw resourceId while the recipient was told the owner had revoked it.
    // The `card` miss is the ONE signal the wire carries about this; spend it on
    // a real status instead of a title fallback. Only asserted when the type is
    // gated-in AND the card path can answer at all (`booking_manage` /
    // `sign_request` return null BY DESIGN — private links have no social card),
    // so those two are never falsely marked missing.
    const cardCapable = l.resourceType !== 'booking_manage' && l.resourceType !== 'sign_request' && l.resourceType !== 'campaign_approval' && l.resourceType !== 'client_report';
    const resourceMissing = gated && cardCapable && !cardFailed && !redacted && !card;
    // ADR 0887 D2 — the owner's side of D1: a link dark because its publisher lost
    // access says so (and, for a caller who could, offers D5's adopt) instead of
    // reading "Live". Not asked for a TERMINAL row (revoked, expired), for a row
    // whose resource is gone (adopting cannot bring that back, and the status is
    // `orphaned`), or in report mode (the link is still serving — SH2CD-6). A
    // failed check asserts nothing (the SHARE-UX-1 rule: a throw is not an absence).
    let publisherInactive = false;
    const terminal = l.revoked || (l.expiresAt !== undefined && !(Date.parse(l.expiresAt) > now));
    // S2 — a type with no registered resolver is `featureDisabled` above; it is not
    // ALSO reported as a lost publisher (the verdict would read the missing
    // resolver as a resource-access refusal).
    if (!terminal && !resourceMissing && isPublisherMint(l) && publisherRecheckEnforced() && shareResolverFor(l.resourceType)) {
      try { publisherInactive = (await publisherVerdict(l, { absence })).reason !== null; }
      catch (err) {
        log.warn('share_list_annotation_failed', { annotation: 'publisher', tokenPrefix: l.tokenHash.slice(0, 12), error: err instanceof Error ? err.message : String(err) });
      }
    }
    // D5 — the same refusals `adoptLink` would raise, minus the mint plan gate
    // (a plan refusal there is a 403 the toast names; it is rare and honest).
    let canAdopt = false;
    if (publisherInactive && !redacted && (await callerCanWrite())) {
      try { canAdopt = (await resolverOrNotFound(l.resourceType, l.resourceId).entitlement(l.tenantId, l.orgId, l.resourceId, caller, 'publish')) === null; }
      catch { canAdopt = false; }
    }
    // SHARE-1 HONESTY (R2) — `gated` used to be computed here and then DISCARDED:
    // it suppressed the card lookup and the `resourceMissing` flag, and nothing
    // about the gate reached the wire. So the moment SHARE-1 made `document`,
    // `commerce_*` and `creative_brief` darkenable, this list started rendering a
    // green "Live" chip (with the raw resourceId for a title) for links whose
    // resolver now returns a uniform 404 — reintroducing, on the owner's side,
    // exactly the lie the rest of this change closes. The boolean is the server's
    // to know and the client's to say, so it goes on the wire.
    out.push({
      ...listedRecipient(l),
      ...(card ? { cardTitle: card.title } : {}),
      ...(resourceMissing ? { resourceMissing: true } : {}),
      ...(gated ? {} : { featureDisabled: true }),
      ...(publisherInactive ? { publisherInactive: true } : {}),
      ...(canAdopt ? { canAdopt: true } : {}),
      ...(redacted ? { cardRedacted: true } : {}),
    });
  }
  return out;
}

export async function revokeLink(tenantId: string, orgId: string, token: string): Promise<void> {
  const link = await links.get(keyOf(token));
  if (!link || link.tenantId !== tenantId || link.orgId !== orgId) {
    throw new OpenwopError('not_found', 'Share link not found.', 404, {});
  }
  const revokedAt = nowIsoSharing();
  await links.put({ ...link, revoked: true, revokedAt, deadAt: revokedAt });
  await clearVerification(link.tokenHash); // ADR 1141 D4 — a revoked link ends its sessions and any pending code
  schedulePublicAssetResync('share-link', link.tenantId, link.tokenHash); // ADR 1122 P1b — a revoked link exposes nothing
}

/**
 * ADR 0887 D5 — adopt a link whose publisher lost access, so its URL survives a
 * departure (the Dropbox Business / Box "transfer" parity). A RECOVERY action,
 * not a reassignment: refused while the publisher is still present and entitled,
 * and refused for revoked, expired and visitor-lane links. The adopter passes the
 * FULL member mint gate — adopting is publishing. Token, URL, counts and expiry
 * are unchanged; `createdBy` becomes the adopter (the one column DSAR erases).
 */
export async function adoptLink(tenantId: string, orgId: string, token: string, actor: string, access: ShareMintAccess = { lane: 'member' }): Promise<ShareLink> {
  const link = await links.get(keyOf(token));
  if (!link || link.tenantId !== tenantId || link.orgId !== orgId) {
    throw new OpenwopError('not_found', 'Share link not found.', 404, {});
  }
  const refuse = (why: string, message: string): never => {
    throw new OpenwopError('validation_error', message, 409, { reason: why });
  };
  if (link.revoked) refuse('revoked', 'A revoked link can’t be adopted. Create a new link instead.');
  if (link.expiresAt && !(Date.parse(link.expiresAt) > Date.now())) refuse('expired', 'An expired link can’t be adopted. Create a new link instead.');
  if (!isPublisherMint(link)) refuse('system-link', 'This link was created by the app, not by a person, so it can’t be adopted.');
  // Architect M1 — decided on a REFUSAL, never on an error, and on the current
  // truth (the memo could be up to 30 s stale in either direction).
  if ((await publisherVerdict(link, { fresh: true })).reason === null) {
    refuse('publisher-active', 'The person who shared this link still has access. Only a link whose publisher lost access can be adopted.');
  }
  await assertMintAccess(link.resourceType, tenantId, actor, link.resourceId, access);
  const resolver = resolverOrNotFound(link.resourceType, link.resourceId);
  await resolver.validate(tenantId, orgId, link.resourceId);
  const refusal = await resolver.entitlement(tenantId, orgId, link.resourceId, actor, 'publish');
  if (refusal) throw refusal;
  const next: ShareLink = { ...link, createdBy: actor, adoptedAt: nowIsoSharing() };
  if (!(await links.compareAndSwap(link, next))) {
    throw new OpenwopError('conflict', 'This link changed while you were adopting it. Refresh and try again.', 409, { reason: 'concurrent-change' });
  }
  publisherVerdicts.clear();
  log.info('shared_link_adopted', { resourceType: link.resourceType, tenantId, orgId, tokenPrefix: link.tokenHash.slice(0, 12), from: link.createdBy, to: actor });
  return next;
}

// ─── public resolve (unauthed — tenant from the link) ───────────────────────

/** Load a share link by token, enforcing every public gate, in this order:
 *  charset, existence, revocation, org↔tenant, the owning toggle (SHARE-1), the
 *  view cap (ADR 0644 D8), the publisher (ADR 0887 D1), and LAST the expiry. Every
 *  refusal is the same reason-less 404 so the surface leaks nothing about which
 *  condition failed — except expiry, which is an honest 410 (R2 SR-10) and, since
 *  ADR 0887 D3, only for a link every other gate would have served.
 *
 *  CORRECTED (ADR 0887): this docblock listed five gates ("charset, existence,
 *  revocation, expiry, org↔tenant") long after the toggle and cap gates joined,
 *  and said "uniform 404 on ANY failure" beside a 410. The paragraph below is
 *  kept as written; its "each resolver still applies its OWN feature's toggle"
 *  was corrected by SHARE-1 (the ONE gate is `owningFeatureEnabled`, here).
 *
 *  § ADR 0434 — the `sharing` toggle graduated to always-on, so the former
 *  toggle gate (and its `enforceSharingToggle: false` carve-out for ADR 0402
 *  capability tokens) is gone. The token remains the credential: unguessable
 *  charset, revocation, expiry, and the org↔tenant binding are the real gates,
 *  and each resolver still applies its OWN feature's toggle before returning
 *  content. The carve-out existed precisely because gating capability tokens on
 *  a content-sharing toggle was wrong — removing the toggle removes the need
 *  for the exception rather than widening it. */
/**
 * ADR 1122 P1b — the asset tokens a share link makes public: everything its anonymous
 * projection exposes (the type's resolver `load`, what `resolveShared` serves), while the
 * link is live. A revoked, expired, view-capped or wrong-tenant link, or one whose
 * owning feature is off, exposes nothing. The tokens may be bare fields or served URLs.
 */
export async function publicAssetTokensForLink(tenantId: string, tokenHash: string): Promise<string[]> {
  const link = await links.get(tokenHash);
  if (!link || link.tenantId !== tenantId || link.revoked) return [];
  if (link.expiresAt) {
    const exp = Date.parse(link.expiresAt);
    if (Number.isNaN(exp) || exp <= Date.now()) return [];
  }
  if (link.maxViews !== undefined && (link.viewCount ?? 0) >= link.maxViews) return [];
  if (!(await owningFeatureEnabled(link.resourceType, link.tenantId))) return [];
  const resolver = shareResolverFor(link.resourceType);
  if (!resolver) return []; // S2 — unregistered type exposes nothing (owningFeatureEnabled already refused; belt and braces)
  const resource = await resolver.load(link.tenantId, link.orgId, link.resourceId, { snapshotAt: link.createdAt });
  return resource ? assetTokensInValue(resource) : [];
}

/** ADR 1122 P1b — one bounded page of share links by key, for the grant backfill. */
export async function shareLinkPage(after: string | undefined, limit: number): Promise<{ items: Array<{ tenantId: string; id: string }>; next?: string }> {
  const storage = hostExtStorage();
  const prefix = 'hostext:sharing:link:';
  const rows = storage.kvListPage
    ? await storage.kvListPage(prefix, { ...(after ? { after } : {}), limit })
    : (await storage.kvList(prefix)).filter((r) => !after || r.key > after).slice(0, limit);
  const items: Array<{ tenantId: string; id: string }> = [];
  for (const { value } of rows) {
    let row: { tenantId?: unknown; tokenHash?: unknown };
    try { row = JSON.parse(value) as typeof row; } catch { continue; }
    if (typeof row.tenantId === 'string' && typeof row.tokenHash === 'string') items.push({ tenantId: row.tenantId, id: row.tokenHash });
  }
  const last = rows[rows.length - 1]?.key;
  return { items, ...(rows.length >= limit && last ? { next: last } : {}) };
}

/** The public read's view of the caller: the browser session a verification is bound to. */
export interface ShareViewer { sid?: string }

async function resolveActiveLink(token: string, opts: { enforceViewCap?: boolean; viewer?: ShareViewer; skipVerification?: true } = {}): Promise<ShareLink> {
  // SHCD-3 — the WIRE stays a uniform, reason-less 404 (that is the whole
  // non-oracle posture, and it is deliberate). But the justification for
  // collapsing nine distinct refusals on the wire is that the SERVER still knows
  // which one fired — and it did not: eight of the nine logged nothing at all, so
  // "the link my client had stopped working" was undiagnosable. The reason goes
  // to the LOG, never to the envelope. `tokenPrefix` is a prefix of the stored
  // HASH, never of the raw bearer token.
  const gone = (reason: string, l?: ShareLink): never => {
    log.info('shared_link_refused', {
      reason,
      ...(l ? { resourceType: l.resourceType, tenantId: l.tenantId, orgId: l.orgId, tokenPrefix: l.tokenHash.slice(0, 12) } : {}),
    });
    throw new OpenwopError('not_found', 'Shared link not found.', 404, {});
  };
  if (typeof token !== 'string' || token.length > 256 || !/^[A-Za-z0-9_-]+$/.test(token)) gone('malformed-token');
  // PUBLIC path: hash UNCONDITIONALLY (grade fix #1 — a leaked at-rest hash
  // presented here double-hashes and misses; only authed management may look
  // up by hash). Grade fix #3: on miss, lazily migrate a legacy raw-keyed row
  // so pre-migration links never 404 while the boot pass is mid-flight.
  let link = await links.get(hashToken(token));
  if (!link) link = await migrateLegacyLinkOnRead(token);
  if (!link) gone('unknown-token');
  if (link!.revoked) gone('revoked', link!);
  const exp = link!.expiresAt ? Date.parse(link!.expiresAt) : undefined;
  if (exp !== undefined && Number.isNaN(exp)) gone('unparseable-expiry', link!); // fail-closed
  const org = await getOrg(link!.orgId);
  if (!org || org.tenantId !== link!.tenantId) gone('org-tenant-mismatch', link!);
  // SHARE-1 — the owning-feature gate, on the LINK's tenant, for EVERY public
  // entry point (resolve, card, frame-view, and the two capability-proof
  // helpers). Placed here rather than in each resolver so a new resource type
  // cannot be added ungated and so `load` and `card` can never disagree.
  if (!(await owningFeatureEnabled(link!.resourceType, link!.tenantId))) gone('owning-feature-off', link!);
  // SHCD-1 / ADR 0644 D8 — the view cap, on the SAME chokepoint and for the same
  // reason SHARE-1 put the toggle here: so a new public lane cannot be added
  // uncapped, and so no two lanes can disagree about whether a link is spent.
  // D2 fixed only `resolveSharedCard` — an instance, not the class — which left
  // three lanes bypassing the cap and made the unauthenticated frame-view writer
  // a TOKEN-VALIDITY ORACLE: 204 for a spent-but-real token, 404 for a fabricated
  // one, the exact distinction the uniform-404 posture exists to deny.
  //
  // Default ON; the two CAPABILITY-PROOF lanes opt out explicitly, and that
  // exemption is load-bearing rather than lazy. A `maxViews:1` quote link spends
  // its only view the moment the buyer OPENS the quote, so capping
  // `assertLiveLinkFor` would refuse the Accept they were invited to make. A cap
  // limits how many times an offer may be READ, not whether its recipient may act
  // on it. Pinned in `commerce-phase-c.test.ts`.
  //
  // This is the non-authoritative read; `countShareViewOrThrow`'s CAS remains the
  // authority that consumes a slot and settles concurrent views.
  if (opts.enforceViewCap !== false && typeof link!.maxViews === 'number' && (link!.viewCount ?? 0) >= link!.maxViews) {
    log.info('shared_link_view_cap_reached', { resourceType: link!.resourceType, tenantId: link!.tenantId, orgId: link!.orgId, tokenPrefix: link!.tokenHash.slice(0, 12) });
    gone('view-cap-reached', link!);
  }
  // ADR 0887 D1 — the publisher half of the grant, re-checked (after the cheap cap
  // pre-check, architect M4). A refusal is the uniform reason-less 404, the same
  // envelope as a revoked token.
  if (isPublisherMint(link!)) {
    const { reason: why, cached } = await publisherVerdict(link!);
    if (why) {
      if (publisherRecheckEnforced()) gone(why, link!);
      // Report mode serves; it says so once per memo bound, not on every view.
      if (!cached) log.warn('shared_link_publisher_would_darken', { reason: why, resourceType: link!.resourceType, tenantId: link!.tenantId, orgId: link!.orgId, tokenPrefix: link!.tokenHash.slice(0, 12) });
    }
  }
  // R2 SR-10 — an EXPIRED link gets honest visitor copy (410, the Dropbox
  // convention). Revoked and never-existed stay a UNIFORM 404: revocation is
  // the owner deliberately killing the link, and distinguishing it from
  // "never existed" would make the resolve a token-validity oracle. Expiry
  // is a benign time lapse; admitting a dead token once existed there is the
  // whole point of the message ("ask the owner for a fresh link").
  // ADR 0887 D3 — decided LAST, so a 410 is only ever given for a link that
  // would be live but for the date: one that is ALSO dead for a reason the
  // uniform 404 hides (a deleted org, a disabled feature, a spent cap, a
  // removed publisher) stays that 404.
  if (exp !== undefined && exp <= Date.now()) {
    if (shareResolverFor(link!.resourceType)?.expiredAsNotFound) gone('expired', link!);
    throw new OpenwopError('not_found', 'This shared link has expired.', 410, { reason: 'expired' });
  }
  // ADR 1141 D2 — a recipient-bound link opens only for a browser session that
  // verified it. Decided after every other gate, so a link that is dead for any
  // other reason keeps its uniform 404 (or 410) and never reveals that it is
  // bound. The refusal carries only the firm's name and the masked address, and
  // nothing from the resource. A lane with no browser session (the capability-
  // proof callers in other features) has no `viewer`, so it fails closed here.
  if (link!.verify && !opts.skipVerification) {
    const tokenHash = link!.tokenHash;
    if (link!.verify.lockedAt) throw await verificationRefusal(link!, 'share_verification_locked', 423, 'This link is locked. Ask the sender for a new one.');
    if (!(await isVerified(tokenHash, opts.viewer?.sid))) throw await verificationRefusal(link!, 'share_verification_required', 401, 'Enter the code sent to the email on file to open this link.');
  }
  return link!;
}

/** ADR 1141 D3 — the live, recipient-bound link behind a token, for the code lane;
 *  `null` for any token that is unknown, dead, or not bound (never a distinct error:
 *  the code routes must answer every one of those the same way). */
export async function verificationTargetFor(token: string): Promise<(ShareLink & { verify: NonNullable<ShareLink['verify']> }) | null> {
  try {
    const link = await resolveActiveLink(token, { enforceViewCap: false, skipVerification: true });
    return link.verify && link.recipient ? (link as ShareLink & { verify: NonNullable<ShareLink['verify']> }) : null;
  } catch {
    return null;
  }
}

/** ADR 1141 — a compare-and-swap edit of a link's verification state (counters, lock). */
export async function updateLinkVerification(tokenHash: string, edit: (link: ShareLink) => ShareLink): Promise<ShareLink | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const cur = await links.get(tokenHash);
    if (!cur) return null;
    const next = edit(cur);
    if (await links.compareAndSwap(cur, next)) return next;
  }
  return null;
}

/** ADR 1141 D3 — the owner's unlock, on the management lane (org-scoped in the route). */
export async function unlockLinkVerification(tenantId: string, orgId: string, token: string): Promise<void> {
  const link = await links.get(keyOf(token));
  if (!link || link.tenantId !== tenantId || link.orgId !== orgId || !link.verify) {
    throw new OpenwopError('not_found', 'Share link not found.', 404, {});
  }
  await updateLinkVerification(link.tokenHash, (l) => ({ ...l, verify: { sessionHours: l.verify!.sessionHours }, verification: { ...(l.verification ?? { sentCount: 0, verifiedCount: 0 }), failedAttempts: 0 } }));
}

async function verificationRefusal(link: ShareLink, code: 'share_verification_required' | 'share_verification_locked', status: number, message: string): Promise<OpenwopError> {
  const [org, email] = await Promise.all([getOrg(link.orgId), recipientEmailOf(link).catch(() => undefined)]);
  return new OpenwopError(code, message, status, {
    orgDisplayName: org?.name ?? '',
    maskedEmail: email ? maskEmail(email) : '•••',
  });
}

/** C3 (commerce) — capability proof for an ACTION on a shared resource: the LIVE
 *  link (charset/revocation/expiry/org-tenant/toggle gates all enforced) must
 *  reference exactly this resource. Does NOT consume a view-cap slot (viewing is
 *  the render path's concern). Uniform 404 on any mismatch. */
export async function assertLiveLinkFor(token: string, resourceType: ResourceType, resourceId: string, orgId: string): Promise<void> {
  // SHCD-1 / D8 — capability proof, NOT a read: exempt from the view cap. See the
  // reasoning at `resolveActiveLink`; capping this refuses the buyer's own Accept.
  const link = await resolveActiveLink(token, { enforceViewCap: false });
  if (link.resourceType !== resourceType || link.resourceId !== resourceId || link.orgId !== orgId) {
    throw new OpenwopError('not_found', 'Shared link not found.', 404, {});
  }
}

/** ADR 0402 — resolve a live capability token to its (tenant, org, resourceId)
 *  after asserting its kind. For ACTION tokens (booking_manage, …) whose holder
 *  proves capability by possession, the resourceId is NOT in the URL — the token
 *  carries it. Uniform 404 on any gate/kind mismatch (same posture as
 *  `assertLiveLinkFor`). Does not consume a view-cap slot.
 *  ADR 0924 P2c — `opts.viewer` is the caller's browser session, so a
 *  recipient-bound (ADR 1141) link decides only for a session that verified it.
 *  Without one, such a link fails closed (401 `share_verification_required`). */
export async function resolveActiveResource(token: string, resourceType: ResourceType, opts: { viewer?: ShareViewer } = {}): Promise<{ tenantId: string; orgId: string; resourceId: string }> {
  // SHCD-1 / D8 — capability proof (booking-manage, e-sign), NOT a read: exempt
  // from the view cap for the same reason as `assertLiveLinkFor` above.
  const link = await resolveActiveLink(token, { enforceViewCap: false, ...(opts.viewer ? { viewer: opts.viewer } : {}) });
  if (link.resourceType !== resourceType) {
    throw new OpenwopError('not_found', 'Shared link not found.', 404, {});
  }
  return { tenantId: link.tenantId, orgId: link.orgId, resourceId: link.resourceId };
}

export async function resolveShared(token: string, viewer?: ShareViewer): Promise<{
  resourceType: ResourceType;
  label?: string;
  resource: Record<string, unknown>;
  /** UX_UPGRADE-sharing SH-G1, CORRECTED in R2 (SR-3): WHEN this content was
   *  captured — present ONLY for resource types whose loader actually applies
   *  the snapshot instant (today: conversations, whose messages are filtered
   *  to <= createdAt). Every other resolver serves the CURRENT state (the
   *  cms_page "living document" precedent), so stamping `snapshotAt` on those
   *  made the viewer's "Snapshot from {date}" line FALSE for 8 of 9 types.
   *  Absent ⇒ the view is live and the viewer says so. */
  snapshotAt?: string;
  /** When the link stops working, when the owner set an expiry. */
  expiresAt?: string;
}> {
  // SHARE-UX-1 / SHARE-13 — LOAD FIRST, then count. The count used to be taken
  // before the load, so every hit on an ORPHANED link (row alive, resource
  // deleted) spent a `maxViews` slot on a 404 — a cap-3 link pointed at a
  // deleted document exhausted itself in three failed page loads. The cap is
  // still enforced (authoritatively, under CAS) before anything is returned;
  // only the ORDER changed.
  //
  // R2 F9 — but "one wasted resolver read" understated it. An EXHAUSTED link is
  // an unauthenticated URL that anyone holding the token can hit repeatedly, so
  // moving the load in front of the refusal turned every one of those hits into a
  // kb `getCollection` + `listDocuments`, or a cms `resolveSharedRefs` fan-out —
  // work an attacker gets for free, forever, on a link the owner has already
  // spent. The cheap, non-authoritative pre-check below refuses BEFORE the load
  // when the row already shows the cap reached. It does NOT replace the CAS
  // enforcement (a racing concurrent view is still caught there); it removes the
  // amplification without giving the orphan case its slot-burn back, since a
  // link that is not at its cap still loads first.
  const link = await resolveActiveLink(token, viewer ? { viewer } : {});
  // SHCD-16 / ADR 0644 D8 — the cap pre-check that used to sit here (and its twin
  // in `resolveSharedCard`) moved INTO `resolveActiveLink`, the one chokepoint.
  const resource = await resolverOrNotFound(link.resourceType, link.resourceId).load(link.tenantId, link.orgId, link.resourceId, { snapshotAt: link.createdAt });
  // SHARE-UX-1 — the wire already distinguished this case by MESSAGE only, which
  // the client could not read; `reason` makes it machine-readable so the public
  // viewer can stop telling the recipient the owner revoked a link the owner
  // never touched. It leaks nothing: the reader already holds a valid token, so
  // "this token existed" is not news, and a revoked / never-existed / cross-org
  // token still collapses to the uniform reason-less 404 from `resolveActiveLink`.
  if (!resource) throw new OpenwopError('not_found', 'Shared resource not found.', 404, { reason: 'resource-gone' });
  // PUB-7 — count this content view + enforce the per-link cap (the card path is exempt).
  await countShareViewOrThrow(token);
  return {
    resourceType: link.resourceType,
    ...(link.label ? { label: link.label } : {}),
    resource,
    ...(link.resourceType === 'conversation' ? { snapshotAt: link.createdAt } : {}),
    ...(link.expiresAt ? { expiresAt: link.expiresAt } : {}),
  };
}

export async function resolveSharedCard(token: string, baseUrl: string, viewer?: ShareViewer): Promise<{ title: string; description: string; imageUrl?: string }> {
  const link = await resolveActiveLink(token, viewer ? { viewer } : {});
  const card = await resolverOrNotFound(link.resourceType, link.resourceId).card(link.tenantId, link.orgId, link.resourceId, { snapshotAt: link.createdAt });
  if (!card) throw new OpenwopError('not_found', 'Shared resource not found.', 404, {});
  return {
    title: card.title,
    description: card.description,
    ...(card.imageToken ? { imageUrl: `${vendorPublicBase(baseUrl)}/assets/${encodeURIComponent(card.imageToken)}` } : {}),
  };
}

// ─── helpers ─────────────────────────────────────────────────────────────────


function notFound(resourceId: string): OpenwopError {
  return shareResourceNotFound(resourceId);
}

/** Core-shrink S2 — the registered resolver for a type, or the uniform 404 when
 *  the owning feature is not in this build. Every public entry point refuses an
 *  unregistered type earlier (`owningFeatureEnabled` → false), so this throw is
 *  the backstop that keeps a missed path a 404 rather than a TypeError 500. */
function resolverOrNotFound(resourceType: string, resourceId: string): ShareResolver {
  const r = shareResolverFor(resourceType);
  if (!r) throw notFound(resourceId);
  return r;
}

function expiryFields(raw: unknown, now: Date): { expiresAt?: string } {
  if (raw == null || raw === '') return {};
  const days = Number(raw);
  if (!Number.isInteger(days) || days <= 0 || days > MAX.expiresInDays) {
    throw new OpenwopError('validation_error', `\`expiresInDays\` MUST be an integer 1–${MAX.expiresInDays}.`, 400, { field: 'expiresInDays' });
  }
  return { expiresAt: new Date(now.getTime() + days * 86_400_000).toISOString() };
}



// ─── SHARE-2 — per-subject erasure (ADR 0464) ────────────────────────────────
//
// THE DECISION, TAKEN EXPLICITLY AND WRITTEN DOWN (this is what the tripwire
// entry asked the sharing owner to settle, and the entry said only "erasure
// should PLAUSIBLY revoke"): erasing a person REVOKES every link they minted,
// then anonymizes the attribution. It does not merely scrub `createdBy`.
//
// Why revoke rather than re-attribute — the shape used for every other
// `createdBy` store in the repo. A share link is not org collateral that happens
// to carry an author; it is a LIVE, UNAUTHENTICATED CAPABILITY that person
// issued over the org's data. Re-attributing it would leave a working public URL
// to a document, deck, quote or conversation with nobody accountable for its
// existence — an anonymized still-working link is strictly worse than a dead
// one, because the org can no longer answer "who published this, and may I ask
// them to stop?". Revocation is also the only outcome the person themselves
// could have produced by hand before leaving.
//
// Why the ROW SURVIVES revocation: revocation state and the retention trail are
// the audit fact ("this URL stopped working on <date>"), and the row is what
// makes the recipient's later 404 explicable. It ages out on the normal 30-day
// `deadAt` lane, so the residue is bounded rather than permanent.
//
// The consequence, said plainly rather than discovered later: THIS BREAKS LIVE
// LINKS.
//
// CORRECTED (R2 review, F3) — the first version of this paragraph named the ONE
// category erasure does NOT touch, and understated the one it does. It said "a
// booking-reschedule or e-sign token minted by a departing member stops working".
// It does not. The match below is `l.createdBy === subjectKey`, and every
// capability token is minted by a SYSTEM actor, never by a person:
// `crm/bookingService.ts` mints as `'system:crm-booking'`,
// `crm/signService.ts` as `'system:crm-sign'`, `commerce/commerceService.ts` as
// `'system:commerce'`. The ONLY mint site that attributes a link to a human is
// the authed management route (`sharing/routes.ts`, `user.userId`).
//
// So the real blast radius is: every CONTENT link that person minted by hand —
// a CMS page, a KB collection, a document, a prompt, a deck or app design, a
// shared conversation — goes dead, for the recipients as well as the owner. The
// org's booking, e-signature and order-status tokens are UNAFFECTED, because the
// app minted them, not the departing member. That is the intended trade on a
// GDPR erasure path and is the reason the decision is recorded here instead of
// being left to a default. (If capability tokens should die with their subject
// too, that is a different decision requiring a different key than `createdBy` —
// it is not what this code does.)
//
// Idempotent (a second run finds nothing un-revoked and nothing attributed) and
// invoked once per LINKED subject key, per the `SubjectEraser` contract.
const ERASED_ACTOR = 'erased';

export async function eraseSubjectSharing(tenantId: string, subjectKey: string): Promise<{ revoked: number; anonymized: number }> {
  if (!tenantId || !subjectKey) return { revoked: 0, anonymized: 0 };
  let revoked = 0;
  let anonymized = 0;
  // The complete scan, deliberately (R2 F5, same reasoning as
  // `purgeLinksForResource`): a tenant-index miss here would leave a WORKING
  // public URL attributed to a person the host has just told a regulator it
  // erased. "Delayed, not lost" is not an acceptable posture for that. Erasure
  // is a rare, per-subject operation; completeness wins over speed.
  for (const l of await links.list()) {
    if (l.tenantId !== tenantId || l.createdBy !== subjectKey) continue;
    const now = nowIsoSharing();
    const next: ShareLink = { ...l, createdBy: ERASED_ACTOR };
    if (!l.revoked) {
      next.revoked = true;
      next.revokedAt = now;
      next.deadAt = now;
      revoked += 1;
    }
    await links.put(next);
    anonymized += 1;
  }
  if (revoked > 0 || anonymized > 0) log.info('sharing_subject_erased', { tenantId, revoked, anonymized });
  return { revoked, anonymized };
}

/**
 * ADR 1141 D4 — erase a link's RECIPIENT. A subject (an email address, or a candidate
 * contactId) is matched by the address hash taken at mint, the recipient's contactId,
 * or a contact recipient's current address. In
 * this order, so a failure part-way fails closed: the link is REVOKED first, then its
 * pending code and verified sessions go, and only then is the stored address
 * scrubbed. A revoked link still holding an address opens for nobody.
 */
export async function eraseSharingRecipient(tenantId: string, subjectKey: string): Promise<{ revoked: number; scrubbed: number }> {
  if (!tenantId || !subjectKey) return { revoked: 0, scrubbed: 0 }; // fail-closed — never a tenant-wide sweep
  // The key is an email address OR a candidate contactId (the CRM eraser's posture).
  const folded = subjectKey.trim().toLowerCase();
  const hash = createHash('sha256').update(folded).digest('hex');
  let revoked = 0;
  let scrubbed = 0;
  // The complete scan, for the same reason as `eraseSubjectSharing` above.
  for (const l of await links.list()) {
    if (l.tenantId !== tenantId || !l.recipient) continue;
    let match = l.recipientEmailHash === hash || (l.recipient.kind === 'contact' && l.recipient.contactId === subjectKey);
    if (!match && l.recipient.kind === 'contact' && folded.includes('@')) {
      const current = await resolveContactSurvivor(tenantId, l.recipient.contactId).catch(() => null);
      match = Boolean(current?.email && current.email.trim().toLowerCase() === folded);
    }
    if (!match) continue;
    const now = nowIsoSharing();
    let row = l;
    if (!l.revoked) {
      row = { ...l, revoked: true, revokedAt: now, deadAt: now };
      await links.put(row);
      revoked += 1;
    }
    await clearVerification(l.tokenHash);
    const { recipient: _r, recipientEmailHash: _h, ...rest } = row;
    await links.put(rest);
    scrubbed += 1;
  }
  if (revoked > 0 || scrubbed > 0) log.info('sharing_recipient_erased', { tenantId, revoked, scrubbed });
  return { revoked, scrubbed };
}

declarePiiFields('sharing.link', ['createdBy', 'recipient', 'recipientEmailHash']);
registerSubjectEraser(async function eraseSharingSubject(tenantId, subjectKey) { await eraseSubjectSharing(tenantId, subjectKey); });
registerSubjectEraser(async function eraseSharingRecipientSubject(tenantId, subjectKey) { await eraseSharingRecipient(tenantId, subjectKey); });

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSharingSubject` AND
 * `eraseSharingRecipientSubject`, matched the SAME way as each (the complete
 * scan, this tenant's rows only):
 *  - `shareLinksCreated`: each share link the person published (`createdBy`
 *    equal to the key): resource, label, expiry, view cap and count, revoked,
 *    when. A recipient on it is another person and is left out.
 *  - `shareLinksReceived`: each link addressed to the person (the address hash
 *    taken at mint, the recipient contact id, or a contact recipient's current
 *    address): resource, the recipient as stored, expiry, revoked, when. The
 *    publisher, unless it is the person, is `other-participant`.
 * Left out of both: `tokenHash` (the link credential's digest),
 * `recipientEmailHash` and the verification state. Read only (the contact
 * survivor read writes nothing).
 */
export async function exportSharingSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const folded = subjectKey.trim().toLowerCase();
  const hash = createHash('sha256').update(folded).digest('hex');
  const base = (l: ShareLink): Record<string, unknown> => ({
    resourceType: l.resourceType, resourceId: l.resourceId, orgId: l.orgId, createdAt: l.createdAt,
    ...(l.expiresAt ? { expiresAt: l.expiresAt } : {}), revoked: l.revoked, ...(l.revokedAt ? { revokedAt: l.revokedAt } : {}),
  });
  const created: unknown[] = [];
  const received: unknown[] = [];
  for (const l of await links.list()) {
    if (l.tenantId !== tenantId) continue;
    if (l.createdBy === subjectKey) {
      created.push({
        ...base(l), ...(l.label ? { label: l.label } : {}), createdBy: l.createdBy,
        ...(l.maxViews !== undefined ? { maxViews: l.maxViews } : {}), ...(l.viewCount !== undefined ? { viewCount: l.viewCount } : {}),
        ...(l.lastViewedAt ? { lastViewedAt: l.lastViewedAt } : {}),
      });
    }
    if (!l.recipient) continue;
    let match = l.recipientEmailHash === hash || (l.recipient.kind === 'contact' && l.recipient.contactId === subjectKey);
    if (!match && l.recipient.kind === 'contact' && folded.includes('@')) {
      const current = await resolveContactSurvivor(tenantId, l.recipient.contactId).catch(() => null);
      match = Boolean(current?.email && current.email.trim().toLowerCase() === folded);
    }
    if (match) received.push({ ...base(l), recipient: l.recipient, createdBy: l.createdBy === subjectKey ? l.createdBy : 'other-participant' });
  }
  return {
    ...(created.length ? { shareLinksCreated: created } : {}),
    ...(received.length ? { shareLinksReceived: received } : {}),
  };
}
registerSubjectExporter(exportSharingSubject, { mirrors: ['eraseSharingSubject', 'eraseSharingRecipientSubject'] });

// ─── WF-SHARE-3 — the delete cascade, on the OWNER's seam ────────────────────
//
// `purgeLinksForResource` used to be called from the DELETE ROUTE handlers
// (`canvasEditorRoutes.ts`, `documents/routes.ts`) while the single delete OWNER
// is `deleteCanvasForTenant`, which fires this lifecycle seam precisely so "no
// caller can skip the sidecar cascade". Sharing registered no handler, so every
// non-route deleter — app-builder's retention purger, the demo-clear seeders —
// orphaned its links. And the leftovers did NOT self-heal: the old sweep only
// purged revoked-or-expired rows, and a link orphaned by a retention delete is
// neither, so it was immortal (`canvasRetention.ts` said otherwise; corrected
// there in this change).
//
// Registered from the feature into the host seam — the sanctioned inversion; the
// host never imports features.
onCanvasDeleted('sharing', async ({ tenantId, canvasId, canvasTypeId }) => {
  // Not conditional on the type being registered: a link minted while it was must go too.
  const type = BUILTIN_CANVAS_SHARE_TYPES[canvasTypeId] ?? (canvasTypeId as CanvasShareType);
  await purgeLinksForResource(tenantId, type, canvasId);
});

// WF-SHARE-4 — the same seam for conversations, whose store the HOST owns (so it
// cannot import this feature). The remaining owners cascade by calling
// `purgeLinksForResource` from their own delete function (cms, kb, documents,
// prompts, commerce orders).
//
// COVERAGE, stated rather than implied. Eleven of the twelve resource types now
// cascade on delete — and R2 review F8 corrected one of those eleven:
// `creative_brief` was counted on the strength of a cascade that lived only in
// `creative-briefs/routes.ts`, so the demo-clear seeder and the bulk delete,
// which call `deleteBrief` directly, orphaned their links. The cascade now sits
// on `deleteBrief` itself (the delete OWNER), which is what the count claimed.
// The twelfth, `commerce_quote`, does NOT and cannot today:
// there is no quote-delete path at all — a quote's lifecycle is
// draft→sent→accepted/declined and the row is a business record that is never
// removed — so there is nothing to cascade from. If quote deletion is ever
// added, its owner must call `purgeLinksForResource(tenantId,
// 'commerce_quote', quoteId)`; until then the link row simply outlives nothing.
onConversationDeleted('sharing', async ({ tenantId, conversationId }) => {
  await purgeLinksForResource(tenantId, 'conversation', conversationId);
});

// ─── ADR 0448 P2 — the hashed-at-rest re-key migration ───────────────────────
// Legacy rows are keyed by (and carry) the RAW token. This boot pass re-keys
// them to sha256 and drops the raw field. Idempotent BY SHAPE: the legacy
// views' validators only surface rows that still carry a raw `token`, so a
// clean store is a no-op and a crash mid-pass resumes safely (new row is
// written BEFORE the raw-keyed row is deleted). Runs every boot — no sentinel
// (the fold lesson: sentinels strand).
// Deploy-skew note (recorded in the ADR): during a rolling deploy, an OLD
// instance cannot read re-keyed rows (its validator wants `token`) — a link
// resolves 404 on old instances until they cycle. Bounded, transient, honest.

interface LegacyShareLink extends Omit<ShareLink, 'tokenHash'> { token: string }
interface LegacyFrameView { token: string; tenantId: string; frame: number; count: number }

const legacyLinksView = new DurableCollection<LegacyShareLink>(
  'sharing:link',
  (l) => l.token,
  (parsed) => {
    const l = parsed as LegacyShareLink | null;
    return l && typeof l.token === 'string' ? l : null; // new-shape rows -> null (invisible here)
  },
  (l) => l.tenantId,
);
const legacyFrameViewsView = new DurableCollection<LegacyFrameView>(
  'sharing:frameview',
  (v) => `${v.token}:${v.frame}`,
  (parsed) => {
    const v = parsed as LegacyFrameView | null;
    return v && typeof v.token === 'string' ? v : null;
  },
  (v) => v.tenantId,
);

/** Migrate ONE legacy raw-keyed link (grade fix #3: shared by the boot pass and
 *  the lazy on-read fallback, so a mid-migration boot never 404s a live link).
 *  A crash-resume merges viewCount with Math.max — the new row may have served
 *  views since (the same rule the frame branch always had). */
async function migrateLegacyLink(l: LegacyShareLink): Promise<boolean> {
  const { token, ...rest } = l;
  const hash = hashToken(token);
  const existing = await links.get(hash);
  await links.put({ ...rest, tokenHash: hash, viewCount: Math.max(existing?.viewCount ?? 0, rest.viewCount ?? 0) });
  await legacyLinksView.delete(token); // write-new-then-delete-old: crash-resumable
  return true;
}

/** The on-read fallback: a public resolve that misses the hash-keyed store
 *  checks the legacy view and migrates in place (bounded: one point-get). */
async function migrateLegacyLinkOnRead(rawToken: string): Promise<ShareLink | null> {
  const legacy = await legacyLinksView.get(rawToken);
  if (!legacy) return null;
  await migrateLegacyLink(legacy);
  return links.get(hashToken(rawToken));
}

export async function rekeySharingAtRest(): Promise<{ links: number; frames: number }> {
  let migratedLinks = 0;
  let migratedFrames = 0;
  for (const l of await legacyLinksView.list()) {
    migratedLinks += (await migrateLegacyLink(l)) ? 1 : 0;
  }
  for (const v of await legacyFrameViewsView.list()) {
    const hash = hashToken(v.token);
    const existing = await frameViews.get(`${hash}:${v.frame}`);
    // A crash between put and delete can leave both rows: keep the LARGER count
    // (the new row may have accrued views since) rather than clobbering it.
    await frameViews.put({ tokenHash: hash, tenantId: v.tenantId, frame: v.frame, count: Math.max(existing?.count ?? 0, v.count) });
    await legacyFrameViewsView.delete(`${v.token}:${v.frame}`);
    migratedFrames += 1;
  }
  if (migratedLinks > 0 || migratedFrames > 0) log.info('sharing_rekeyed_at_rest', { migratedLinks, migratedFrames });
  return { links: migratedLinks, frames: migratedFrames };
}

/** ADR 1227 P5 (PRV-7) — the sharing feature's business export: the workspace's
 *  share links, each with its per-frame view counts. Left out, as in the subject
 *  export above: `tokenHash` (the link's credential digest), the recipient and its
 *  hash (another person) and the verification state. Read through the tenant
 *  index, with the tenant re-checked on every row. Read only. */
export async function exportSharingData(tenantId: string): Promise<{ links: Array<Record<string, unknown>> }> {
  if (!tenantId) return { links: [] };
  const out: Array<Record<string, unknown>> = [];
  for (const l of await links.listForTenantIndexed(tenantId)) {
    if (l.tenantId !== tenantId) continue;
    const frames = (await frameViews.listByPrefix(`${l.tokenHash}:`))
      .filter((v) => v.tenantId === tenantId)
      .sort((a, b) => a.frame - b.frame)
      .map((v) => ({ frame: v.frame, count: v.count }));
    out.push({
      resourceType: l.resourceType, resourceId: l.resourceId, orgId: l.orgId, ...(l.label ? { label: l.label } : {}),
      createdBy: l.createdBy, createdAt: l.createdAt, ...(l.expiresAt ? { expiresAt: l.expiresAt } : {}),
      ...(l.maxViews !== undefined ? { maxViews: l.maxViews } : {}), ...(l.viewCount !== undefined ? { viewCount: l.viewCount } : {}),
      ...(l.lastViewedAt ? { lastViewedAt: l.lastViewedAt } : {}), revoked: l.revoked, ...(l.revokedAt ? { revokedAt: l.revokedAt } : {}),
      ...(l.adoptedAt ? { adoptedAt: l.adoptedAt } : {}), frameViews: frames,
    });
  }
  return { links: out };
}
