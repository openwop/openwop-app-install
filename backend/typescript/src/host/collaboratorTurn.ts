/**
 * ADR 1099 D5 (P2) — the collaborator turn: an outside person (a firm's client, a
 * builder) talks to an agent about the ONE resource a grant gives them.
 *
 * The run is the firm's: it lives in the grant's tenant, is owned by
 * `collab:<collaboratorId>` (no `principalKind`, so it is neither the anonymous
 * actor nor a member), spends the firm's credential by the outsider rule (ADR 1018
 * D8, `outsiderTurnCredential.ts`), and runs with `actingUserId` undefined.
 *
 * What the model may do is exactly the client tools registered for the grant's
 * kind whose action the grant holds (`clientProjectTools.ts`). The tool source is
 * built from that registry alone, so no member tool and no ADR 0315 baseline tool
 * can resolve. Before EVERY call `checkGrantUse` runs again, so a grant revoked
 * mid-conversation refuses the next call. The scope a tool runs on is read from
 * the grant, and any scope key the model wrote is dropped.
 *
 * No member session in the firm's tenant is needed: `checkGrantUse` reads only
 * storage (the grant, the collaborator, the kind's switch, the org rule, the
 * people check and `exists`).
 *
 * History (P3d): the conversation is kept by the HOST (`collaboratorTurnMemory.ts`),
 * one per grant, written only after a turn is answered. A history supplied by the
 * caller is never accepted, because a client could then write the assistant's past
 * turns. The messages a member reviews before they count are a different thing: the
 * project's client threads (P3c, D7).
 */
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { foldAgeOutIntoClassSweep } from './retentionClassSweep.js';
import type { Storage } from '../storage/storage.js';
import type { AiToolCallRequest, AiToolCallResult } from '../executor/types.js';
import type { ChatMessage } from '../providers/dispatch.js';
import { OpenwopError } from '../types.js';
import { auditCollaboratorToolCall, checkGrantUse, grantResourceKind, kindCollaborationOn, type GrantUse } from './externalCollaborators.js';
import { clientScopeOf as scopeOf } from './grantScope.js';
import { clientToolDef, clientToolsFor, withoutScopeKeys, type ClientProjectTool, type ClientProposeTool } from './clientProjectTools.js';
import { resolveOutsiderCredential, outsiderToolsRound, type OutsiderSpend } from './outsiderTurnCredential.js';
import { runScopedToolTurn } from './scopedToolTurn.js';
import { collabOwnerStamp } from './runOwner.js';
import { resolveServedAgent } from './agentServing.js';
import { fenceUntrustedBlock } from './untrustedContent.js';
import { toolRoundResult } from '../aiProviders/aiProvidersHost.js';
import { toolError, untrustedToolError } from './agentToolKit.js';
import { TOOL_WIDE_REFUSALS } from './agentDispatch.js';
import { sanitizeFreeText } from '../byok/textRedaction.js';
import { holdProposals, type HeldProposals } from './collabProposals.js';
import { appendTurnExchange, turnContext } from './collaboratorTurnMemory.js';
import { attachmentsForTurn, viewOf, type CollabAttachment } from './collabAttachments.js';
import type { ClientToolScope } from './clientProjectTools.js';
import { parseMessageAbout, resolveMessageAbout } from './messageAbout.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.collaboratorTurn');

/** The synthetic workflow id a collaborator turn's run carries. */
export const COLLAB_TURN_WORKFLOW_ID = 'openwop-app.collab.turn';
export const COLLAB_MESSAGE_MAX_CHARS = 4000;

/** A collaborator turn's run. It stands for an outsider's conversation, not a graph:
 *  a member must never fork or replay it, which would re-dispatch the outsider's
 *  message under the member's own authority. */
export function isCollaboratorTurnRun(run: { workflowId?: string; metadata?: Record<string, unknown> }): boolean {
  return run.workflowId === COLLAB_TURN_WORKFLOW_ID || typeof run.metadata?.collabPrincipal === 'string';
}
const DEFAULT_TURNS_PER_GRANT_DAY = 50;
const DEFAULT_TURNS_PER_TENANT_DAY = 500;
/** Propose calls per grant per day (each holds at most MAX_PROPOSALS_PER_CALL items),
 *  so one collaborator cannot flood the firm's approvals inbox. */
const DEFAULT_PROPOSE_CALLS_PER_GRANT_DAY = 20;
const MAX_ROUNDS = 4;

const notFound = (): OpenwopError => new OpenwopError('not_found', 'Not found.', 404, {});

// ── caps: turns per grant per day, and per firm per day ──

interface CollabTurnDay { cKey: string; turns: number; tenantId: string; updatedAt: string }
const turnDays = new DurableCollection<CollabTurnDay>('collab:turn:day', (d) => d.cKey);
declareCollection('collab:turn:day', { // ADR 1169 P2
  owner: 'host', description: 'The collaborator turn count of one grant or tenant on one day', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 2 },
});
// A counter's window is one day; two days loses nothing a live cap needs.
// ADR 1221 D7 / P7a — folded from kvAgeOut (2 days on `updatedAt`, which every write sets).
foldAgeOutIntoClassSweep('collab:turn:day', { days: 2 });

function capFromEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

type Claim = 'claimed' | 'full' | 'contended';

/** Claim one turn on `cKey`, unless it already has `limit`. CAS, so two instances
 *  cannot both take the last turn. */
async function claimTurn(cKey: string, tenantId: string, limit: number): Promise<Claim> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await turnDays.get(cKey);
    if ((cur?.turns ?? 0) >= limit) return 'full';
    const next: CollabTurnDay = { cKey, turns: (cur?.turns ?? 0) + 1, tenantId, updatedAt: new Date().toISOString() };
    if (await turnDays.compareAndSwap(cur ?? null, next)) return 'claimed';
  }
  return 'contended'; // fail closed, but not as "the limit for today"
}

/** Give back one claimed unit (a propose call the tool itself refused held nothing).
 *  Best-effort: losing a release only under-counts in the collaborator's favour once. */
async function releaseTurn(cKey: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await turnDays.get(cKey);
    if (!cur || cur.turns <= 0) return;
    if (await turnDays.compareAndSwap(cur, { ...cur, turns: cur.turns - 1, updatedAt: new Date().toISOString() })) return;
  }
}

/** The firm's cap is checked before the grant's, so a firm at its limit never spends
 *  a grant's turn. Only a contended or full GRANT row after a firm claim spends one. */
async function claimTurnCaps(use: GrantUse, day: string): Promise<{ refused: 'grant' | 'tenant'; claim: Exclude<Claim, 'claimed'> } | null> {
  const perGrant = capFromEnv('OPENWOP_COLLAB_TURNS_PER_GRANT_DAY', DEFAULT_TURNS_PER_GRANT_DAY);
  const perTenant = capFromEnv('OPENWOP_COLLAB_TURNS_PER_TENANT_DAY', DEFAULT_TURNS_PER_TENANT_DAY);
  const t = await claimTurn(`tenant:${use.tenantId}:${day}`, use.tenantId, perTenant);
  if (t !== 'claimed') return { refused: 'tenant', claim: t };
  const g = await claimTurn(`grant:${use.grant.grantId}:${day}`, use.tenantId, perGrant);
  if (g !== 'claimed') return { refused: 'grant', claim: g };
  return null;
}

/**
 * One propose call inside the grant's daily allowance, held for a member's review
 * (D6). The ONE way in, for the agent's call and for a section's button (D12), so the
 * two share one allowance. `'capped'`: the allowance is used up and nothing was held.
 */
export async function holdWithinDailyAllowance(use: GrantUse, tool: ClientProposeTool, scope: ClientToolScope, input: Record<string, unknown>, runId?: string): Promise<HeldProposals | 'capped'> {
  const day = new Date().toISOString().slice(0, 10);
  const limit = capFromEnv('OPENWOP_COLLAB_PROPOSE_CALLS_PER_GRANT_DAY', DEFAULT_PROPOSE_CALLS_PER_GRANT_DAY);
  const proposeKey = `propose:${use.grant.grantId}:${day}`;
  if ((await claimTurn(proposeKey, use.tenantId, limit)) !== 'claimed') return 'capped';
  try {
    return await holdProposals(use, tool, scope, withoutScopeKeys(input), runId);
  } catch (err) {
    // casavoga-c9 review — a call the tool refused (or that failed) held
    // nothing, so it does not spend the day's allowance.
    await releaseTurn(proposeKey);
    throw err;
  }
}

// ── the turn ──

export interface CollaboratorTurnInput {
  storage: Storage;
  grantId: string;
  /** The signed-in collaborator's canonical user id (their own home tenant). */
  userId: string;
  message: unknown;
  /** ADR 1197 P2 — ids of files this grant attached (`collabAttachments.ts`), at most 3. */
  attachmentIds?: unknown;
  /** ADR 1099 D13 — `{ kind, id }` of the item the person started from. */
  about?: unknown;
  /** Test seam: one tool round. Default: the firm's credential by the outsider rule. */
  callAIWithTools?: (r: AiToolCallRequest) => Promise<AiToolCallResult>;
}

export interface CollaboratorTurnResult {
  runId: string; reply: string; failed: boolean;
  /** A message this turn sent for review carries the turn's `about` link. */
  aboutSent: boolean;
}

/** Test seam: the model round a route-level test drives the turn with. Honoured only
 *  under vitest, so a production process can never skip the firm's-credential rule. */
let testCallAIWithTools: CollaboratorTurnInput['callAIWithTools'];
export function __setCollabTurnModelForTests(fn: CollaboratorTurnInput['callAIWithTools']): void {
  if (fn && !process.env.VITEST) throw new Error('__setCollabTurnModelForTests is a test seam');
  testCallAIWithTools = fn;
}

export async function runCollaboratorTurn(rawInput: CollaboratorTurnInput): Promise<CollaboratorTurnResult> {
  const seam = process.env.VITEST ? testCallAIWithTools : undefined;
  const input: CollaboratorTurnInput = seam && !rawInput.callAIWithTools ? { ...rawInput, callAIWithTools: seam } : rawInput;
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  // A turn may be only files (a builder sends the schedule); otherwise it needs text.
  const namesFiles = Array.isArray(input.attachmentIds) && input.attachmentIds.length > 0;
  if (!message && !namesFiles) throw new OpenwopError('validation_error', '`message` is required.', 400, { field: 'message' });
  if (message.length > COLLAB_MESSAGE_MAX_CHARS) {
    throw new OpenwopError('validation_error', `\`message\` is longer than ${COLLAB_MESSAGE_MAX_CHARS} characters.`, 400, { field: 'message' });
  }

  // The one per-use check, then the kind's switch. Every refusal is the uniform 404.
  const use = await checkGrantUse({ grantId: input.grantId, via: { userId: input.userId }, action: 'view' });
  const kindName = use.grant.resource.kind;
  if (!(await kindCollaborationOn(kindName, use.tenantId))) throw notFound();
  const kind = grantResourceKind(kindName);
  if (!kind?.turnAgentId) throw notFound();

  // ADR 1018 D8 — the firm's key, asked BEFORE a cap is claimed. No fallback.
  const cred = await resolveOutsiderCredential(use.tenantId);
  if (!input.callAIWithTools && cred.kind === 'refused') {
    log.warn('collab_turn_credential_refused', { grantId: use.grant.grantId, reason: cred.reason });
    throw new OpenwopError('service_unavailable', 'This project assistant cannot respond right now.', 503, {});
  }

  const agent = await resolveServedAgent(kind.turnAgentId, use.tenantId, `collab:${use.grant.grantId}`);
  // Another tenant's authored agent never runs here (its prompt is that tenant's).
  if (!agent || (agent.ownerTenant && agent.ownerTenant !== use.tenantId)) {
    log.warn('collab_turn_agent_unavailable', { grantId: use.grant.grantId });
    throw notFound();
  }

  // ADR 1197 P2 — only this grant's held files; any other id is a 404.
  const attached = await attachmentsForTurn(use, input.attachmentIds);
  // D13 — only a link this grant can see goes on; any other is dropped, unsaid.
  // The model reads what the item is called; the remembered line keeps the person's
  // own words only. The agent's reply is remembered too and may repeat the label.
  const asked = parseMessageAbout(input.about);
  const about = asked ? await resolveMessageAbout({ as: 'collaborator', scope: scopeOf(use) }, asked) : null;
  let aboutSent = false;
  const said = withAttachmentNames(message, attached);
  // ADR 1197 D6 — a tool sees this turn: the words and the files, never the bytes.
  const turnOf = (live: GrantUse): ClientToolScope => ({ ...scopeOf(live), turn: { text: message, attachments: attached.map(viewOf), ...(about ? { about: { kind: about.kind, id: about.id } } : {}) } });

  // Caps last, so a turn refused for any other reason spends nothing.
  const day = new Date().toISOString().slice(0, 10);
  const capped = await claimTurnCaps(use, day);
  if (capped) {
    log.info('collab_turn_capped', { grantId: use.grant.grantId, scope: capped.refused, claim: capped.claim });
    if (capped.claim === 'contended') throw new OpenwopError('service_unavailable', 'The project assistant is busy. Try again in a moment.', 503, {});
    throw new OpenwopError('rate_limited', 'The project assistant has reached its limit for today. Try again tomorrow.', 429, { reason: `collab_turns_per_${capped.refused}` });
  }

  const tools = clientToolsFor(kindName, use.grant.actions);
  const byId = new Map<string, ClientProjectTool>(tools.map((t) => [t.id, t]));
  const spend: OutsiderSpend = { featureId: kind.featureId ?? 'external-collaborators', budgetMessage: 'The project assistant has reached its limit for today. Try again tomorrow.' };
  const callAIWithTools = input.callAIWithTools ?? (async (r: AiToolCallRequest): Promise<AiToolCallResult> => {
    if (cred.kind === 'refused') throw new OpenwopError('service_unavailable', 'This project assistant cannot respond right now.', 503, {});
    const round = await outsiderToolsRound(use.tenantId, cred, [
      { role: 'system', content: r.systemPrompt ?? '' },
      ...r.messages.map((m): ChatMessage => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' })),
    ], r.tools, spend);
    return toolRoundResult(round);
  });

  const audit = (runId: string, tool: string, allowed: boolean, reason: string): Promise<void> =>
    auditCollaboratorToolCall(use.tenantId, { grantId: use.grant.grantId, collaboratorId: use.collaborator.collaboratorId, orgId: use.orgId, runId, tool, allowed, reason });

  const turn = await runScopedToolTurn({
    storage: input.storage,
    tenantId: use.tenantId,
    lane: 'collab',
    workflowId: COLLAB_TURN_WORKFLOW_ID,
    // No `principalKind`: the run is not the anonymous actor's (RFC 0132) and not a member's.
    runMetadata: { collabPrincipal: `collab:${use.collaborator.collaboratorId}`, grantId: use.grant.grantId, resource: { kind: kindName, id: use.grant.resource.id } },
    owner: collabOwnerStamp(use.collaborator.collaboratorId),
    agent: { agentId: agent.agentId, persona: agent.persona, systemPrompt: agent.systemPrompt },
    toolIds: tools.map((t) => t.id),
    // Only the client-tool registry resolves; nothing else can.
    toolSource: () => ({
      resolveTool: (name) => { const t = byId.get(name); return t ? clientToolDef(t) : undefined; },
      // A host sentence only: the tool name is the model's text (TOC2CD-11).
      executeTool: async () => toolError('unknown_tool', 'This tool is not available here.'),
    }),
    messages: [
      // P3d — the host-kept history of THIS grant's conversation, fenced again.
      ...(await turnContext(use.grant.grantId)),
      { role: 'user', content: fenceUntrustedBlock(about ? `About: ${about.label}\n\n${said}` : said, 'an outside collaborator on this project') },
    ],
    callAIWithTools,
    maxRounds: MAX_ROUNDS,
    executeTool: async (call, { runId }) => {
      const tool = byId.get(call.name);
      if (!tool) {
        await audit(runId, call.name, false, 'not-a-client-tool');
        return toolError('unknown_tool', 'This tool is not available here.');
      }
      // Re-checked live on every call: a revoke, an expiry or a switch turned off
      // between two calls refuses the second.
      let live: GrantUse;
      try {
        live = await checkGrantUse({ grantId: use.grant.grantId, via: { userId: input.userId }, action: tool.action });
        if (!(await kindCollaborationOn(kindName, live.tenantId))) throw notFound();
      } catch {
        await audit(runId, tool.id, false, 'grant-not-usable');
        return toolError('access_ended', 'Access to this project has ended. Tell the person their access was removed or has expired.');
      }
      await audit(runId, tool.id, true, 'grant-allowed');
      try {
        if (tool.effect === 'propose') {
          // ADR 1099 D6 — nothing is written: each item is held for a member's review.
          const held = await holdWithinDailyAllowance(live, tool, turnOf(live), call.input ?? {}, runId);
          if (held === 'capped') {
            await audit(runId, tool.id, false, 'propose-capped');
            return toolError('proposals_capped', 'This person has sent as many proposals as they can today. Tell them the firm will review what they sent, and they can send more tomorrow.');
          }
          if (held.linked > 0) aboutSent = true;
          return { content: JSON.stringify({ status: 'pending_review', held: held.held, alreadySent: held.duplicates, message: 'These were sent to the firm for review and are NOT recorded yet. Tell the person the firm will review them.' }) };
        }
        const result = await tool.run(turnOf(live), withoutScopeKeys(call.input ?? {}));
        return { content: JSON.stringify(result ?? null) };
      } catch (err) {
        log.warn('collab_turn_tool_failed', { grantId: use.grant.grantId, tool: tool.id, error: err instanceof Error ? err.message : String(err) });
        // A tool's OWN refusal (a typed 4xx OpenwopError, e.g. "That day has passed")
        // tells the person why. Its text is the adopter's, not the host's, and can
        // quote what the collaborator typed, so it reaches the model FENCED, as the
        // detail of a host sentence (TOC2CD-11). A 5xx, a raw Error or anything else
        // keeps the generic sentence: its text could carry internals.
        if (err instanceof OpenwopError && err.httpStatus >= 400 && err.httpStatus < 500) {
          const raw = typeof err.details?.code === 'string' ? err.details.code : err.code;
          // A reserved host code (`not_entitled`, `feature_disabled`, …) would mark the
          // tool refused for the whole turn (CC-CHAN-1), so an adopter cannot use one.
          const code = /^[a-z0-9_.-]{1,64}$/.test(raw) && !TOOL_WIDE_REFUSALS.has(raw) ? raw : 'refused';
          return untrustedToolError(code, 'The tool refused this request. Tell the person the reason given below, in your own words.', err.message.slice(0, 500));
        }
        return toolError('tool_failed', 'This information could not be read right now.');
      }
    },
    onForbidden: async (toolName, run) => { await audit(run.runId, toolName, false, 'not-granted'); },
    onFirewallDecision: async (d, run) => { await audit(run.runId, d.toolName, false, `firewall-${d.decision}`); },
  });

  const reply = turn.failed ? '' : sanitizeFreeText(turn.finalText);
  // P3d — only an ANSWERED exchange is remembered; a failed turn leaves no trace.
  if (!turn.failed && reply) {
    await appendTurnExchange({ grantId: use.grant.grantId, tenantId: use.tenantId, orgId: use.orgId, collaboratorId: use.collaborator.collaboratorId, collaboratorText: said, agentText: reply });
  }
  return { runId: turn.runId, reply, failed: turn.failed, aboutSent };
}

/** The collaborator's words with the files they attached named after them. The
 *  names are the collaborator's text, so they ride inside the same fence. */
function withAttachmentNames(message: string, attached: CollabAttachment[]): string {
  if (attached.length === 0) return message;
  const list = attached.map((a) => `${a.name} (${a.mime}, ${Math.max(1, Math.round(a.bytes / 1024))} KB)`).join('; ');
  return `${message}${message ? '\n\n' : ''}Attached files: ${list}`;
}

/** Test seam: forget the day counters. */
export async function __resetCollabTurnCapsForTests(): Promise<void> {
  for (const row of await turnDays.list()) await turnDays.delete(row.cKey);
}
