/**
 * Funnels feature client (ADR 0294 / Funnel A). Wraps
 * /host/openwop-app/funnels/*. 404s when the toggle is off. `listOrgs` hits
 * the shared orgs route directly (the promotions/csm convention). CMS pages for
 * the step picker come from the cms feature's own client (one page model).
 */
import type { AnswerField } from '../forms/AnswerConditionFields.js';
import type { FieldWhen } from '../forms/FieldWhenEditor.js';
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

const base = `${config.baseUrl}/host/openwop-app/funnels`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/** ADR 1023 — a refused request, typed: the page branches on `status` and the
 *  server's `details.reason` / `details.code` (e.g. `funnel_changed`,
 *  `step_pages_unpublished`), never on the English message text. */
export class FunnelsError extends Error {
  /** `question`: the form question a refused rule by answer names (the server's `details.key`). */
  constructor(message: string, readonly status: number, readonly reason?: string, readonly question?: string) {
    super(message || `Request failed (${status})`);
    this.name = 'FunnelsError';
  }
}

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = '';
    let reason: string | undefined;
    let question: string | undefined;
    try {
      const body = (await res.json()) as { message?: string; details?: { reason?: string; code?: string; key?: string } };
      message = body?.message ?? '';
      reason = body?.details?.reason ?? body?.details?.code;
      question = body?.details?.key;
    } catch { /* non-JSON body */ }
    throw new FunnelsError(message, res.status, reason, question);
  }
  return (await res.json()) as T;
}

// Mirrors the backend `FUNNEL_STEP_KINDS` (ADR 0948 D4 adds webinar + application); pinned by test.
export const FUNNEL_STEP_KINDS = ['landing', 'optin', 'sales', 'checkout', 'upsell', 'downsell', 'thankyou', 'webinar', 'application'] as const;
export type FunnelStepKind = (typeof FUNNEL_STEP_KINDS)[number];

/** The backend's `STEP_DEVICES` (ADR-1326 D1). */
export const STEP_DEVICES = ['mobile', 'tablet', 'desktop'] as const;
/** One routing rule: every part of `when` must hold; no `when` always matches.
 *  `answers` are conditions on this step's form (ADR-1326 D1). */
export interface StepRule { when?: { outcome?: 'accepted' | 'declined'; utm?: { key: string; value: string }; answers?: FieldWhen[]; device?: Array<(typeof STEP_DEVICES)[number]> }; goto: string }
export interface StepExperimentVariant { key: string; pageId: string | null; weight: number }
export interface StepExperiment {
  experimentId: string; status: 'running' | 'stopped'; variants: StepExperimentVariant[]; createdAt: string;
  /** EXP-04 — the step whose split this one shares its visitor groups with. */
  sameVisitorsAsStepId?: string;
}
export interface FunnelStep {
  stepId: string; kind: FunnelStepKind; pageId: string; name?: string; routing?: StepRule[]; experiment?: StepExperiment;
  /** ADR 1281 — where the flow editor drew this step; `null` clears it on save. */
  position?: { x: number; y: number } | null;
  /** ADR 0948 D4 — webinar steps bind a same-org webinar; application steps a same-org form. */
  webinar?: { marketingEventId: string } | null; application?: { formId: string } | null;
  /** ADR-1326 D1 — the step used instead while this one's page is not published; `null` clears it. */
  whenUnavailable?: string | null;
}
export interface Funnel {
  funnelId: string; orgId: string; name: string; slug: string;
  status: 'draft' | 'published' | 'archived';
  steps: FunnelStep[];
  createdAt: string; updatedAt: string; publishedAt?: string;
  /** VP-R2-3 — the operator-authored complete-state CTA. */
  completionCta?: { label: string; url: string };
  /** ADR 0948 P6a — a live custom domain of this org (links use it once funnels are served there). */
  primaryHostname?: string;
  /** ADR 0559 — opted in to the visitor's "copy a link to continue on another device"
   *  button. Absent = off (the default). */
  resumeLinks?: true;
  /** FUN-06 — the routing mistakes of the funnel as saved. Read-only, and present only
   *  on `getFunnel` (the server works them out; they are never sent back). */
  structureProblems?: FunnelStructureProblem[];
  /** ADR-1326 D1 — stepId → the questions its form asks, which a rule may name.
   *  Read-only, and present only on `getFunnel`. */
  answerFields?: Record<string, AnswerField[]>;
}
/** FUN-06 — one routing mistake (backend `funnelStructure.ts`). `blocksPublish` is the
 *  server's verdict: a publish is refused while one of these is true. */
export interface FunnelStructureProblem {
  kind: 'unreachable_step' | 'no_way_out' | 'rule_never_used' | 'answer_before_offer';
  stepId: string; position: number; rule?: number; blocksPublish: boolean;
}
export interface Org { orgId: string; name: string }

/** ADR 1023 D5 — `views` are distinct visitors (first view), `completions` how many
 *  of THOSE viewers completed the step, `unattributed` completions with no tracked
 *  view (never part of `conversion`; absent from an older backend). */
export interface StepStatRow { stepId: string; kind: string; name?: string; views: number; completions: number; unattributed?: number; revenue: number; orders: number; conversion: number | null; revenueByCurrency?: Record<string, number>;
  /** ANL-04 — the range the median first-view-to-completion time falls in. `bucket`
   *  is null under five timed completions; the field is absent from an older backend. */
  typicalTime?: { timed: number; bucket: number | null; fromSeconds: number | null; toSeconds: number | null } }
export interface FunnelStats { funnelId: string; steps: StepStatRow[]; /** FUN-07 — the period the numbers cover. Absent from an older backend (all time). */ period?: { days: number | null; since: string | null }; days: Array<{ day: string; steps: Record<string, { views: number; completions: number; unattributed?: number; revenue: number; orders: number }> }>; eventWindow: number; rebuiltAt: string | null }

export interface VariantResult { key: string; pageId: string | null; weight: number; sessions: number; conversions: number; conversionRate: number; zScore: number | null; significant: boolean | null; insufficientSample: boolean }
export interface ExperimentResults {
  experimentId: string; status: 'running' | 'stopped'; baselineKey: string; minSessionsPerVariant: number; variants: VariantResult[];
  /** ADR 0949 P0 — optional so a response from an older backend still renders. */
  health?: LegacyResultHealth;
  /** ADR 0949 P0/P1b — every `significant` was withheld: the split is broken (`srm`),
   *  or retention deleted events from the test's life (`coverage`). */
  significanceWithheld?: 'srm' | 'coverage';
  /** ADR 0949 P1b — optional so a response from an older backend still renders. */
  coverage?: { status: 'complete' | 'partial'; retainedSince: string | null; rebuiltAt: string | null };
}
/** ADR 0949 P0 — the split check and the fixed-horizon notice on a legacy result. */
export interface LegacyResultHealth {
  srm: { chiSquare: number; pValue: number; mismatch: boolean; alpha: number } | null;
  stopEarly: 'fixed_horizon_do_not_stop_early';
}


export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/orgs`, { headers: authedHeaders(), ...fetchOpts });
  const body = await parse<{ orgs?: Org[] }>(res);
  return body.orgs ?? [];
}

const orgBase = (orgId: string): string => `${base}/orgs/${encodeURIComponent(orgId)}/funnels`;

export async function listFunnels(orgId: string): Promise<Funnel[]> {
  const res = await fetch(orgBase(orgId), { headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ funnels: Funnel[] }>(res)).funnels;
}

export interface FunnelDraft { name: string; slug?: string; steps?: Array<Pick<FunnelStep, 'kind' | 'pageId'> & { stepId?: string; name?: string; routing?: StepRule[]; position?: { x: number; y: number } | null; webinar?: { marketingEventId: string } | null; application?: { formId: string } | null; whenUnavailable?: string | null }>; completionCta?: { label: string; url: string } | null; primaryHostname?: string | null;
  /** ADR 0559 — true opts in, false opts out. */
  resumeLinks?: boolean;
  /** ADR 1023 D8 — the `updatedAt` this editor loaded; a newer row refuses the edit (409 `funnel_changed`). */
  expectedUpdatedAt?: string }

/** ONE funnel by id — what `/funnels/:funnelId` loads (ADR 0522). The editor is
 *  reachable by URL alone (bookmark, shared link, reload), so it must not depend
 *  on the list page having been fetched first. A 404 IS the "no such funnel in
 *  this workspace" answer the page renders. */
export async function getFunnel(orgId: string, funnelId: string): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}`, { headers: authedHeaders(), ...fetchOpts });
  // The existing GET response wraps the entity beside its public URL.
  const body = await parse<{ funnel: Funnel; publicUrl: string; structureProblems?: FunnelStructureProblem[]; answerFields?: Record<string, AnswerField[]> }>(res);
  // Absent from a backend older than this client: then nothing is claimed either way.
  return { ...body.funnel, ...(body.structureProblems ? { structureProblems: body.structureProblems } : {}), ...(body.answerFields ? { answerFields: body.answerFields } : {}) };
}

export async function createFunnel(orgId: string, draft: FunnelDraft): Promise<Funnel> {
  const res = await fetch(orgBase(orgId), { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(draft), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}

/** FUN-10 — a draft copy of a funnel in the same workspace (new step ids, routing kept,
 *  no experiments, not published). `name` is the copy's name, localized by the caller. */
export async function cloneFunnel(orgId: string, funnelId: string, name: string): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/clone`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ name }), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}

/** ADR 1277 (FUN-05) — the template gallery: starting points that need no AI. */
export type FunnelTemplateId = 'lead-magnet' | 'webinar' | 'launch' | 'consultation' | 'tripwire' | 'b2b-demo' | 'account-campaign';
export interface FunnelTemplate {
  templateId: FunnelTemplateId;
  /** In the reader's language, from the server's starter copy. */
  steps: Array<{ kind: string; name: string }>;
  /** What the funnel needs before it can be published; only `form` is needed to create it. */
  needs: { form: boolean; webinar: boolean; applicationForm: boolean; products: boolean };
}
export async function listFunnelTemplates(orgId: string, locale: string): Promise<FunnelTemplate[]> {
  const res = await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/templates?locale=${encodeURIComponent(locale)}`, { headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ templates: FunnelTemplate[] }>(res)).templates;
}
export interface FromTemplateDraft { templateId: FunnelTemplateId; name: string; locale: string; formId?: string; applicationFormId?: string }
/** Creates the step pages as drafts in `locale` and a draft funnel bound to them. */
export async function createFunnelFromTemplate(orgId: string, draft: FromTemplateDraft): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/from-template`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(draft), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}

export async function updateFunnel(orgId: string, funnelId: string, patch: Partial<FunnelDraft>): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}`, { method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}

export async function deleteFunnel(orgId: string, funnelId: string): Promise<void> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}`, { method: 'DELETE', headers: authedHeaders(), ...fetchOpts });
  await parse<{ ok: boolean }>(res);
}

async function lifecycle(orgId: string, funnelId: string, action: 'publish' | 'unpublish' | 'archive'): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/${action}`, { method: 'POST', headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}
export const publishFunnel = (orgId: string, funnelId: string): Promise<Funnel> => lifecycle(orgId, funnelId, 'publish');
export const unpublishFunnel = (orgId: string, funnelId: string): Promise<Funnel> => lifecycle(orgId, funnelId, 'unpublish');
export const archiveFunnel = (orgId: string, funnelId: string): Promise<Funnel> => lifecycle(orgId, funnelId, 'archive');

/** FUN-07 — the periods the stats read offers. `null` is every day there is. */
export const FUNNEL_STATS_PERIODS = [7, 30, 90] as const;
export type FunnelStatsPeriod = (typeof FUNNEL_STATS_PERIODS)[number] | null;

export async function getFunnelStats(orgId: string, funnelId: string, days?: FunnelStatsPeriod): Promise<FunnelStats> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/stats${days ? `?days=${days}` : ''}`, { headers: authedHeaders(), ...fetchOpts });
  return parse<FunnelStats>(res);
}

/** ADR 1322 D3 — the closed sets a step's counts split by (the heat map's). */
export const FUNNEL_SPLIT_DEVICES = STEP_DEVICES;
export const FUNNEL_SPLIT_SOURCES = ['direct', 'search', 'social', 'email', 'paid', 'campaign', 'referral', 'ai'] as const;
export type FunnelSplit = { by: 'device'; value: (typeof FUNNEL_SPLIT_DEVICES)[number] } | { by: 'source'; value: (typeof FUNNEL_SPLIT_SOURCES)[number] };
export interface FunnelSplitStats {
  funnelId: string;
  steps: Array<{ stepId: string; kind: string; name?: string; views: number; completions: number; conversion: number | null }>;
  split: { by: 'device' | 'source'; value: string; notMeasuredViews: number };
  eventWindow: number; rebuiltAt: string | null;
}
export async function getFunnelSplitStats(orgId: string, funnelId: string, split: FunnelSplit, days?: FunnelStatsPeriod): Promise<FunnelSplitStats> {
  const q = new URLSearchParams({ [split.by]: split.value, ...(days ? { days: String(days) } : {}) });
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/stats?${q.toString()}`, { headers: authedHeaders(), ...fetchOpts });
  return parse<FunnelSplitStats>(res);
}

export async function rebuildFunnelStats(orgId: string, funnelId: string): Promise<void> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/stats/rebuild`, { method: 'POST', headers: authedHeaders(), ...fetchOpts });
  await parse<{ ok: boolean }>(res);
}

export async function setStepExperiment(orgId: string, funnelId: string, stepId: string, variants: StepExperimentVariant[], sameVisitorsAs?: string): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/steps/${encodeURIComponent(stepId)}/experiment`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ variants, ...(sameVisitorsAs ? { sameVisitorsAs } : {}) }), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}

export async function stopStepExperiment(orgId: string, funnelId: string, stepId: string): Promise<Funnel> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/steps/${encodeURIComponent(stepId)}/experiment`, { method: 'DELETE', headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ funnel: Funnel }>(res)).funnel;
}

export async function getExperimentResults(orgId: string, funnelId: string, stepId: string): Promise<ExperimentResults> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/steps/${encodeURIComponent(stepId)}/experiment/results`, { headers: authedHeaders(), ...fetchOpts });
  return parse<ExperimentResults>(res);
}

/** FUN-12 — one stop on a test run (backend `funnelTestRun.ts`). */
export interface TestRunStop {
  stepId: string; position: number; kind: string; name?: string; pageId: string;
  arrivedBy: 'start' | 'rule' | 'order'; rule?: number; outcome?: 'accepted' | 'declined';
  /** The step has a rule by answer or device that this run could not try. */
  untestedRules?: true;
}
export interface TestRunResult { path: TestRunStop[]; end: 'complete' | 'loop' | 'empty'; loopStepId?: string }
export interface TestRunVisitor { utm?: Record<string, string>; outcomes?: Record<string, 'accepted' | 'declined'> }

/** FUN-12 — the path one described visitor would take through the funnel as SAVED.
 *  A read: nothing is recorded. `utm` keys are bare (`source`, not `utm_source`). */
export async function testRunFunnel(orgId: string, funnelId: string, visitor: TestRunVisitor): Promise<TestRunResult> {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(visitor.utm ?? {})) if (value.trim()) q.set(`utm_${key}`, value.trim());
  for (const outcome of ['accepted', 'declined'] as const) {
    const ids = Object.entries(visitor.outcomes ?? {}).filter(([, o]) => o === outcome).map(([stepId]) => stepId);
    if (ids.length > 0) q.set(outcome, ids.join(','));
  }
  const query = q.toString();
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(funnelId)}/test-run${query ? `?${query}` : ''}`, { headers: authedHeaders(), ...fetchOpts });
  return parse<TestRunResult>(res);
}

/** ADR 0339 — the hosted SPA viewer URL (share this); the JSON API URL below
 *  remains the machine contract. */
export function funnelViewerUrl(orgId: string, slug: string): string {
  return `${window.location.origin}/fn/${encodeURIComponent(orgId)}/${encodeURIComponent(slug)}`;
}

/** The public entry URL for a published funnel (shown as copyable). */
export function publicFunnelUrl(orgId: string, slug: string): string {
  return `${config.baseUrl}/host/openwop-app/public/${encodeURIComponent(orgId)}/funnels/${encodeURIComponent(slug)}`;
}
