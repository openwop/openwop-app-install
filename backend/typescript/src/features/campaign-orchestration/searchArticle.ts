/**
 * ADR 1347 D9 (Campaign Studio GEN-02, search half) — "Write a search article".
 *
 * Search is not a campaign channel: the page channel already writes the title and
 * description. Instead the campaign's Create step starts the two existing SEO chains
 * (`examples/workflow-chain-packs/seo-content-ops`) from the brief:
 *
 *   1. `seo.keyword-brief` researches the topic and saves a draft brief document;
 *   2. `seo.draft-for-review` turns that brief into a first draft and holds it at a
 *      person's publish gate.
 *
 * Both runs carry the campaign's run tag (role `stage`), so they are the campaign's
 * runs: listed on it, held to its review policy, and indexed by `listCampaignRuns`.
 * That index is the only state. The campaign row gains no field.
 *
 * Step 2 starts when step 1 completes. The run-end hook is fire-and-forget, so it can
 * miss, and a person can start step 2 from the campaign as well. Both paths call
 * `startSearchDraft`, whose run id is derived from the brief run's id, so the two can
 * never start two drafts for one brief.
 *
 * Neither chain is given an owning feature (`registerWorkflowFeature`). A tenant's
 * own copies of the SEO chains inherit their owner from the chain id, and these chains
 * are not Campaign Studio's to gate. The routes are gated on Campaign Studio instead.
 */
import { createHash } from 'node:crypto';
import type { Storage } from '../../storage/storage.js';
import type { HostAdapterSuite } from '../../host/index.js';
import type { ChainBackedRoleMap } from '../../host/chainBackedWorkflows.js';
import { startWorkflowRun } from '../../host/runStarter.js';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { CAMPAIGN_RUN_TAG_KEY, listCampaignRuns, readCampaignRunTag, stampCampaignRun } from './campaignRunTag.js';
import { getCampaign } from './campaignService.js';
import type { MarketingCampaign } from './types.js';
import { getBrief } from '../campaign-brief/briefService.js';

const log = createLogger('campaign-orchestration.search-article');

export const SEARCH_BRIEF_WORKFLOW_ID = 'seo.keyword-brief';
export const SEARCH_DRAFT_WORKFLOW_ID = 'seo.draft-for-review';
/** The chains' required `triggerEventName` param. A direct start never waits for it. */
const TRIGGER_EVENT = 'campaign.search-article';
const TOPIC_MAX = 200;
const VOICE_MAX = 120;
/** A person may start at most this many search articles per campaign. */
export const SEARCH_ARTICLES_MAX = 10;

/** Output roles: the saved brief document, then the gated draft, are what each run shows. */
export const SEARCH_ARTICLE_WORKFLOWS: ReadonlyArray<ChainBackedRoleMap> = [
  {
    workflowId: SEARCH_BRIEF_WORKFLOW_ID,
    nodes: [
      { nodeId: 'search', outputRole: 'secondary' },
      { nodeId: 'brief', outputRole: 'secondary' },
      { nodeId: 'save', outputRole: 'primary' },
    ],
  },
  {
    workflowId: SEARCH_DRAFT_WORKFLOW_ID,
    nodes: [
      { nodeId: 'draft', outputRole: 'secondary' },
      { nodeId: 'gate', outputRole: 'primary' },
    ],
  },
];

type Deps = { storage: Storage; hostSuite: HostAdapterSuite };
let hookDeps: Deps | null = null;
/** Boot wiring (`feature.ts`): the run starter's deps for the run-end hook. */
export function setSearchArticleDeps(deps: Deps): void { hookDeps = deps; }

const refuse = (message: string, status: number, reason: string, extra: Record<string, unknown> = {}): OpenwopError =>
  new OpenwopError(status === 409 ? 'conflict' : 'validation_error', message, status, { reason, ...extra });

const clip = (v: string, n: number): string => v.replace(/\s+/g, ' ').trim().slice(0, n);

/** The draft run's id: derived from the brief run's, so a second start of the same
 *  draft (the hook, a person, a retry) finds the first instead of making another. */
export function searchDraftRunId(briefRunId: string): string {
  const h = createHash('sha256').update(`search-draft:${briefRunId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** What the campaign's Create step shows: each search article, newest first. */
export interface SearchArticleRow {
  briefRunId: string;
  startedAt: string;
  briefStatus: string;
  draftRunId?: string;
  draftStatus?: string;
}

export async function listSearchArticles(storage: Storage, campaign: MarketingCampaign): Promise<SearchArticleRow[]> {
  const runs = await listCampaignRuns(campaign.tenantId, campaign.id);
  const drafts = new Map(runs.filter((r) => r.workflowId === SEARCH_DRAFT_WORKFLOW_ID).map((r) => [r.runId, r]));
  const out: SearchArticleRow[] = [];
  for (const r of runs.filter((x) => x.workflowId === SEARCH_BRIEF_WORKFLOW_ID && !x.forkOf)) {
    const brief = await storage.getRun(r.runId);
    if (!brief || brief.tenantId !== campaign.tenantId) continue;
    const draftId = searchDraftRunId(r.runId);
    const draft = drafts.has(draftId) ? await storage.getRun(draftId) : null;
    out.push({
      briefRunId: r.runId, startedAt: r.startedAt, briefStatus: brief.status,
      ...(draft && draft.tenantId === campaign.tenantId ? { draftRunId: draft.runId, draftStatus: draft.status } : {}),
    });
  }
  return out;
}

/** The topic a search article is written about: the person's, else the brief's product
 *  and objective. */
async function topicFor(campaign: MarketingCampaign, asked: string | undefined): Promise<string> {
  if (asked && clip(asked, TOPIC_MAX)) return clip(asked, TOPIC_MAX);
  const brief = campaign.briefId ? await getBrief(campaign.tenantId, campaign.briefId) : null;
  const own = brief && brief.orgId === campaign.orgId ? brief : null;
  const parts = [own?.productName, campaign.objective || own?.objective].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  const topic = clip(parts.join(': '), TOPIC_MAX);
  if (!topic) throw refuse('Name the topic: this campaign\'s brief has no product or objective to write about.', 422, 'topic_missing');
  return topic;
}

/** The voice the draft is written in: the approved core message's tone, else plain. */
function voiceFor(campaign: MarketingCampaign): string {
  const tone = typeof campaign.kernel?.tone === 'string' ? clip(campaign.kernel.tone, VOICE_MAX) : '';
  return tone || 'clear and practical';
}

function tagged(campaign: MarketingCampaign, actingUserId: string): Record<string, unknown> {
  return { actingUserId, [CAMPAIGN_RUN_TAG_KEY]: stampCampaignRun(campaign, { role: 'stage' }) };
}

export interface SearchArticleStart { briefRunId: string; topic: string }

/** Step 1: research the topic and save a brief, as the campaign's run. */
export async function startSearchArticle(
  deps: Deps,
  input: { campaign: MarketingCampaign; actingUserId: string; topic?: string; personalTenant?: string; planExempt?: true },
): Promise<SearchArticleStart> {
  const { campaign } = input;
  if (campaign.status === 'archived' || campaign.status === 'completed') {
    throw refuse('This campaign is closed, so nothing new can be written for it.', 422, 'campaign_closed', { status: campaign.status });
  }
  const started = (await listCampaignRuns(campaign.tenantId, campaign.id)).filter((r) => r.workflowId === SEARCH_BRIEF_WORKFLOW_ID && !r.forkOf);
  if (started.length >= SEARCH_ARTICLES_MAX) {
    throw refuse(`This campaign has ${SEARCH_ARTICLES_MAX} search articles already.`, 409, 'search_articles_full', { max: SEARCH_ARTICLES_MAX });
  }
  const topic = await topicFor(campaign, input.topic);
  let startError: unknown;
  const runId = await startWorkflowRun(deps, {
    tenantId: campaign.tenantId,
    workflowId: SEARCH_BRIEF_WORKFLOW_ID,
    inputs: { topic, orgId: campaign.orgId, triggerEventName: TRIGGER_EVENT },
    metadata: tagged(campaign, input.actingUserId),
    ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
    ...(input.planExempt === true ? { planExempt: true as const } : {}),
  }).catch((err: unknown) => { startError = err; return null; });
  if (!runId) throw startRefusal(startError, campaign, 'campaign_search_brief_dispatch_failed');
  log.info('campaign_search_brief_started', { tenantId: campaign.tenantId, campaignId: campaign.id, runId });
  return { briefRunId: runId, topic };
}

function startRefusal(error: unknown, campaign: MarketingCampaign, event: string): OpenwopError {
  log.warn(event, { tenantId: campaign.tenantId, campaignId: campaign.id, error: error instanceof Error ? error.message : String(error ?? 'workflow_not_found') });
  if (error instanceof OpenwopError) return error;
  return new OpenwopError('internal_error', 'The search article could not start. Nothing was changed.', 502, { reason: 'dispatch_failed' });
}

/** The saved brief text: the `brief` step's last completed output. */
async function briefTextOf(storage: Storage, runId: string): Promise<string> {
  let text = '';
  for (const e of await storage.listEvents(runId)) {
    if (e.type !== 'node.completed' || !e.nodeId || !(e.nodeId === 'brief' || e.nodeId.endsWith('_brief'))) continue;
    const content = (e.payload as { outputs?: { content?: unknown } } | undefined)?.outputs?.content;
    if (typeof content === 'string') text = content;
  }
  return text.trim();
}

export interface SearchDraftStart { briefRunId: string; draftRunId: string; resumed?: true }

/**
 * Step 2: draft the article from a completed brief run of this campaign. Idempotent on
 * the brief run (the draft's id is derived from it). Started by the run-end hook as
 * the brief's starter, or by a person who may start runs on the client.
 */
export async function startSearchDraft(
  deps: Deps,
  input: { campaign: MarketingCampaign; briefRunId: string; actingUserId: string; personalTenant?: string; planExempt?: true },
): Promise<SearchDraftStart> {
  const { campaign, briefRunId } = input;
  const brief = await deps.storage.getRun(briefRunId);
  let ours = false;
  try { ours = !!brief && brief.tenantId === campaign.tenantId && brief.workflowId === SEARCH_BRIEF_WORKFLOW_ID && readCampaignRunTag(brief.metadata)?.campaignId === campaign.id; } catch { ours = false; }
  if (!brief || !ours) throw new OpenwopError('not_found', 'No search brief of this campaign has that id.', 404, { briefRunId });
  if (brief.status !== 'completed') throw refuse('The research brief has not finished yet.', 409, 'brief_not_finished', { status: brief.status });
  const draftRunId = searchDraftRunId(briefRunId);
  if (await deps.storage.getRun(draftRunId)) return { briefRunId, draftRunId, resumed: true };
  const content = await briefTextOf(deps.storage, briefRunId);
  if (!content) throw refuse('The research brief came back empty, so there is nothing to draft from. Start a new search article.', 422, 'brief_empty');
  let startError: unknown;
  const started = await startWorkflowRun(deps, {
    tenantId: campaign.tenantId,
    workflowId: SEARCH_DRAFT_WORKFLOW_ID,
    runId: draftRunId,
    inputs: { content, voice: voiceFor(campaign), triggerEventName: TRIGGER_EVENT },
    metadata: { ...tagged(campaign, input.actingUserId), searchBriefRun: briefRunId },
    ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
    ...(input.planExempt === true ? { planExempt: true as const } : {}),
  }).catch((err: unknown) => { startError = err; return null; });
  if (!started) {
    // Another start of the same draft won the id: that is the same draft.
    if (await deps.storage.getRun(draftRunId)) return { briefRunId, draftRunId, resumed: true };
    throw startRefusal(startError, campaign, 'campaign_search_draft_dispatch_failed');
  }
  log.info('campaign_search_draft_started', { tenantId: campaign.tenantId, campaignId: campaign.id, briefRunId, runId: draftRunId });
  return { briefRunId, draftRunId };
}

/**
 * The run-end hook: a completed search brief starts its draft, as the person who
 * started the brief. A fork is not followed (it is a deliberate re-run, and its
 * draft can be started by hand). Every failure is logged and left to the person:
 * the Create step offers "Write the draft" for a finished brief with no draft.
 */
export async function onSearchBriefTerminal(runId: string, status: string): Promise<void> {
  if (status !== 'completed' || !hookDeps) return;
  const run = await hookDeps.storage.getRun(runId);
  // Only a brief this feature started: a fork or a child (both carry a parent run) is
  // a deliberate re-run, and its draft is started by hand.
  if (!run || run.workflowId !== SEARCH_BRIEF_WORKFLOW_ID || run.parentRunId) return;
  let campaignId: string | undefined;
  try { campaignId = readCampaignRunTag(run.metadata)?.campaignId; } catch { campaignId = undefined; }
  const actingUserId = (run.metadata as Record<string, unknown> | undefined)?.actingUserId;
  if (!campaignId || typeof actingUserId !== 'string' || !actingUserId) return;
  const campaign = await getCampaign(run.tenantId, campaignId);
  if (!campaign) return;
  try {
    await startSearchDraft(hookDeps, { campaign, briefRunId: runId, actingUserId });
  } catch (err) {
    log.warn('campaign_search_draft_hook_failed', { tenantId: run.tenantId, campaignId, briefRunId: runId, error: err instanceof Error ? err.message : String(err) });
  }
}
