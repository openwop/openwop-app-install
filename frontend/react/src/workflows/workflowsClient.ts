/**
 * Neutral workflows-list client (ADR 0163 Phase 6).
 *
 * The caller's tenant-scoped workflows (the Phase 1 ownership index,
 * `GET /host/openwop-app/workflows`). Lives here — not in the builder's
 * `backendStore` — so the builder, the agent portfolio editor, and the project
 * workflows tab all share ONE workflow-list client without cross-area coupling
 * (architect review R-extract). `backendStore.listWorkflows` delegates to this.
 */

import { getWorkflowDefinitionRaw } from '../client/workflowsClient.js';
import { assertSynced, authedHeaders, config, fetchOpts } from '../client/config.js';
// Type-only: erased at build, so the builder's module graph stays out of every
// consumer of this neutral client (the chat entry chunk among them).
import type { ChainTemplate } from '../builder/persistence/backendStore.js';

export interface WorkflowSummaryDTO {
  workflowId: string;
  /** ADR 0794 — what the id is, stamped by the server. A client never reads an
   *  id's spelling to decide this. */
  kind: 'workflow' | 'walkthrough';
  name: string;
  nodeCount: number;
  createdAt: string;
  updatedAt: string;
  /** ADR 0369 — present only on unpromoted builder drafts (never listed by default). */
  transient?: boolean;
  /** ADR 0369 — present when archived (listed only with `includeArchived`). */
  archivedAt?: string;
  publishedRevision?: string;
  publishedBehindHead?: boolean;
  /** ADR 0596 (`WFAU-2`) — present when a MODEL authored this workflow. Host-
   *  stamped on the write choke, denormalized onto the ownership row (the only
   *  thing this list projects from), and sticky across later human saves. */
  authoredVia?: string;
  /** ADR 0482 — present only when the owner set a daily budget. */
  budget?: { dailyUsd: number; hardCap: boolean };
  /** ADR 0482 — today's folded spend (present only beside `budget`; includes
   *  debug/eval spend — the counter is money-truth, never segmented). */
  spentTodayUsd?: number;
  /** The picker-templates ADR (extends ADR 0163) — the chain template this
   *  workflow was instantiated from. Absent on a hand-made workflow. */
  fromChainId?: string;
}

/** The caller's owned workflows (scoped + IDOR-safe on the backend). Throws on
 *  a non-OK response; callers add their own fallback where needed. */
export async function listWorkflowSummaries(opts: { includeArchived?: boolean; includeManaged?: boolean } = {}): Promise<WorkflowSummaryDTO[]> {
  // `includeManaged` adds the workflows the host runs for a sync or a rebuild. Only a
  // name lookup asks for them: nobody can edit one, so no picker offers it.
  const params = new URLSearchParams();
  if (opts.includeArchived) params.set('includeArchived', 'true');
  if (opts.includeManaged) params.set('includeManaged', 'true');
  const qs = params.toString(); // not `.size`: Safari before 17 has no such property
  const res = await fetch(`${config.baseUrl}/host/openwop-app/workflows${qs ? `?${qs}` : ''}`, fetchOpts({ headers: authedHeaders() }));
  // ADR 0434 — MUST be the typed `SyncFailureError`, not a plain Error: callers
  // distinguish "server refused" from "offline" via `isOfflineError`, and a
  // plain Error reads as offline, which is what let a 401/429 silently render
  // device-local drafts as the account's workflow list.
  await assertSynced(res);
  return ((await res.json()) as { workflows: WorkflowSummaryDTO[] }).workflows;
}

/** The installed workflow-chain templates (RFC 0013, ADR 0163), host-global
 *  and authed (`GET /host/openwop-app/workflow-chains`; internal chains and
 *  retired aliases are already left out by the server). The ONE catalog read:
 *  the builder gallery (`backendStore.listChainTemplates`) and the chat `/`
 *  picker both call it. Throws the typed `SyncFailureError` on a refusal. */
export async function listChainCatalog(): Promise<ChainTemplate[]> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/workflow-chains`, fetchOpts({ headers: authedHeaders() }));
  await assertSynced(res);
  const body = (await res.json()) as { chains?: unknown };
  return Array.isArray(body.chains) ? (body.chains as ChainTemplate[]) : [];
}

/** ADR 0870 §Stopgap — the host's answer to "is this a demo, and can it run
 *  HERE?" (`GET /host/openwop-app/workflows/availability`). `demo` = the
 *  definition (or a sub-workflow child) uses the sample mock-AI node;
 *  `runnable:false` + `reason:'demo-node-unavailable'` = this deployment does
 *  not register that node (the sign-in posture), so a run would fail. */
export interface WorkflowAvailability {
  workflowId: string;
  known: boolean;
  demo: boolean;
  runnable: boolean;
  reason?: 'demo-node-unavailable';
}

/** Availability for a set of ids, keyed by id. Throws on a non-OK response;
 *  the portfolio falls back to its previous behaviour on failure. */
export async function getWorkflowAvailability(workflowIds: readonly string[]): Promise<Map<string, WorkflowAvailability>> {
  if (workflowIds.length === 0) return new Map();
  const qs = `?ids=${workflowIds.map(encodeURIComponent).join(',')}`;
  const res = await fetch(`${config.baseUrl}/host/openwop-app/workflows/availability${qs}`, fetchOpts({ headers: authedHeaders() }));
  await assertSynced(res);
  const rows = ((await res.json()) as { availability?: WorkflowAvailability[] }).availability ?? [];
  return new Map(rows.map((r) => [r.workflowId, r]));
}

/** ADR 0369 lifecycle verbs. Non-OK throws with the server's error `reason`
 *  in the message (`workflow_referenced`, `workflow_untested`) so callers can
 *  localize by reason instead of parroting the English server string. */
async function lifecycleVerb(workflowId: string, verb: 'archive' | 'unarchive' | 'promote'): Promise<void> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/${verb}`,
    fetchOpts({ method: 'POST', headers: authedHeaders() }),
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => undefined)) as { details?: { reason?: string } } | undefined;
    throw new Error(body?.details?.reason ?? `${verb}_${res.status}`);
  }
}
export const archiveWorkflow = (id: string): Promise<void> => lifecycleVerb(id, 'archive');
export const unarchiveWorkflow = (id: string): Promise<void> => lifecycleVerb(id, 'unarchive');
export const promoteWorkflow = (id: string): Promise<void> => lifecycleVerb(id, 'promote');

/** ADR 0474 — the run-detail revision chip read (owner-gated host-ext).
 *  ADR 0475 extends the same read into the run PROVENANCE surface: the
 *  launch/debug/redrive stamps the normative RunSnapshot omits. */
export interface RunRevisionInfo {
  runId: string;
  workflowId: string;
  definitionRevision?: string;
  definitionResolvedFrom?: string;
  headMoved?: boolean;
  launch?: 'draft';
  launchResolved?: string;
  debug?: { fromNodeId?: string; mode?: string; pinnedNodes?: string[] };
  redriveOf?: string;
}

export async function getRunRevision(runId: string): Promise<RunRevisionInfo | null> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/runs/${encodeURIComponent(runId)}/revision`,
    fetchOpts({ headers: authedHeaders() }),
  );
  if (!res.ok) return null; // fail-soft: the chip is contextual, never blocking
  return (await res.json()) as RunRevisionInfo;
}

/** ADR 0474 — one row of a workflow's revision history. */
export interface WorkflowRevisionRow {
  revisionHash: string;
  createdAt: string;
  name?: string;
  nodeCount: number;
  supersedes?: string;
  createdBy?: string;
  /** ADR 0773 G-03g — the author's display name, when the host could resolve it. */
  createdByName?: string;
  published: boolean;
  /** ADR 1254 P1 — when this revision was first published (absent = never). */
  publishedAt?: string;
  /** ADR 1254 P1 — its version number: the order of first publication. */
  version?: number;
  isHead: boolean;
}

/** ADR 0474 — the owner-gated revision history (newest first, capped 100). */
export async function listWorkflowRevisions(workflowId: string): Promise<WorkflowRevisionRow[]> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/revisions`,
    fetchOpts({ headers: authedHeaders() }),
  );
  if (!res.ok) throw new Error(`revisions_${res.status}`);
  return ((await res.json()) as { items: WorkflowRevisionRow[] }).items;
}

/** ADR 0474 — restore a prior revision as the new head (append-only history;
 *  the response discloses removed nodes that runs had recorded, mirroring the
 *  builder-save contract). */
/** ADR 0789 — restoring a revision of a SHARED (seeded) workflow forks it: the
 *  response then names the tenant's own copy (`workflowId`, `forkedFrom`), which
 *  the caller must adopt exactly as the autosave does. */
export interface RollbackOutcome {
  removedReferencedNodeIds?: string[];
  workflowId?: string;
  forkedFrom?: string;
  revision?: string;
  repointFailed?: string[];
}
export async function rollbackWorkflow(workflowId: string, revisionHash: string): Promise<RollbackOutcome> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/rollback`,
    fetchOpts({ method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ revisionHash }) }),
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => undefined)) as { details?: { reason?: string } } | undefined;
    throw new Error(body?.details?.reason ?? `rollback_${res.status}`);
  }
  return (await res.json()) as RollbackOutcome;
}

/** ADR 0482 — a workflow's daily budget (null when unset). */
export interface WorkflowBudgetInfo {
  dailyUsd: number;
  hardCap: boolean;
  updatedAt: string;
}

/** ADR 0482 — the owner-gated budget read: the budget (null when unset) +
 *  today's folded spend. Throws on non-OK (the dialog surfaces it). */
export async function getWorkflowBudget(workflowId: string): Promise<{ budget: WorkflowBudgetInfo | null; spentTodayUsd: number }> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/budget`,
    fetchOpts({ headers: authedHeaders() }),
  );
  if (!res.ok) throw new Error(`budget_get_${res.status}`);
  return (await res.json()) as { budget: WorkflowBudgetInfo | null; spentTodayUsd: number };
}

/** ADR 0482 — set the daily budget. Validation mirrors the server's
 *  (dailyUsd finite > 0); a 400 surfaces as `budget_put_400`. */
export async function putWorkflowBudget(workflowId: string, input: { dailyUsd: number; hardCap: boolean }): Promise<WorkflowBudgetInfo> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/budget`,
    fetchOpts({ method: 'PUT', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(input) }),
  );
  if (!res.ok) throw new Error(`budget_put_${res.status}`);
  return ((await res.json()) as { budget: WorkflowBudgetInfo }).budget;
}

/** ADR 0482 — clear the budget (`dailyUsd: null` is the server's clear form). */
export async function clearWorkflowBudget(workflowId: string): Promise<void> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/budget`,
    fetchOpts({ method: 'PUT', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ dailyUsd: null }) }),
  );
  if (!res.ok) throw new Error(`budget_clear_${res.status}`);
}

/** One declared run input of a workflow — the `variables[]` contract Phase 1 lifts
 *  from a chain's `parameters` (workflow-definition.schema.json). A run supplies
 *  values for these via `POST /v1/runs.inputs`; a `required` variable with no
 *  `defaultValue` must be answered before the run can start. */
export interface RunVariable {
  name: string;
  /** JSON-Schema type hint (string / number / integer / boolean / …); absent ⇒ string. */
  type?: string;
  description?: string;
  required: boolean;
  defaultValue?: unknown;
}

/** The workflow's declared run inputs (`definition.variables`), via the spec
 *  endpoint `GET /workflows/{workflowId}` on the major-2 client (ADR 0730 C.4).
 *  Returns `[]` when the workflow declares none (a zero-input workflow runs
 *  directly), and also when the workflow is gone — a missing definition and a
 *  definition with no variables lead to the same UI, a plain run. Any other
 *  failure throws so the caller can fall back. */
export async function getWorkflowRunInputs(workflowId: string): Promise<RunVariable[]> {
  const def = await getWorkflowDefinitionRaw(workflowId);
  return def && Array.isArray(def.variables) ? runInputsRead(def, def.variables as RunVariable[]) : [];
}

/** Issue 5897 — a deferred chain copy declares a variable for EVERY chain
 *  parameter, but a parameter frozen at copy time (an `orgId`, or the `model` of a
 *  copy made before provider/model were bound per run) is read by nothing. Offering
 *  it told people their choice was recorded and used while the run ignored it. So a
 *  deferred-materialized variable (one named in `metadata.deferredParameterAliases`)
 *  is offered only when the definition names it somewhere else: a node, an edge, or
 *  a lifted prompt template. Fails open: when a node holds a `*PromptRef` whose
 *  template is not in the definition, every variable is kept. Exported for tests. */
export function runInputsRead(def: Record<string, unknown>, variables: RunVariable[]): RunVariable[] {
  const metadata = (def.metadata && typeof def.metadata === 'object' ? def.metadata : {}) as Record<string, unknown>;
  const aliases = metadata.deferredParameterAliases;
  if (!aliases || typeof aliases !== 'object') return variables;
  const materialized = new Set(Object.values(aliases as Record<string, unknown>).filter((v): v is string => typeof v === 'string'));
  if (materialized.size === 0) return variables;
  const nodes = Array.isArray(def.nodes) ? def.nodes : [];
  const refsTemplate = nodes.some((n) => /PromptRefs?"\s*:/.test(JSON.stringify((n as { config?: unknown }).config ?? {})));
  if (refsTemplate && !Array.isArray(metadata.mintedPromptTemplates)) return variables;
  const rest = { ...metadata };
  delete rest.deferredParameterAliases;
  const haystack = JSON.stringify([nodes, def.edges ?? [], rest]);
  const named = (name: string): boolean => new RegExp(`(?<![\\w])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`).test(haystack);
  return variables.filter((v) => !materialized.has(v.name) || named(v.name));
}
