/**
 * ADR 1246 D8 / P7 — the suggested experiment on a campaign's Measure step, as a
 * section of the one per-campaign results read (`host/campaignResults.ts`).
 *
 * It suggests through the EXISTING experiments engine and nothing else: the
 * target is a `funnel.step` surface (`experimentSurface.ts`, ADR 0949 P2a), and
 * setting it up is the engine's own create form, prefilled. No second
 * experiments system, no new store, no writes.
 *
 * The rule, from records only (it never claims a reason it did not measure):
 * - the campaign's landing page is the FIRST step of its newest PUBLISHED funnel
 *   (funnels point up at their campaign, ADR 0948 D1);
 * - an engine experiment already set up on any step of the campaign's funnels
 *   (proposed, draft, running or promoting), or a legacy per-step split, is
 *   shown as `active` instead of a second suggestion;
 * - otherwise `suggest`, naming the step to test;
 * - no funnel, or none published, is `none` with its reason.
 *
 * Owned by `experiments` (what it suggests) and also needs `funnels` (what it
 * reads); either OFF for the caller is `unavailable`, never an empty section.
 */
import { registerCampaignResultsSection } from '../../host/campaignResults.js';
import { listExperimentRows } from '../../host/experiments/store.js';
import type { ExperimentStatus } from '../../host/experiments/types.js';
import { listFunnels, type FunnelStepKind } from './funnelsService.js';
import { FUNNEL_STEP_SURFACE } from './stepExperimentsEngine.js';

export interface CampaignExperimentTarget {
  funnelId: string;
  funnelName: string;
  stepId: string;
  stepName: string | null;
  stepKind: FunnelStepKind;
  /** The engine's `funnel.step` surface ref: `<funnelId>:<stepId>`. */
  ref: string;
}

export type CampaignExperimentSuggestion =
  | { state: 'suggest'; target: CampaignExperimentTarget }
  | { state: 'active'; target: CampaignExperimentTarget | null; experiment: { experimentId: string; name: string; status: ExperimentStatus } | null }
  | { state: 'none'; reason: 'no_funnel' | 'not_published' };

declare module '../../host/campaignResults.js' {
  interface CampaignResultsSectionMap {
    experiment: CampaignExperimentSuggestion;
  }
}

/** Statuses where an experiment is still being set up or running. */
const ACTIVE: ReadonlySet<ExperimentStatus> = new Set(['proposed', 'draft', 'running', 'promoting']);

export async function readCampaignExperimentSuggestion(tenantId: string, orgId: string, campaignId: string): Promise<CampaignExperimentSuggestion> {
  const mine = (await listFunnels(tenantId, orgId))
    .filter((f) => f.campaignId === campaignId && f.status !== 'archived')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (mine.length === 0) return { state: 'none', reason: 'no_funnel' };
  const refs = new Map<string, CampaignExperimentTarget>();
  for (const f of mine) for (const s of f.steps) {
    refs.set(`${f.funnelId}:${s.stepId}`, { funnelId: f.funnelId, funnelName: f.name, stepId: s.stepId, stepName: s.name ?? null, stepKind: s.kind, ref: `${f.funnelId}:${s.stepId}` });
  }
  const running = (await listExperimentRows(tenantId, orgId, { kind: FUNNEL_STEP_SURFACE }))
    .filter((e) => refs.has(e.surface.ref) && ACTIVE.has(e.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (running) {
    return { state: 'active', target: refs.get(running.surface.ref) ?? null, experiment: { experimentId: running.experimentId, name: running.name, status: running.status } };
  }
  const legacy = mine.flatMap((f) => f.steps.filter((s) => s.experiment).map((s) => refs.get(`${f.funnelId}:${s.stepId}`)!))[0];
  if (legacy) return { state: 'active', target: legacy, experiment: null };
  const live = mine.find((f) => f.status === 'published' && f.steps.length > 0);
  if (!live) return { state: 'none', reason: 'not_published' };
  return { state: 'suggest', target: refs.get(`${live.funnelId}:${live.steps[0]!.stepId}`)! };
}

export function registerCampaignExperimentSection(): void {
  registerCampaignResultsSection('experiment', {
    featureId: 'experiments',
    alsoRequires: ['funnels'],
    read: async ({ tenantId, orgId, campaignId }) => readCampaignExperimentSuggestion(tenantId, orgId, campaignId),
  });
}
