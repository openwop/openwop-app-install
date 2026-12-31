/**
 * Campaign Intelligence routes (ADR 0160) — host-extension under
 * /v1/host/openwop-app/campaign-intel/*. Budget recommendations + forecast over
 * the performance store (ADR 0159). Toggle + accessControl gated, fail-closed.
 *
 * @see docs/adr/0160-campaign-studio-intelligence.md
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { type Scope } from '../../host/accessControlService.js';
import { requireFeatureEnabled, requireString } from '../featureRoute.js';
import { listRecords } from '../campaign-connectors/performanceService.js';
import type { AdPlatform } from '../../host/adsAdapter.js';
import { planBudget, parseBudgetLimits, scenarioShift, parseSplits, compareSplits, detectAnomalies, funnelByPlatform, topBottomPerformers, type BudgetLimit } from './budgetPlanner.js';
import { saveBudgetPlan, saveForecast, listPredictions } from './predictions.js';

/** ADR 1305 D1 — the parsed limits as a goal fragment (absent when none were sent). */
const limitsOf = (v: unknown): { limits?: BudgetLimit[] } => { const limits = parseBudgetLimits(v); return limits ? { limits } : {}; };
import { optimizeBudget, forecastCampaigns, recommendCampaigns } from './intelligence.js';
import { buildAttribution, buildModelReport, landingByCampaign, loadAttributionContext } from './attribution.js';
import { getAttributionSettings, parseAttributionSettings, setAttributionSettings, resolveReadModel, MULTI_TOUCH_TOGGLE } from './attributionSettings.js';
import { isAttributionModel, ATTRIBUTION_MODELS, type AttributionModel } from './attributionModels.js';
import { readCampaignRevenue } from './campaignRevenue.js';
import { buildReconciliation } from './reconciliation.js';
import { buildAdMap } from './adMap.js';
import { readCustomerCohorts, COHORT_BASES, isValidTimeZone, type CohortBasis } from './customerCohorts.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { buildPacing } from './pacing.js';
import { listCaps, getCap, createCap, setCapLimit, deleteCap, getCapState, pauseMarketingCampaign } from './spendCaps.js';
import { deleteAlias, getUtmPolicy, lintUrls, listAliases, parseUtmPolicy, setAlias, setUtmPolicy } from './utmGovernance.js';
import { listPlans, applyReallocation, recordRouteApply, proposeReallocation, reallocationApprovers } from './reallocation.js';

const TOGGLE_ID = 'campaign-intel';
const LABEL = 'Campaign Intelligence';

const tenantOf = (req: Request): string => req.tenantId ?? 'default';
const actingUserOf = (req: Request): string | undefined => req.userId ?? req.principal?.principalId;

/** The adapter's dispatchable platforms — exhaustive by construction (the
 *  `Record<AdPlatform, true>` fails to compile if the adapter union drifts),
 *  so `/recommendations/apply` validates against the REAL canonical set
 *  instead of casting an arbitrary string into the union. */
const APPLY_PLATFORM_SET: Record<AdPlatform, true> = { meta: true, google: true, tiktok: true, linkedin: true };
const APPLY_PLATFORMS = Object.keys(APPLY_PLATFORM_SET) as AdPlatform[];

// The org-scope predicate lives in ./orgScope.ts (shared with the chat tools
// and the alert audience); re-exported for existing importers.
export { orgScopeGranted } from './orgScope.js';

import { orgScopeGranted } from './orgScope.js';

async function requireOrgScopeFor(req: Request, orgId: string, scope: Scope): Promise<void> {
  if (!(await orgScopeGranted(tenantOf(req), actingUserOf(req), orgId, scope))) {
    throw new OpenwopError('forbidden_scope', `Missing required scope: ${scope}`, 403, { requiredScope: scope, orgId });
  }
}

/** ADR 1154 D7 — the optional `?campaignId=` of a per-campaign read (the
 *  `/budget` precedent). A filter applied AFTER the org check and the org-scoped
 *  read, so it only narrows: another client's campaign id matches nothing. */
const campaignIdQuery = (req: Request): string | undefined =>
  (typeof req.query.campaignId === 'string' && req.query.campaignId.length > 0 ? req.query.campaignId : undefined);

/** ADR 1305 D5 — the advice read, shared by the route and the chat tool. A target cost
 *  per conversion, when given, must be a positive number of minor units. */
export async function adviceFor(tenantId: string, orgId: string, targetCpaMinor: unknown): Promise<ReturnType<typeof recommendCampaigns>> {
  let target: number | undefined;
  if (targetCpaMinor !== undefined && targetCpaMinor !== '') {
    const x = Number(targetCpaMinor);
    if (!Number.isFinite(x) || x <= 0) throw new OpenwopError('validation_error', '`targetCpaMinor` MUST be a positive number.', 400, { field: 'targetCpaMinor' });
    target = Math.round(x);
  }
  const [records, caps, ctx] = await Promise.all([listRecords(tenantId, orgId), listCaps(tenantId, orgId), loadAttributionContext(tenantId, orgId)]);
  const states = await Promise.all(caps.map(async (c) => ({ cap: c, state: await getCapState(c) })));
  const near = states.filter(({ state }) => state?.status === 'near' || state?.status === 'breached');
  return recommendCampaigns(records, {
    ...(target !== undefined ? { targetCpaMinor: target } : {}),
    capNear: {
      client: near.some(({ cap }) => cap.scope.kind === 'client'),
      campaignIds: new Set(near.flatMap(({ cap }) => (cap.scope.kind === 'campaign' ? [cap.scope.campaignId] : []))),
    },
    landing: landingByCampaign(ctx),
  });
}

export function registerCampaignIntelRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/campaign-intel';

  app.get(`${BASE}/budget`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const campaignId = typeof req.query.campaignId === 'string' && req.query.campaignId.length > 0 ? req.query.campaignId : undefined;
      const records = await listRecords(tenantOf(req), orgId, campaignId);
      res.json(optimizeBudget(records));
    } catch (err) { next(err); }
  });

  // ADR 0357 P1 — the goal-based budget engine ("$X → N conversions"):
  // deterministic feasibility + efficiency-weighted allocation + pacing +
  // confidence, plus optional scenario shifts. Money math is never LLM-made.
  app.post(`${BASE}/plan-budget`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as { orgId?: unknown; totalBudgetMinor?: unknown; targetConversions?: unknown; horizonDays?: unknown; platforms?: unknown; limits?: unknown; scenario?: unknown; splits?: unknown };
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const n = (v: unknown, field: string): number => {
        const x = Number(v);
        if (!Number.isFinite(x) || x <= 0) throw new OpenwopError('validation_error', `\`${field}\` MUST be a positive number.`, 400, { field });
        return Math.floor(x);
      };
      const records = await listRecords(tenantOf(req), orgId);
      const horizonDays = n(body.horizonDays, 'horizonDays');
      const plan = planBudget(records, {
        totalBudgetMinor: n(body.totalBudgetMinor, 'totalBudgetMinor'),
        targetConversions: n(body.targetConversions, 'targetConversions'),
        horizonDays,
        ...(Array.isArray(body.platforms) ? { platforms: body.platforms.filter((x): x is string => typeof x === 'string') } : {}),
        ...limitsOf(body.limits),
      });
      const sc = body.scenario as { from?: unknown; to?: unknown; pct?: unknown } | undefined;
      const scenario = sc && typeof sc.from === 'string' && typeof sc.to === 'string' && typeof sc.pct === 'number'
        ? scenarioShift(plan, sc.from, sc.to, sc.pct, horizonDays) : undefined;
      // ADR 1305 P3 — splits the caller names, worked out side by side on the same model.
      const comparison = body.splits !== undefined ? compareSplits(plan, horizonDays, parseSplits(body.splits, plan)) : undefined;
      res.json({ plan, ...(scenario ? { scenario } : {}), ...(comparison ? { comparison } : {}) });
    } catch (err) { next(err); }
  });

  // ADR 1305 D3/D4 — save the plan or forecast the server computes NOW from the
  // client's records (a caller never sends a result), and list them with how each
  // finished forecast did. Saving needs write on the client; reading, read.
  app.post(`${BASE}/predictions`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as { orgId?: unknown; kind?: unknown; campaignId?: unknown; goal?: unknown; horizonDays?: unknown };
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const campaignId = typeof body.campaignId === 'string' && body.campaignId.length > 0 ? body.campaignId : undefined;
      const days = (v: unknown, field: string): number => {
        const x = Number(v);
        if (!Number.isInteger(x) || x < 1 || x > 366) throw new OpenwopError('validation_error', `\`${field}\` MUST be a whole number of days from 1 to 366.`, 400, { field });
        return x;
      };
      const opts = { ...(campaignId ? { campaignId } : {}), now: new Date() };
      const actor = actingUserOf(req);
      // The scope check above already refused a request with no person; this narrows it.
      if (!actor) throw new OpenwopError('forbidden_scope', 'Missing required scope: workspace:write', 403, { requiredScope: 'workspace:write', orgId });
      if (body.kind === 'budget-plan') {
        const g = (body.goal ?? {}) as { totalBudgetMinor?: unknown; targetConversions?: unknown; horizonDays?: unknown; limits?: unknown };
        const pos = (v: unknown, field: string): number => {
          const x = Number(v);
          if (!Number.isSafeInteger(x) || x <= 0) throw new OpenwopError('validation_error', `\`goal.${field}\` MUST be a positive whole number.`, 400, { field: `goal.${field}` });
          return x;
        };
        const prediction = await saveBudgetPlan(tenantOf(req), orgId, actor, {
          totalBudgetMinor: pos(g.totalBudgetMinor, 'totalBudgetMinor'),
          targetConversions: pos(g.targetConversions, 'targetConversions'),
          horizonDays: days(g.horizonDays, 'goal.horizonDays'),
          ...limitsOf(g.limits),
        }, opts);
        res.status(201).json({ prediction });
        return;
      }
      if (body.kind === 'forecast') {
        const prediction = await saveForecast(tenantOf(req), orgId, actor, days(body.horizonDays ?? 30, 'horizonDays'), opts);
        res.status(201).json({ prediction });
        return;
      }
      throw new OpenwopError('validation_error', '`kind` MUST be "budget-plan" or "forecast".', 400, { field: 'kind' });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/predictions`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const kind = req.query.kind === 'budget-plan' || req.query.kind === 'forecast' ? req.query.kind : undefined;
      const campaignId = campaignIdQuery(req);
      res.json(await listPredictions(tenantOf(req), orgId, { ...(campaignId ? { campaignId } : {}), ...(kind ? { kind } : {}), now: new Date() }));
    } catch (err) { next(err); }
  });

  // ADR 0357 P2 — rolling-stats anomalies (|z|≥3, min 7 points per series).
  app.get(`${BASE}/anomalies`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      res.json({ anomalies: detectAnomalies(await listRecords(tenantOf(req), orgId, campaignIdQuery(req))) });
    } catch (err) { next(err); }
  });

  // ADR 0357 P4 — funnel + top/bottom performer read models.
  app.get(`${BASE}/overview`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const records = await listRecords(tenantOf(req), orgId, campaignIdQuery(req));
      res.json({ funnel: funnelByPlatform(records), performers: topBottomPerformers(records) });
    } catch (err) { next(err); }
  });

  // ADR 0357 P3 — apply a budget recommendation through the EXISTING governed
  // write path: ctx-equivalent adsAdapter.updateBudget behind the spend gate
  // (threshold → requires_approval; policy-disabled → refused). One-click UX,
  // ZERO new write paths — the outcome (incl. approvalId) returns verbatim.
  app.post(`${BASE}/recommendations/apply`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as { orgId?: unknown; platform?: unknown; adAccountId?: unknown; campaignId?: unknown; dailyBudgetMinor?: unknown; dryRun?: unknown };
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const platformRaw = requireString(body.platform, 'platform');
      if (!(APPLY_PLATFORMS as readonly string[]).includes(platformRaw)) {
        throw new OpenwopError('validation_error', `\`platform\` must be one of: ${APPLY_PLATFORMS.join(', ')}.`, 400, { field: 'platform' });
      }
      const platform = platformRaw as AdPlatform;
      const budget = Number(body.dailyBudgetMinor);
      if (!Number.isFinite(budget) || budget <= 0) throw new OpenwopError('validation_error', '`dailyBudgetMinor` MUST be a positive number.', 400, { field: 'dailyBudgetMinor' });
      const { makeAdsAdapter } = await import('../../host/adsAdapter.js');
      const { hostExtStorage } = await import('../../host/hostExtPersistence.js');
      const { randomUUID } = await import('node:crypto');
      const adapter = makeAdsAdapter({
        storage: hostExtStorage(), tenantId: tenantOf(req), runId: `hostext:intel-apply:${randomUUID()}`,
        ...(actingUserOf(req) ? { actingUserId: actingUserOf(req) as string } : {}), orgId,
      });
      const op = { platform, adAccountId: requireString(body.adAccountId, 'adAccountId'), campaignId: requireString(body.campaignId, 'campaignId'), dailyBudgetMinor: Math.floor(budget) };
      // ADR 1022 (CP71CD-1) — the campaign must be THIS org's, not only the
      // caller's org check: one agency token reaches every client's accounts.
      // Same 404 for "absent" and "another org's".
      const { orgOwnsAdCampaign } = await import('./adOwnership.js');
      if (!(await orgOwnsAdCampaign(tenantOf(req), orgId, op))) throw new OpenwopError('not_found', 'No such campaign in this organization.', 404);
      const result = await adapter.updateBudget({ ...op, ...(body.dryRun === true ? { dryRun: true } : {}) });
      // ADR 0952 D3 / finding P3 — the outcome stamps back into the plan store.
      await recordRouteApply(tenantOf(req), orgId, actingUserOf(req), op, result);
      // ADR 1022 D5 — a spend cap (or an unreadable budget under one) refused
      // the change: a conflict with the org's money policy, not a success.
      const capRefused = result.outcome === 'failed' && (/^cap_/.test(result.error) || result.error === 'budget_unreadable');
      res.status(capRefused ? 409 : 200).json(result);
    } catch (err) { next(err); }
  });

  // C5 (ADR 0219) — the last-click attribution join, computed at read time.
  app.get(`${BASE}/attribution`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const report = await buildAttribution(tenantOf(req), orgId);
      // ADR 1154 D7 — `?campaignId=` narrows the per-campaign ROWS only, after the
      // whole org's join, so a shared join key is still attributed exactly as in
      // the org report. The org-level sections (unattributed, email) are unchanged.
      const campaignId = campaignIdQuery(req);
      res.json(campaignId ? { ...report, rows: report.rows.filter((r) => r.campaignId === campaignId) } : report);
    } catch (err) { next(err); }
  });

  // C7 (ADR 0220) — pacing report (pure read; alerts ride the scheduled chain).
  app.get(`${BASE}/pacing`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const report = await buildPacing(tenantOf(req), orgId);
      // ADR 1154 D7 (follow-up 2026-12-23) — `?campaignId=` narrows the
      // per-campaign ROWS only, after the client-wide read, as on /attribution;
      // `unplanned` stays the client's count.
      const campaignId = campaignIdQuery(req);
      res.json(campaignId ? { ...report, rows: report.rows.filter((r) => r.campaignId === campaignId) } : report);
    } catch (err) { next(err); }
  });

  // ADR 0952 D2 — hard spend caps. Reading needs workspace:read; creating or
  // LOWERING a cap needs workspace:write (it only ever stops spend). RAISING or
  // deleting one lets more money out, so until ADR 0952 P4 routes it through the
  // ADR 0942 gate it needs the org admin scope (host:org:manage).
  app.get(`${BASE}/caps`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const caps = await listCaps(tenantOf(req), orgId);
      res.json({ caps: await Promise.all(caps.map(async (cap) => ({ ...cap, state: await getCapState(cap) }))) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/caps`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const actor = actingUserOf(req);
      if (!actor) throw new OpenwopError('unauthenticated', 'A signed-in caller is required.', 401);
      res.status(201).json(await createCap(tenantOf(req), orgId, body, actor));
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/caps/:capId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as { orgId?: unknown; limitMinor?: unknown; version?: unknown };
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const cap = await getCap(tenantOf(req), orgId, String(req.params.capId));
      if (!cap) throw new OpenwopError('not_found', 'Spend cap not found.', 404);
      const limit = Number(body.limitMinor);
      await requireOrgScopeFor(req, orgId, Number.isFinite(limit) && limit > cap.limitMinor ? 'host:org:manage' : 'workspace:write');
      res.json(await setCapLimit(cap, body.limitMinor, body.version));
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/caps/:capId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const cap = await getCap(tenantOf(req), orgId, String(req.params.capId));
      if (!cap) throw new OpenwopError('not_found', 'Spend cap not found.', 404);
      await requireOrgScopeFor(req, orgId, 'host:org:manage');
      await deleteCap(cap);
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ADR 0952 D3 — reallocation plans (the reallocate chain's proposals and the
  // one-click route's stamp-backs). Applying an APPROVED plan uses the caller's
  // ad connections and needs workspace:write; the approval is the spend gate.
  app.get(`${BASE}/reallocations`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const campaignId = campaignIdQuery(req);
      const plans = await listPlans(tenantOf(req), orgId);
      res.json({ plans: campaignId ? plans.filter((p) => p.campaignId === campaignId) : plans });
    } catch (err) { next(err); }
  });

  // ADR 0952 D4 — the two staged alert actions a person confirms on the page.
  // Propose: ONE plan + ONE approval, no budget changes (workspace:write: it reads
  // live budgets through the caller's ad connections and opens an approval).
  app.post(`${BASE}/reallocations/propose`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString((req.body ?? {}).orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const actor = actingUserOf(req);
      if (!actor) throw new OpenwopError('unauthenticated', 'A signed-in caller is required.', 401);
      const { makeAdsAdapter } = await import('../../host/adsAdapter.js');
      const { hostExtStorage } = await import('../../host/hostExtPersistence.js');
      const { randomUUID } = await import('node:crypto');
      const runId = `hostext:realloc-propose:${randomUUID()}`;
      const adapter = makeAdsAdapter({ storage: hostExtStorage(), tenantId: tenantOf(req), runId, actingUserId: actor, orgId });
      // ADR 1022 CP71WF-23 — name the client's approvers so the proposer cannot
      // approve it. No run carries a policy here (a host lane), so the client
      // org's owner or admin decides.
      const out = await proposeReallocation(adapter, tenantOf(req), orgId, {
        runId, actor, bindApproval: reallocationApprovers({ tenantId: tenantOf(req), orgId, requester: actor }),
      });
      res.json(out.outcome === 'no_change' ? out : { outcome: 'proposed', plan: out.plan });
    } catch (err) { next(err); }
  });

  // Pause: every platform campaign of one MarketingCampaign. Ungated (the safe
  // direction), workspace:write, the caller's ad connections.
  app.post(`${BASE}/pause`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as { orgId?: unknown; campaignId?: unknown };
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const actor = actingUserOf(req);
      if (!actor) throw new OpenwopError('unauthenticated', 'A signed-in caller is required.', 401);
      const campaignId = requireString(body.campaignId, 'campaignId');
      const { makeAdsAdapter } = await import('../../host/adsAdapter.js');
      const { hostExtStorage } = await import('../../host/hostExtPersistence.js');
      const adapter = makeAdsAdapter({ storage: hostExtStorage(), tenantId: tenantOf(req), runId: `hostext:intel-pause:${campaignId}`, actingUserId: actor, orgId });
      const out = await pauseMarketingCampaign(adapter, tenantOf(req), orgId, campaignId);
      if (!out) throw new OpenwopError('not_found', 'Campaign not found in this org.', 404);
      res.json({ results: out });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/reallocations/:planId/apply`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString((req.body ?? {}).orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const actor = actingUserOf(req);
      if (!actor) throw new OpenwopError('unauthenticated', 'A signed-in caller is required.', 401);
      const { makeAdsAdapter } = await import('../../host/adsAdapter.js');
      const { hostExtStorage } = await import('../../host/hostExtPersistence.js');
      const adapter = makeAdsAdapter({ storage: hostExtStorage(), tenantId: tenantOf(req), runId: `hostext:realloc-apply:${String(req.params.planId)}`, actingUserId: actor, orgId });
      const out = await applyReallocation(adapter, tenantOf(req), orgId, String(req.params.planId));
      if (out.outcome === 'not_found') throw new OpenwopError('not_found', 'Reallocation plan not found.', 404);
      res.json({ outcome: out.outcome, plan: out.plan, ...(out.outcome === 'requires_approval' ? { approvalId: out.approvalId } : {}) });
    } catch (err) { next(err); }
  });

  // ADR 1305 D5 — advice per campaign, by rule, with the evidence each rule read.
  // Read access on the client; the figures and the choice are the rule's.
  app.get(`${BASE}/advice`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      res.json(await adviceFor(tenantOf(req), orgId, req.query.targetCpaMinor));
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/forecast`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const campaignId = typeof req.query.campaignId === 'string' && req.query.campaignId.length > 0 ? req.query.campaignId : undefined;
      const records = await listRecords(tenantOf(req), orgId, campaignId);
      res.json({ forecasts: forecastCampaigns(records) });
    } catch (err) { next(err); }
  });

  // ── ADR 0956 D5 — UTM governance (per client org) ──
  const ORG = `${BASE}/orgs/:orgId`;
  const userOrUnknown = (req: Request): string => actingUserOf(req) ?? 'unknown';
  /** Whether this caller may change the rules and aliases: the SAME predicate the
   *  PUT/DELETE routes enforce, sent on the reads so the screen can say "view only"
   *  before someone types. Presentation only; the writes still check. */
  const canEditUtm = (req: Request, orgId: string): Promise<boolean> => orgScopeGranted(tenantOf(req), actingUserOf(req), orgId, 'workspace:write');

  app.get(`${ORG}/utm-policy`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      res.json({ ...(await getUtmPolicy(tenantOf(req), req.params.orgId)), canEdit: await canEditUtm(req, req.params.orgId) });
    } catch (err) { next(err); }
  });

  app.put(`${ORG}/utm-policy`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const expected = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion) ? body.expectedVersion : NaN;
      if (Number.isNaN(expected)) throw new OpenwopError('validation_error', 'expectedVersion is required (0 when no policy is saved yet).', 400, { field: 'expectedVersion' });
      const row = await setUtmPolicy(tenantOf(req), req.params.orgId, parseUtmPolicy(body), expected, userOrUnknown(req));
      res.json({ policy: row.policy, version: row.version, isDefault: false });
    } catch (err) { next(err); }
  });

  // The linter as a read: which of these links break the org's policy.
  app.post(`${ORG}/utm-lint`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      const urls = (req.body ?? {}).urls;
      if (!Array.isArray(urls) || urls.length === 0 || urls.length > 100 || !urls.every((u) => typeof u === 'string' && u.length <= 4096)) {
        throw new OpenwopError('validation_error', 'urls must be a list of 1–100 links.', 400, { field: 'urls' });
      }
      res.json(await lintUrls(tenantOf(req), req.params.orgId, urls as string[]));
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/utm-aliases`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      res.json({ aliases: await listAliases(tenantOf(req), req.params.orgId), canEdit: await canEditUtm(req, req.params.orgId) });
    } catch (err) { next(err); }
  });

  // A person confirms a mapping; an agent never writes one (no tool).
  app.put(`${ORG}/utm-aliases`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      res.json({ alias: await setAlias(tenantOf(req), req.params.orgId, body.utmCampaign, body.campaignId, userOrUnknown(req)) });
    } catch (err) { next(err); }
  });

  // ── ADR 0956 D1/D2 — attribution settings + the multi-touch model report ──
  app.get(`${ORG}/attribution-settings`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      res.json(await getAttributionSettings(tenantOf(req), req.params.orgId));
    } catch (err) { next(err); }
  });

  app.put(`${ORG}/attribution-settings`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const expected = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion) ? body.expectedVersion : NaN;
      if (Number.isNaN(expected)) throw new OpenwopError('validation_error', 'expectedVersion is required (0 when no settings are saved yet).', 400, { field: 'expectedVersion' });
      const saved = await setAttributionSettings(tenantOf(req), req.params.orgId, parseAttributionSettings(body), expected, userOrUnknown(req));
      res.json({ ...saved, isDefault: false });
    } catch (err) { next(err); }
  });

  // One model at a time, every model beside it; modelled web credit only.
  app.get(`${ORG}/attribution/models`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireFeatureEnabled(req, MULTI_TOUCH_TOGGLE, 'Multi-touch attribution');
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      const raw = req.query.model;
      if (raw !== undefined && !isAttributionModel(raw)) {
        throw new OpenwopError('validation_error', `model must be one of: ${ATTRIBUTION_MODELS.join(', ')}.`, 400, { field: 'model' });
      }
      res.json(await buildModelReport(tenantOf(req), req.params.orgId, isAttributionModel(raw) ? raw : undefined));
    } catch (err) { next(err); }
  });

  // ── ADR 0956 D6 — reconciliation + AdMap. Last click unless the multi-touch
  // sub-toggle is on; the report names the model it used either way. ──
  const modelFor = (req: Request): Promise<AttributionModel | undefined> => resolveReadModel(tenantOf(req), actingUserOf(req), req.query.model);

  app.get(`${ORG}/reconciliation`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      res.json(await buildReconciliation(tenantOf(req), req.params.orgId, await modelFor(req)));
    } catch (err) { next(err); }
  });

  // ADR 1296 (CRM-13) — won, lost and open deals per campaign. Deals are read as
  // the caller, so a total never contains a deal the CRM list hides from them.
  app.get(`${ORG}/revenue`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      res.json(await readCampaignRevenue({ tenantId: tenantOf(req), orgId: req.params.orgId, viewerSubject: actingUserOf(req), model: await modelFor(req) }));
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/admap`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      res.json(await buildAdMap(tenantOf(req), req.params.orgId, await modelFor(req)));
    } catch (err) { next(err); }
  });

  // ── ADR 1343 D3/D4 (ANL-12) — customer cohorts and observed lifetime value. ──
  // Read at request time from orders; commerce off answers `unavailable`, never
  // an empty table that would read as "no customers".
  app.get(`${ORG}/cohorts`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:read');
      const basis = req.query.basis ?? 'purchase';
      if (typeof basis !== 'string' || !(COHORT_BASES as readonly string[]).includes(basis)) {
        throw new OpenwopError('validation_error', `basis must be one of: ${COHORT_BASES.join(', ')}.`, 400, { field: 'basis' });
      }
      const tz = req.query.tz ?? 'UTC';
      if (typeof tz !== 'string' || tz.length > 64 || !isValidTimeZone(tz)) {
        throw new OpenwopError('validation_error', 'tz must be an IANA time zone.', 400, { field: 'tz' });
      }
      const source = req.query.source;
      if (source !== undefined && (typeof source !== 'string' || source.length > 64)) {
        throw new OpenwopError('validation_error', 'source must be a channel name of at most 64 characters.', 400, { field: 'source' });
      }
      const commerce = await resolveOne('commerce', { tenantId: tenantOf(req) });
      if (!commerce?.enabled) { res.json({ status: 'unavailable', reason: 'commerce_off' }); return; }
      res.json({ status: 'ok', ...(await readCustomerCohorts(tenantOf(req), req.params.orgId, { basis: basis as CohortBasis, timeZone: tz, ...(source ? { source } : {}) })) });
    } catch (err) { next(err); }
  });

  app.delete(`${ORG}/utm-aliases/:utmCampaign`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      await requireOrgScopeFor(req, req.params.orgId, 'workspace:write');
      const deleted = await deleteAlias(tenantOf(req), req.params.orgId, req.params.utmCampaign, userOrUnknown(req));
      if (!deleted) throw new OpenwopError('not_found', 'Alias not found.', 404, {});
      res.json({ deleted: true });
    } catch (err) { next(err); }
  });
}
