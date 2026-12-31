/**
 * ADR 1377 item 20 — simulated visitors on one page. A try is a run of the workflow template
 * `cms.try-as-visitors`: this makes a copy with the choices filled in, starts it and waits.
 * The copy is archived as soon as its run is started, whatever the screen does next, so tries do
 * not pile up in the list of workflows. An archived workflow keeps its running runs.
 */
import { WopError } from '@openwop/openwop';
import { instantiateChain } from '../../builder/persistence/backendStore.js';
import { getEffectiveAccess } from '../../client/accessClient.js';
import { authedHeaders, fetchOpts } from '../../client/config.js';
import { createRun, getRun } from '../../client/runsClient.js';
import { archiveWorkflow } from '../../workflows/workflowsClient.js';
import { asJson, base } from './cmsClient.js';

/** LOCKSTEP with `VISITOR_TYPES` in the backend's `simulatedVisitStore.ts`. */
export const VISITOR_TYPES = ['first_time', 'in_a_hurry', 'careful_buyer', 'price_checker', 'screen_reader'] as const;
export type VisitorType = typeof VISITOR_TYPES[number];
export const TASK_MAX = 300;
/** LOCKSTEP with the same constant there. */
export const TRIES_PER_HOUR = 20;
export const TRY_CHAIN = 'cms.try-as-visitors';

export interface SimulatedTry {
  played: VisitorType;
  /** `left`: went on to another website. `limited`: one of our own limits ended or narrowed it,
   *  so it is neither done nor given up. */
  outcome: 'done' | 'stopped' | 'left' | 'limited' | 'failed';
  /** A page was too long to be read whole. */
  cut?: true;
  /** The visitor wanted another page after the last one a try may open. */
  pageLimit?: true;
  /** The visitor wanted to follow a link that cannot be read here. */
  linkLimit?: true;
  /** `wouldUse` leads to a page that does not exist. */
  deadLink?: true;
  /** `wouldUse` leads to this other website. */
  leavesTo?: string;
  pages: Array<{ pageId: string; title: string; looked: Array<{ part: number; thought: string }>; opened?: string; /** Not published when it was read. */ unpublished?: true }>;
  reason: string;
  quote?: string;
  wouldUse?: string;
  /** `wouldUse` sends a form: nothing was sent, so it was not "done". */
  sendsForm?: true;
  /** The section looked at last. Empty: the menu, the footer, or a section that is gone. */
  at?: { sectionId?: string; n?: number; heading?: string };
}
export interface SimulatedVisit { visitId: string; version: number; task: string; tries: SimulatedTry[]; createdAt: string;
  /** The pages that read differently now, by name. Null: a result from before that was kept. */
  changed?: string[] | null }

export async function listSimulatedVisits(orgId: string, pageId: string): Promise<SimulatedVisit[]> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/simulated-visits`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ visits: SimulatedVisit[] }>(res, 'listSimulatedVisits')).visits;
}

/** `refused`: nothing was started, so there is no result to wait for. */
export type TryEnd = { ended: 'done' } | { ended: 'refused'; code: string } | { ended: 'failed'; code: string } | { ended: 'still_running' };
const POLL_MS = 2_000;
const POLLS = 300; // ten minutes
const UNREAD_MAX = 5; // status reads in a row that may fail before the waiting ends

/** The client a try is for (ADR 1132): its organisation, so only that client's people can read the
 *  copy, which holds the task and the page. None for the workspace itself, which is no client.
 *  When that cannot be told it is named all the same: the server then refuses, and leaks nothing. */
const clientOf = (orgId: string, tenantId: string | undefined): string | undefined => (tenantId === orgId ? undefined : orgId);

const codeOf = (e: unknown): string => (e instanceof WopError ? e.envelope?.error ?? '' : e instanceof Error ? String(('code' in e && e.code) || ('reason' in e && e.reason) || '') : '');
/** The server answered and said no. Anything else (no answer, a server error) may have started. */
const saidNo = (e: unknown): boolean => e instanceof Error && 'status' in e && typeof e.status === 'number' && e.status >= 400 && e.status < 500;

/** May this person start a try? It changes nothing on the page but runs a workflow, so it needs the
 *  right to edit the organisation's pages and, in a shared workspace, the right to start workflows,
 *  which only a role in the workspace itself gives (ADR 0815 D1b). `unknown`: the server decides. */
export async function mayTry(orgId: string, tenantId: string): Promise<'yes' | 'no_pages' | 'no_workflows' | 'unknown'> {
  const may = async (id: string): Promise<boolean> => (await getEffectiveAccess({ orgId: id })).scopes.includes('workspace:write');
  try {
    if (!(await may(orgId))) return 'no_pages';
    return !tenantId.startsWith('ws:') || tenantId === orgId || (await may(tenantId)) ? 'yes' : 'no_workflows';
  } catch (e) {
    console.warn('[cms] rights for a try not read:', e instanceof Error ? e.message : e);
    return 'unknown';
  }
}

/** Start a try and wait for its end. `alive` stops the waiting, not the run. `tenantId`: the page's workspace. */
export async function tryAsVisitors(params: { orgId: string; pageId: string; task: string; visitors: VisitorType[]; /** What the reasons are written in: the language of the person's screen. */ language: string }, alive: () => boolean, tenantId?: string): Promise<TryEnd> {
  let made;
  // Without a copy there is no run, whatever went wrong.
  try { made = await instantiateChain(TRY_CHAIN, { ...params }, clientOf(params.orgId, tenantId)); } catch (e) { return { ended: 'refused', code: codeOf(e) }; }
  const started = createRun({ workflowId: made.workflowId, inputs: {}, metadata: { manual: { source: 'cms-visitors' } } });
  // Tidying only, also when the start was refused: a copy that stays in the list does no harm.
  const start = await started.then(({ runId }) => ({ runId }), (e: unknown) => { if (saidNo(e)) return { refused: codeOf(e) }; throw e; }).finally(() => archiveWorkflow(made.workflowId).catch(() => archiveWorkflow(made.workflowId))
    .catch((e: unknown) => console.warn('[cms] try copy not archived:', e instanceof Error ? e.message : e)));
  if ('refused' in start) return { ended: 'refused', code: start.refused };
  const { runId } = start;
  let unread = 0;
  for (let i = 0; i < POLLS && alive(); i += 1) {
    const run = await getRun(runId).catch(() => 'unread' as const); // one read that failed says nothing about the run
    unread = run === 'unread' ? unread + 1 : 0;
    if (unread >= UNREAD_MAX) break;
    if (run !== 'unread' && (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled')) {
      return run.status === 'completed' ? { ended: 'done' } : { ended: 'failed', code: run.error?.code ?? run.status };
    }
    await new Promise((r) => { setTimeout(r, POLL_MS); });
  }
  return { ended: 'still_running' };
}

export const visitorsPath = (orgId: string, pageId: string): string => `/cms/visitors/${encodeURIComponent(orgId)}/${encodeURIComponent(pageId)}`;

/** Why a try ended without a result, by the code it ended with. Each has words of its own,
 *  and a code this list does not know is said to be unknown, never put down to the AI. */
const FAILURES: Record<string, readonly string[]> = {
  invalid_model_output: ['invalid_model_output', 'envelope_invalid', 'envelope_truncation_unrecoverable', 'structured_output_invalid'],
  page_not_readable: ['page_not_readable'],
  no_ai: ['byok_required', 'byok_required_but_unresolved', 'credential_required', 'credential_unavailable', 'credential_scope_forbidden', 'provider_not_supported', 'provider_policy_denied', 'model_not_supported', 'model_not_allowed', 'no_model_available', 'host_capability_missing'],
  busy: ['provider_rate_limited', 'rate_limited'],
  budget: ['byok_personal_budget_exceeded', 'budget_exceeded', 'daily_limit_reached'],
  hourly: ['visitors_hourly_limit'],
  slow: ['provider_timed_out'],
  provider: ['provider_unavailable', 'provider_error'],
  refused: ['safety_filter', 'content_filtered', 'envelope_refusal'],
  forbidden: ['forbidden_scope', 'forbidden'],
  off: ['host_capability_disabled'],
  cancelled: ['cancelled'],
};
export const tryFailedKey = (code: string): string => `visitorsFailed_${Object.keys(FAILURES).find((k) => FAILURES[k]!.includes(code)) ?? 'unknown'}`;
/** The same for a try that never started. A refusal here is about starting workflows: the right to
 *  edit the page is checked later, inside the run. */
export const tryStoppedKey = (code: string): string => {
  const key = tryFailedKey(code);
  // Too many copies or runs in a short time: no AI provider was asked yet.
  return key === 'visitorsFailed_unknown' ? 'visitorsFailed_notStarted' : key === 'visitorsFailed_busy' ? 'visitorsFailed_tooManyStarts' : key === 'visitorsFailed_forbidden' ? 'visitorsFailed_notAllowed' : key;
};
