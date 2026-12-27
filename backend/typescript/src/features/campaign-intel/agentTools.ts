/**
 * Campaign Intelligence Analyst chat tools (CFP-1 repair; ADR 0308 D2 seam) —
 * the analyst's REAL grounding over the performance store.
 *
 * Born of the CHAT-FIRST-PORT-AUDIT #1 finding (docs/chat-first-port/
 * e4-campaign-connectors-intel.md, C14 THEATER): the pack allowlisted three
 * node typeIds — `openwop:feature.campaign-intel.nodes.{budget-optimize,
 * forecast,plan-budget}` — that NO host registrant provides, so
 * `compileAgentTools` silently dropped them and the Analyst ran in the ONE chat
 * with zero tools, answering budget/forecast questions from hallucinated
 * numbers. These intel nodes are SURFACE-backed (they hard-require
 * `ctx.features['campaign-intel']`), not pure compute, so the node-projection
 * lane (`PROJECTABLE_COMPUTE_NODE_TYPE_IDS`) is the wrong lane by construction
 * (BLOCKER 1). This bridges the intel SURFACE into chat via the sanctioned
 * per-feature `registerFeatureAgentTool` seam instead — the same path
 * `goals`/`app-builder`/`kicktodo` use.
 *
 * Authority parity: each tool shares the routes' `orgScopeGranted`
 * predicate (routes.ts) — the SAME `resolveEffectiveAccess` check, so route and
 * tool can never drift. Read tools FAIL EMPTY without an acting user (the goals
 * / kicktodo precedent — a scheduled/system turn with no human principal must
 * not enumerate a workspace's spend). Invalid MODEL input (missing orgId,
 * non-positive goal numbers) is a TYPED error the agent loop repairs from
 * (never success-with-empty). Toggle honesty lives inside each `run` (per-tenant
 * dynamic; disabled ⇒ typed `feature_disabled`). Read-only — the money math is
 * deterministic and never LLM-made; no durable rows, no egress, no new wire.
 *
 * @see docs/chat-first-port/e4-campaign-connectors-intel.md
 * @see docs/adr/0160-campaign-studio-intelligence.md
 */

import { registerFeatureAgentTool } from '../../host/agentToolProvider.js';
import { resolveFeatureToggle, untrustedToolError } from '../../host/agentToolKit.js';
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { listRecords } from '../campaign-connectors/performanceService.js';
import { optimizeBudget, forecastCampaigns } from './intelligence.js';
import { planBudget, parseBudgetLimits, parseSplits, compareSplits } from './budgetPlanner.js';
import { buildPacing } from './pacing.js';
import { buildAttribution } from './attribution.js';
import { orgScopeGranted } from './orgScope.js';
import { listCaps, getCapState } from './spendCaps.js';
import { proposeReallocation, reallocationApprovers } from './reallocation.js';
import { makeAdsAdapter } from '../../host/adsAdapter.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { OpenwopError } from '../../types.js';

export const CAMPAIGN_INTEL_BUDGET_OPTIMIZE_TOOL_ID = 'openwop:campaign-intel.budget-optimize';
export const CAMPAIGN_INTEL_FORECAST_TOOL_ID = 'openwop:campaign-intel.forecast';
export const CAMPAIGN_INTEL_PLAN_BUDGET_TOOL_ID = 'openwop:campaign-intel.plan-budget';
export const CAMPAIGN_INTEL_PACING_TOOL_ID = 'openwop:campaign-intel.pacing';
/** ADR 1305 D8 — several budget splits worked out side by side (`plan-budget` returns one). */
export const CAMPAIGN_INTEL_COMPARE_SPLITS_TOOL_ID = 'openwop:campaign-intel.compare-splits';
export const CAMPAIGN_INTEL_ATTRIBUTION_TOOL_ID = 'openwop:campaign-intel.attribution';
/** ADR 0952 D8 — the Media Buyer widening of the analyst (allowlist +2). */
export const CAMPAIGN_INTEL_CAPS_TOOL_ID = 'openwop:campaign-intel.caps';
export const CAMPAIGN_INTEL_PROPOSE_REALLOCATION_TOOL_ID = 'openwop:campaign-intel.propose-reallocation';

type ToolResult = { content: string; isError?: boolean; hostMessage?: true };

/** Structured tool error — the agent loop surfaces `content` verbatim to the
 *  model, so the message must be actionable (what failed, what to do next). */
function toolError(error: string, message: string, extra?: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify({ ...(extra ?? {}), error, message }), isError: true, hostMessage: true };
}

/** Per-call toggle honesty (ADR 0308 D2): per-tenant, dynamic, fail-closed. */
async function campaignIntelEnabled(scope: BundleScope): Promise<boolean> {
  return resolveFeatureToggle('campaign-intel', scope);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * The shared read gate every analyst tool runs first. Returns the narrowed
 * `{ orgId, actingUserId }` on success, or an EMPTY-read / typed-error
 * `ToolResult` the caller returns verbatim:
 *  - toggle off ⇒ typed `feature_disabled`;
 *  - no acting user ⇒ FAIL EMPTY (the caller's `emptyResult`, never isError);
 *  - missing `orgId` ⇒ typed `org_required` (invalid model input);
 *  - not authorized ⇒ typed `forbidden_scope` (via the routes' predicate).
 */
async function readGate(
  scope: BundleScope,
  orgIdInput: unknown,
  emptyResult: ToolResult,
): Promise<{ orgId: string; actingUserId: string } | ToolResult> {
  if (!(await campaignIntelEnabled(scope))) {
    return toolError('feature_disabled', 'Campaign Intelligence is not enabled for this workspace — tell the user you cannot analyze campaigns here.');
  }
  const actingUserId = scope.actingUserId;
  if (!actingUserId) return emptyResult; // FAIL EMPTY — no human principal.
  const orgId = str(orgIdInput);
  if (!orgId) return toolError('org_required', 'Pass the `orgId` of the workspace whose campaigns to analyze.');
  if (!(await orgScopeGranted(scope.tenantId, actingUserId, orgId, 'workspace:read'))) {
    return toolError('forbidden_scope', 'The user does not have read access to that organization.', { requiredScope: 'workspace:read', orgId });
  }
  return { orgId, actingUserId };
}

const isResult = (v: { orgId: string } | ToolResult): v is ToolResult => 'content' in v;

/** Positive-finite goal coercion, mirroring the `/plan-budget` route guard —
 *  NaN/zero/negative goals must never reach the money math. Returns the floored
 *  int or a typed error for the agent loop to repair from. */
function positiveInt(v: unknown, field: string): number | ToolResult {
  const x = Number(v);
  if (!Number.isFinite(x) || x <= 0) return toolError('validation_error', `\`${field}\` MUST be a positive number.`, { field });
  return Math.floor(x);
}

export function registerCampaignIntelAgentTools(): void {
  // ── Budget reallocation (read): rank platforms by ROAS, recommend a shift. ──
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_BUDGET_OPTIMIZE_TOOL_ID,
      description:
        'Recommend budget REALLOCATIONS across ad platforms from the workspace\'s ACTUAL performance store — shift spend '
        + 'toward higher-ROAS platforms, with the projected gain. Use it before answering "how should I allocate my budget?"; '
        + 'never invent ROAS/spend numbers. Returns { totalSpend, reallocations[], projectedRoasGain, note }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The organization whose campaigns to analyze.' },
          campaignId: { type: 'string', description: 'Optional — scope to a single campaign.' },
        },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ totalSpend: 0, reallocations: [], projectedRoasGain: 0, note: 'No acting user — nothing to analyze.' }) });
      if (isResult(gate)) return gate;
      const records = await listRecords(scope.tenantId, gate.orgId, str(input.campaignId));
      return { content: JSON.stringify(optimizeBudget(records)) };
    },
  });

  // ── Forecast + creative-fatigue (read). ─────────────────────────────────────
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_FORECAST_TOOL_ID,
      description:
        'Per-campaign creative-fatigue detection (declining CTR across the run) + a linear outcome projection (spend + '
        + 'conversions to period end), computed over the ACTUAL performance store. Use it to flag fatiguing campaigns and '
        + 'answer "what will this period end at?". Returns { forecasts[] }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The organization whose campaigns to forecast.' },
          campaignId: { type: 'string', description: 'Optional — scope to a single campaign.' },
        },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ forecasts: [] }) });
      if (isResult(gate)) return gate;
      const records = await listRecords(scope.tenantId, gate.orgId, str(input.campaignId));
      return { content: JSON.stringify({ forecasts: forecastCampaigns(records) }) };
    },
  });

  // ── Goal-based budget planner ("$X → N conversions", deterministic). ────────
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_PLAN_BUDGET_TOOL_ID,
      description:
        'Plan a budget to a GOAL: given a total budget and a target number of conversions, compute a deterministic, '
        + 'efficiency-weighted per-platform allocation with a feasibility verdict, pacing, and a confidence band, over the '
        + 'ACTUAL performance store. Money math is deterministic (never invented). All amounts use the planner\'s fixed-point '
        + 'convention: hundredths of a major unit (cents for USD) regardless of currency — NOT ISO minor units. '
        + 'Returns { plan }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The organization whose history informs the plan.' },
          totalBudgetMinor: { type: 'integer', minimum: 1, description: 'Total budget to allocate, in minor units (cents).' },
          targetConversions: { type: 'integer', minimum: 1, description: 'The conversion goal for the horizon.' },
          horizonDays: { type: 'integer', minimum: 1, description: 'Planning horizon in days (default 90).' },
          platforms: { type: 'array', items: { type: 'string' }, description: 'Optional — restrict the plan to these platforms.' },
          limits: {
            type: 'array', maxItems: 20,
            description: 'Optional — per-platform limits for the whole horizon, in minor units. Minimums are funded first; a platform at its maximum is held there and money left over is returned as unallocatedMinor, never spent past a limit.',
            items: {
              type: 'object',
              properties: { platform: { type: 'string' }, minMinor: { type: 'integer', minimum: 0 }, maxMinor: { type: 'integer', minimum: 0 } },
              required: ['platform'], additionalProperties: false,
            },
          },
        },
        required: ['orgId', 'totalBudgetMinor', 'targetConversions'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ plan: null }) });
      if (isResult(gate)) return gate;
      const totalBudgetMinor = positiveInt(input.totalBudgetMinor, 'totalBudgetMinor');
      if (typeof totalBudgetMinor !== 'number') return totalBudgetMinor;
      const targetConversions = positiveInt(input.targetConversions, 'targetConversions');
      if (typeof targetConversions !== 'number') return targetConversions;
      const horizonDays = positiveInt(input.horizonDays ?? 90, 'horizonDays');
      if (typeof horizonDays !== 'number') return horizonDays;
      const records = await listRecords(scope.tenantId, gate.orgId);
      try {
        const limits = parseBudgetLimits(input.limits);
        const plan = planBudget(records, {
          totalBudgetMinor,
          targetConversions,
          horizonDays,
          ...(Array.isArray(input.platforms) ? { platforms: input.platforms.filter((x): x is string => typeof x === 'string') } : {}),
          ...(limits ? { limits } : {}),
        });
        return { content: JSON.stringify({ plan }) };
      } catch (err) {
        // ADR 1305 D1 — a limit set the planner cannot honour is a typed failure the
        // model can read and correct, never a plan that ignores the limits.
        if (err instanceof OpenwopError && err.details?.reason === 'budget_limits_invalid') return untrustedToolError('validation_error', 'The budget limits cannot be honoured; the reason is below. Correct the limits and call again.', err.message, err.details);
        throw err;
      }
    },
  });

  // ── ADR 1305 D8 — compare budget splits (read). The splits are the caller's; the
  // figures are the planner's own model (falling returns, ranges, limits), so two
  // splits a model proposes are never compared on numbers the model made up.
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_COMPARE_SPLITS_TOOL_ID,
      description:
        'Compare up to 4 budget SPLITS side by side over the ACTUAL performance store. Each split names an amount per platform; '
        + 'a platform a split leaves out gets nothing. Each comes back with expected conversions, a low-high range (each platform at '
        + 'its worst and best recorded week, when the history has one), the change against the plan for the same goal, any platform '
        + 'limit it crosses (said, never clamped) and the platforms it spends past their recorded history. Amounts use the planner\'s '
        + 'fixed-point convention: hundredths of a major unit (cents for USD). Returns { plan, comparison }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'The organization whose history informs the comparison.' },
          totalBudgetMinor: { type: 'integer', minimum: 1, description: 'The budget of the plan the splits are compared against, in minor units (cents).' },
          targetConversions: { type: 'integer', minimum: 1, description: 'The conversion goal for the horizon.' },
          horizonDays: { type: 'integer', minimum: 1, description: 'Planning horizon in days (default 90).' },
          limits: {
            type: 'array', maxItems: 20,
            description: 'Optional — per-platform limits for the whole horizon, in minor units, as plan-budget takes them. A split that crosses one is reported, not changed.',
            items: {
              type: 'object',
              properties: { platform: { type: 'string' }, minMinor: { type: 'integer', minimum: 0 }, maxMinor: { type: 'integer', minimum: 0 } },
              required: ['platform'], additionalProperties: false,
            },
          },
          splits: {
            type: 'array', minItems: 1, maxItems: 4,
            description: 'The splits to compare. Each is a list of { platform, allocationMinor }; name only platforms with history.',
            items: {
              type: 'array', minItems: 1, maxItems: 20,
              items: {
                type: 'object',
                properties: { platform: { type: 'string' }, allocationMinor: { type: 'integer', minimum: 0 } },
                required: ['platform', 'allocationMinor'], additionalProperties: false,
              },
            },
          },
        },
        required: ['orgId', 'totalBudgetMinor', 'targetConversions', 'splits'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ plan: null, comparison: [] }) });
      if (isResult(gate)) return gate;
      const totalBudgetMinor = positiveInt(input.totalBudgetMinor, 'totalBudgetMinor');
      if (typeof totalBudgetMinor !== 'number') return totalBudgetMinor;
      const targetConversions = positiveInt(input.targetConversions, 'targetConversions');
      if (typeof targetConversions !== 'number') return targetConversions;
      const horizonDays = positiveInt(input.horizonDays ?? 90, 'horizonDays');
      if (typeof horizonDays !== 'number') return horizonDays;
      const records = await listRecords(scope.tenantId, gate.orgId);
      try {
        const limits = parseBudgetLimits(input.limits);
        const plan = planBudget(records, { totalBudgetMinor, targetConversions, horizonDays, ...(limits ? { limits } : {}) });
        return { content: JSON.stringify({ plan, comparison: compareSplits(plan, horizonDays, parseSplits(input.splits, plan)) }) };
      } catch (err) {
        // Splits or limits the planner cannot read are a typed failure the model can
        // correct, never a comparison that quietly drops a platform. The reason can
        // name a platform the model sent, so it is fenced (TOC2CD-11), as above.
        if (err instanceof OpenwopError && (err.details?.reason === 'budget_limits_invalid' || err.details?.field === 'splits')) return untrustedToolError('validation_error', 'The splits or budget limits cannot be read; the reason is below. Correct them and call again.', err.message, err.details);
        throw err;
      }
    },
  });

  // ── R2 CI-SP-10 — pacing + attribution reads. The page deep-links "Ask the
  // Analyst" from EXACTLY these sections, but the Analyst had no tool that
  // could read either: "which campaigns are over budget?" got ungrounded
  // numbers (the CFP-1 hallucination shape, one lane over). Same readGate,
  // same fail-empty posture as the three tools above. ───────────────────────
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_PACING_TOOL_ID,
      description:
        'Read the budget-pacing report: per-campaign spend vs its planned budget with a band (ok | warning | over), spent '
        + 'percentage, and projected monthly spend, from the ACTUAL performance store. Use it before answering "which '
        + 'campaigns are over/near budget?" — never invent pacing numbers. Returns { rows[], unplanned, computedAt }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { orgId: { type: 'string', description: 'The organization whose campaigns to check.' } },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ rows: [], unplanned: 0, note: 'No acting user — nothing to read.' }) });
      if (isResult(gate)) return gate;
      return { content: JSON.stringify(await buildPacing(scope.tenantId, gate.orgId)) };
    },
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_ATTRIBUTION_TOOL_ID,
      description:
        'Read the attribution report: per-campaign spend, platform vs web conversions (side by side, never summed), '
        + 'attributed CPA, and revenue, with per-row currency, from the ACTUAL performance + conversion stores. Use it '
        + 'before answering "what did campaign X actually convert?". Returns the attribution report. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { orgId: { type: 'string', description: 'The organization to report on.' } },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ rows: [], email: [], unattributedConversions: 0, note: 'No acting user — nothing to read.' }) });
      if (isResult(gate)) return gate;
      return { content: JSON.stringify(await buildAttribution(scope.tenantId, gate.orgId)) };
    },
  });

  // ── ADR 0952 D8 — the Media Buyer: caps (read) and a reallocation PROPOSAL.
  // The agent proposes; the approval decides. It has no tool that applies a plan,
  // activates a campaign or raises a cap.
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CAMPAIGN_INTEL_CAPS_TOOL_ID,
      description:
        'Read the organization\'s hard spend caps (per campaign or per client) and each cap\'s state this period: '
        + 'status ok | near | breached | stale, the last spend read (minor units of the cap currency, or null when never '
        + 'read), and which campaigns were paused because of it. Use it before answering "how close are we to the cap?". '
        + 'Returns { caps[] }. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { orgId: { type: 'string', description: 'The organization whose caps to read.' } },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ caps: [] }) });
      if (isResult(gate)) return gate;
      const caps = await listCaps(scope.tenantId, gate.orgId);
      const out = await Promise.all(caps.map(async (c) => {
        const st = await getCapState(c);
        return {
          capId: c.capId, scope: c.scope, limitMinor: c.limitMinor, currency: c.currency, period: c.period, maxStaleMinutes: c.maxStaleMinutes,
          state: st ? { status: st.status, spentMinor: st.spentMinor, readAt: st.readAt, ...(st.readError ? { readError: st.readError } : {}), pausedTargets: st.pausedTargets.length } : null,
        };
      }));
      return { content: JSON.stringify({ caps: out }) };
    },
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CAMPAIGN_INTEL_PROPOSE_REALLOCATION_TOOL_ID,
      description:
        'PROPOSE a cross-channel budget reallocation as ONE plan for a human to approve (ADR 0952 D3). It turns the '
        + 'budget recommendation into per-campaign daily-budget changes with each campaign\'s live current budget, decreases '
        + 'first, and leaves out any increase a spend cap would not allow. It opens ONE approval in the Inbox and changes NO '
        + 'budget: a person approves, then applies it from Campaign Intelligence. Returns { outcome: proposed | no_change, '
        + 'planId?, approvalId?, ops, dropped } — tell the user what is in the plan and that it waits for approval.',
      inputSchema: {
        type: 'object',
        properties: { orgId: { type: 'string', description: 'The organization whose budgets to reallocate.' } },
        required: ['orgId'],
        additionalProperties: false,
      },
    },
    async run(input, scope) {
      const gate = await readGate(scope, input.orgId, { content: JSON.stringify({ outcome: 'no_change', dropped: [], note: 'No acting user — nothing proposed.' }) });
      if (isResult(gate)) return gate;
      // Proposing reads live budgets through the person's ad connections and opens
      // an approval — the route's write scope, not the read gate's.
      if (!(await orgScopeGranted(scope.tenantId, gate.actingUserId, gate.orgId, 'workspace:write'))) {
        return toolError('forbidden_scope', 'The user cannot change budgets in that organization, so no plan can be proposed for them.', { requiredScope: 'workspace:write', orgId: gate.orgId });
      }
      const adapter = makeAdsAdapter({ storage: hostExtStorage(), tenantId: scope.tenantId, runId: scope.runId ?? `hostext:intel-propose:${gate.orgId}`, actingUserId: gate.actingUserId, orgId: gate.orgId });
      // ADR 1022 CP71WF-23 — name the client's approvers (the chat run's ADR 0942
      // policy, else the org's owner or admin) so the person chatting cannot
      // approve their own plan. A refusal by policy is a typed tool error.
      let out: Awaited<ReturnType<typeof proposeReallocation>>;
      try {
        out = await proposeReallocation(adapter, scope.tenantId, gate.orgId, {
          runId: scope.runId ?? 'chat', actor: gate.actingUserId,
          bindApproval: reallocationApprovers({
            tenantId: scope.tenantId, orgId: gate.orgId, requester: gate.actingUserId,
            ...(scope.runId ? { policyRunId: scope.runId } : {}),
          }),
        });
      } catch (err) {
        if (err instanceof OpenwopError && err.code === 'forbidden_scope') {
          // TOC2CD-11 — a host sentence per reason, never the thrown message.
          if (err.details?.reason === 'autonomy_blocked') {
            return toolError('forbidden_scope', 'This client\'s review policy does not allow this budget change, so no plan was proposed.', { orgId: gate.orgId, reason: 'autonomy_blocked' });
          }
          return toolError('forbidden_scope', 'The approval for this budget change could not be bound to the client, so no plan was proposed.', { orgId: gate.orgId, reason: 'approval_binding_invalid' });
        }
        throw err;
      }
      return {
        content: JSON.stringify(out.outcome === 'no_change'
          ? out
          : { outcome: 'proposed', planId: out.plan.planId, approvalId: out.plan.approvalId, ops: out.plan.ops, dropped: out.plan.dropped, note: 'Waiting for approval in the Inbox; nothing has changed yet.' }),
      };
    },
  });
}
