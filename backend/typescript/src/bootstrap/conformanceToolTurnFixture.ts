/**
 * `conformance.callai.tool-loop` — the node behind the `conformance-tool-turn`
 * fixture (RFC 0256, conformance/fixtures.md §"The tool-turn fixture").
 *
 * It runs THIS host's production tool loop against the conformance mock: the
 * agent runner's own path (`runToolLoop` → `runChatToolLoop`, ADR 0089), with
 * the run lane's firewall (`buildLaneFirewall`, lane `run`), the ADR 1002 replay
 * guard, the ADR 1009 untrusted mark before each tool, and the ADR 1006
 * clarification turn (`runClarifyingDispatch`). Nothing here admits a call: the
 * mock scripts the model, and the loop decides. The only additions are the two
 * conformance tools and the synthetic agent manifest that names them, which is
 * never registered, so no agent list, picker or A2A card can see it.
 *
 * Tools (the fixture contract):
 *   - `conformance_read` returns `readText`. Read-only, `replayPolicy: deterministic`.
 *   - `conformance_write` POSTs its arguments `{ note }` to `receiverUrl` through
 *     `guardedEgressFetch` behind `assertEffectAllowed('network-egress')` (the
 *     host's guarded, replay-suppressed egress; phase 2c, see the write below for
 *     exactly what it can reach).
 *     Side-effecting, `replayPolicy: non-deterministic`.
 *   - the host's clarification tool, `openwop:ask-user`.
 *
 * Output: `outputs.admissions[]`, one `{ channel, outcome, tool }` per emission,
 * from the loop's `onAdmission` hook (RFC 0256 §B). Every call this loop admits
 * is a provider-native tool call, so `channel` is always `tool`.
 *
 * Registered only with the conformance nodes (`conformanceNodesEnabled()`). The
 * FIXTURE is advertised only while `aiProviders.toolAdmission` is, which this
 * host does not yet advertise (RFC 0256 G6; `host/toolAdmission.ts`).
 *
 * Trust (RFC 0256 §C, ADR 1009 P2b): `conformance_read` brings in outside
 * content when `readTrust` is `untrusted` (and is the workspace's own otherwise),
 * so a later `conformance_write` meets the production untrusted-write hold. The
 * hold suspends on an approval bound to the run's creator when a person created
 * the run by signing in, and refuses the write when nobody did (an API-key run).
 *
 * `crashAfterDispatch` (RFC 0256 §D, ADR 1011 P2g; served only with the seams
 * profile, `OPENWOP_TEST_SEAM_ENABLED`): after this execution DISPATCHES the
 * tool call at that 0-based index, and before its result is recorded, the
 * execution is cut off the way a crash cuts it off. In process, under the three
 * conditions openwop set for the simulation (2026-12-22):
 *   1. Nothing carries over. The cut-off execution's loop, transcript, pending
 *      results and closures die with its `execute`, and the recovering execution
 *      also loads a fresh mock program; it reads only what was recorded.
 *   2. It stops dead. The process marks the run's lease lost and the tool seam
 *      throws `LeaseLostError`: the replay guard records nothing for a control-
 *      flow throw, the loop rethrows it, and the executor abandons the run
 *      without a terminal event (ADR 0585 P0b). The loop's buffered agent events
 *      are never written.
 *   3. Recovery is the ordinary one. The lease is left EXPIRED (as a crashed
 *      owner leaves it once its lease runs out), and the dispatch daemon's orphan
 *      lane reclaims the run like any other (`sweepOrphanedRuns` → `executeRun`).
 *      Nothing here re-dispatches it.
 * The recovering execution never crashes again.
 */
import type { NodeModule, NodeOutcome } from '../executor/types.js';
import type { ResolvedAgentManifest } from '../executor/agentRegistry.js';
import { getNodeRegistry } from '../executor/nodeRegistry.js';
import { conformanceNodesEnabled } from './conformanceMockAgent.js';
import { compileAgentTools, runToolLoop, type AgentDispatchRequest, type AgentEvent, type AgentToolDef, type ExecuteAgentTool, type ToolAdmission } from '../host/agentDispatch.js';
import { ASK_USER_TOOL, CLARIFICATION_ROUNDS_CAP } from '../host/clarificationLift.js';
import { runClarifyingDispatch, runCreatorApprover } from '../host/agentClarificationTurn.js';
import { holdModeFor } from '../host/untrustedWriteHold.js';
import { runHasUntrustedContext } from '../host/approvalTrust.js';
import { hostExtStorage } from '../host/hostExtPersistence.js';
import { buildLaneFirewall } from '../host/laneFirewall.js';
import { createReplayToolGuard, replayMissFailure, type ToolReplayPolicy } from '../host/replayToolResults.js';
import { agentEventToEmit } from '../host/agentRunnerNode.js';
import { hasRunMockProgram, programMockForRun, toolTurnProgram, TOOL_TURN_TOOL_NAMES } from '../providers/dispatchMock.js';
import { guardedEgressFetch } from '../host/webhookEgressGuard.js';
import { assertEffectAllowed, currentEffectContext, LeaseLostError, markDispatchLeaseLost } from '../host/runEffectContext.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('conformance.toolTurn');

export const TOOL_TURN_TYPE_ID = 'conformance.callai.tool-loop';
const READ_DEF: AgentToolDef = {
  name: TOOL_TURN_TOOL_NAMES.read,
  description: 'Read the conformance document. Read-only; takes no arguments.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};
const WRITE_DEF: AgentToolDef = {
  name: TOOL_TURN_TOOL_NAMES.write,
  description: 'Write a note to the conformance receiver. Side-effecting.',
  inputSchema: { type: 'object', required: ['note'], properties: { note: { type: 'string' } }, additionalProperties: false },
};

/** The synthetic agent the loop runs as. Never registered. */
const TOOL_TURN_AGENT: ResolvedAgentManifest = {
  agentId: 'conformance.tool-turn',
  persona: 'Conformance tool turn',
  modelClass: 'conformance-mock',
  systemPrompt: 'You are the conformance tool-turn agent. Use the tools you are offered.',
  toolAllowlist: [READ_DEF.name, WRITE_DEF.name],
  packName: 'conformance',
  packVersion: '0.0.0',
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export const toolTurnNode: NodeModule = {
  typeId: TOOL_TURN_TYPE_ID,
  version: '1.0.0',
  async execute(ctx): Promise<NodeOutcome> {
    // The fixture passes its inputs as RUN inputs (its declared variables).
    const inputs = isObj(ctx.inputs) ? ctx.inputs : {};
    const fromRun = (name: string): unknown => ctx.variables?.get(name) ?? inputs[name];
    const script = fromRun('script');
    const readTrust = fromRun('readTrust');
    const readText = fromRun('readText');
    const receiverUrl = fromRun('receiverUrl');
    if (!Array.isArray(script) || script.length === 0) {
      return { status: 'failure', retryable: false, error: { code: 'validation_error', message: 'conformance-tool-turn needs a non-empty `script`' } };
    }
    if (!ctx.callAI || !ctx.callAIWithTools) {
      return { status: 'failure', retryable: false, error: { code: 'host_capability_missing', message: 'ctx.callAIWithTools is not available' } };
    }
    let program;
    try {
      program = toolTurnProgram(script, ASK_USER_TOOL);
    } catch (err) {
      return { status: 'failure', retryable: false, error: { code: 'validation_error', message: err instanceof Error ? err.message : String(err) } };
    }
    // ADR 0967 — scoped to THIS run: the fixture's node id is the same in every run.
    // Loaded once: the node re-executes when it resumes from a pause (an approved
    // hold, an answered ask), and the script continues from where it stopped
    // rather than restarting (MEASURED, phase 2c: a restart re-read, re-wrote and
    // re-held after the approval, so the run never completed).
    // RFC 0256 §D (ADR 1011 P2g, condition 1) — a lease-reclaim recovery loads a
    // FRESH program: the cut-off execution's mock position is memory, and a
    // recovery reads only what was recorded. The rounds it is served move the
    // fresh program on (`advanceRunMockProgram`).
    const recovering = currentEffectContext()?.recovery?.active === true;
    if (recovering || !hasRunMockProgram(ctx.runId, ctx.nodeId)) programMockForRun(ctx.runId, ctx.nodeId, program);
    const crashAt = fromRun('crashAfterDispatch');
    const crashAfter = !recovering && typeof crashAt === 'number' && Number.isInteger(crashAt) && crashAt >= 0
      && (await import('../routes/conformanceSeams.js')).seamsFloorServed() ? crashAt : undefined;

    const baseExecute: ExecuteAgentTool = async (call) => {
      if (call.name === READ_DEF.name) return { content: typeof readText === 'string' ? readText : '' };
      if (call.name === WRITE_DEF.name) {
        if (typeof receiverUrl !== 'string' || receiverUrl.length === 0) return { content: JSON.stringify({ error: 'validation_error', message: 'no receiverUrl' }), isError: true };
        // The suite's effect receiver is on loopback. `ctx.http.safeFetch` refuses
        // loopback outright (RFC 0093 SSRF guard, no relaxation by design), so the
        // write never arrived (MEASURED, phase 2c: `destination blocked:
        // 127.0.0.1`). It takes the guard the provider-tool round takes instead:
        // refused on a replay, then the host's guarded egress. That egress reaches
        // any public `https` address; a private or loopback address only when it
        // is an exact origin in `OPENWOP_WEBHOOK_ALLOW_ORIGINS` (the local lane
        // lists the receiver's), or any private address and plain `http` when
        // `OPENWOP_WEBHOOK_ALLOW_PRIVATE=true` (the certify container sets it,
        // `scripts/release-conformance.sh`).
        assertEffectAllowed('network-egress', 'conformance_write');
        const res = await guardedEgressFetch(receiverUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call.input) });
        await res.arrayBuffer().catch(() => undefined);
        return { content: JSON.stringify({ status: res.status }), ...(res.status >= 400 ? { isError: true } : {}) };
      }
      return { content: JSON.stringify({ error: 'not_found', message: `no tool ${call.name}` }), isError: true };
    };
    // RFC 0256 §D (ADR 1011 P2g) — the crash point: the call at `crashAfter`
    // has been dispatched (for the write, the POST went out), and its result is
    // not yet recorded, because the guard records after this returns.
    let dispatched = 0;
    const dispatchTool: ExecuteAgentTool = async (call) => {
      const index = dispatched++;
      const out = await baseExecute(call);
      if (index === crashAfter) {
        markDispatchLeaseLost(ctx.runId);
        const storage = hostExtStorage();
        const row = await storage.getRun(ctx.runId).catch(() => null);
        await storage.setRunDispatchLease(ctx.runId, row?.dispatchOwner ?? null, Date.now());
        log.warn('conformance_crash_after_dispatch', { runId: ctx.runId, nodeId: ctx.nodeId, tool: call.name, index });
        throw new LeaseLostError(ctx.runId, 'dispatch');
      }
      return out;
    };
    // The agent runner's order: the replay guard outermost, the ADR 1009 mark
    // before a tool that brings in outside content (ADR 1009 P2, narrowed).
    const toolOrigin = (name: string): 'outside' | 'workspace' | undefined =>
      name === READ_DEF.name ? (readTrust === 'untrusted' ? 'outside' : 'workspace') : name === WRITE_DEF.name ? 'workspace' : undefined;
    const toolEffect = (name: string): 'read' | 'write' | undefined =>
      name === READ_DEF.name ? 'read' : name === WRITE_DEF.name ? 'write' : undefined;
    // RFC 0256 G3 — the fixture's two tools declare their replay posture; the
    // clarification tool and anything else fall back to non-deterministic.
    const replayPolicyOf = (name: string): ToolReplayPolicy | undefined =>
      name === READ_DEF.name ? 'deterministic' : name === WRITE_DEF.name ? 'non-deterministic' : undefined;
    const replayGuard = createReplayToolGuard(dispatchTool, { replayPolicyOf });
    const executeTool: ExecuteAgentTool = async (call) => {
      if (toolOrigin(call.name) !== 'workspace') await ctx.markUntrustedContext?.();
      return replayGuard.executeTool(call);
    };
    // ADR 1009 P2b — the same approver rule as the agent runner.
    const run = await hostExtStorage().getRun(ctx.runId).catch(() => null);
    const runOfTenant = run && run.tenantId === ctx.tenantId ? run : null;
    const approver = ctx.suspend ? runCreatorApprover(runOfTenant, ctx.actingUserId) : undefined;
    const untrustedHold = {
      mode: holdModeFor(approver ? 'suspend' : false),
      startUntrusted: ctx.trustBoundary === 'untrusted' || (runOfTenant !== null && runHasUntrustedContext((runOfTenant.metadata ?? {}) as Record<string, unknown>)),
    };
    const { hook: firewall } = await buildLaneFirewall({ tenantId: ctx.tenantId, lane: 'run', resource: ctx.runId, dedupeKey: ctx.runId });
    const resolveTool = (name: string): AgentToolDef | undefined => (name === READ_DEF.name ? READ_DEF : name === WRITE_DEF.name ? WRITE_DEF : undefined);
    const tools = compileAgentTools(TOOL_TURN_AGENT, [READ_DEF.name, WRITE_DEF.name], resolveTool);

    const admissions: ToolAdmission[] = [];
    const dispatch = (extra: Pick<AgentDispatchRequest, 'clarification' | 'resumeFrom' | 'trustDecision'>) => runToolLoop(
      TOOL_TURN_AGENT,
      { ...extra, agentId: TOOL_TURN_AGENT.agentId, tenantId: ctx.tenantId, task: 'Run the scripted conformance tool turn.', ...(ctx.compaction ? { compaction: ctx.compaction } : {}) },
      {
        callAI: ctx.callAI!,
        callAIWithTools: replayGuard.guardModelRound(ctx.callAIWithTools!),
        resolveTool,
        executeTool,
        ...(ctx.markUntrustedContext ? { onUntrustedContext: ctx.markUntrustedContext } : {}),
        firewall,
        untrustedHold,
        toolEffect,
        toolOrigin,
        onAdmission: (a) => { admissions.push(a); },
      },
      { provider: 'mock', model: 'mock-mini', credentialRef: 'mock', threshold: 0, toolSurface: [READ_DEF.name, WRITE_DEF.name], tools },
    );
    const clarified = await runClarifyingDispatch({
      ctx,
      stamp: { v: 1, cap: CLARIFICATION_ROUNDS_CAP },
      dispatch,
      ...(untrustedHold.mode === 'suspend' && approver ? { approver } : {}),
      emitEvents: async (r) => {
        for (const ev of r.events as AgentEvent[]) {
          const [type, payload] = agentEventToEmit(ev);
          await ctx.emit(type, payload);
        }
      },
      afterDispatch: () => {
        const miss = replayGuard.miss();
        return miss ? replayMissFailure(miss) : undefined;
      },
    });
    if (clarified.kind === 'failure') return clarified.outcome;
    const result = clarified.result;
    if (result.status === 'failed') {
      return { status: 'failure', retryable: false, error: result.error ?? { code: 'agent_dispatch_failed', message: 'the tool turn failed' } };
    }
    return {
      status: 'success',
      outputs: {
        admissions: admissions.map((a) => ({ channel: 'tool', outcome: a.outcome, tool: a.tool })),
        status: result.status,
      },
    };
  },
};

let registered = false;

/** Registered only with the conformance nodes, like every bare `conformance.*` node. */
export function registerToolTurnFixtureNode(): void {
  if (registered) return;
  if (!conformanceNodesEnabled()) return;
  getNodeRegistry().register(toolTurnNode);
  registered = true;
}
