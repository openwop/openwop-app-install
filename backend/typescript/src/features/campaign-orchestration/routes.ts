/**
 * Campaign Studio routes (ADR 0158) — host-extension under
 * /v1/host/openwop-app/campaign-orchestration/*. The MarketingCampaign container + a
 * REST finalize (reads a confirmed brief, upserts the campaign).
 *
 * Gating, fail-closed (ADR 0006): toggle `campaign-studio` ON → RBAC in the
 * entity's org (read = workspace:read, miss → uniform 404; write = workspace:write).
 *
 * @see docs/adr/0158-campaign-studio-orchestration.md
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { listMembers, resolveEffectiveAccess, type Scope } from '../../host/accessControlService.js';
import { requireFeatureEnabled, requireString, toggleSubjectOf } from '../featureRoute.js';
import { createBrief, getBrief, listBriefs, onBriefConfirmed, withLiveKernelReview } from '../campaign-brief/briefService.js';
import { CAMPAIGN_CHANNELS, type CampaignBrief } from '../campaign-brief/types.js';
import {
  listCampaigns, getCampaign, assertCampaignRoom, assertStatusRoom, ensureDraftCampaign, finalizeFromBrief, refreshDraftFromBrief, renameCampaign,
  listCampaignVersions, setCampaignParent, setCampaignGoal, setCampaignOwner, setCampaignAdTarget, setCampaignSchedule,
} from './campaignService.js';
import { deleteCampaignStoppingAds, setCampaignStatus } from './campaignPause.js';
import { MAX_PRODUCT_REFS, readCampaignLinks, setCampaignLinks, type CampaignLinksPatch } from './campaignLinks.js';
import { getProduct, refuseUnlistedProduct } from '../commerce/commerceService.js';
import { listCampaignDispatchRecords } from '../../host/adsAdapter.js';
import { listCampaignAdChanges } from './adChangeHistory.js';
import { cleanString } from '../../host/boundedStrings.js';
import { callerSubject } from '../../host/requestSubject.js';
import type { CampaignGoal, CampaignProductRef, CampaignSchedule, CampaignStatus, MarketingCampaign } from './types.js';
import { ensureCampaignProject, getCampaignProjectId } from './campaignProject.js';
import { readableCampaign, readableCampaignAutonomy } from './autonomyAccess.js';
import { requestCreativeReview } from './creativeReview.js';
import { assetReadFilter, getAssetByIdForTenant } from '../media/mediaService.js';
import { castVeto, getVeto, listOpenVetoes, type VetoRecord } from '../../host/autonomyPolicy/index.js';
import { canonicalReviewerUserId, resolveEligibleApprovers } from '../../host/approverResolution.js';
import { appendAudit } from '../../host/auditChainService.js';
import {
  AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL, applyPolicyChange, clearCampaignOverride, describePolicy, parsePolicyBody,
} from '../../host/autonomyPolicy/index.js';
import { buildCommandSnapshot, campaignRunOf } from './commandService.js';
import { resolveRunDefinition } from '../../host/resolveRunDefinition.js';
import { runPreflight } from './preflight.js';
import { withRejectedChannels } from './channelRejection.js';
import { foldProgress, readCampaignProgress, type ProgressInputs } from './progress.js';
import { HOME_VIEWS, homeViewsOf, isHomeView, type HomeView } from './homeViews.js';
import { CHANNEL_REFINE_OPS, campaignLabelOptions, parseCampaignLabels, retryChannel, startChannel } from './channelRetry.js';
import { listSearchArticles, SEARCH_ARTICLES_MAX, startSearchArticle, startSearchDraft } from './searchArticle.js';
import { startFollowUp } from './followUp.js';
import { personalTenantOf } from '../../host/requestSubject.js';
import { planExemptStampOf } from '../../host/operatorPlanExemption.js';
import { readChannelChecks, readChannelOutputs } from './channelChecks.js';
import { leaveOutRejected } from '../campaign-brief/draftVerdicts.js';
import { parseCampaignAdTarget } from './adTarget.js';
import { KIND_OF, UPLOAD_PLATFORMS, buildUploadFile, parseDailyBudget, parseFinalUrl, type UploadFile, type UploadPlatform } from './adUploadFiles.js';
import { campaignImages, parseImagePick, uploadGroupsFor, uploadZip } from './adUploadGroups.js';
import { createLogger } from '../../observability/logger.js';
import { importReportFor, recordImportReport } from './adUploadReports.js';
import { readCampaignResults } from '../../host/campaignResults.js';
import { getDeliveryRequests } from '../../host/adsDeliveryRequests.js';
import { listReviews } from '../../host/reviewProjection.js';
import { campaignAttentionKeys, readCampaignAttention } from '../../host/campaignAttention.js';
import { authCtx as reviewReadCtx } from '../../routes/reviews.js';

const TOGGLE_ID = 'campaign-orchestration';
const LABEL = 'Campaign Studio';
const STATUSES: ReadonlyArray<CampaignStatus> = ['draft', 'active', 'paused', 'completed', 'archived'];

const tenantOf = (req: Request): string => req.tenantId ?? 'default';
const actingUserOf = (req: Request): string | undefined => req.userId ?? req.principal?.principalId;
const log = createLogger('campaign-orchestration.routes');

async function hasOrgScope(req: Request, orgId: string, scope: Scope): Promise<boolean> {
  const access = await resolveEffectiveAccess(tenantOf(req), { subject: actingUserOf(req), orgId });
  return access.scopes.includes(scope);
}
/** CMP-01 — the people who can own a campaign of this client: its members that
 *  are bound to a signed-in user, one row per user, in joining order. */
async function campaignOwnerOptions(tenantId: string, orgId: string): Promise<Array<{ userId: string; displayName: string }>> {
  const seen = new Set<string>();
  const out: Array<{ userId: string; displayName: string }> = [];
  for (const m of await listMembers(tenantId, orgId)) {
    if (!m.subject || seen.has(m.subject)) continue;
    seen.add(m.subject);
    out.push({ userId: m.subject, displayName: m.displayName });
  }
  return out;
}

async function requireOrgScopeFor(req: Request, orgId: string, scope: Scope): Promise<void> {
  if (!(await hasOrgScope(req, orgId, scope))) {
    throw new OpenwopError('forbidden_scope', `Missing required scope: ${scope}`, 403, { requiredScope: scope, orgId });
  }
}
/** The campaign of `req.params.campaignId`, authorized for `scope` (read miss →
 *  uniform 404). Variant sets (ADR 0946) reuse the same scoped check.
 *  Exported so a dependent feature (ADR 0961 autopilot) keys on
 *  the same predicate instead of a copy. */
export async function loadCampaignScoped(req: Request, scope: Scope): Promise<MarketingCampaign> {
  const campaign = await getCampaign(tenantOf(req), req.params.campaignId);
  if (!campaign || !(await hasOrgScope(req, campaign.orgId, 'workspace:read'))) {
    throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
  }
  if (scope !== 'workspace:read') await requireOrgScopeFor(req, campaign.orgId, scope);
  return campaign;
}

const GOAL_METRICS: ReadonlyArray<CampaignGoal['outcome']['metric']> = ['conversions', 'purchases', 'revenue', 'leads', 'qualified_leads', 'roas', 'cpa', 'cpl'];
const MAX_GUARDRAILS = 10;

/** Who is launching, for the workflow feature gate (the tenant is passed apart). */
function launchSubjectOf(req: Request): { userId?: string; planExempt?: true } {
  const s = toggleSubjectOf(req);
  return { ...(s.userId ? { userId: s.userId } : {}), ...(s.planExempt ? { planExempt: true as const } : {}) };
}

const bad = (message: string, field: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Only these keys are accepted in an object; anything else is a typed 400. */
function closed(o: Record<string, unknown>, keys: readonly string[], field: string): void {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length > 0) throw bad(`${field} has unknown field(s): ${extra.join(', ')}.`, field);
}

/** A real calendar date written `YYYY-MM-DD` ("2026-02-30" is not one). */
function isCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** CMP-01 — closed-world parse of a schedule body. `null`, or an object with neither
 *  date, clears it. A date is a calendar date; the end is never before the start. */
export function parseCampaignSchedule(raw: unknown): CampaignSchedule | null {
  if (raw === null) return null;
  if (!isObj(raw)) throw bad('schedule must be an object or null.', 'schedule');
  closed(raw, ['startDate', 'endDate'], 'schedule');
  const out: CampaignSchedule = {};
  for (const key of ['startDate', 'endDate'] as const) {
    const v = raw[key];
    if (v === undefined || v === null || v === '') continue;
    if (!isCalendarDate(v)) throw bad(`schedule.${key} must be a calendar date written YYYY-MM-DD.`, `schedule.${key}`);
    out[key] = v;
  }
  if (out.startDate && out.endDate && out.endDate < out.startDate) throw bad('schedule.endDate must be on or after schedule.startDate.', 'schedule.endDate');
  return out.startDate || out.endDate ? out : null;
}

/** ADR 0941 D1 — closed-world parse of a goal body. `null` clears the goal. The
 *  version is the service's to assign, so a caller-supplied one is refused. */
export function parseCampaignGoal(raw: unknown): Omit<CampaignGoal, 'version'> | null {
  if (raw === null) return null;
  if (!isObj(raw)) throw bad('goal must be an object or null.', 'goal');
  closed(raw, ['outcome', 'mediaBudget', 'guardrails'], 'goal');
  const o = raw.outcome;
  if (!isObj(o)) throw bad('goal.outcome is required.', 'goal.outcome');
  closed(o, ['metric', 'target', 'by'], 'goal.outcome');
  if (!GOAL_METRICS.includes(o.metric as CampaignGoal['outcome']['metric'])) throw bad(`goal.outcome.metric must be one of: ${GOAL_METRICS.join(', ')}.`, 'goal.outcome.metric');
  if (!finite(o.target) || o.target <= 0) throw bad('goal.outcome.target must be a positive number.', 'goal.outcome.target');
  if (o.by !== undefined && (typeof o.by !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(o.by) || Number.isNaN(Date.parse(o.by)))) throw bad('goal.outcome.by must be an ISO date.', 'goal.outcome.by');
  const goal: Omit<CampaignGoal, 'version'> = { outcome: { metric: o.metric as CampaignGoal['outcome']['metric'], target: o.target, ...(typeof o.by === 'string' ? { by: o.by } : {}) } };
  if (raw.mediaBudget !== undefined) {
    const b = raw.mediaBudget;
    if (!isObj(b)) throw bad('goal.mediaBudget must be an object.', 'goal.mediaBudget');
    closed(b, ['totalMinor', 'currency', 'dailyCapMinor'], 'goal.mediaBudget');
    if (!nonNegInt(b.totalMinor)) throw bad('goal.mediaBudget.totalMinor must be a non-negative integer (minor units).', 'goal.mediaBudget.totalMinor');
    if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)) throw bad('goal.mediaBudget.currency must be an ISO 4217 code.', 'goal.mediaBudget.currency');
    if (b.dailyCapMinor !== undefined && (!nonNegInt(b.dailyCapMinor) || b.dailyCapMinor > b.totalMinor)) throw bad('goal.mediaBudget.dailyCapMinor must be a non-negative integer no larger than totalMinor.', 'goal.mediaBudget.dailyCapMinor');
    goal.mediaBudget = { totalMinor: b.totalMinor, currency: b.currency, ...(b.dailyCapMinor !== undefined ? { dailyCapMinor: b.dailyCapMinor } : {}) };
  }
  if (raw.guardrails !== undefined) {
    if (!Array.isArray(raw.guardrails) || raw.guardrails.length > MAX_GUARDRAILS) throw bad(`goal.guardrails must be an array of at most ${MAX_GUARDRAILS}.`, 'goal.guardrails');
    goal.guardrails = raw.guardrails.map((g, i) => {
      if (!isObj(g)) throw bad(`goal.guardrails[${i}] must be an object.`, 'goal.guardrails');
      closed(g, ['metric', 'op', 'value'], `goal.guardrails[${i}]`);
      if (typeof g.metric !== 'string' || !/^[a-z][a-z0-9_.]{0,63}$/.test(g.metric)) throw bad(`goal.guardrails[${i}].metric must be a lowercase metric id.`, 'goal.guardrails');
      if (g.op !== '<=' && g.op !== '>=') throw bad(`goal.guardrails[${i}].op must be "<=" or ">=".`, 'goal.guardrails');
      if (!finite(g.value)) throw bad(`goal.guardrails[${i}].value must be a number.`, 'goal.guardrails');
      return { metric: g.metric, op: g.op, value: g.value };
    });
  }
  return goal;
}

/** ADR 0941 D3 — shape of a productRefs body (existence is checked separately). */
function parseProductRefs(raw: unknown): CampaignProductRef[] {
  if (!Array.isArray(raw) || raw.length > MAX_PRODUCT_REFS) throw bad(`productRefs must be an array of at most ${MAX_PRODUCT_REFS}.`, 'productRefs');
  const seen = new Set<string>();
  let primaries = 0;
  return raw.map((r, i) => {
    if (!isObj(r)) throw bad(`productRefs[${i}] must be an object.`, 'productRefs');
    closed(r, ['productId', 'role'], `productRefs[${i}]`);
    if (typeof r.productId !== 'string' || r.productId.length === 0 || r.productId.length > 200) throw bad(`productRefs[${i}].productId is required.`, 'productRefs');
    if (r.role !== 'primary' && r.role !== 'secondary') throw bad(`productRefs[${i}].role must be "primary" or "secondary".`, 'productRefs');
    if (seen.has(r.productId)) throw bad(`productRefs lists ${r.productId} twice.`, 'productRefs');
    seen.add(r.productId);
    if (r.role === 'primary' && ++primaries > 1) throw bad('productRefs may have at most one primary product.', 'productRefs');
    return { productId: r.productId, role: r.role };
  });
}

/** ADR-1307 D6 — is a "Needs you" source's feature on? Only a refusal (404 off, 403 not
 *  in the plan) is a no. A check that could not run throws, so its section says `failed`
 *  and nobody is told that nothing is waiting. */
const attentionFeatureOn = (req: Request) => async (featureId: string): Promise<boolean> => {
  try {
    await requireFeatureEnabled(req, featureId, featureId);
    return true;
  } catch (err) {
    if (err instanceof OpenwopError && (err.httpStatus === 404 || err.httpStatus === 403)) return false;
    throw err;
  }
};

export function registerCampaignStudioRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/campaign-orchestration';

  // ADR 1154 D3 — a confirmed brief refreshes the draft campaign that was made with it.
  // Registered here because this file already reads campaign-brief (ADR 1106 D4 import closure).
  onBriefConfirmed('campaign-orchestration', refreshDraftFromBrief);

  app.get(`${BASE}/campaigns`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = typeof req.query.orgId === 'string' && req.query.orgId.length > 0 ? req.query.orgId : undefined;
      const all = await listCampaigns(tenantOf(req), orgId);
      const out: MarketingCampaign[] = [];
      const readable = new Map<string, boolean>();
      for (const c of all) {
        let ok = readable.get(c.orgId);
        if (ok === undefined) { ok = await hasOrgScope(req, c.orgId, 'workspace:read'); readable.set(c.orgId, ok); }
        if (ok) out.push(c);
      }
      res.json({ campaigns: out });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/campaigns/:campaignId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const c = await loadCampaignScoped(req, 'workspace:read');
      const projectId = await getCampaignProjectId(tenantOf(req), c.id); // ADR 0852 D1
      res.json({ campaign: { ...c, ...(projectId ? { projectId } : {}) } });
    } catch (err) { next(err); }
  });

  // ADR 0852 D1 — create-or-return the campaign's linked project (an existing
  // campaign gets one lazily, on first open of its Ledger panel).
  app.post(`${BASE}/campaigns/:campaignId/project`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const c = await loadCampaignScoped(req, 'workspace:write');
      res.json({ projectId: await ensureCampaignProject(c, actingUserOf(req) ?? 'unknown') });
    } catch (err) { next(err); }
  });

  // ADR 1154 D3 — "New campaign": the brief and its draft campaign are created
  // together, so the workspace has one id from the first click. The body is a
  // brief's create body (`orgId`, `name`, …). Both toggles gate it; the same
  // org write scope as creating a brief. The row is the ignition draft
  // (`ensureDraftCampaign`), so a later run or finalize updates it.
  app.post(`${BASE}/campaigns`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, 'campaign-brief', 'Campaign Brief');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const actor = actingUserOf(req) ?? 'unknown';
      await assertCampaignRoom(tenantOf(req), actor);
      const brief = await createBrief(tenantOf(req), orgId, actor, body);
      const { campaign } = await ensureDraftCampaign(tenantOf(req), brief, actor);
      res.status(201).json({ campaign, brief });
    } catch (err) { next(err); }
  });

  // ADR 1154 D3 — a brief that predates the route above has no campaign; the
  // guided flow asks for one when the brief is opened. Create-or-return, so a
  // repeat answers 200 with the same row. A brief the caller cannot read is the
  // same 404 as a missing one; creating needs write in the brief's org.
  app.post(`${BASE}/campaigns/for-brief`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const briefId = requireString((req.body ?? {})?.briefId, 'briefId');
      const brief = await getBrief(tenantOf(req), briefId);
      if (!brief || !(await hasOrgScope(req, brief.orgId, 'workspace:read'))) {
        throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId });
      }
      await requireOrgScopeFor(req, brief.orgId, 'workspace:write');
      const { campaign, created } = await ensureDraftCampaign(tenantOf(req), brief, actingUserOf(req) ?? 'unknown');
      res.status(created ? 201 : 200).json({ campaign });
    } catch (err) { next(err); }
  });

  // Finalize: read a brief, upsert its campaign (one per brief).
  app.post(`${BASE}/finalize`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const briefId = requireString((req.body ?? {})?.briefId, 'briefId');
      const brief = await getBrief(tenantOf(req), briefId);
      if (!brief || !(await hasOrgScope(req, brief.orgId, 'workspace:read'))) {
        throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId });
      }
      await requireOrgScopeFor(req, brief.orgId, 'workspace:write');
      // ORCH-1: reject a kernel-less finalize — a campaign without the messaging
      // kernel is useless (the kernel is what every channel echoes). The
      // orchestration chain path already gates this downstream; this tightens the
      // REST path so a draft brief can't produce an empty campaign.
      if (!brief.kernel) {
        throw new OpenwopError('conflict', 'This brief has no core message yet — generate and approve one before finalizing.', 409, { briefId });
      }
      const campaign = await finalizeFromBrief(tenantOf(req), brief, actingUserOf(req) ?? 'unknown');
      res.status(201).json({ campaign });
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/campaigns/:campaignId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      // R2 CO-SP-5 — a present-but-invalid field is a TYPED 400 naming the value
      // and the allowlist, never a 200 with the unchanged campaign. The old
      // `typeof === 'string' && includes(...)` guards silently DROPPED an
      // invalid status/name, telling agents and API callers the write landed.
      // ALL fields validate BEFORE any write (review fold-in): a combined body
      // like {parentCampaignId, status:"bogus"} must not reparent and THEN 400 —
      // the 400 promises nothing changed.
      let parentId: string | undefined;
      if (body.parentCampaignId !== undefined && typeof body.parentCampaignId === 'string' && body.parentCampaignId.length > 0) {
        // C8 — campaign hierarchy: a plain same-org parent reference (null clears).
        const parent = await getCampaign(tenantOf(req), body.parentCampaignId);
        if (!parent || parent.orgId !== campaign.orgId || parent.id === campaign.id) {
          throw new OpenwopError('validation_error', 'parentCampaignId must reference another campaign in the same org.', 400, {});
        }
        // Reject CYCLES (grade-code AUDIT-13): direct self-reference was blocked,
        // but A→B then B→A (or any deeper A→B→C→A) built a loop that a future
        // rollup/breadcrumb traversal would infinite-loop on. Walk the proposed
        // parent's ancestor chain; if it reaches this campaign, it's a cycle.
        const seen = new Set<string>([campaign.id]);
        let cursor: MarketingCampaign | null = parent;
        while (cursor) {
          if (seen.has(cursor.id)) {
            throw new OpenwopError('validation_error', 'parentCampaignId would create a cycle in the campaign hierarchy.', 400, {});
          }
          seen.add(cursor.id);
          cursor = cursor.parentCampaignId ? await getCampaign(tenantOf(req), cursor.parentCampaignId) : null;
        }
        parentId = parent.id;
      }
      if (body.name !== undefined) {
        // Same cleaner the service applies (trim + secret-scrub + bound), so a
        // name that would clean to empty — and silently keep the old name — is
        // refused here instead.
        if (typeof body.name !== 'string' || cleanString(body.name, 160).length === 0) {
          throw new OpenwopError('validation_error', 'name must be a non-empty string.', 400, {});
        }
      }
      if (body.status !== undefined) {
        if (typeof body.status !== 'string' || !STATUSES.includes(body.status as CampaignStatus)) {
          throw new OpenwopError('validation_error', `status "${String(body.status)}" is not valid — use one of: ${STATUSES.join(', ')}.`, 400, {});
        }
      }
      // ADR 0941 P1 — links + goal. Shape first, then existence through each
      // owner, all before any write. A product that is missing OR in
      // another org is the same 404 (no cross-org existence leak).
      const links: CampaignLinksPatch = {};
      if (body.productRefs !== undefined) {
        const refs = parseProductRefs(body.productRefs);
        if (refs.length > 0) await requireFeatureEnabled(req, 'commerce', 'Commerce');
        for (const ref of refs) {
          const product = await getProduct(tenantOf(req), campaign.orgId, ref.productId);
          if (!product) {
            throw new OpenwopError('not_found', 'Product not found.', 404, { reason: 'product_not_found', productId: ref.productId });
          }
          refuseUnlistedProduct(product, 'Campaign product'); // ADR 1098
        }
        links.productRefs = refs;
      }
      if (body.attention !== undefined) {
        if (!Array.isArray(body.attention) || body.attention.length > 0) throw bad('attention can only be cleared (send an empty array).', 'attention');
        links.clearAttention = true;
      }
      const goal = body.goal !== undefined ? parseCampaignGoal(body.goal) : undefined;
      const schedule = body.schedule !== undefined ? parseCampaignSchedule(body.schedule) : undefined;
      const adTarget = body.adTarget !== undefined ? parseCampaignAdTarget(body.adTarget) : undefined;
      // CMP-01 — the owner: null clears; otherwise a member of THIS campaign's
      // client. Someone outside it is refused in the same words as an unknown id.
      let owner: string | null | undefined;
      if (body.ownerUserId !== undefined) {
        if (body.ownerUserId === null) owner = null;
        else {
          if (typeof body.ownerUserId !== 'string' || body.ownerUserId.length === 0 || body.ownerUserId.length > 200) throw bad('ownerUserId must be a user id, or null to clear.', 'ownerUserId');
          const candidates = await campaignOwnerOptions(tenantOf(req), campaign.orgId);
          if (!candidates.some((m) => m.userId === body.ownerUserId)) {
            throw new OpenwopError('validation_error', 'The owner must be a member of this campaign\'s client.', 422, { reason: 'owner_not_a_member', field: 'ownerUserId' });
          }
          owner = body.ownerUserId;
        }
      }

      if (body.status !== undefined) await assertStatusRoom(campaign, body.status as CampaignStatus); // before any write
      let updated: MarketingCampaign | null = campaign;
      if (body.parentCampaignId !== undefined) {
        updated = await setCampaignParent(tenantOf(req), campaign.id, parentId, actingUserOf(req) ?? 'unknown');
      }
      if (body.name !== undefined) {
        updated = await renameCampaign(tenantOf(req), campaign.id, body.name as string, actingUserOf(req) ?? 'unknown');
      }
      if (body.status !== undefined) {
        const actor = actingUserOf(req);
        updated = await setCampaignStatus({ storage: deps.storage }, { tenantId: tenantOf(req), campaignId: campaign.id, status: body.status as CampaignStatus, ...(actor ? { actor } : {}) });
      }
      if (links.productRefs || links.clearAttention) {
        updated = await setCampaignLinks(tenantOf(req), campaign.id, links);
      }
      if (goal !== undefined) {
        updated = await setCampaignGoal(tenantOf(req), campaign.id, goal, actingUserOf(req) ?? 'unknown');
      }
      if (schedule !== undefined) {
        updated = await setCampaignSchedule(tenantOf(req), campaign.id, schedule, actingUserOf(req) ?? 'unknown');
      }
      if (adTarget !== undefined) {
        updated = await setCampaignAdTarget(tenantOf(req), campaign.id, adTarget, actingUserOf(req) ?? 'unknown');
      }
      if (owner !== undefined) {
        updated = await setCampaignOwner(tenantOf(req), campaign.id, owner, actingUserOf(req) ?? 'unknown');
      }
      if (!updated) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: campaign.id });
      res.json({ campaign: updated });
    } catch (err) { next(err); }
  });

  // CMP-01 — who owns this campaign, by name, for anyone who can read it; and,
  // for someone who can edit it, the members who could be made the owner. The
  // list of members is not given to a reader.
  app.get(`${BASE}/campaigns/:campaignId/owner`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const members = await campaignOwnerOptions(tenantOf(req), campaign.orgId);
      const current = campaign.ownerUserId ? members.find((m) => m.userId === campaign.ownerUserId) : undefined;
      // An owner who has since left the client is still the recorded owner: said, not hidden.
      const owner = campaign.ownerUserId ? { userId: campaign.ownerUserId, displayName: current?.displayName ?? '', member: current !== undefined } : null;
      const canAssign = await requireOrgScopeFor(req, campaign.orgId, 'workspace:write').then(() => true, () => false);
      res.json({ owner, canAssign, ...(canAssign ? { options: members } : {}) });
    } catch (err) { next(err); }
  });

  // ADR 0960 D1 — the campaign command snapshot: the campaign's runs (from the
  // ADR 0941 run index only), live nodes and open gates. Same org predicate as
  // every campaign read (uniform 404); bounded; never an interrupt token.
  app.get(`${BASE}/campaigns/:campaignId/command`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      res.json({ command: await buildCommandSnapshot(deps.storage, campaign) });
    } catch (err) { next(err); }
  });

  // ADR 0960 D3 — the definition a campaign run EXECUTED (its pinned revision,
  // else the head), for the read-only run graph. Only for a run of this
  // campaign (index + tag), behind the same org read; never the builder's
  // workflow GET, which is ownership-scoped and may differ from the pin.
  app.get(`${BASE}/campaigns/:campaignId/command/runs/:runId/definition`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const run = await campaignRunOf(deps.storage, campaign, req.params.runId);
      if (!run) throw new OpenwopError('not_found', 'Run not found.', 404, { runId: req.params.runId });
      const resolved = await resolveRunDefinition(run, deps.hostSuite.workflowCatalog);
      if (!resolved) throw new OpenwopError('not_found', 'The definition this run executed is no longer available.', 404, { runId: run.runId, reason: 'definition_missing' });
      res.json({ runId: run.runId, workflowId: run.workflowId, resolvedFrom: resolved.resolvedFrom, definition: resolved.definition });
    } catch (err) { next(err); }
  });

  // Revision history (campaign gap plan §5B B4 — the CMS versions precedent).
  // ADR 0356 P2 — the campaign WORKSPACE: one aggregating read (campaign +
  // brief + linked production plan). A PROJECTION over existing stores — no
  // second store (the artifact-workbench precedent). Drafts stay run artifacts
  // reachable via the run inspector; this read collects the durable heads.
  app.get(`${BASE}/campaigns/:campaignId/workspace`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      // ORCH-CODE-3: no blanket catch here — a store failure is a REAL error
      // (propagate → 500), not "feature off". briefService is already a static
      // dependency of this router (the finalize route); a missing brief is an
      // honest null. The production plan is gated on its feature TOGGLE
      // explicitly (a plan from a disabled feature stays hidden).
      const brief = (await getBrief(campaign.tenantId, campaign.briefId)) ?? null;
      let productionPlan: unknown = null;
      if (campaign.productionPlanId) {
        const { resolveOne } = await import('../../host/featureToggles/service.js');
        const production = await resolveOne('production', { tenantId: tenantOf(req) });
        if (production?.enabled) {
          const { getPlan } = await import('../production/productionService.js');
          productionPlan = await getPlan(campaign.tenantId, campaign.orgId, campaign.productionPlanId);
        }
      }
      res.json({ campaign, brief, productionPlan });
    } catch (err) { next(err); }
  });

  // ADR 0941 D1 — the campaign's links, read through each owner. A section whose
  // read failed says so; it is never shown as "not linked".
  app.get(`${BASE}/campaigns/:campaignId/links`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      res.json({ campaignId: campaign.id, links: await readCampaignLinks(campaign, isEnabled, callerSubject(req)) });
    } catch (err) { next(err); }
  });

  // ADR 1154 D6 — the launch checklist as a read on the campaign's owner, so the
  // guided flow's Launch step works when `campaign-autopilot` is off. Pure read;
  // same org predicate as every campaign read (uniform 404). It says nothing
  // about who may launch: that stays on the autopilot route.
  app.get(`${BASE}/campaigns/:campaignId/preflight`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      res.json({ preflight: await runPreflight(tenantOf(req), campaign, isEnabled) });
    } catch (err) { next(err); }
  });

  // ADR 1154 D1/D2 — where a campaign is on the guided path. A pure read folded
  // from records the chains and gates already write; it stores nothing and
  // moves nothing. The waiting count is the caller's own filtered view of the
  // one review inbox (same gate as GET /reviews), so it never reveals a review
  // the caller could not list there.
  const waitingByCampaign = async (req: Request): Promise<Map<string, number> | 'unknown'> => {
    try {
      const counts = new Map<string, number>();
      for (const r of await listReviews(deps.storage, reviewReadCtx(req), { status: 'pending' })) {
        if (r.campaignId) counts.set(r.campaignId, (counts.get(r.campaignId) ?? 0) + 1);
      }
      return counts;
    } catch {
      return 'unknown';
    }
  };
  const briefOf = async (req: Request, campaign: MarketingCampaign): Promise<ProgressInputs['brief']> => {
    if (!campaign.briefId) return null;
    // A waiting-message marker counts only while its run still waits (ADR 1020 D8).
    try { const b = await getBrief(tenantOf(req), campaign.briefId); return b ? await withLiveKernelReview(b, deps.storage) : null; } catch { return 'unknown'; }
  };

  app.get(`${BASE}/campaigns/:campaignId/progress`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const [brief, waiting] = await Promise.all([briefOf(req, campaign), waitingByCampaign(req)]);
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      // ADR 1154 P6 — what sibling features say waits on a person for THIS
      // campaign (client requests), each source ok / unavailable / failed.
      const [progress, attention] = await Promise.all([
        readCampaignProgress({ campaign, brief, waiting: waiting === 'unknown' ? 'unknown' : waiting.get(campaign.id) ?? 0 }, isEnabled),
        readCampaignAttention({ req, tenantId: tenantOf(req), orgId: campaign.orgId, campaignId: campaign.id }, isEnabled),
      ]);
      res.json({ progress, attention });
    } catch (err) { next(err); }
  });

  // GEN-04 / ADR 1347 D4 — what a channel draft of this campaign can be written for:
  // the brief's personas (this client's) with their pains, the buyer stages and the
  // tones. Exactly what the start and retry routes will accept.
  app.get(`${BASE}/campaigns/:campaignId/personas`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const options = await campaignLabelOptions(tenantOf(req), campaign);
      res.json({ personas: options.personas, stages: options.stages, tones: options.tones });
    } catch (err) { next(err); }
  });

  // ADR 1347 D4 — the labels' form, before the brief is asked whether they are its own: a
  // malformed persona id or an empty or oversized value is a 400, never "no label".
  const labelForm = (body: Record<string, unknown>): void => {
    if (body.personaId !== undefined && (typeof body.personaId !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(body.personaId))) throw bad('personaId is not a persona id.', 'personaId');
    for (const k of ['buyerStage', 'pain', 'tone'] as const) {
      const v = body[k];
      if (v !== undefined && (typeof v !== 'string' || !v.trim() || v.length > 200)) throw bad(`${k} must be a non-empty string of at most 200 characters.`, k);
    }
  };

  // AGT-03 (user decision 2026-12-18) — retry one ended channel. The caller must
  // be able to edit the client's work AND start runs there; the campaign's review
  // policy is frozen into the new run, so every gate asks again (`channelRetry.ts`).
  app.post(`${BASE}/campaigns/:campaignId/channels/:channel/retry`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to retry a channel.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      await requireOrgScopeFor(req, campaign.orgId, 'runs:create');
      const channel = CAMPAIGN_CHANNELS.find((c) => c === req.params.channel);
      if (!channel) throw bad('Unknown channel.', 'channel');
      // GEN-06 — optionally, a named way the new draft should differ. A closed
      // list: free text never reaches the prompt from this route.
      const body = isObj(req.body) ? req.body : {};
      closed(body, ['refineOp', 'personaId', 'buyerStage', 'pain', 'tone', 'itemPath'], 'body');
      // ADR 1347 D10 — "more like this" names ONE item of the ended draft by its path;
      // the item itself is read from the ended run, never taken from this body.
      const moreLikeThis = body.refineOp === 'more-like-this';
      if (moreLikeThis && (typeof body.itemPath !== 'string' || !/^[a-zA-Z]{1,20}\[\d{1,4}\](\.variants\[\d{1,4}\])?$/.test(body.itemPath))) throw bad('itemPath must name one item of the draft.', 'itemPath');
      if (!moreLikeThis && body.itemPath !== undefined) throw bad('itemPath is only for more-like-this.', 'itemPath');
      const refineOp = body.refineOp === undefined || moreLikeThis ? undefined : CHANNEL_REFINE_OPS.find((o) => o === body.refineOp);
      if (body.refineOp !== undefined && !moreLikeThis && !refineOp) throw bad(`refineOp must be one of: ${[...CHANNEL_REFINE_OPS, 'more-like-this'].join(', ')}.`, 'refineOp');
      // GEN-04 / ADR 1347 D4 — optionally a persona, stage, pain and tone: the brief's own, or a typed 422.
      labelForm(body);
      const labels = await parseCampaignLabels(tenantOf(req), campaign, body);
      const personal = personalTenantOf(req);
      const exempt = planExemptStampOf(req);
      const out = await retryChannel({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId: tenantOf(req), campaign, channel, actingUserId,
        ...(refineOp ? { refineOp } : {}),
        ...(moreLikeThis ? { moreLikeThis: { itemPath: body.itemPath as string } } : {}),
        labels,
        launchSubject: launchSubjectOf(req),
        ...(personal ? { personalTenant: personal } : {}),
        ...(exempt ? { planExempt: true as const } : {}),
      });
      res.status(201).json(out);
    } catch (err) { next(err); }
  });

  // ADR 1246 D3 (user decision 2026-12-14) — Generate: the first run of a channel
  // that has not started, on its existing chain, as finalize starts it. The same
  // bar as a retry: edit the client's work AND start runs there; the campaign's
  // review policy is frozen into the run, so drafts still wait in Review.
  app.post(`${BASE}/campaigns/:campaignId/channels/:channel/start`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to start a channel.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      await requireOrgScopeFor(req, campaign.orgId, 'runs:create');
      const channel = CAMPAIGN_CHANNELS.find((c) => c === req.params.channel);
      if (!channel) throw bad('Unknown channel.', 'channel');
      const startBody = isObj(req.body) ? req.body : {};
      closed(startBody, ['personaId', 'buyerStage', 'pain', 'tone'], 'body');
      labelForm(startBody);
      const labels = await parseCampaignLabels(tenantOf(req), campaign, startBody);
      const personal = personalTenantOf(req);
      const exempt = planExemptStampOf(req);
      const out = await startChannel({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId: tenantOf(req), campaign, channel, actingUserId, labels,
        launchSubject: launchSubjectOf(req),
        ...(personal ? { personalTenant: personal } : {}),
        ...(exempt ? { planExempt: true as const } : {}),
      });
      res.status(201).json(out);
    } catch (err) { next(err); }
  });

  // ADR 1347 D9 (GEN-02, search half) — "Write a search article": the SEO chains,
  // started from the brief as this campaign's runs. The same bar as Generate: edit
  // the client's work AND start runs there. The draft step normally starts itself
  // when the research brief completes (a run-end hook); the `/draft` route lets a
  // person start it when that hook missed. Both are idempotent on the brief run.
  app.get(`${BASE}/campaigns/:campaignId/search-articles`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      res.json({ articles: await listSearchArticles(deps.storage, campaign), max: SEARCH_ARTICLES_MAX });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/campaigns/:campaignId/search-articles`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to write a search article.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      await requireOrgScopeFor(req, campaign.orgId, 'runs:create');
      const body = isObj(req.body) ? req.body : {};
      closed(body, ['topic'], 'body');
      if (body.topic !== undefined && typeof body.topic !== 'string') throw bad('topic must be a string.', 'topic');
      const personal = personalTenantOf(req);
      const exempt = planExemptStampOf(req);
      const out = await startSearchArticle({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        campaign, actingUserId,
        ...(typeof body.topic === 'string' ? { topic: body.topic } : {}),
        ...(personal ? { personalTenant: personal } : {}),
        ...(exempt ? { planExempt: true as const } : {}),
      });
      res.status(201).json(out);
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/campaigns/:campaignId/search-articles/:briefRunId/draft`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to write the draft.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      await requireOrgScopeFor(req, campaign.orgId, 'runs:create');
      closed(isObj(req.body) ? req.body : {}, [], 'body');
      const personal = personalTenantOf(req);
      const exempt = planExemptStampOf(req);
      const out = await startSearchDraft({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        campaign, briefRunId: String(req.params.briefRunId), actingUserId,
        ...(personal ? { personalTenant: personal } : {}),
        ...(exempt ? { planExempt: true as const } : {}),
      });
      res.status(out.resumed ? 200 : 201).json(out);
    } catch (err) { next(err); }
  });

  // ADR 1246 D8 / P7 — a follow-up campaign: the parent's brief copied as a draft
  // (audience, messaging and approved core message carry over), its draft campaign
  // made and linked under the parent. Both toggles gate it (it makes a brief), and
  // the bar is `workspace:write` on the parent's client, through the one predicate
  // the workflow surface also uses (`followUp.ts`). Nothing is generated or spent.
  app.post(`${BASE}/campaigns/:campaignId/follow-up`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, 'campaign-brief', 'Campaign Brief');
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to start a follow-up campaign.', 401, {});
      const parent = await loadCampaignScoped(req, 'workspace:write');
      const body = isObj(req.body) ? req.body : {};
      closed(body, ['name'], 'body');
      if (body.name !== undefined && typeof body.name !== 'string') throw bad('name must be a string.', 'name');
      const out = await startFollowUp({ tenantId: tenantOf(req), parent, actingUserId, ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name } : {}) });
      res.status(out.resumed ? 200 : 201).json(out);
    } catch (err) { next(err); }
  });

  // GEN-05 — the checks the channel's newest draft went through, by name. A read
  // of what the run recorded: nothing is re-run and nothing is written.
  // ADS-14 — a bulk-upload file for Google Ads Editor or Meta Ads Manager, and (ADR
  // 1310 D8) a sheet to paste into TikTok's or LinkedIn's own template, built from the
  // campaign's newest approved ad copy, with the approved variant set's concepts as
  // ad groups and its images named. Read-only; nothing is sent to a platform.
  const platformOf = (raw: unknown): UploadPlatform => {
    const platform = UPLOAD_PLATFORMS.find((p) => p === raw);
    if (!platform) throw new OpenwopError('validation_error', `platform must be one of: ${UPLOAD_PLATFORMS.join(', ')}.`, 400, { field: 'platform' });
    return platform;
  };
  async function uploadFileFor(req: Request): Promise<{ campaign: MarketingCampaign; file: UploadFile }> {
    await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
    const campaign = await loadCampaignScoped(req, 'workspace:read');
    const platform = platformOf(req.params.platform);
    const finalUrl = parseFinalUrl(req.query.finalUrl);
    const dailyBudget = parseDailyBudget(req.query.dailyBudget);
    const picked = parseImagePick(req.query.images);
    // Only copy a person has approved leaves the app this way (the same bar as a
    // live dispatch): a draft still in review is not exported.
    const state = campaign.channelState?.ad_variants?.state;
    if (state !== 'approved' && state !== 'published') throw new OpenwopError('conflict', 'The ad copy is not approved yet. Approve it on this campaign, then download the file.', 409, { reason: 'ad_copy_not_approved' });
    const read = await readChannelOutputs(deps.storage, campaign, 'ad_variants');
    if (read.status === 'none') throw new OpenwopError('conflict', 'This campaign has no ad copy yet.', 409, { reason: `ad_copy_${read.reason}` });
    const tenantId = tenantOf(req);
    // ADR-1347 D2 — a rejected ad does not leave the app in a file either. Here, so the
    // sheet and the zip that carries it both leave it out.
    const { draft, leftOut, kept } = await leaveOutRejected(tenantId, [campaign.orgId], 'ad_variants', read.outputs.draft);
    if (kept === 0 && leftOut.length > 0) throw new OpenwopError('conflict', 'Every ad in this draft was rejected.', 409, { reason: 'all_items_rejected' });
    const g = await uploadGroupsFor(tenantId, campaign, platform, actingUserOf(req), picked);
    const built = buildUploadFile(platform, { campaignName: campaign.name, draft, finalUrl, ...(dailyBudget ? { dailyBudget } : {}), ...(g.groups ? { groups: g.groups } : {}) });
    const report = KIND_OF[platform] === 'import' ? await importReportFor(tenantId, platform) : null;
    return { campaign, file: { ...built, warnings: [...built.warnings, ...g.warnings], ...(report ? { verified: true, verifiedAt: report.reportedAt } : {}) } };
  }
  app.get(`${BASE}/campaigns/:campaignId/ad-upload/:platform`, async (req, res, next) => {
    try { res.json({ file: (await uploadFileFor(req)).file }); } catch (err) { next(err); }
  });
  // ADR 1310 D8 — the images a person may pick for the upload files (or that the
  // approved variant set decides them). Names and types only; never a serve token.
  app.get(`${BASE}/campaigns/:campaignId/ad-upload-images`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      res.json(await campaignImages(tenantOf(req), campaign, actingUserOf(req)));
    } catch (err) { next(err); }
  });
  // ADR 1310 D8 — the same file with the images it names, as one zip. The images are
  // read as the zip is written; a missing image is refused before the first byte.
  app.get(`${BASE}/campaigns/:campaignId/ad-upload/:platform/zip`, async (req, res, next) => {
    try {
      const { campaign, file } = await uploadFileFor(req);
      const stream = await uploadZip(tenantOf(req), campaign.orgId, file, actingUserOf(req));
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/\.csv$/, '')}.zip"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      stream.on('error', (err) => { log.warn('ad_upload_zip_failed', { error: err instanceof Error ? err.message : String(err) }); res.destroy(); });
      stream.pipe(res);
    } catch (err) { next(err); }
  });
  // ADR 1310 D8 — a person reports that this platform's import file imported cleanly.
  // Recorded for the workspace (it is about the file format); only import files.
  app.post(`${BASE}/campaigns/:campaignId/ad-upload/:platform/import-report`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to report an import.', 401, {});
      await loadCampaignScoped(req, 'workspace:write');
      const platform = platformOf(req.params.platform);
      closed(isObj(req.body) ? req.body : {}, [], 'body');
      if (KIND_OF[platform] !== 'import') throw new OpenwopError('conflict', 'This platform\'s file is a sheet to paste from, not an import file.', 409, { reason: 'not_an_import_file' });
      const r = await recordImportReport(tenantOf(req), platform, actingUserId);
      res.status(201).json({ platform, verified: true, verifiedAt: r.reportedAt });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/campaigns/:campaignId/channels/:channel/checks`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const channel = CAMPAIGN_CHANNELS.find((c) => c === req.params.channel);
      if (!channel) throw bad('Unknown channel.', 'channel');
      const subject = callerSubject(req);
      res.json({ checks: await readChannelChecks(deps.storage, campaign, channel, subject ? { subject } : {}) });
    } catch (err) { next(err); }
  });

  // ADR 1246 D2 — the Measure step's ONE read: every results section the sibling
  // campaign features registered (`host/campaignResults.ts`), each `ok`,
  // `unavailable` (its feature is off) or `failed`, never one blanking another.
  app.get(`${BASE}/campaigns/:campaignId/results`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      const viewer = callerSubject(req);
      const sections = await readCampaignResults({ tenantId: tenantOf(req), orgId: campaign.orgId, campaignId: campaign.id, ...(campaign.briefId ? { briefId: campaign.briefId } : {}), ...(viewer ? { viewerSubject: viewer } : {}) }, isEnabled);
      res.json({ campaignId: campaign.id, sections });
    } catch (err) { next(err); }
  });

  // ADR 1154 — the Campaign Studio home, as ONE read: every campaign the caller
  // may read with its step, and briefs that have no campaign yet (they sit at
  // the Brief step; the row is created when one is opened, D3). Cost: one
  // campaign list, one brief list and one approvals query, plus each attention
  // source's own reads (client requests: three tenant-indexed lists). It never
  // folds run events and never reads per-campaign detail.
  //
  // ADR 1246 D7 (P4) — `?view=` filters the list (`all` = every campaign that is
  // not archived, the default; `in-progress` = not launched; `live` = launched
  // and not finished; `archived`). `counts` are taken over every readable
  // campaign before the filter, so the filter chips never disagree with the
  // list. Still one read: the same campaign list, nothing per campaign.
  app.get(`${BASE}/home`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = typeof req.query.orgId === 'string' && req.query.orgId.length > 0 ? req.query.orgId : undefined;
      const viewParam = typeof req.query.view === 'string' ? req.query.view : 'all';
      if (!isHomeView(viewParam)) throw new OpenwopError('validation_error', `view must be one of ${HOME_VIEWS.join(', ')}.`, 400, { view: viewParam });
      const view: HomeView = viewParam;
      const counts: Record<HomeView, number> = { all: 0, 'in-progress': 0, live: 0, archived: 0 };
      const tenantId = tenantOf(req);
      const readable = new Map<string, boolean>();
      const mayRead = async (id: string): Promise<boolean> => {
        let ok = readable.get(id);
        if (ok === undefined) { ok = await hasOrgScope(req, id, 'workspace:read'); readable.set(id, ok); }
        return ok;
      };
      const isEnabled = attentionFeatureOn(req);
      const [all, waiting, attention] = await Promise.all([
        listCampaigns(tenantId, orgId), waitingByCampaign(req),
        // ADR 1154 P6 — "Needs you" items owned by sibling features (client
        // requests), read through each owner's own access predicate.
        readCampaignAttention({ req, tenantId, ...(orgId ? { orgId } : {}) }, isEnabled),
      ]);
      let briefs: Map<string, CampaignBrief> | 'unknown';
      try { briefs = new Map((await listBriefs(tenantId, orgId)).map((b) => [b.id, b])); } catch { briefs = 'unknown'; }

      const campaigns = [];
      const claimed = new Set<string>();
      for (const c of all) {
        if (c.briefId) claimed.add(c.briefId);
        if (!(await mayRead(c.orgId))) continue;
        const views = homeViewsOf(c.status);
        for (const v of views) counts[v] += 1;
        if (!views.includes(view)) continue;
        const stored = !c.briefId ? null : briefs === 'unknown' ? 'unknown' : briefs.get(c.briefId) ?? null;
        // Same read as the workspace: a marker counts only while its run waits (ADR 1020 D8).
        const brief: ProgressInputs['brief'] = stored && stored !== 'unknown' ? await withLiveKernelReview(stored, deps.storage) : stored;
        const waitingHere = waiting === 'unknown' ? 'unknown' : waiting.get(c.id) ?? 0;
        // A run is read only for a channel noted as unsettled while nothing waits:
        // one rejected before rejections were recorded, or one still drafting.
        const p = foldProgress({ campaign: await withRejectedChannels(c, waitingHere), brief, waiting: waitingHere });
        campaigns.push({
          id: c.id, orgId: c.orgId, name: c.name, status: c.status, objective: c.objective, updatedAt: c.updatedAt,
          current: p.current, next: p.next, steps: p.steps.map((s) => ({ step: s.step, state: s.state, ...(s.reason ? { reason: s.reason } : {}) })),
          waiting: p.steps.find((s) => s.step === 'review')?.waiting ?? null,
          goalSet: Boolean(c.goal),
        });
      }
      const briefsWithoutCampaign = [];
      if (briefs !== 'unknown') {
        for (const b of briefs.values()) {
          if (claimed.has(b.id) || !(await mayRead(b.orgId))) continue;
          briefsWithoutCampaign.push({ briefId: b.id, orgId: b.orgId, name: b.name, status: b.status, updatedAt: b.updatedAt });
        }
      }
      res.json({
        home: {
          campaigns,
          // A brief with no campaign is work not started: it belongs to "All" and
          // "In progress", never to the live or archived lists.
          briefsWithoutCampaign: view === 'all' || view === 'in-progress' ? briefsWithoutCampaign : [],
          view,
          counts,
          // `unknown` is said, never shown as zero.
          sections: { briefs: briefs === 'unknown' ? 'unknown' : 'ok', waiting: waiting === 'unknown' ? 'unknown' : 'ok' },
          attention,
        },
      });
    } catch (err) { next(err); }
  });

  // ADR-1307 D6 — the home's "Needs you" section on its own, for the one inbox. Each
  // source keeps its own access rule; nothing is stored or listed twice. `?source=<key>`
  // reads one source and runs no other.
  app.get(`${BASE}/attention`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const isEnabled = attentionFeatureOn(req);
      const { source } = req.query;
      if (source !== undefined && (typeof source !== 'string' || !campaignAttentionKeys().includes(source))) {
        throw new OpenwopError('validation_error', '`source` must name one attention source.', 400, { field: 'source', sources: campaignAttentionKeys() });
      }
      res.json({ attention: await readCampaignAttention({ req, tenantId: tenantOf(req) }, isEnabled, source === undefined ? {} : { source }) });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/campaigns/:campaignId/versions`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      res.json({ versions: await listCampaignVersions(tenantOf(req), campaign.id) });
    } catch (err) { next(err); }
  });

  // Ad dispatch state (campaign gap plan §5B B5) — the adapter's fork-stable
  // idempotency ledger, scoped by the campaign's brief. Read-only; ids +
  // platform state only (never a token or creative bytes).
  app.get(`${BASE}/campaigns/:campaignId/dispatches`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      // ADR 0941 P2 — by campaign (and its org); legacy rows by the campaign's brief.
      const dispatches = await listCampaignDispatchRecords(tenantOf(req), campaign.orgId, campaign.id, campaign.briefId);
      // ADR 0571 D4 — each row carries the last delivery status this app asked for
      // (Go Live, a spend cap, an operator), so the chip stops claiming the
      // dispatch-time "paused" forever. Absent: never changed since dispatch.
      const requested = await getDeliveryRequests(tenantOf(req), campaign.orgId, dispatches);
      res.json({ dispatches: dispatches.map((d) => {
        const r = requested.get(`${d.platform}:${d.platformCampaignId}`);
        return r ? { ...d, requested: r } : d;
      }) });
    } catch (err) { next(err); }
  });

  // ADS-08 — who changed this campaign's ads, when, and from what to what. Read
  // from the audit rows the ad writers already leave; same access as the dispatches.
  app.get(`${BASE}/campaigns/:campaignId/ad-changes`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      const dispatches = await listCampaignDispatchRecords(tenantOf(req), campaign.orgId, campaign.id, campaign.briefId);
      res.json(await listCampaignAdChanges(deps.storage, tenantOf(req), campaign.orgId, dispatches));
    } catch (err) { next(err); }
  });

  // ADR 0942 P0 — the campaign's autonomy override. AND-gated: the parent toggle,
  // then the `campaign-orchestration.autonomy` sub-toggle (ADR 0941 D5). D9
  // authority: any change that is not provably at least as strict as BOTH the
  // policy in force and the client default needs `host:members:manage` on the
  // campaign's client org; a tighten needs `workspace:write`.
  const loosenNeedsOrgAdmin = (req: Request, orgId: string) => async (loosened: string[]): Promise<void> => {
    if (loosened.length === 0 || (await hasOrgScope(req, orgId, 'host:members:manage'))) return;
    throw new OpenwopError('forbidden_scope', 'Only an admin of this client can loosen its autonomy policy.', 403, {
      requiredScope: 'host:members:manage', orgId, reason: 'loosen_requires_admin', loosened,
    });
  };

  app.get(`${BASE}/campaigns/:campaignId/autonomy`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
      // ADR 0942 P6 — the access predicate the Strategist's get-autonomy tool shares.
      const subject = actingUserOf(req);
      const found = await readableCampaignAutonomy(tenantOf(req), subject ? { subject } : { tenantPrincipal: true }, req.params.campaignId);
      if (!found) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      res.json(found.view);
    } catch (err) { next(err); }
  });

  app.put(`${BASE}/campaigns/:campaignId/autonomy`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const { input, ifMatch } = parsePolicyBody(req.body);
      const result = await applyPolicyChange({
        tenantId: tenantOf(req), orgId: campaign.orgId, campaignId: campaign.id,
        input, ...(ifMatch !== undefined ? { ifMatch } : {}), actor: actingUserOf(req) ?? 'unknown',
        authorize: loosenNeedsOrgAdmin(req, campaign.orgId),
      });
      res.json({ ...(await describePolicy(tenantOf(req), campaign.orgId, campaign.id)), direction: result.direction, loosened: result.loosened });
    } catch (err) { next(err); }
  });

  // Drop the override: the client default applies again (same D9 authority rule).
  // ── ADR 0942 P4b — veto windows. Who may veto is the record's FROZEN notify
  // spec, resolved on the client org (a policy edit mid-window changes nothing);
  // a non-recipient sees nothing. Vetoing is the safe direction, so the requester
  // may veto too. Session lane only: no MCP tool reaches this.
  const mayVeto = async (tenantId: string, record: VetoRecord, subject: string | undefined): Promise<boolean> => {
    if (!subject) return false;
    // The ELIGIBILITY resolver, not the notification one: the latter answers
    // "broadcast" (null) when it cannot map a subject, which must never read as
    // "anyone may veto". A spec naming nobody vetoes nothing (fail closed).
    const eligible = await resolveEligibleApprovers(
      { ...(record.notify.roleRefs ? { approverRoleRefs: record.notify.roleRefs } : {}), ...(record.notify.subjectRefs ? { approverRefs: record.notify.subjectRefs } : {}) },
      { tenantId, ...(record.orgId ? { orgId: record.orgId } : {}) },
    );
    if (eligible.openGate) return false;
    const me = await canonicalReviewerUserId(tenantId, subject);
    for (const s of eligible.subjects) {
      if (s === subject || (await canonicalReviewerUserId(tenantId, s)) === me) return true;
    }
    return false;
  };
  const vetoReader = (req: Request) => { const subject = actingUserOf(req); return subject ? { subject } : { tenantPrincipal: true as const }; };

  app.get(`${BASE}/campaigns/:campaignId/vetoes`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
      const campaign = await readableCampaign(tenantOf(req), vetoReader(req), req.params.campaignId);
      if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      const subject = actingUserOf(req);
      // A window past its deadline is about to be closed by the timer sweep: not
      // listed, so nobody is offered a veto the route would refuse (409).
      const nowMs = Date.now();
      const open = (await listOpenVetoes(tenantOf(req), campaign.id)).filter((r) => Date.parse(r.deadline) > nowMs);
      const windows = [];
      for (const r of open) {
        windows.push({ vetoId: r.vetoId, actionClass: r.actionClass, ruleId: r.ruleId, deadline: r.deadline, runId: r.runId, canVeto: await mayVeto(tenantOf(req), r, subject) });
      }
      res.json({ windows });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/campaigns/:campaignId/vetoes/:vetoId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
      const tenantId = tenantOf(req);
      const campaign = await readableCampaign(tenantId, vetoReader(req), req.params.campaignId);
      const record = campaign ? await getVeto(tenantId, campaign.id, req.params.vetoId) : null;
      const subject = actingUserOf(req);
      if (!campaign || !record || !(await mayVeto(tenantId, record, subject))) {
        throw new OpenwopError('not_found', 'Review window not found.', 404, {});
      }
      const reason = cleanString((req.body as { reason?: unknown } | undefined)?.reason, 500, '').trim();
      const out = await castVeto({ tenantId, campaignId: campaign.id, vetoId: record.vetoId, by: subject!, ...(reason ? { reason } : {}) });
      if (!out.ok) {
        throw new OpenwopError('conflict', out.reason === 'past_deadline' ? 'The review window has ended; the step has run or is running.' : 'This review window is already closed.', 409, { reason: out.reason });
      }
      void appendAudit(tenantId, 'campaign.autonomy.veto', { campaignId: campaign.id, vetoId: record.vetoId, runId: record.runId, actionClass: record.actionClass, ruleId: record.ruleId, actor: subject }).catch(() => undefined);
      res.json({ window: { vetoId: out.record.vetoId, status: out.record.status } });
    } catch (err) { next(err); }
  });

  // ── ADR 0945 × 0942 — ask a person to approve publishing ONE asset at ONE
  // fidelity verdict. The org comes from the asset, never the caller; a foreign,
  // unknown or not-needs-review target is one not-found, and so is a private project's
  // file the caller cannot open. Only an org writer asks.
  app.post(`${BASE}/creative-reviews`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
      const tenantId = tenantOf(req);
      const subject = actingUserOf(req);
      const body = (req.body ?? {}) as { assetId?: unknown; verdictId?: unknown; campaignId?: unknown };
      const assetId = typeof body.assetId === 'string' ? body.assetId : '';
      const verdictId = typeof body.verdictId === 'string' ? body.verdictId : '';
      const asset = assetId ? await getAssetByIdForTenant(tenantId, assetId).catch(() => null) : null;
      if (!subject || !asset?.orgId || !verdictId || !(await hasOrgScope(req, asset.orgId, 'workspace:write'))
        || !(await assetReadFilter(tenantId, callerSubject(req))(asset))) { // ADR 1211 D5.1
        throw new OpenwopError('not_found', 'Review not found.', 404, {});
      }
      const out = await requestCreativeReview({
        tenantId, assetId, verdictId, requestedBy: subject,
        ...(typeof body.campaignId === 'string' && body.campaignId ? { campaignId: body.campaignId } : {}),
      });
      res.status(201).json(out);
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/campaigns/:campaignId/autonomy`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const ifMatch = typeof req.query.ifMatch === 'string' ? req.query.ifMatch : undefined;
      const result = await clearCampaignOverride({
        tenantId: tenantOf(req), orgId: campaign.orgId, campaignId: campaign.id,
        ...(ifMatch !== undefined ? { ifMatch } : {}), actor: actingUserOf(req) ?? 'unknown',
        authorize: loosenNeedsOrgAdmin(req, campaign.orgId),
      });
      res.json({ ...(await describePolicy(tenantOf(req), campaign.orgId, campaign.id)), removed: result.removed, direction: result.direction, loosened: result.loosened });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/campaigns/:campaignId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const actor = actingUserOf(req);
      // `keepRunning=meta:123,google:456` — the ads the person accepts will keep running.
      const keepRunning = typeof req.query.keepRunning === 'string' ? req.query.keepRunning.split(',').filter(Boolean) : [];
      const { adsMayBeRunning } = await deleteCampaignStoppingAds({ storage: deps.storage }, { tenantId: tenantOf(req), campaignId: campaign.id, keepRunning, ...(actor ? { actor } : {}) });
      res.json({ deleted: true, campaignId: campaign.id, adsMayBeRunning });
    } catch (err) { next(err); }
  });
}
