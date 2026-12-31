/**
 * Funnels routes (ADR 0294 / Funnel A, Phase 1). Authed operator surface under
 * `/v1/host/openwop-app/funnels/orgs/:orgId` (toggle `funnels` + `authorizeOrgScope`;
 * read = workspace:read, write = workspace:write; tenant+org IDOR-guarded in the
 * service). The PUBLIC serving surface is Phase 2 — nothing here is anonymous.
 */
import type { Request, Response } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { authorizeOrgScope, publicBaseUrl } from '../featureRoute.js';
import { forwardedPlanExemption, planExemptScopeOfRequest } from '../../host/operatorPlanExemption.js';
import { runnableBlueprints, FILLED_BY_GENERATE } from './blueprints.js';
import { generateFunnelFromBlueprint } from './generateService.js';
import { resolveServerOutcome, stepAnswers } from './stepOutcome.js';
import { servedStep, visitorFacts } from './routingFacts.js';
import { answerFieldsOnStep } from './stepForms.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import { ownerPublicRuntimeLapsed } from '../../host/publicLapse.js';
import { getOrg } from '../../host/accessControlService.js';
import { consentTokenHeaderOf, visitorAnalyticsAllowed, visitorConsentContextOf } from '../consent/visitorConsent.js';
import { collectEvent } from '../cdp/collectService.js';
import { deviceClassOf } from '../../host/traffic/botTraffic.js';
import { cleanHost, heatSourceOf } from '../../host/traffic/heatSource.js';
// Cross-feature, integrator → primitive (the ADR 0330 direction funnels already
// takes in `formsAttributionSink.ts`): funnels reads forms, forms imports no
// destination feature. FORM-FUNNEL-1 — a held submission may not complete a step.
import { isSubmissionHeld } from '../forms/formsService.js';
import { createLogger } from '../../observability/logger.js';
import {
  listFunnels, getFunnel, createFunnel, cloneFunnel, updateFunnel, deleteFunnel,
  publishFunnel, unpublishFunnel, archiveFunnel,
  getPublishedFunnelBySlug, publicFunnelStep, setStepExperiment, stopStepExperiment, SERVER_OUTCOME_KINDS, funnelPublicUrl, publicFunnelHead,
  type Funnel, type PublicFunnelStep,
} from './funnelsService.js';
import { stepExperimentResults, FUNNEL_STATS_PERIOD_DAYS, funnelStatsInPeriod, funnelStatsSince, type FunnelStatsPeriodDays } from './funnelStats.js';
import { getFunnelStats, rebuildFunnelStats, typicalStepTime, FUNNEL_STATS_EVENT_WINDOW, STEP_DEVICES, STEP_SOURCES, stepSplitTotals, type StepDevice, type StepSource, type StepSplitBy } from './funnelStats.js';
import { resolveNextStepVia, STEP_OUTCOMES, type RoutingContext, type StepOutcome } from './funnelRouting.js';
import { funnelStructureProblems } from './funnelStructure.js';
import { funnelTestRun } from './funnelTestRun.js';
import { holdsCmsScope } from '../cms/cmsScope.js';
import { createFromTemplate, isTemplateLocale, listFunnelTemplates } from './templates.js';
import { forgetVisit, keepVisit, readVisit, resumeTarget, type VisitIdentity } from './funnelVisits.js';
import { registerFunnelDocumentRoutes } from './funnelDocument.js';

const log = createLogger('funnels');
const FEATURE = { toggleId: 'funnels', label: 'Funnels' };
const BASE = '/host/openwop-app/funnels/orgs/:orgId';
// Nested under the publishing public prefix — already on PUBLIC_PATH_PREFIXES
// (auth.ts), so anonymous reads pass auth; the per-tenant toggle is the gate.
const PUB = '/host/openwop-app/public/:orgId/funnels';

const MAX_VK = 128;

/** Bounded visitor key (the analytics beacon sessionKey — the ADR 0236 `?vk=`). */
function visitorKey(req: Request): string {
  const vk = typeof req.query.vk === 'string' ? req.query.vk : '';
  return vk.length > 0 && vk.length <= MAX_VK ? vk : '';
}

/** Bounded utm_* extraction from the query string (first 6 keys: the six standard tags). */
function utmParams(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.query)) {
    if (!k.startsWith('utm_') || typeof v !== 'string') continue;
    out[k.slice(4).slice(0, 64)] = v.slice(0, 200);
    if (Object.keys(out).length >= 6) break;
  }
  return out;
}

/** ADR 1322 D3 — how this request's visit arrived, as the step event records it:
 *  the campaign tags (unchanged), the device CLASS read from the user agent, and ONE
 *  source word from the tags and the referring HOST the viewer sends as `ref`. The
 *  agent string and the host are read here and never stored. */
interface StepVisit { utm: Record<string, string>; device?: StepDevice; source: StepSource }
function stepVisitOf(req: Request, utm: Record<string, string> = utmParams(req)): StepVisit {
  const device = deviceClassOf(req.get('user-agent'));
  const source = heatSourceOf({ utmSource: utm.source, utmMedium: utm.medium, referrerHost: cleanHost(req.query.ref) });
  return { utm, ...(device ? { device } : {}), source };
}

/** org→tenant + published funnel + toggle, uniform 404 (no existence leak). */
async function resolvePublicFunnel(orgId: string, slug: string): Promise<{ tenantId: string; funnel: Funnel }> {
  const org = await getOrg(orgId);
  if (!org) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
  const assignment = await resolveToggle(FEATURE.toggleId, { tenantId: org.tenantId });
  if (!assignment || !assignment.enabled) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  // ADR 0820 §7 — the owner-lapse policy (off unless OPENWOP_BILLING_PUBLIC_LAPSE_GRACE_DAYS is set); the lane's own unavailable shape.
  if (await ownerPublicRuntimeLapsed(FEATURE.toggleId, org.tenantId)) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  const funnel = await getPublishedFunnelBySlug(org.tenantId, orgId, slug);
  if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  return { tenantId: org.tenantId, funnel };
}

/** The visitor key AFTER the ONE consent gate — used for events AND (Phase 4)
 *  experiment assignment, so the two can never disagree.
 *
 *  ADR 1326 D2 — the same decision also names the consent subject a kept visit is
 *  filed under (`who`, only when allowed), and the subject whose kept visit must
 *  go (`refusedSubject`, only on a clear refusal; a bad token or a store error
 *  deletes nothing). */
async function consentedVisit(tenantId: string, req: Request): Promise<{ vk: string; who: VisitIdentity | null; refusedSubject: string }> {
  const none = { vk: '', who: null, refusedSubject: '' };
  const vk = visitorKey(req);
  if (!vk) return none;
  // ADR 0860 D3 (architect B1) — the ONE visitor decision, with the request's
  // region and the visitor's consent-lane token. A bad token degrades to "not
  // consented" (a funnel step must still serve), like a store error.
  try {
    const ctx = visitorConsentContextOf(req, tenantId, consentTokenHeaderOf(req));
    const subject = ctx.tokenSubject ?? vk;
    return (await visitorAnalyticsAllowed(tenantId, vk, ctx))
      ? { vk, who: { subject, visitorKey: vk }, refusedSubject: '' }
      : { ...none, refusedSubject: subject };
  } catch { return none; }
}

/** ADR-1326 D1 — why a completion led where it did: the 1-based rule that matched (as
 *  the editor and the test run number them), `next` for the order, `unavailable` when
 *  the chosen step could not be served and a fallback was. Never what the rule read. */
interface StepRoute { rule: number | 'next' | 'unavailable'; to: string }

/** Best-effort step event onto the CDP spine (ADR 0269) — callers pass a vk
 *  that already passed the consent gate. An ingest failure must never break
 *  public serving. */
async function emitStepEvent(
  tenantId: string, orgId: string, funnel: Funnel, eventType: 'funnel.step_viewed' | 'funnel.step_completed',
  step: { stepId: string; kind: string; ix: number; experiment?: PublicFunnelStep['experiment'] }, vk: string, visit: StepVisit, outcome?: StepOutcome, route?: StepRoute,
): Promise<void> {
  if (!vk) return;
  try {
    await collectEvent(tenantId, eventType, {
      orgId, funnelId: funnel.funnelId, funnelSlug: funnel.slug,
      stepId: step.stepId, stepKind: step.kind, stepIx: step.ix,
      visitor: vk,
      ...(step.experiment ? { experiment: step.experiment } : {}),
      ...(Object.keys(visit.utm).length ? { utm: visit.utm } : {}),
      ...(visit.device ? { device: visit.device } : {}),
      source: visit.source,
      ...(outcome ? { outcome } : {}),
      ...(route ? { route } : {}),
    }, undefined, { source: 'first-party' }); // ADR 1024 D4.2 — gated above by consentedVisit
  } catch (err) {
    log.warn('funnel_step_event_failed', { eventType, funnelId: funnel.funnelId, err: err instanceof Error ? err.message : String(err) });
  }
}

export function registerFunnelsRoutes(deps: RouteDeps): void {
  const { app } = deps;

  // ADR 0948 P3a (D5) — the blueprints a writer may start, and starting one. The
  // Funnel Architect's `openwop:funnels.blueprints` / `.generate` tools call the SAME
  // service after the same org check, so the two doors cannot disagree.
  app.get(`${BASE}/blueprints`, async (req: Request, res: Response, next) => {
    try {
      await authorizeOrgScope(req, FEATURE, 'workspace:read');
      res.json({ blueprints: runnableBlueprints(), filledByGenerate: FILLED_BY_GENERATE });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/generate`, async (req: Request, res: Response, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
      if (!str(b.blueprintId)) throw new OpenwopError('validation_error', 'blueprintId is required.', 400, { field: 'blueprintId' });
      if (!str(b.briefId)) throw new OpenwopError('validation_error', 'briefId is required.', 400, { field: 'briefId' });
      if (b.params !== undefined && (b.params === null || typeof b.params !== 'object' || Array.isArray(b.params))) {
        throw new OpenwopError('validation_error', 'params must be an object of the blueprint\'s parameters.', 400, { field: 'params', code: 'invalid_params' });
      }
      const params = (b.params ?? {}) as Record<string, unknown>;
      const out = await generateFunnelFromBlueprint({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId, actingUserId: user.userId, orgId,
        blueprintId: str(b.blueprintId), briefId: str(b.briefId),
        ...(str(b.campaignId) ? { campaignId: str(b.campaignId) } : {}),
        params,
        exemption: forwardedPlanExemption(planExemptScopeOfRequest(req, tenantId)), // ADR 1108
      });
      res.status(out.started ? 201 : 200).json(out);
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/funnels`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:read');
      res.json({ funnels: await listFunnels(tenantId, orgId) });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/funnels/:funnelId`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:read');
      const funnel = await getFunnel(tenantId, orgId, req.params.funnelId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      // ADR 0948 P6a — the one public URL (the platform viewer until custom-domain
      // funnels are served; never a link that would not work).
      // FUN-06 — the routing mistakes of the funnel AS SAVED, so the editor can show
      // them before anyone presses Publish (which refuses the blocking ones).
      res.json({ funnel, publicUrl: await funnelPublicUrl(funnel, publicBaseUrl(req)), structureProblems: funnelStructureProblems(funnel.steps),
        // ADR-1326 D1 — the questions each step's form asks, which a rule may name.
        answerFields: Object.fromEntries(await Promise.all(funnel.steps.map(async (s) => [s.stepId, await answerFieldsOnStep(tenantId, orgId, funnel.funnelId, s)] as const))) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/funnels`, async (req: Request, res: Response, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const b = req.body ?? {};
      const funnel = await createFunnel({
        tenantId, orgId, createdBy: user.userId,
        name: b.name, slug: b.slug, steps: b.steps, campaignId: b.campaignId,
      });
      res.status(201).json({ funnel });
    } catch (err) { next(err); }
  });

  // ADR 1277 (Campaign Studio FUN-05) — the template gallery, which needs no AI: the
  // templates with their steps named in the reader's language, and what each needs.
  app.get(`${BASE}/templates`, async (req: Request, res: Response, next) => {
    try {
      await authorizeOrgScope(req, FEATURE, 'workspace:read');
      const locale = isTemplateLocale(req.query.locale) ? req.query.locale : 'en';
      res.json({ templates: listFunnelTemplates(locale) });
    } catch (err) { next(err); }
  });

  // ADR 1277 — a draft funnel from a template: its step pages are created as drafts in
  // the chosen language and bound in order. A create, like `POST /funnels`.
  app.post(`${BASE}/funnels/from-template`, async (req: Request, res: Response, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const b = req.body ?? {};
      const funnel = await createFromTemplate({
        tenantId, orgId, createdBy: user.userId,
        templateId: b.templateId, name: b.name, locale: b.locale, formId: b.formId,
        webinarEventId: b.webinarEventId, applicationFormId: b.applicationFormId, campaignId: b.campaignId,
        mayDesign: () => holdsCmsScope(req, 'host:content:design'),
      });
      res.status(201).json({ funnel });
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/funnels/:funnelId`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const b = req.body ?? {};
      const funnel = await updateFunnel(tenantId, orgId, req.params.funnelId, { name: b.name, slug: b.slug, steps: b.steps, completionCta: b.completionCta, campaignId: b.campaignId, primaryHostname: b.primaryHostname, resumeLinks: b.resumeLinks, ...(b.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: b.expectedUpdatedAt } : {}) });
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.json({ funnel });
    } catch (err) { next(err); }
  });

  // FUN-10 — a draft copy in the same workspace. A create: `workspace:write`, and the
  // copy is the caller's (`createdBy`). An optional `name` (the UI sends a localized one).
  app.post(`${BASE}/funnels/:funnelId/clone`, async (req: Request, res: Response, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const funnel = await cloneFunnel(tenantId, orgId, req.params.funnelId, { createdBy: user.userId, name: (req.body ?? {}).name });
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.status(201).json({ funnel });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/funnels/:funnelId/publish`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      // ADR 1023 D7 — the same rule as the approval lane: a funnel whose step pages
      // are not published would go live as a 404, so it is refused
      // (`step_pages_unpublished`); publishing a funnel never publishes pages.
      const funnel = await publishFunnel(tenantId, orgId, req.params.funnelId, { requirePublishedPages: true, direct: true });
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.json({ funnel });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/funnels/:funnelId/unpublish`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const funnel = await unpublishFunnel(tenantId, orgId, req.params.funnelId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.json({ funnel });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/funnels/:funnelId/archive`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const funnel = await archiveFunnel(tenantId, orgId, req.params.funnelId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.json({ funnel });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/funnels/:funnelId`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const ok = await deleteFunnel(tenantId, orgId, req.params.funnelId);
      if (!ok) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // ── Step experiments (Phase 4 — authed manage + results) ──────────────────

  app.post(`${BASE}/funnels/:funnelId/steps/:stepId/experiment`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const funnel = await setStepExperiment(tenantId, orgId, req.params.funnelId, req.params.stepId, (req.body ?? {}).variants, (req.body ?? {}).sameVisitorsAs);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.status(201).json({ funnel });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/funnels/:funnelId/steps/:stepId/experiment`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const funnel = await stopStepExperiment(tenantId, orgId, req.params.funnelId, req.params.stepId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      res.json({ funnel });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/funnels/:funnelId/steps/:stepId/experiment/results`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:read');
      const results = await stepExperimentResults(tenantId, orgId, req.params.funnelId, req.params.stepId);
      if (!results) throw new OpenwopError('not_found', 'Experiment not found.', 404, {});
      res.json(results);
    } catch (err) { next(err); }
  });

  // ── Analytics (Phase 3 — authed reads over the DERIVED day rows) ──────────

  // FUN-12 — the path one described visitor would take through the funnel AS SAVED
  // (draft or live). A read: nothing is recorded, served or charged. `accepted` and
  // `declined` are comma-separated step ids; link tags ride the usual `utm_*` params.
  app.get(`${BASE}/funnels/:funnelId/test-run`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:read');
      const funnel = await getFunnel(tenantId, orgId, req.params.funnelId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      const known = new Set(funnel.steps.map((s) => s.stepId));
      const outcomes: Record<string, StepOutcome> = {};
      for (const outcome of STEP_OUTCOMES) {
        const raw = req.query[outcome];
        if (raw === undefined) continue;
        if (typeof raw !== 'string') throw new OpenwopError('validation_error', `${outcome} must be a comma-separated list of step ids.`, 400, { field: outcome });
        for (const stepId of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
          if (!known.has(stepId)) throw new OpenwopError('validation_error', `${outcome} names a step this funnel does not have: ${stepId.slice(0, 128)}`, 400, { field: outcome });
          if (outcomes[stepId] !== undefined && outcomes[stepId] !== outcome) throw new OpenwopError('validation_error', 'A step cannot be both accepted and declined.', 400, { field: outcome, stepId });
          outcomes[stepId] = outcome;
        }
      }
      const utm = utmParams(req);
      res.json({ funnelId: funnel.funnelId, updatedAt: funnel.updatedAt, visitor: { utm, outcomes }, ...funnelTestRun(funnel.steps, { utm, outcomes }) });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/funnels/:funnelId/stats`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:read');
      const funnel = await getFunnel(tenantId, orgId, req.params.funnelId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      // FUN-07 — `?days=7|30|90` narrows the read to a period ending today (UTC).
      // Absent = every day row there is. Anything else is refused, never ignored: a
      // silently dropped filter would show all-time numbers under a period's label.
      const daysQ = req.query.days;
      let periodDays: FunnelStatsPeriodDays | null = null;
      if (daysQ !== undefined) {
        const n = typeof daysQ === 'string' && /^\d{1,3}$/.test(daysQ) ? Number(daysQ) : NaN;
        if (!(FUNNEL_STATS_PERIOD_DAYS as readonly number[]).includes(n)) {
          throw new OpenwopError('validation_error', `Query \`days\` must be one of: ${FUNNEL_STATS_PERIOD_DAYS.join(', ')}.`, 400, { field: 'days' });
        }
        periodDays = n as FunnelStatsPeriodDays;
      }
      // ADR 1322 D3 — `?device=` or `?source=`, one at a time, from the closed sets.
      // A split shows views, completions and the rate only: revenue joins by step,
      // not by visitor, and the timing and unattributed counts are not split.
      let splitBy: { by: StepSplitBy; value: string } | null = null;
      for (const [by, set] of [['device', STEP_DEVICES], ['source', STEP_SOURCES]] as const) {
        const q = req.query[by];
        if (q === undefined) continue;
        if (splitBy) throw new OpenwopError('validation_error', 'Split by `device` or `source`, not both.', 400, { field: by });
        if (typeof q !== 'string' || !(set as readonly string[]).includes(q)) {
          throw new OpenwopError('validation_error', `Query \`${by}\` must be one of: ${set.join(', ')}.`, 400, { field: by });
        }
        splitBy = { by, value: q };
      }
      const since = periodDays === null ? null : funnelStatsSince(periodDays);
      const allDays = await getFunnelStats(tenantId, orgId, funnel.funnelId);
      const days = funnelStatsInPeriod(allDays, since);
      if (splitBy) {
        const { steps: cells, notMeasuredViews } = stepSplitTotals(days, splitBy.by, splitBy.value);
        const known = new Set(funnel.steps.map((s) => s.stepId));
        const rows = [
          ...funnel.steps.map((s) => ({ stepId: s.stepId, kind: s.kind, ...(s.name ? { name: s.name } : {}), ...(cells[s.stepId] ?? { views: 0, completions: 0 }) })),
          ...Object.entries(cells).filter(([id]) => !known.has(id)).map(([stepId, c]) => ({ stepId, kind: 'removed' as const, ...c })),
        ].map((s) => ({ ...s, conversion: s.views > 0 ? Math.round((s.completions / s.views) * 1000) / 1000 : null }));
        res.json({
          funnelId: funnel.funnelId, steps: rows,
          split: { ...splitBy, notMeasuredViews },
          eventWindow: FUNNEL_STATS_EVENT_WINDOW,
          rebuiltAt: allDays.at(-1)?.rebuiltAt ?? null,
          period: { days: periodDays, since },
        });
        return;
      }
      // per-step totals in STEP ORDER (steps no longer on the funnel — e.g. a
      // removed step with history — are appended, tolerate-on-read)
      const totals = new Map<string, { views: number; completions: number; unattributed: number; revenue: number; orders: number; revenueByCurrency: Record<string, number> }>();
      const timeBuckets = new Map<string, number[]>(); // ANL-04
      for (const row of days) {
        for (const [stepId, cell] of Object.entries(row.steps)) {
          const t = totals.get(stepId) ?? { views: 0, completions: 0, unattributed: 0, revenue: 0, orders: 0, revenueByCurrency: {} };
          t.views += cell.views; t.completions += cell.completions; t.unattributed += cell.unattributed ?? 0; t.revenue += cell.revenue; t.orders += cell.orders;
          for (const [code, amt] of Object.entries(cell.revenueByCurrency ?? {})) t.revenueByCurrency[code] = (t.revenueByCurrency[code] ?? 0) + amt;
          totals.set(stepId, t);
          if (cell.timeBuckets) {
            const sum = timeBuckets.get(stepId) ?? [];
            cell.timeBuckets.forEach((n, i) => { sum[i] = (sum[i] ?? 0) + n; });
            timeBuckets.set(stepId, sum);
          }
        }
      }
      const known = new Set(funnel.steps.map((s) => s.stepId));
      const steps = [
        ...funnel.steps.map((s) => ({
          stepId: s.stepId, kind: s.kind, ...(s.name ? { name: s.name } : {}),
          ...(totals.get(s.stepId) ?? { views: 0, completions: 0, unattributed: 0, revenue: 0, orders: 0, revenueByCurrency: {} }),
        })),
        ...[...totals.entries()].filter(([id]) => !known.has(id))
          .map(([stepId, t]) => ({ stepId, kind: 'removed' as const, ...t })),
      ].map((s) => ({
        ...s,
        conversion: s.views > 0 ? Math.round((s.completions / s.views) * 1000) / 1000 : null,
        // ANL-04 — the typical time from first view to completion, as a range.
        typicalTime: typicalStepTime(timeBuckets.get(s.stepId)),
      }));
      res.json({
        funnelId: funnel.funnelId,
        steps,
        days: days.map((d) => ({ day: d.day, steps: d.steps })),
        // honesty: the rollup reads the most recent N events — older activity
        // ages out of views/completions (revenue joins ALL orders).
        eventWindow: FUNNEL_STATS_EVENT_WINDOW,
        // The rollup's own freshness, whatever the period: a period with no rows is
        // not a rollup that never ran.
        rebuiltAt: allDays.at(-1)?.rebuiltAt ?? null,
        period: { days: periodDays, since },
      });
    } catch (err) { next(err); }
  });

  // On-demand rebuild (write-scoped: a full recompute is operator work).
  app.post(`${BASE}/funnels/:funnelId/stats/rebuild`, async (req: Request, res: Response, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'workspace:write');
      const funnel = await getFunnel(tenantId, orgId, req.params.funnelId);
      if (!funnel) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
      const rows = await rebuildFunnelStats(tenantId, orgId);
      res.json({ ok: true, rows });
    } catch (err) { next(err); }
  });

  // ── PUBLIC (Phase 2 — unauthed; the funnel entry + routed advance) ─────────

  // Entry: the funnel's first available step. The renderer then fetches the
  // step's page via the EXISTING `/public/:orgId/pages/:pageSlug` read (with
  // the same ?vk=), so experiments/localization/SEO apply verbatim.
  // ADR 0948 D13 — the three bodies are `funnelEntry`, `funnelStepAt` and
  // `funnelAdvance` (below the register function), shared with the own-domain
  // document door (`funnelDocument.ts`), so the two doors cannot disagree.
  app.get(`${PUB}/:slug`, async (req: Request, res: Response, next) => {
    try { res.json(answerJson(await funnelEntry(req))); } catch (err) { next(err); }
  });

  // Direct step read (deep-link / refresh mid-funnel).
  app.get(`${PUB}/:slug/steps/:stepIx`, async (req: Request, res: Response, next) => {
    try { res.json(answerJson(await funnelStepAt(req, req.params.stepIx))); } catch (err) { next(err); }
  });

  // Routed advance: complete `from` (with an optional outcome), resolve the
  // next step through the PURE routing evaluation, view it.
  app.get(`${PUB}/:slug/next`, async (req: Request, res: Response, next) => {
    try { res.json(answerJson(await funnelAdvance(req))); } catch (err) { next(err); }
  });

  // ADR 0948 D13 (P6b) — the same funnel as plain pages on the client's own domain.
  registerFunnelDocumentRoutes(app, PUB, { entry: funnelEntry, stepAt: funnelStepAt, advance: funnelAdvance });

  app.delete(`${PUB}/:slug/visit`, async (req: Request, res: Response, next) => {
    try {
      const { tenantId, funnel } = await resolvePublicFunnel(req.params.orgId, req.params.slug);
      const vk = visitorKey(req);
      if (vk) {
        let subject = vk;
        try { subject = visitorConsentContextOf(req, tenantId, consentTokenHeaderOf(req)).tokenSubject ?? vk; } catch { subject = ''; }
        if (subject && await readVisit(tenantId, funnel.funnelId, { subject, visitorKey: vk })) await forgetVisit(tenantId, funnel.funnelId, subject);
      }
      res.status(204).end();
    } catch (err) { next(err); }
  });
}

// ── ADR 0948 D13 — the public funnel resolver, one for both doors ────────────

/** What a public funnel read answers. The JSON routes send it as JSON
 *  (`answerJson`); the own-domain document door draws it as a page. */
export interface FunnelAnswer {
  tenantId: string;
  funnel: Funnel;
  /** The step to show; absent when the funnel is complete. */
  step?: PublicFunnelStep;
  complete?: true;
  /** ADR 1326 D2 — on the entry, where this consented visitor stopped last time. */
  resume?: { stepIx: number; stepId: string };
  /** On an advance: the step just completed (the document door draws it once more
   *  when the funnel is complete). */
  completed?: PublicFunnelStep;
}

/** The public JSON body of an answer (unchanged from before the extraction). */
function answerJson(a: FunnelAnswer): Record<string, unknown> {
  const head = { funnel: publicFunnelHead(a.funnel), stepCount: a.funnel.steps.length };
  if (a.complete) return { ...head, complete: true, ...(a.funnel.completionCta ? { completionCta: a.funnel.completionCta } : {}) };
  return { ...head, step: a.step, ...(a.resume ? { resume: a.resume } : {}) };
}

/** The entry: the funnel's first available step. */
async function funnelEntry(req: Request): Promise<FunnelAnswer> {
  const orgId = req.params.orgId;
  const { tenantId, funnel } = await resolvePublicFunnel(orgId, req.params.slug);
  const visit = await consentedVisit(tenantId, req); const vk = visit.vk; const sv = stepVisitOf(req);
  const step = await publicFunnelStep(tenantId, orgId, funnel, 0, vk);
  if (!step) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  await emitStepEvent(tenantId, orgId, funnel, 'funnel.step_viewed', step, vk, sv);
  // ADR 1326 D2 — the place this consented visitor reached last time, offered,
  // never applied: the visitor still lands on the entry.
  const resume = visit.who ? resumeTarget(funnel, await readVisit(tenantId, funnel.funnelId, visit.who)) : null;
  if (visit.refusedSubject) await forgetVisit(tenantId, funnel.funnelId, visit.refusedSubject);
  return { tenantId, funnel, step, ...(resume ? { resume } : {}) };
}

/** A direct step read (deep link, refresh mid-funnel). */
async function funnelStepAt(req: Request, rawIx: string): Promise<FunnelAnswer> {
  const orgId = req.params.orgId;
  const { tenantId, funnel } = await resolvePublicFunnel(orgId, req.params.slug);
  const ix = Number.parseInt(rawIx, 10);
  if (!Number.isInteger(ix) || ix < 0) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  const visit = await consentedVisit(tenantId, req); const vk = visit.vk; const sv = stepVisitOf(req); const utm = sv.utm;
  const step = await publicFunnelStep(tenantId, orgId, funnel, ix, vk);
  if (!step) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  await emitStepEvent(tenantId, orgId, funnel, 'funnel.step_viewed', step, vk, sv);
  // ADR 1326 D2 — a consented visitor past the entry: keep the place.
  if (visit.who && ix > 0) await keepVisit(tenantId, funnel, visit.who, { stepId: step.stepId, utm });
  else if (visit.refusedSubject) await forgetVisit(tenantId, funnel.funnelId, visit.refusedSubject);
  return { tenantId, funnel, step };
}

/** The routed advance: complete `from` (with an optional outcome), resolve the
 *  next step through the PURE routing evaluation, view it. */
async function funnelAdvance(req: Request): Promise<FunnelAnswer> {
  const orgId = req.params.orgId;
  const { tenantId, funnel } = await resolvePublicFunnel(orgId, req.params.slug);
  const from = typeof req.query.from === 'string' ? req.query.from : '';
  const rawOutcome = typeof req.query.outcome === 'string' ? req.query.outcome : undefined;
  if (rawOutcome !== undefined && !(STEP_OUTCOMES as readonly string[]).includes(rawOutcome)) {
    throw new OpenwopError('validation_error', `outcome must be one of: ${STEP_OUTCOMES.join(', ')}`, 400, { field: 'outcome' });
  }
  const visit = await consentedVisit(tenantId, req); const vk = visit.vk;
  // ADR 1326 D2 — the kept visit: its tags stand in when this request carries none
  // (the same rule picks the same branch), and its submissions let a step whose
  // outcome the server decides be decided after a return visit.
  const kept = visit.who ? await readVisit(tenantId, funnel.funnelId, visit.who) : null;
  if (visit.refusedSubject) await forgetVisit(tenantId, funnel.funnelId, visit.refusedSubject);
  const requestUtm = utmParams(req);
  const utm = Object.keys(requestUtm).length > 0 ? requestUtm : (kept?.utm ?? {});
  // ADR 1322 D3 — the source word follows the tags the routing uses (a return
  // visit's kept tags included); the device is this request's.
  const sv = stepVisitOf(req, utm);
  const submissionId = typeof req.query.submission === 'string' ? req.query.submission.slice(0, 128) : '';
  // ADR 0948 D4 — a webinar or application step's outcome is the SERVER's to
  // derive (attendance, a verdict); a visitor never picks their own branch.
  const fromStepPre = funnel.steps.find((s) => s.stepId === from);
  let outcome = rawOutcome as StepOutcome | undefined;
  if (fromStepPre && SERVER_OUTCOME_KINDS.includes(fromStepPre.kind)) {
    if (rawOutcome !== undefined) throw new OpenwopError('validation_error', 'This step\'s outcome is decided by the server.', 400, { field: 'outcome', code: 'outcome_server_derived' });
    // ADR 0948 P2c — the offer capability rides headers, so it never lands in a URL.
    const offerOrder = req.get('x-openwop-funnel-order');
    const offerToken = req.get('x-openwop-funnel-offer');
    const outcomeSubmission = submissionId || kept?.submissions[from] || '';
    outcome = await resolveServerOutcome(tenantId, orgId, funnel, fromStepPre, {
      ...(outcomeSubmission ? { submissionId: outcomeSubmission } : {}),
      ...(offerOrder && offerToken ? { offer: { orderId: offerOrder.slice(0, 128), token: offerToken.slice(0, 128) } } : {}),
    });
  }
  // ADR-1326 D1 — answers come from the stored submission the address (or the kept
  // visit) names, never from the address; tags and device from the visit (RTE-07:
  // neither while the org is on defaults).
  const answers = fromStepPre ? await stepAnswers(tenantId, orgId, funnel, fromStepPre, submissionId || kept?.submissions[from] || '') : undefined;
  const ctx: RoutingContext = { ...(outcome ? { outcome } : {}), ...(answers ? { answers } : {}), ...await visitorFacts(tenantId, funnel, { utm, ...(sv.device ? { device: sv.device } : {}) }) };
  const resolved = resolveNextStepVia(funnel.steps, from, ctx);
  if ('error' in resolved) throw new OpenwopError('validation_error', 'Unknown from step.', 400, { field: 'from' });
  // A step whose page is not published gives way to its fallback; one that is never
  // skipped, and has none, is the same 404 as before.
  const landed = 'ix' in resolved ? await servedStep(tenantId, funnel, resolved.ix) : null;
  const route: StepRoute | undefined = landed && 'ix' in resolved
    ? { rule: landed.skipped.length > 0 ? 'unavailable' : resolved.rule !== undefined ? resolved.rule + 1 : 'next', to: funnel.steps[landed.ix]!.stepId }
    : undefined;
  if (landed && landed.skipped.length > 0) log.warn('funnel_step_unavailable_skipped', { tenantId, funnelId: funnel.funnelId, skipped: landed.skipped.map((ix) => funnel.steps[ix]!.stepId), to: route?.to });
  const fromIx = funnel.steps.findIndex((s) => s.stepId === from);
  const fromStep = funnel.steps[fromIx];
  // The completion carries the SAME variant stamp the visitor was served
  // (re-derived deterministically — sticky assignment guarantees identity).
  const fromServed = await publicFunnelStep(tenantId, orgId, funnel, fromIx, vk);
  // ADR 0584 §Correction (FORM-FUNNEL-1) — a step completed by a QUARANTINED
  // form submission is NOT a completion. The viewer passes the id it was handed,
  // and the completion is withheld for a held row. Everything ELSE about the
  // advance is unchanged — the visitor still moves to the next step,
  // deliberately: a false-positive respondent must not be walled into a step they
  // cannot leave (FORM-UX-4), and the response the visitor sees is identical
  // either way, so this suppresses an ANALYTICS EVENT without opening the spam
  // oracle. An unknown or cross-tenant id reads as not-held.
  const held = submissionId ? await isSubmissionHeld(tenantId, submissionId) : false;
  if (held) log.info('funnel_completion_withheld', { funnelId: funnel.funnelId, stepId: fromStep.stepId, reason: 'submission_quarantined' });
  else await emitStepEvent(tenantId, orgId, funnel, 'funnel.step_completed', { stepId: fromStep.stepId, kind: fromStep.kind, ix: fromIx, ...(fromServed?.experiment ? { experiment: fromServed.experiment } : {}) }, vk, sv, outcome, route);
  if ('complete' in resolved) {
    if (visit.who) await forgetVisit(tenantId, funnel.funnelId, visit.who.subject); // finished: nothing to continue
    // VP-R2-3 — the operator-authored next step rides the complete payload
    // (already validated/bounded at write time).
    return { tenantId, funnel, complete: true, ...(fromServed ? { completed: fromServed } : {}) };
  }
  const step = landed ? await publicFunnelStep(tenantId, orgId, funnel, landed.ix, vk) : null;
  if (!step) throw new OpenwopError('not_found', 'Funnel not found.', 404, {});
  await emitStepEvent(tenantId, orgId, funnel, 'funnel.step_viewed', step, vk, sv);
  // ADR 1326 D2 — keep where this consented visitor is now, the tags of THIS
  // request (an untagged advance keeps the kept ones), and the submission that
  // completed the step it left (never a held one).
  if (visit.who) {
    await keepVisit(tenantId, funnel, visit.who, {
      stepId: step.stepId, utm: requestUtm,
      ...(submissionId && !held ? { submission: { stepId: fromStep.stepId, submissionId } } : {}),
    });
  }
  return { tenantId, funnel, step };
}
