/**
 * ADR 1270 P2 — the ONE start of a copy-bank run, and the read of a brief's copy bank.
 *
 * The chat tool (`openwop:campaign-brief.copy-bank`) and the brief page's route
 * (`POST …/briefs/:briefId/copy-bank`) both start runs through `startCopyBankRun`, so
 * the counts, the kernel checks and the duplicate-start guard cannot drift between the
 * two doors. Each caller has already checked the toggle and `workspace:write` on the
 * brief; this module checks what is about the brief itself.
 *
 * It lives in its own module because `agentTools.ts` imports `routes.ts`: the route
 * importing the tool module back would make a cycle.
 */
import { startWorkflowRun, type StartRunDeps } from '../../host/runStarter.js';
import { claimIgnition, recordIgnitionRun, releaseIgnition, ignitionKey } from '../../host/ignitionGuard.js';
import { CAMPAIGN_RUN_TAG_KEY, campaignRunTagForBrief } from '../../host/campaignRefs.js';
import { createLogger } from '../../observability/logger.js';
import type { Storage } from '../../storage/storage.js';
import type { RunRecord } from '../../types.js';
import { getBrief } from './briefService.js';
import { listAllHooks, type Hook } from './hookBankService.js';
import { COPY_BANK_WORKFLOW_ID } from './intelWorkflows.js';

const log = createLogger('campaign-brief.copy-bank');

/** The run inputs that ask for lines, one per format (`cta` lines are asked as `ctas`). */
export const COPY_BANK_COUNT_INPUTS = ['headlines', 'subheads', 'ctas'] as const;
export type CopyBankCountInput = (typeof COPY_BANK_COUNT_INPUTS)[number];
export const COPY_BANK_MAX_PER_FORMAT = 50;
/** How many of the workspace's newest copy-bank runs the "last run" read looks through. */
export const COPY_BANK_RECENT_RUNS = 50;

/**
 * ADR 1154 D3 — the run tag for a brief-step run, when the brief already has a
 * campaign. Composed by the campaign's owner through the host seam (this
 * feature never imports it). A brief with no campaign, or a failed lookup,
 * starts the run untagged, as before.
 */
export async function briefRunTag(tenantId: string, briefId: string): Promise<Record<string, unknown>> {
  try {
    const tag = await campaignRunTagForBrief(tenantId, briefId, { role: 'brief' });
    return tag ? { [CAMPAIGN_RUN_TAG_KEY]: tag } : {};
  } catch (err) {
    log.warn('brief_run_tag_failed', { tenantId, briefId, error: err instanceof Error ? err.message : String(err) });
    return {};
  }
}

export type CopyBankRefusal = { ok: false; code: 'validation_error' | 'kernel_required' | 'kernel_stale'; message: string; field?: CopyBankCountInput };

export type CopyBankStartResult =
  | { ok: true; runId: string; reused: false }
  /** An identical start moments ago: its run (null if it has not recorded one yet). */
  | { ok: true; runId: string | null; reused: true }
  | CopyBankRefusal
  /** The run starter refused or threw: the caller maps `error` (plan, budget, …). */
  | { ok: false; code: 'start_failed'; message: string; error: unknown };

/** The requested counts: each absent, or a whole number from 0 to the per-format cap, and not all zero. */
export function parseCopyBankCounts(input: Record<string, unknown>):
  | { ok: true; counts: Partial<Record<CopyBankCountInput, number>> }
  | CopyBankRefusal {
  const counts: Partial<Record<CopyBankCountInput, number>> = {};
  for (const k of COPY_BANK_COUNT_INPUTS) {
    const v = input[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > COPY_BANK_MAX_PER_FORMAT) {
      return { ok: false, code: 'validation_error', message: `\`${k}\` must be a whole number from 0 to ${COPY_BANK_MAX_PER_FORMAT}.`, field: k };
    }
    counts[k] = v;
  }
  if (COPY_BANK_COUNT_INPUTS.every((k) => counts[k] === 0)) {
    return { ok: false, code: 'validation_error', message: 'Ask for at least one headline, subhead or call to action.' };
  }
  return { ok: true, counts };
}

export async function startCopyBankRun(deps: StartRunDeps, req: {
  tenantId: string;
  briefId: string;
  actingUserId: string;
  input: Record<string, unknown>;
  /** Spread into the run request (the chat lane's forwarded plan exemption). */
  runExtras?: Record<string, unknown>;
  /** Spread into the run metadata (the chat lane's `chatSessionId`). */
  metadataExtras?: Record<string, unknown>;
}): Promise<CopyBankStartResult> {
  const parsed = parseCopyBankCounts(req.input);
  if (!parsed.ok) return parsed;
  const { counts } = parsed;
  // The lines argue the APPROVED, current kernel: refuse before a run starts.
  const current = await getBrief(req.tenantId, req.briefId);
  if (!current?.kernel) {
    return { ok: false, code: 'kernel_required', message: 'This brief has no approved messaging kernel yet. Generate and approve the kernel first; every copy-bank line argues it.' };
  }
  if (current.kernelStale) {
    return { ok: false, code: 'kernel_stale', message: 'The brief changed after its messaging kernel was approved. Regenerate and approve the kernel first.' };
  }
  const key = ignitionKey('campaign-brief.copy-bank', req.briefId, COPY_BANK_COUNT_INPUTS.map((k) => String(counts[k] ?? '')).join(','));
  const claim = await claimIgnition(req.tenantId, key);
  if (!claim.claimed) return { ok: true, runId: claim.existingRunId ?? null, reused: true };
  let startError: unknown;
  const runId = await startWorkflowRun(deps, {
    tenantId: req.tenantId,
    workflowId: COPY_BANK_WORKFLOW_ID,
    ...(req.runExtras ?? {}),
    inputs: { briefId: req.briefId, ...counts },
    metadata: {
      actingUserId: req.actingUserId,
      ...(req.metadataExtras ?? {}),
      campaignBrief: { briefId: req.briefId, kind: 'copy-bank' },
      ...(await briefRunTag(req.tenantId, req.briefId)),
    },
  }).catch((err) => {
    log.warn('copy_bank_dispatch_threw', { tenantId: req.tenantId, briefId: req.briefId, error: err instanceof Error ? err.message : String(err) });
    startError = err;
    return null;
  });
  if (!runId) {
    await releaseIgnition(req.tenantId, key);
    return { ok: false, code: 'start_failed', message: 'The copy-bank workflow could not start.', error: startError };
  }
  await recordIgnitionRun(req.tenantId, key, runId);
  log.info('copy_bank_dispatched', { tenantId: req.tenantId, briefId: req.briefId, runId });
  return { ok: true, runId, reused: false };
}

/** One format the last run did not fill: what was asked, what landed, and why lines were dropped. */
export interface CopyBankShortfall { format: string; requested: number; got: number; dropped: Record<string, number> }

export interface CopyBankLastRun {
  runId: string;
  status: RunRecord['status'];
  createdAt: string;
  requested?: Record<string, number>;
  /** Present once the run's copy-bank step completed. */
  complete?: boolean;
  shortfall?: CopyBankShortfall[];
  /** A failed run's typed error (`copy_bank_empty`, a refused start, …). */
  error?: { code: string; message: string };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function shortfallOf(raw: unknown): CopyBankShortfall[] {
  if (!Array.isArray(raw)) return [];
  const out: CopyBankShortfall[] = [];
  for (const s of raw) {
    if (!isObj(s) || typeof s.format !== 'string' || !isNum(s.requested) || !isNum(s.got)) continue;
    const dropped: Record<string, number> = {};
    if (isObj(s.dropped)) for (const [k, v] of Object.entries(s.dropped)) if (isNum(v)) dropped[k] = v;
    out.push({ format: s.format, requested: s.requested, got: s.got, dropped });
  }
  return out;
}

/**
 * The brief's newest copy-bank run among the workspace's `COPY_BANK_RECENT_RUNS`
 * newest, and what its copy-bank step reported. A run counts only when it is the copy-bank
 * workflow in this tenant (the query) and stamped for this brief by `startCopyBankRun`.
 */
export async function lastCopyBankRun(storage: Storage, tenantId: string, briefId: string): Promise<CopyBankLastRun | null> {
  const runs = await storage.listRuns({ tenantId, workflowId: COPY_BANK_WORKFLOW_ID, limit: COPY_BANK_RECENT_RUNS });
  // The query already holds the tenant and the workflow; the tag names the brief.
  const run = runs.find((r) => { const tag = r.metadata?.campaignBrief; return isObj(tag) && tag.briefId === briefId; });
  if (!run) return null;
  const last: CopyBankLastRun = { runId: run.runId, status: run.status, createdAt: run.createdAt };
  if (run.error) last.error = { code: run.error.code, message: run.error.message };
  // The LATEST completion of the copy-bank step (a retry within the run re-completes it).
  let outputs: Record<string, unknown> | null = null;
  for (const e of await storage.listEvents(run.runId)) {
    if (e.type !== 'node.completed' || !e.nodeId || !(e.nodeId === 'generate_copy_bank' || e.nodeId.endsWith('_generate_copy_bank'))) continue;
    const o = (e.payload as { outputs?: unknown } | undefined)?.outputs;
    if (isObj(o)) outputs = o;
  }
  if (outputs) {
    if (isObj(outputs.requested)) {
      const requested: Record<string, number> = {};
      for (const [k, v] of Object.entries(outputs.requested)) if (isNum(v)) requested[k] = v;
      last.requested = requested;
    }
    last.complete = outputs.complete === true;
    last.shortfall = shortfallOf(outputs.shortfall);
  }
  return last;
}

/** The lines this brief's copy bank wrote: the client's hook bank, narrowed to the brief.
 *  Narrowed from the UNCAPPED read: the UI list's cap is over the whole client's bank,
 *  so filtering after it would hide this brief's lines in a busy bank. */
export async function copyBankLines(tenantId: string, orgId: string, briefId: string): Promise<Hook[]> {
  return (await listAllHooks(tenantId, orgId)).filter((h) => h.briefId === briefId);
}
