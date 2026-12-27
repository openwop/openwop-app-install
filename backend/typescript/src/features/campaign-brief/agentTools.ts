/**
 * Campaign Brief Strategist chat tools (CFP-1 / CHAT-FIRST-PORT-AUDIT #1; the
 * ADR 0308 seam, the `creative-briefs.list` + kicktodo-creator precedents).
 *
 * Before CFP-1 the Strategist pack allowlisted raw `feature.campaign-brief.nodes.*`
 * typeIds that project into NO conversational tool, so the agent resolved zero
 * tools and fell back to a bare narrating completion — and the flagship
 * "generate the messaging kernel" plus the whole market-intel pipeline had NO
 * igniter anywhere (not a route, not the scheduler, not a chat tool). These tools
 * make the persona ACT:
 *   - READS (fail EMPTY without an acting user): `get-brief`, `validate`.
 *   - ACTIONS (fail TYPED): `research.run` → `startWorkflowRun(MARKET_INTEL)`,
 *     `generate-kernel` → `startWorkflowRun(KERNEL)`. Both emit the authoritative
 *     `workflow_run` conversation turn so the dispatched run renders inline; the
 *     workflow's `core.approvalGate` renders in the PARENT run (gates are invisible
 *     from child runs — keep them top-level).
 *
 * Authority parity (hard rule #1): every tool shares the campaign-brief ROUTES'
 * predicate — `orgScopeGranted(... scope)` in the brief's own org (the
 * no-existence-leak `loadBriefScoped` shape: reads need `workspace:read`, the
 * pipeline actions need `workspace:write`). Toggle honesty (campaign-brief is OFF
 * by default) lives in each tool's `run` — a disabled feature has no surface, so
 * every tool fails closed FIRST with the SAME subject shape as the route gate.
 *
 * The run-starter `deps` ride the registration closure (the kicktodo-creator
 * pattern) since a chat-time tool scope carries no `storage`/`hostSuite`.
 */

import { BUYER_STAGES, CAMPAIGN_CHANNELS } from './types.js';
import { strictCurrencyExponent } from '../../host/currencyUnits.js';
import type { BriefBudget } from './types.js';
import { isTerminalRunStatus } from '@openwop/openwop';
import { registerFeatureAgentTool } from '../../host/agentToolProvider.js';
import { startWorkflowRun, type StartRunDeps } from '../../host/runStarter.js';
import { claimIgnition, recordIgnitionRun, releaseIgnition, ignitionKey, reclaimAfterFinishedRun } from '../../host/ignitionGuard.js';
import { surfaceDispatchedRun, type TurnRunDispatchSink } from '../../host/turnRunDispatch.js';
import { createLogger } from '../../observability/logger.js';
import { createBriefChecked, orgScopeGranted } from './routes.js';
import { startBriefSeedsRun } from './briefSeeds.js';
import { OpenwopError } from '../../types.js';
import { getBrief, validateBrief } from './briefService.js';
import { isTargetingPlatform, TARGETING_PLATFORMS } from './targetingService.js';
import { BRIEF_SEEDS_WORKFLOW_ID, COPY_BANK_WORKFLOW_ID, MARKET_INTEL_WORKFLOW_ID, KERNEL_WORKFLOW_ID } from './intelWorkflows.js';
import { briefRunTag, startCopyBankRun, COPY_BANK_MAX_PER_FORMAT } from './copyBankStart.js';
import { untrustedToolError, launchRefusalResult, resolveFeatureAccess, featureUnavailable } from '../../host/agentToolKit.js';
import { forwardedPlanExemption } from '../../host/operatorPlanExemption.js';
import { presentOffer } from './offer.js';
import { kernelForModel } from './briefContext.js';

const log = createLogger('campaign-brief.agent-tools');

const TOGGLE_ID = 'campaign-brief';
const STRATEGIST_AGENT_ID = 'vendor.openwop-app.campaign-brief.agents.brief-strategist';

export const CAMPAIGN_BRIEF_GET_TOOL_ID = 'openwop:campaign-brief.get-brief';
export const CAMPAIGN_BRIEF_VALIDATE_TOOL_ID = 'openwop:campaign-brief.validate';
export const CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID = 'openwop:campaign-brief.research.run';
export const CAMPAIGN_BRIEF_GENERATE_KERNEL_TOOL_ID = 'openwop:campaign-brief.generate-kernel';
export const CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID = 'openwop:campaign-brief.copy-bank';
export const CAMPAIGN_BRIEF_CREATE_TOOL_ID = 'openwop:campaign-brief.create-brief';
export const CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID = 'openwop:campaign-brief.seeds.run';

/** The scope every conversational tool call carries (the ADR 0324 composer). */
export interface ToolScope {
  tenantId: string;
  actingUserId?: string | undefined;
  agentProfileId?: string | undefined;
  /** ADR 1108 — read only through the kit / `operatorPlanExemption.ts`. */
  personalTenant?: string | undefined;
  planExempt?: boolean | undefined;
  conversationId?: string | undefined;
  runId?: string | undefined;
  /** Present on the conversation transport — see `host/turnRunDispatch.ts`. */
  onRunDispatched?: TurnRunDispatchSink | undefined;
}

type ToolResult = { content: string; isError?: boolean; hostMessage?: true };

function toolError(error: string, message: string, extra?: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify({ ...extra, error, message }), isError: true, hostMessage: true };
}

/** Per-call access honesty (ADR 0308 D2) — fail-closed FIRST, through the kit's
 *  subject (ADR 1108): the route's `{ tenantId, userId? }` plus the listed
 *  operator's plan exemption, which the route gets from `toggleSubjectOf(req)`
 *  and this comment used to claim it shared when it did not. `null` = allowed;
 *  else the typed refusal — `not_entitled` for a plan refusal, so the model is
 *  not told to flip a toggle that is already on. */
async function featureRefusal(scope: ToolScope): Promise<ToolResult | null> {
  const assignment = await resolveFeatureAccess(TOGGLE_ID, scope);
  return assignment?.enabled ? null : featureUnavailable(assignment, 'Personas & Campaign Brief');
}

/**
 * Load a brief and gate the acting user in the brief's org — the `loadBriefScoped`
 * route shape. Returns `{ ok: false, empty }` when the brief is absent OR
 * unreadable (uniform not-found, no existence leak). For actions, `scope` is
 * `workspace:write` — a reader who lacks write gets `forbidden` (not `empty`).
 */
async function loadBriefForTool(
  tenantId: string,
  actingUserId: string,
  briefId: string,
  requiredScope: 'workspace:read' | 'workspace:write',
): Promise<{ ok: true; brief: NonNullable<Awaited<ReturnType<typeof getBrief>>> } | { ok: false; reason: 'not_found' | 'forbidden' }> {
  const brief = await getBrief(tenantId, briefId);
  if (!brief || !(await orgScopeGranted(tenantId, actingUserId, brief.orgId, 'workspace:read'))) {
    return { ok: false, reason: 'not_found' };
  }
  if (requiredScope === 'workspace:write' && !(await orgScopeGranted(tenantId, actingUserId, brief.orgId, 'workspace:write'))) {
    return { ok: false, reason: 'forbidden' };
  }
  return { ok: true, brief };
}

/** Host-derived monetary grounding; stored budgets remain ISO minor units.
 * Decimal insertion preserves safe integer precision without floating-point
 * division or runtime-dependent Intl display exponents. */
type PresentedAmount =
  | { status: 'available'; major: string }
  | { status: 'unavailable'; reason: 'amount_missing' | 'invalid_amount' | 'currency_missing' | 'unsupported_currency' };

function presentBudget(budget: BriefBudget | undefined) {
  if (!budget) return null;
  const currency = budget.currency ?? null;
  const exponent = strictCurrencyExponent(budget.currency);
  const amount = (minor: number | undefined): PresentedAmount => {
    if (minor === undefined) return { status: 'unavailable', reason: 'amount_missing' };
    if (!Number.isSafeInteger(minor) || minor < 0) return { status: 'unavailable', reason: 'invalid_amount' };
    if (!currency) return { status: 'unavailable', reason: 'currency_missing' };
    if (exponent === null) return { status: 'unavailable', reason: 'unsupported_currency' };
    const digits = String(minor).padStart(exponent + 1, '0');
    return { status: 'available', major: exponent === 0 ? digits : `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}` };
  };
  return {
    unit: 'major_currency_units',
    currency,
    minorUnitExponent: exponent,
    total: amount(budget.totalMinor),
    perChannel: Object.fromEntries(Object.entries(budget.perChannel ?? {}).map(([channel, minor]) => [channel, amount(minor)])),
  };
}

// ── READ: get-brief ──────────────────────────────────────────────────────────
export async function runGetBriefTool(input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const refused = await featureRefusal(scope);
  if (refused) return refused;
  const actingUserId = scope.actingUserId;
  if (!actingUserId) {
    return { content: JSON.stringify({ brief: null, note: 'No acting user on this turn — brief access is resolved per signed-in user.' }) };
  }
  const briefId = typeof input.briefId === 'string' ? input.briefId.trim() : '';
  if (!briefId) return toolError('validation_error', '`briefId` is required.');
  const loaded = await loadBriefForTool(scope.tenantId, actingUserId, briefId, 'workspace:read');
  if (!loaded.ok) return { content: JSON.stringify({ brief: null, note: 'Brief not found, or you lack read access to it.' }) };
  const b = loaded.brief;
  return {
    content: JSON.stringify({
      brief: {
        id: b.id,
        orgId: b.orgId,
        name: b.name,
        // R2 CB-SP-10 — the projection omitted the very sections the tool tells
        // the model to ground in ("the ACTUAL brief"): the human-authored value
        // prop, proof points, objective and status were invisible to the
        // strategist iterating on the kernel.
        status: b.status,
        objective: b.objective ?? null,
        productName: b.productName,
        productDescription: b.productDescription ?? null,
        industryVertical: b.industryVertical,
        messaging: b.messaging,
        groundingPolicy: b.groundingPolicy ?? null,
        competitors: b.competitors ?? [],
        budget: b.budget ?? null,
        // CMP-05 (ADR 1273) — the offer, money as exact major-unit strings beside the minor units.
        offer: presentOffer(b.offer),
        brandId: b.brandId ?? null,
        kbCollectionId: b.kbCollectionId ?? null,
        personaIds: b.personaIds,
        channels: b.channels,
        // CMP-06 (ADR 1274 D4) — objections included; the editor's user id is not.
        kernel: b.kernel ? kernelForModel(b.kernel) : null,
        // ADR 1020 D8 — a stale kernel is not used by generation; say so.
        kernelStale: b.kernelStale === true,
      },
      budgetPresentation: presentBudget(b.budget),
      validation: validateBrief(b),
    }),
  };
}

// ── READ: validate ─────────────────────────────────────────────────────────
export async function runValidateTool(input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const refused = await featureRefusal(scope);
  if (refused) return refused;
  const actingUserId = scope.actingUserId;
  if (!actingUserId) {
    return { content: JSON.stringify({ valid: false, issues: [], enabledChannels: [], note: 'No acting user on this turn — brief access is resolved per signed-in user.' }) };
  }
  const briefId = typeof input.briefId === 'string' ? input.briefId.trim() : '';
  if (!briefId) return toolError('validation_error', '`briefId` is required.');
  const loaded = await loadBriefForTool(scope.tenantId, actingUserId, briefId, 'workspace:read');
  if (!loaded.ok) return { content: JSON.stringify({ valid: false, issues: [], enabledChannels: [], note: 'Brief not found, or you lack read access to it.' }) };
  return { content: JSON.stringify(validateBrief(loaded.brief)) };
}

/** Shared action preamble: toggle + acting user + write-scope gate on the brief. */
async function guardBriefAction(
  input: Record<string, unknown>,
  scope: ToolScope,
): Promise<{ ok: true; briefId: string; orgId: string } | { ok: false; result: ToolResult }> {
  const refused = await featureRefusal(scope);
  if (refused) return { ok: false, result: refused };
  if (!scope.actingUserId) {
    return { ok: false, result: toolError('acting_user_required', 'This action can only run from a human-initiated turn.') };
  }
  const briefId = typeof input.briefId === 'string' ? input.briefId.trim() : '';
  if (!briefId) return { ok: false, result: toolError('validation_error', '`briefId` is required.') };
  const loaded = await loadBriefForTool(scope.tenantId, scope.actingUserId, briefId, 'workspace:write');
  if (!loaded.ok) {
    if (loaded.reason === 'forbidden') {
      return { ok: false, result: toolError('forbidden', 'You need workspace:write in this brief\'s organization to run this.') };
    }
    return { ok: false, result: untrustedToolError('not_found', 'That brief (id below) was not found.', briefId) };
  }
  return { ok: true, briefId, orgId: loaded.brief.orgId };
}

// ── ACTION: research.run (ignite the market-intel pipeline) ──────────────────
export async function runResearchRunTool(deps: StartRunDeps, input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const guard = await guardBriefAction(input, scope);
  if (!guard.ok) return guard.result;
  const platformInput = typeof input.platform === 'string' ? input.platform.trim().toLowerCase() : '';
  // ADR 1020 (CS70WF-18) — an unknown platform is a typed refusal; it used to
  // become `meta` silently. Absent still defaults to meta, as the tool says.
  if (platformInput && !isTargetingPlatform(platformInput)) {
    return toolError('validation_error', 'Pass a `platform` this tool supports, or leave it out for meta.', { validPlatforms: [...TARGETING_PLATFORMS] });
  }
  const platform = isTargetingPlatform(platformInput) ? platformInput : 'meta';
  // ADR 1020 (grade-ux H3) — angles argue the APPROVED, current kernel. Refuse
  // before starting, rather than after the evidence step has already saved.
  const current = await getBrief(scope.tenantId, guard.briefId);
  if (!current?.kernel) {
    return toolError('kernel_required', 'This brief has no approved messaging kernel yet. Generate and approve the kernel first; research angles argue it.');
  }
  if (current.kernelStale) {
    return toolError('kernel_stale', 'The brief changed after its messaging kernel was approved. Regenerate and approve the kernel first; research angles argue it.');
  }
  // HIGH-1 ignition dedup — a repeated research.run on the same brief AND
  // platform inside the window reuses the run already started. (The key used to
  // omit the platform, so a google run within the window returned the meta run.)
  const key = ignitionKey('campaign-brief.research.run', guard.briefId, platform);
  const claim = await claimIgnition(scope.tenantId, key);
  if (!claim.claimed) {
    return { content: JSON.stringify({ runId: claim.existingRunId ?? null, ignited: false, note: 'an identical run was started moments ago — reusing it' }) };
  }
  let startError: unknown;
  const runId = await startWorkflowRun(deps, {
    tenantId: scope.tenantId,
    workflowId: MARKET_INTEL_WORKFLOW_ID,
    // ADR 1108 — the started run keeps the operator exemption this turn holds.
    ...forwardedPlanExemption(scope),
    inputs: { briefId: guard.briefId, platform },
    metadata: {
      actingUserId: scope.actingUserId,
      ...(scope.conversationId ? { chatSessionId: scope.conversationId } : {}),
      campaignBrief: { briefId: guard.briefId, kind: 'market-intel' },
      // ADR 1154 D3 — when the brief has a campaign, the run is one of its runs.
      ...(await briefRunTag(scope.tenantId, guard.briefId)),
    },
  }).catch((err) => {
    // DATA-4 — a startWorkflowRun THROW must also release the claim; coerce to
    // null so the shared failure handler below runs.
    log.warn('market_intel_dispatch_threw', { tenantId: scope.tenantId, briefId: guard.briefId, error: err instanceof Error ? err.message : String(err) });
    startError = err;
    return null;
  });
  if (!runId) {
    // CFPT-2 / DATA-4 — the run never started (null OR a throw); release the claim
    // so an honest retry isn't blocked for the dedup window by a latch over a failure.
    await releaseIgnition(scope.tenantId, key);
    // ADR 1020 D5 — a plan, budget or run-limit refusal keeps its code.
    const refused = launchRefusalResult(startError);
    if (refused) return refused;
    return toolError('dispatch_failed', 'The market-intel workflow could not start.');
  }
  await recordIgnitionRun(scope.tenantId, key, runId);
  const agentId = scope.agentProfileId ?? STRATEGIST_AGENT_ID;
  await surfaceDispatchedRun(scope, deps.storage, { runId, agentId, workflowId: MARKET_INTEL_WORKFLOW_ID, workflowName: 'Market intel research' }, 'campaign-brief-agent-run');
  log.info('market_intel_dispatched', { tenantId: scope.tenantId, briefId: guard.briefId, platform, runId });
  return { content: JSON.stringify({ runId, briefId: guard.briefId, platform, note: 'Research pipeline started (VOC → angles → targeting → your review). Each result is saved to the brief\'s Intel tab as it is found; curate it there.' }) };
}

// ── ACTION: generate-kernel (ignite the messaging-kernel workflow) ──────────
export async function runGenerateKernelTool(deps: StartRunDeps, input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const guard = await guardBriefAction(input, scope);
  if (!guard.ok) return guard.result;
  // HIGH-1 ignition dedup — a repeated generate-kernel on the same brief inside
  // the window reuses the run already started.
  const key = ignitionKey('campaign-brief.generate-kernel', guard.briefId);
  let claim = await claimIgnition(scope.tenantId, key);
  // ADR 1020 (grade-ux H2) — "reject it and ask the Strategist to regenerate"
  // must start a NEW run: the dedup window only covers a run that is still going.
  if (!claim.claimed && claim.existingRunId) {
    const prior = await deps.storage.getRun(claim.existingRunId).catch(() => null);
    if (prior && isTerminalRunStatus(prior.status) && (await reclaimAfterFinishedRun(scope.tenantId, key, prior.runId))) {
      claim = { claimed: true };
    }
  }
  if (!claim.claimed) {
    return { content: JSON.stringify({ runId: claim.existingRunId ?? null, ignited: false, note: 'an identical run was started moments ago — reusing it' }) };
  }
  let startError: unknown;
  const runId = await startWorkflowRun(deps, {
    tenantId: scope.tenantId,
    workflowId: KERNEL_WORKFLOW_ID,
    // ADR 1108 — the started run keeps the operator exemption this turn holds.
    ...forwardedPlanExemption(scope),
    inputs: { briefId: guard.briefId },
    metadata: {
      actingUserId: scope.actingUserId,
      ...(scope.conversationId ? { chatSessionId: scope.conversationId } : {}),
      campaignBrief: { briefId: guard.briefId, kind: 'messaging-kernel' },
      // ADR 1154 D3 — when the brief has a campaign, the run is one of its runs.
      ...(await briefRunTag(scope.tenantId, guard.briefId)),
    },
  }).catch((err) => {
    // DATA-4 — a startWorkflowRun THROW must also release the claim; coerce to
    // null so the shared failure handler below runs.
    log.warn('kernel_dispatch_threw', { tenantId: scope.tenantId, briefId: guard.briefId, error: err instanceof Error ? err.message : String(err) });
    startError = err;
    return null;
  });
  if (!runId) {
    // CFPT-2 / DATA-4 — the run never started (null OR a throw); release the claim
    // so an honest retry isn't blocked for the dedup window by a latch over a failure.
    await releaseIgnition(scope.tenantId, key);
    // ADR 1020 D5 — a plan, budget or run-limit refusal keeps its code.
    const refused = launchRefusalResult(startError);
    if (refused) return refused;
    return toolError('dispatch_failed', 'The messaging-kernel workflow could not start.');
  }
  await recordIgnitionRun(scope.tenantId, key, runId);
  const agentId = scope.agentProfileId ?? STRATEGIST_AGENT_ID;
  await surfaceDispatchedRun(scope, deps.storage, { runId, agentId, workflowId: KERNEL_WORKFLOW_ID, workflowName: 'Messaging kernel' }, 'campaign-brief-agent-run');
  log.info('kernel_dispatched', { tenantId: scope.tenantId, briefId: guard.briefId, runId });
  return { content: JSON.stringify({ runId, briefId: guard.briefId, note: 'Kernel generation started, grounded in the brief\'s knowledge base + brand voice. It stops at an approval gate — review the kernel before generating channel assets.' }) };
}

// ── ACTION: copy-bank (ADR 1270 — GEN-01) ───────────────────────────────────
/** The three counts the copy bank takes, by tool input name. The node holds the
 *  defaults (20, 10, 10) and re-checks the range; this refuses a bad count before
 *  a run starts. */

export async function runCopyBankTool(deps: StartRunDeps, input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const guard = await guardBriefAction(input, scope);
  if (!guard.ok) return guard.result;
  const actingUserId = scope.actingUserId;
  if (!actingUserId) return toolError('acting_user_required', 'This action can only run from a human-initiated turn.');
  // ADR 1270 P2 — the same start the brief page's route uses (counts, kernel, duplicate guard).
  const started = await startCopyBankRun(deps, {
    tenantId: scope.tenantId,
    briefId: guard.briefId,
    actingUserId,
    input,
    runExtras: forwardedPlanExemption(scope),
    ...(scope.conversationId ? { metadataExtras: { chatSessionId: scope.conversationId } } : {}),
  });
  if (!started.ok) {
    if (started.code === 'start_failed') {
      const refused = launchRefusalResult(started.error);
      if (refused) return refused;
      return toolError('dispatch_failed', 'The copy-bank workflow could not start.');
    }
    return toolError(started.code, started.message, started.field ? { field: started.field } : undefined);
  }
  if (started.reused) {
    return { content: JSON.stringify({ runId: started.runId, ignited: false, note: 'an identical run was started moments ago — reusing it' }) };
  }
  const runId = started.runId;
  const agentId = scope.agentProfileId ?? STRATEGIST_AGENT_ID;
  await surfaceDispatchedRun(scope, deps.storage, { runId, agentId, workflowId: COPY_BANK_WORKFLOW_ID, workflowName: 'Copy bank' }, 'campaign-brief-agent-run');
  return { content: JSON.stringify({ runId, briefId: guard.briefId, note: 'Copy bank started. The lines land in the hook bank as candidates for a person to promote; the run reports any format that came back short.' }) };
}

// ── ACTION: create-brief (ADR 1272 D1) ───────────────────────────────────────
/** The brief fields the chat may set. Personas, budget, UTM and messaging are left
 *  to the brief page: the chat starts a draft, it does not finish one. */
const CREATE_FIELDS = ['name', 'objective', 'productName', 'productDescription', 'industryVertical', 'buyerStage', 'channels'] as const;

export async function runCreateBriefTool(input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const refused = await featureRefusal(scope);
  if (refused) return refused;
  const actingUserId = scope.actingUserId;
  if (!actingUserId) return toolError('acting_user_required', 'This action can only run from a human-initiated turn.');
  const orgId = typeof input.orgId === 'string' ? input.orgId.trim() : '';
  if (!orgId) return toolError('validation_error', '`orgId` is required: the client the brief is for.');
  // The create route's predicate: workspace:write in the org.
  if (!(await orgScopeGranted(scope.tenantId, actingUserId, orgId, 'workspace:write'))) {
    return toolError('forbidden', 'You need workspace:write in that organization to create a brief there.');
  }
  const body: Record<string, unknown> = {};
  for (const k of CREATE_FIELDS) if (input[k] !== undefined && k !== 'channels') body[k] = input[k];
  if (input.channels !== undefined) {
    if (!Array.isArray(input.channels) || !input.channels.every((c) => typeof c === 'string' && (CAMPAIGN_CHANNELS as readonly string[]).includes(c))) {
      return toolError('validation_error', `\`channels\` must list channels from: ${CAMPAIGN_CHANNELS.join(', ')}.`, { field: 'channels' });
    }
    body.channels = (input.channels as string[]).map((type) => ({ type, enabled: true }));
  }
  try {
    const brief = await createBriefChecked(scope.tenantId, orgId, actingUserId, body);
    return { content: JSON.stringify({ briefId: brief.id, orgId: brief.orgId, name: brief.name, status: brief.status, note: 'Draft brief created. Nothing was sent or published; validate it and fill what is missing on the brief page.' }) };
  } catch (err) {
    // The create's refusals name their field; the model gets a host sentence for it.
    if (err instanceof OpenwopError && err.httpStatus < 500) {
      const field = typeof err.details?.field === 'string' ? err.details.field : '';
      return toolError('validation_error', field === 'buyerStage' ? `\`buyerStage\` must be one of: ${BUYER_STAGES.join(', ')}.`
        : field === 'name' ? 'A brief name is required.'
          : 'The brief could not be created from those fields.', field ? { field } : undefined);
    }
    throw err;
  }
}

// ── ACTION: seeds.run (ADR 1272 D2) ──────────────────────────────────────────
export async function runSeedsRunTool(deps: StartRunDeps, input: Record<string, unknown>, scope: ToolScope): Promise<ToolResult> {
  const guard = await guardBriefAction(input, scope);
  if (!guard.ok) return guard.result;
  const actingUserId = scope.actingUserId!;
  // The chat passes a web address; a file goes through the brief page.
  const started = await startBriefSeedsRun(deps, {
    tenantId: scope.tenantId,
    briefId: guard.briefId,
    actingUserId,
    input: { url: input.url, title: input.title },
    runExtras: forwardedPlanExemption(scope),
    ...(scope.conversationId ? { metadataExtras: { chatSessionId: scope.conversationId } } : {}),
  });
  if (!started.ok) {
    if (started.code === 'start_failed') {
      const refused = launchRefusalResult(started.error);
      if (refused) return refused;
      return toolError('dispatch_failed', 'The workflow that reads the source could not start.');
    }
    if (started.code === 'ingest_failed') {
      const e = started.error;
      if (e instanceof OpenwopError && e.httpStatus < 500) return untrustedToolError('ingest_refused', 'The page could not be stored. The reason below is from the fetch.', e.message);
      return toolError('ingest_failed', started.message);
    }
    return toolError(started.code, started.message, 'field' in started && started.field ? { field: started.field } : undefined);
  }
  if (started.reused) {
    return { content: JSON.stringify({ runId: started.runId, ignited: false, note: 'the same source was started moments ago — reusing that run' }) };
  }
  const agentId = scope.agentProfileId ?? STRATEGIST_AGENT_ID;
  await surfaceDispatchedRun(scope, deps.storage, { runId: started.runId, agentId, workflowId: BRIEF_SEEDS_WORKFLOW_ID, workflowName: 'Brief seeds' }, 'campaign-brief-agent-run');
  return { content: JSON.stringify({ runId: started.runId, briefId: guard.briefId, note: 'Reading the page. Its proposed personas, product summary and competitors appear on the brief page under "Start from a source"; a person chooses what to apply. You do not apply them.' }) };
}

export function registerCampaignBriefAgentTools(deps: StartRunDeps): void {
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CAMPAIGN_BRIEF_CREATE_TOOL_ID,
      description:
        'Create a DRAFT campaign brief in a client org from what the person asked for. Set only what they said; leave '
        + 'the rest out. Nothing is sent, scheduled or published. Needs workspace:write in the org. Returns the new `briefId`; '
        + 'then read it with get-brief and validate it.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The org (client) the brief is for.' },
          name: { type: 'string', description: 'A short name for the campaign.' },
          objective: { type: 'string', description: 'What the campaign must achieve, in the person\'s words.' },
          productName: { type: 'string', description: 'The product or offer.' },
          productDescription: { type: 'string', description: 'What the product is and who it is for.' },
          industryVertical: { type: 'string', description: 'The industry.' },
          buyerStage: { type: 'string', enum: [...BUYER_STAGES], description: 'How aware the audience already is.' },
          channels: { type: 'array', items: { type: 'string', enum: [...CAMPAIGN_CHANNELS] }, description: 'The channels to plan for; the rest start off.' },
        },
        required: ['orgId', 'name'],
        additionalProperties: false,
      },
    },
    run: (input, scope) => runCreateBriefTool(input, scope),
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    // ADR 0834 D4 — fetches a model-chosen web address (off-host egress), like http.fetch.
    safeModeApproval: true,
    describeApproval: (input) => [`Read ${typeof input.url === 'string' ? input.url.slice(0, 300) : 'a web page'} into the brief's sources and propose seeds from it`],
    def: {
      name: CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID,
      description:
        'Read a web page into a brief\'s sources and propose personas, a product summary and competitors from it, with the '
        + 'passages they came from. The proposals are NOT applied: a person chooses what to keep on the brief page. Needs '
        + 'workspace:write. Returns the started `runId`.',
      inputSchema: {
        type: 'object',
        properties: {
          briefId: { type: 'string', description: 'The campaign brief to seed.' },
          url: { type: 'string', description: 'The web page to read (https:// or http://).' },
          title: { type: 'string', description: 'A title for the page in the brief\'s sources (optional).' },
        },
        required: ['briefId', 'url'],
        additionalProperties: false,
      },
    },
    run: (input, scope) => runSeedsRunTool(deps, input, scope),
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_BRIEF_GET_TOOL_ID,
      description:
        'Read a campaign brief\'s full body — product, personas, brand, KB collection, channels, and the messaging kernel '
        + '(if generated) — plus its completeness validation. Ground revisions and kernel work in the ACTUAL brief instead '
        + 'of a summary. Raw budget.totalMinor and budget.perChannel values are ISO minor units, not amounts to quote directly. '
        + 'Use budgetPresentation available major decimal strings with its currency when summarizing money; '
        + 'report unavailable values as unavailable and never infer a currency or amount. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { briefId: { type: 'string', description: 'The campaign brief id.' } },
        required: ['briefId'],
        additionalProperties: false,
      },
    },
    run: runGetBriefTool,
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_BRIEF_VALIDATE_TOOL_ID,
      description:
        'Check a campaign brief\'s completeness and compute the enabled channel set. Run this before generating the kernel — '
        + 'if it is not valid, tell the user exactly which pieces are missing. Returns { valid, issues, enabledChannels }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { briefId: { type: 'string', description: 'The campaign brief id.' } },
        required: ['briefId'],
        additionalProperties: false,
      },
    },
    run: runValidateTool,
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID,
      description:
        'Ignite the market-intel research pipeline for a brief: extract voice-of-customer evidence from its knowledge base → '
        + 'generate cited ad angles → build a platform targeting pack → STOP at a human review checkpoint. Each result is saved '
        + 'to the brief\'s Intel tab as it is found (the human curates it there); every item cites its source. Requires '
        + 'workspace:write. Pass a `platform` ('
        + `${TARGETING_PLATFORMS.join(', ')}; defaults to meta). Returns the started \`runId\`.`,
      inputSchema: {
        type: 'object',
        properties: {
          briefId: { type: 'string', description: 'The campaign brief to research.' },
          platform: { type: 'string', enum: [...TARGETING_PLATFORMS], description: 'Targeting platform for the pack (defaults to meta).' },
        },
        required: ['briefId'],
        additionalProperties: false,
      },
    },
    run: (input, scope) => runResearchRunTool(deps, input, scope),
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CAMPAIGN_BRIEF_GENERATE_KERNEL_TOOL_ID,
      description:
        'Generate the messaging kernel for a brief — the headline, supporting statement, proof points, CTAs, and tone every '
        + 'channel echoes — grounded in the brief\'s knowledge base (with citations) and brand voice. Validate the brief '
        + 'first. Requires workspace:write. The run stops at an approval gate showing the generated kernel; it is saved onto '
        + 'the brief only if the human approves it (a rejection saves nothing), and finalizing into a campaign stays a '
        + 'separate human act. Returns the started `runId`.',
      inputSchema: {
        type: 'object',
        properties: { briefId: { type: 'string', description: 'The campaign brief to generate the kernel for.' } },
        required: ['briefId'],
        additionalProperties: false,
      },
    },
    run: (input, scope) => runGenerateKernelTool(deps, input, scope),
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID,
      description:
        'Write a copy bank for a brief: a requested number of headlines, subheads and calls to action, from its approved '
        + 'messaging kernel, into the org hook bank as candidates (a person promotes them; you do not). Defaults: 20 headlines, '
        + '10 subheads, 10 calls to action; each 0 to 50. Duplicates and over-long lines are dropped and replaced once; whatever '
        + 'is still short is reported by format, never padded. Needs an approved, current kernel and workspace:write. '
        + 'Returns the started `runId`.',
      inputSchema: {
        type: 'object',
        properties: {
          briefId: { type: 'string', description: 'The campaign brief to write the copy bank for.' },
          headlines: { type: 'integer', minimum: 0, maximum: COPY_BANK_MAX_PER_FORMAT, description: 'How many headlines (default 20).' },
          subheads: { type: 'integer', minimum: 0, maximum: COPY_BANK_MAX_PER_FORMAT, description: 'How many subheads (default 10).' },
          ctas: { type: 'integer', minimum: 0, maximum: COPY_BANK_MAX_PER_FORMAT, description: 'How many calls to action (default 10).' },
        },
        required: ['briefId'],
        additionalProperties: false,
      },
    },
    run: (input, scope) => runCopyBankTool(deps, input, scope),
  });
}
