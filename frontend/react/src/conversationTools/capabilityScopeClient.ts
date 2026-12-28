/**
 * ADR 0132 Phase 5 — client for the per-conversation capability-scope surface
 * (host-extension, /host/openwop-app/conversation-tools/sessions/:id/*). The
 * backend is authority (toggle + owner gating there); a 404 means the feature is
 * off or the conversation is not visible to the caller.
 */
import { authedHeaders, config, fetchOpts } from '../client/config.js';

export type ScopeMode = 'agent-default' | 'restricted';

export interface CapabilityScope {
  mode: ScopeMode;
  enabled?: string[];
  disabled?: string[];
  requireApproval?: string[];
  setBy?: string;
  setAt?: string;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied';
export interface ToolApproval {
  toolName: string;
  status: ApprovalStatus;
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  /** ADR 0834 D6 — the held call's arguments (scrubbed, capped); present while pending. */
  requestedInput?: string;
  /** FW2-D1 — the arguments above are not all of them (cut, or a secret masked). */
  inputTruncated?: boolean;
  /** FW2-D1 — `channel`: asked from a messaging channel; only one-call approval exists. */
  lane?: 'app' | 'channel';
  /** FW2-D1 — what an approval covers: this exact call once, or the tool for the conversation. */
  grain?: ApprovalGrain;
  /** CHAN-F17 — a channel row (a pending ask, or an unused one-call approval) stops counting at this time. */
  expiresAt?: string;
  /** ADR 1156 D2 — the agent turn whose call raised the latest ask (its chat card). */
  askId?: string;
  /** ADR 1156 D3 — the tool's own plain description of the held call; present while pending. */
  requestedLines?: ApprovalLine[];
}
/** ADR 1156 D3 — one line of a tool's description, optionally under a heading. */
export interface ApprovalLine { text: string; group?: string }
export type ApprovalGrain = 'call' | 'conversation';

export interface CapabilityScopeView {
  scope: CapabilityScope;
  approvals: ToolApproval[];
  /** ADR 0834 D3 — what this viewer may do (absent on an older backend ⇒ assume yes). */
  viewer?: { mayApprove: boolean; mayBypass: boolean; mayEditScope?: boolean };
}

/** The server refused a decision because the request moved since it was shown, or was
 *  already decided (ADR 0834 D2). The caller reloads and shows the current state. */
export class ApprovalConflictError extends Error {}

const base = (sessionId: string): string =>
  `${config.baseUrl}/host/openwop-app/conversation-tools/sessions/${encodeURIComponent(sessionId)}`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new Error(detail || `${ctx} returned ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function getCapabilityScope(sessionId: string): Promise<CapabilityScopeView> {
  const res = await fetch(`${base(sessionId)}/capability-scope`, fetchOpts({ headers: authedHeaders() }));
  return asJson<CapabilityScopeView>(res, 'getCapabilityScope');
}

/** Set (or clear, with `scope: null`) the conversation's scope CONFIG. */
export async function setCapabilityScope(sessionId: string, scope: CapabilityScope | null): Promise<CapabilityScope> {
  const res = await fetch(`${base(sessionId)}/capability-scope`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ scope }) }));
  return (await asJson<{ scope: CapabilityScope }>(res, 'setCapabilityScope')).scope;
}

/** Approve or deny a PENDING per-tool approval. `requestedAt` is the version the user
 *  saw — the server refuses (409) if the request changed since (ADR 0834 D6). `grain`
 *  (FW2-D1): `call` (the server default) covers this exact call once; `conversation`
 *  covers the tool for the rest of the conversation. */
export async function resolveToolApproval(sessionId: string, toolName: string, decision: 'approved' | 'denied', requestedAt?: string, grain?: ApprovalGrain): Promise<ToolApproval> {
  const res = await fetch(`${base(sessionId)}/approvals/${encodeURIComponent(toolName)}`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ decision, ...(requestedAt ? { requestedAt } : {}), ...(grain ? { grain } : {}) }) }));
  if (res.status === 409) throw new ApprovalConflictError('approval_conflict');
  return (await asJson<{ approval: ToolApproval }>(res, 'resolveToolApproval')).approval;
}

/** CHAN-F17 — revoke an approval the owner gave (a tool-wide grant, or a one-call approval
 *  not yet used). `resolvedAt` is the version the user saw; the server refuses (409) one
 *  that changed or is already gone. */
export async function revokeToolApproval(sessionId: string, toolName: string, resolvedAt: string): Promise<void> {
  const res = await fetch(`${base(sessionId)}/approvals/${encodeURIComponent(toolName)}?resolvedAt=${encodeURIComponent(resolvedAt)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (res.status === 409) throw new ApprovalConflictError('approval_conflict');
  if (!res.ok) await asJson<unknown>(res, 'revokeToolApproval');
}

/** CHAN-F17 — a channel row whose expiry has passed: a pending ask that can no longer be
 *  decided, or a one-call approval that no longer lets its call through. */
export function isExpiredApproval(a: ToolApproval, nowMs: number = Date.now()): boolean {
  return a.expiresAt !== undefined && Date.parse(a.expiresAt) <= nowMs;
}

// #7727 — a decision made on one surface (the held-call card under a reply) must
// reach the others that show the same ledger (the composer chip). A decision
// that starts no turn (Decline) changed nothing the chip was listening to.
const ledgerListeners = new Map<string, Set<() => void>>();
/** Call `fn` whenever a decision is recorded for this conversation's ledger.
 *  Returns the unsubscribe. */
export function onLedgerChanged(sessionId: string, fn: () => void): () => void {
  const set = ledgerListeners.get(sessionId) ?? new Set<() => void>();
  set.add(fn);
  ledgerListeners.set(sessionId, set);
  return () => { set.delete(fn); if (set.size === 0) ledgerListeners.delete(sessionId); };
}
/** Tell every surface showing this conversation's ledger to read it again. */
export function notifyLedgerChanged(sessionId: string): void {
  for (const fn of [...(ledgerListeners.get(sessionId) ?? [])]) fn();
}
