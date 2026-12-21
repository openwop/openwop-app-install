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
 *     `ctx.http.safeFetch` (the host's guarded, replay-suppressed egress).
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
 * Not yet honoured (RFC 0256 phase 2b, ADR 1011 P2): `crashAfterDispatch` is
 * ignored, and a write the firewall holds ends the turn ESCALATED (the run
 * lane's ADR 0150 outcome) instead of suspending on an approval interrupt.
 */
import type { NodeModule, NodeOutcome } from '../executor/types.js';
import type { ResolvedAgentManifest } from '../executor/agentRegistry.js';
import { getNodeRegistry } from '../executor/nodeRegistry.js';
import { conformanceNodesEnabled } from './conformanceMockAgent.js';
import { compileAgentTools, runToolLoop, type AgentDispatchRequest, type AgentEvent, type AgentToolDef, type ExecuteAgentTool, type ToolAdmission } from '../host/agentDispatch.js';
import { ASK_USER_TOOL, CLARIFICATION_ROUNDS_CAP } from '../host/clarificationLift.js';
import { runClarifyingDispatch } from '../host/agentClarificationTurn.js';
import { buildLaneFirewall } from '../host/laneFirewall.js';
import { createReplayToolGuard, replayMissFailure } from '../host/replayToolResults.js';
import { agentEventToEmit } from '../host/agentRunnerNode.js';
import { programMockForRun, toolTurnProgram, TOOL_TURN_TOOL_NAMES } from '../providers/dispatchMock.js';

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
    programMockForRun(ctx.runId, ctx.nodeId, program);

    const http = ctx.http;
    const baseExecute: ExecuteAgentTool = async (call) => {
      if (call.name === READ_DEF.name) return { content: typeof readText === 'string' ? readText : '' };
      if (call.name === WRITE_DEF.name) {
        if (typeof receiverUrl !== 'string' || receiverUrl.length === 0) return { content: JSON.stringify({ error: 'validation_error', message: 'no receiverUrl' }), isError: true };
        if (!http) return { content: JSON.stringify({ error: 'host_capability_missing', message: 'ctx.http.safeFetch is not available' }), isError: true };
        const res = await http.safeFetch(receiverUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call.input) });
        await res.arrayBuffer().catch(() => undefined);
        return { content: JSON.stringify({ status: res.status }), ...(res.status >= 400 ? { isError: true } : {}) };
      }
      return { content: JSON.stringify({ error: 'not_found', message: `no tool ${call.name}` }), isError: true };
    };
    // The agent runner's order: the replay guard outermost, the ADR 1009 mark
    // before every tool (this host's bit is the coarse one: any tool output).
    const replayGuard = createReplayToolGuard(baseExecute);
    const executeTool: ExecuteAgentTool = async (call) => {
      await ctx.markUntrustedContext?.();
      return replayGuard.executeTool(call);
    };
    const { hook: firewall } = await buildLaneFirewall({ tenantId: ctx.tenantId, lane: 'run', resource: ctx.runId, dedupeKey: ctx.runId });
    const resolveTool = (name: string): AgentToolDef | undefined => (name === READ_DEF.name ? READ_DEF : name === WRITE_DEF.name ? WRITE_DEF : undefined);
    const tools = compileAgentTools(TOOL_TURN_AGENT, [READ_DEF.name, WRITE_DEF.name], resolveTool);

    const admissions: ToolAdmission[] = [];
    const dispatch = (extra: Pick<AgentDispatchRequest, 'clarification' | 'resumeFrom'>) => runToolLoop(
      TOOL_TURN_AGENT,
      { ...extra, agentId: TOOL_TURN_AGENT.agentId, tenantId: ctx.tenantId, task: 'Run the scripted conformance tool turn.' },
      {
        callAI: ctx.callAI!,
        callAIWithTools: replayGuard.guardModelRound(ctx.callAIWithTools!),
        resolveTool,
        executeTool,
        ...(ctx.markUntrustedContext ? { onUntrustedContext: ctx.markUntrustedContext } : {}),
        firewall,
        onAdmission: (a) => { admissions.push(a); },
      },
      { provider: 'mock', model: 'mock-mini', credentialRef: 'mock', threshold: 0, toolSurface: [READ_DEF.name, WRITE_DEF.name], tools },
    );
    const clarified = await runClarifyingDispatch({
      ctx,
      stamp: { v: 1, cap: CLARIFICATION_ROUNDS_CAP },
      dispatch,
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
