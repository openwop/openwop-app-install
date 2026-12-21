/**
 * The pending-action queue: outbound actions an agent drafted, waiting on the
 * ONE approval loop (ADR 0023 §12 T4, ADR 0025 §4).
 *
 * Core-shrink S10 (ADR 1241 P5 Wave 2) — moved here from
 * `features/assistant/assistantService.ts`, behaviour identical. The queue is
 * host substrate, not the assistant's product: service-desk replies ride it too,
 * so it must work in a build without the assistant. The namespace
 * (`assistant:pending-action`), the row shape, the log names and the CAS rules
 * are unchanged; only the module moved. The assistant's memory graph (commitments,
 * decisions, meetings, stakeholders) stays in the feature.
 */

import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../hostExtPersistence.js';
import { declareCollection } from '../dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';

// The SAME logger name the queue logged under inside the assistant feature, so
// every existing log query and alert keeps matching.
const log = createLogger('features.assistant');

const now = (): string => new Date().toISOString();

/** The cross-layer link: a graph entity → the unstructured source it came from. */
export interface SourceRef {
  kind: 'drive' | 'gmail' | 'calendar' | 'transcript' | 'kb-doc' | 'manual';
  externalId: string;
  /** → the chunked document in the `kb` feature (ADR 0011), if ingested. */
  kbDocumentId?: string;
  url?: string;
  /** Idempotency key for re-ingest — same hash ⇒ no duplicate graph write. */
  contentHash: string;
  capturedAt: string;
  /** ADR 0027 — the RFC 0021 trust vocabulary, NOT a new enum. Perception
   *  loops stamp `'untrusted'` on everything provider-derived (Drive, Gmail,
   *  Calendar, transcripts); absent ⇒ `'trusted'` (manual/internal,
   *  back-compat). Taint propagates onto derived entities and is never
   *  cleared by re-extraction or edits. */
  contentTrust?: 'trusted' | 'untrusted';
}

export type PendingActionKind = 'email.send' | 'calendar.invite' | 'calendar.reschedule' | 'nudge' | 'servicedesk.reply';

/**
 * COS-8 — `suppressed` is the honest terminal state for an action that reached
 * a decision under a NON-`approval-required` policy (`draft-only`, or the
 * fail-closed `disabled` residual). The human decision is recorded, but the
 * policy blocked egress — nothing was sent. It is deliberately NOT `approved`:
 * `approved` means "a human approved a send that is now en route / done", which
 * `health.ts` counts as accepted and the model's `list-pending-actions` reads as
 * en-route. A policy-suppressed action is neither, so it carries its own status
 * and is excluded from the human-oversight metrics (`buildAssistantHealth`).
 */
export type PendingActionStatus = 'pending' | 'approved' | 'rejected' | 'sent' | 'failed' | 'suppressed';

export type ActionRiskLevel = 'low' | 'medium' | 'high';

/** A typed draft attached to the EXISTING approval loop (ADR 0025 §4) — not a
 *  parallel approval system. §12 T4 makes that wiring literal: enqueueing an
 *  action also creates a `host/approvalService.PendingApproval` (back-linked
 *  via `approvalId`), so the approvals inbox, Notifications, and the "Waiting
 *  on me" lane are the ONE decision surface; this row is the assistant's
 *  domain record (draft + provenance + risk metadata) whose `status` projects
 *  the approval act. */
export interface PendingAction {
  actionId: string;
  tenantId: string;
  kind: PendingActionKind;
  payload: Record<string, unknown>;
  draft: string;
  status: PendingActionStatus;
  sourceCommitmentId?: string;
  /** ADR 0878 D6 — the org this action belongs to, when it is one org's business
   *  (a `servicedesk.reply` carries its TICKET's org). Stamped at enqueue,
   *  immutable after. Absent ⇒ a tenant-scoped action, exactly as before. For a
   *  `servicedesk.reply` the AUTHORITATIVE org is still re-read from the ticket
   *  at decide and execute time (rows from before this field carry none). */
  orgId?: string;
  createdBy: 'assistant';
  approvedByUserId?: string;
  createdAt: string;
  updatedAt: string;
  // ── action-card metadata (ADR 0023 §12 T4, all additive) ──
  /** → the PendingApproval carrying the approval act (ADR 0025 §4). */
  approvalId?: string;
  riskLevel?: ActionRiskLevel;
  /** Provider scopes the eventual execution needs (rendered on the card;
   *  enforced at the T6/T7 toolHooks seam). */
  requiredScopes?: string[];
  /** Why the assistant recommends this action. */
  reason?: string;
  /** The sources the draft was derived from (citations on the card). */
  sourceRefs?: SourceRef[];
  /** Recipient/attendee change, when the action mutates one. */
  recipientDiff?: { before: string[]; after: string[] };
  /** ADR 0027 — OR over sourceRefs[].contentTrust: derived from connected
   *  (untrusted) content. Never cleared by edits or re-extraction; tainted
   *  actions are never eligible for auto-allow and carry a card banner. */
  derivedFromUntrusted?: boolean;
  /** Set when the principal edits the draft (the card shows it; an edited
   *  draft always faces the approver again before any execution). */
  editedAt?: string;
  editedByUserId?: string;
  /** §12 T6 — the run the winning approval claim dispatched (absent for
   *  internal kinds like `nudge` and for never-approved actions). The run is
   *  the single execution; `status` projects its terminal state. */
  executionRunId?: string;
  /**
   * COS-1 — stamped by `features/assistant/erasure.ts` when a data-subject
   * erasure redacted this row. The row SURVIVES (its existence is the audit
   * record that an action was drafted and how it was decided — see
   * `decidePendingAction`'s "rejected, not deleted" note); its payload, draft,
   * recipient diff and decider ids do not.
   *
   * It is a GUARD, not a label. The mirrored host approval row is deliberately
   * left alone (`approvalService` made its own argued call for
   * `assistant-action`), so a human can still approve an approval whose action
   * has been erased — and `decideActionViaApproval` would flip the row back to
   * `approved` and dispatch. `executeApprovedAction` refuses on this stamp, so
   * the erasure's cancel cannot be undone by a later click. Erase and send are
   * a symmetric pair; fixing only the erase half would have inverted it.
   */
  erasedAt?: string;
}

const pendingActions = new DurableCollection<PendingAction>('assistant:pending-action', (a) => a.actionId, undefined, (a) => a.tenantId);
declareCollection('assistant:pending-action', { // ADR 1169 P2
  owner: 'host', description: 'An outbound action the assistant drafted for approval: kind, payload, draft text, status, risk, reason, sources, recipient change, its approval and the users who edited or approved it', tenantKey: 'indexed', pii: ['payload', 'draft', 'recipientDiff', 'approvedByUserId', 'editedByUserId'], erasure: 'eraser', eraser: 'eraseActionQueueSubject', retention: { kind: 'permanent', reason: 'kept as the record of what was drafted and how it was decided; never deleted' },
});

// ─── Pending actions (drafts on the existing approval loop) ─────────────────

export async function listPendingActions(tenantId: string, status?: PendingActionStatus): Promise<PendingAction[]> {
  // COS-7 — bounded per-tenant read via `listForTenantIndexed` (never a cross-tenant `.list()`). Residual `status`
  // filter + sort preserved.
  return (await pendingActions.listForTenantIndexed(tenantId))
    .filter((a) => (status ? a.status === status : true))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getPendingAction(tenantId: string, actionId: string): Promise<PendingAction | null> {
  const a = await pendingActions.get(actionId);
  return a && a.tenantId === tenantId ? a : null;
}

export async function enqueuePendingAction(
  tenantId: string,
  input: {
    kind: PendingActionKind;
    payload: Record<string, unknown>;
    draft: string;
    sourceCommitmentId?: string;
    riskLevel?: ActionRiskLevel;
    requiredScopes?: string[];
    reason?: string;
    sourceRefs?: SourceRef[];
    recipientDiff?: { before: string[]; after: string[] };
    derivedFromUntrusted?: boolean;
    orgId?: string;
  },
): Promise<PendingAction> {
  const ts = now();
  // ADR 0027 — taint is computed from the cited sources unless the caller
  // already knows better; an explicit `true` is never downgraded.
  const tainted =
    input.derivedFromUntrusted === true ||
    (input.sourceRefs ?? []).some((s) => s.contentTrust === 'untrusted');
  const action: PendingAction = {
    actionId: `act:${randomUUID()}`,
    tenantId,
    kind: input.kind,
    payload: input.payload,
    draft: input.draft,
    status: 'pending',
    createdBy: 'assistant',
    createdAt: ts,
    updatedAt: ts,
    ...(input.sourceCommitmentId !== undefined ? { sourceCommitmentId: input.sourceCommitmentId } : {}),
    ...(input.orgId ? { orgId: input.orgId } : {}),
    ...(input.riskLevel !== undefined ? { riskLevel: input.riskLevel } : {}),
    ...(input.requiredScopes !== undefined ? { requiredScopes: input.requiredScopes } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.sourceRefs !== undefined ? { sourceRefs: input.sourceRefs } : {}),
    ...(input.recipientDiff !== undefined ? { recipientDiff: input.recipientDiff } : {}),
    ...(tainted ? { derivedFromUntrusted: true } : {}),
  };
  await pendingActions.put(action);
  return action;
}

/**
 * ADR 0862 D2 — the ONE action-row write. Every writer used to read a row, spread it, and
 * blind-`put` the result, so whichever writer landed last resurrected the status and
 * fields the others had just written: an edit that landed after the approval CAS put a
 * consumed action back to `pending` (a ghost no lane can decide), and a stale erasure
 * could wipe the `executionRunId` the reopen guard depends on.
 *
 * `mutate` sees the CURRENT row and returns the next one, or `null` to refuse; the swap is
 * a `compareAndSwap` against exactly that row (the raw object from `get()`, so the byte
 * match holds). A lost race re-reads and re-decides. Exhausting the retries THROWS — it
 * never falls back to `put`, because a fallback `put` is the defect this exists to remove.
 */
const ACTION_CAS_ATTEMPTS = 8;

export type PendingActionCasOutcome =
  | { ok: true; action: PendingAction }
  | { ok: false; reason: 'missing' | 'refused'; current: PendingAction | null };

export async function casUpdatePendingAction(
  tenantId: string,
  actionId: string,
  mutate: (current: PendingAction) => PendingAction | null,
): Promise<PendingActionCasOutcome> {
  for (let attempt = 0; attempt < ACTION_CAS_ATTEMPTS; attempt++) {
    const current = await pendingActions.get(actionId);
    if (!current || current.tenantId !== tenantId) return { ok: false, reason: 'missing', current: null };
    const next = mutate(current);
    if (next === null) return { ok: false, reason: 'refused', current };
    if (await pendingActions.compareAndSwap(current, next)) return { ok: true, action: next };
  }
  log.warn('assistant_action_cas_exhausted', { tenantId, actionId, attempts: ACTION_CAS_ATTEMPTS });
  throw new OpenwopError('conflict', 'This action kept changing while it was being saved. Re-read it and try again.', 409, { actionId });
}

/**
 * Edit a still-pending action's draft/payload (ADR 0023 §12 T4). Only the
 * draft surface is editable — kind, sources, and taint are immutable (an edit
 * never launders provenance). Stamps `editedAt`/`editedByUserId` so the card
 * shows the approver they are approving an edited draft.
 *
 * ADR 0862 D2 — `isVersionRead` is the editor's approve-what-you-see guard (the caller
 * compares the content hash the editor was shown), and BOTH it and the `pending` gate are
 * decided inside the CAS, on the row that is swapped. A decided action is re-drafted, not
 * edited; a row that changed since the editor read it is refused rather than overwritten.
 */
export async function editPendingAction(
  tenantId: string,
  actionId: string,
  patch: { draft?: string; payload?: Record<string, unknown>; recipientDiff?: { before: string[]; after: string[] }; editedByUserId?: string },
  isVersionRead: (current: PendingAction) => boolean,
): Promise<{ ok: true; action: PendingAction } | { ok: false; reason: 'missing' | 'not_pending' | 'content_changed'; current: PendingAction | null }> {
  let refusal: 'not_pending' | 'content_changed' = 'not_pending';
  const out = await casUpdatePendingAction(tenantId, actionId, (existing) => {
    if (existing.status !== 'pending') { refusal = 'not_pending'; return null; }
    if (!isVersionRead(existing)) { refusal = 'content_changed'; return null; }
    const ts = now();
    return {
      ...existing,
      updatedAt: ts,
      editedAt: ts,
      ...(patch.draft !== undefined ? { draft: patch.draft } : {}),
      // ADR 0878 D6 — a support reply's payload names the TICKET it answers. An edit
      // that re-pointed it at another org's ticket and was then approved would
      // append (and deliver) there; the draft text is editable, its target is not.
      ...(patch.payload !== undefined && existing.kind !== 'servicedesk.reply' ? { payload: patch.payload } : {}),
      ...(patch.recipientDiff !== undefined ? { recipientDiff: patch.recipientDiff } : {}),
      ...(patch.editedByUserId !== undefined ? { editedByUserId: patch.editedByUserId } : {}),
    };
  });
  if (out.ok) return out;
  return { ok: false, reason: out.reason === 'missing' ? 'missing' : refusal, current: out.current };
}

/**
 * ADR 0662 D2 — the ACTION-row half of the two-sided compensation.
 *
 * `approvalService.reopenApproval` restores the approval row; this restores the action
 * row. Both are needed: ADR 0473 §(d) puts the definitive integrity check AFTER the CAS,
 * so by the time a content-hash mismatch is detected the approval is consumed AND
 * `decidePendingAction(...,'approved')` has already been written. Reopening only one side
 * leaves the other lying — an action marked `approved` that never executed and never
 * reported failure, which is precisely the state this decision exists to prevent.
 *
 * `'pending'` is deliberately absent from `decidePendingAction`'s union (that verb is for
 * DECISIONS), so this is a separate, narrowly-scoped verb rather than a widened one.
 *
 * ADR 0862 D2 — it reopens ONLY an `approved` row with no `executionRunId`: something that
 * already dispatched is never made re-approvable. Returns null when it refuses.
 */
export async function reopenPendingAction(tenantId: string, actionId: string): Promise<PendingAction | null> {
  const out = await casUpdatePendingAction(tenantId, actionId, (existing) => {
    // …nor an ERASED row: the erasure's cancel is final (COS-1 SEND/ERASE symmetry).
    if (existing.status !== 'approved' || existing.executionRunId !== undefined || existing.erasedAt !== undefined) return null;
    const { approvedByUserId: _dropped, ...rest } = existing;
    return { ...rest, status: 'pending', updatedAt: now() };
  });
  return out.ok ? out.action : null;
}

/**
 * ADR 0027 §4 — the ONE auto-allow eligibility predicate. When autonomy
 * expands (T6 execution policy, T7 "always allow under policy"), this is the
 * gate every caller consults: an action derived from untrusted connected
 * content, or rated high-risk, ALWAYS surfaces to a human — no policy can
 * promote it past the approval loop. Encoded here (not at call sites) so the
 * rule cannot drift between the execution and governance seams.
 */
export function isAutoAllowEligible(action: Pick<PendingAction, 'derivedFromUntrusted' | 'riskLevel'>): boolean {
  if (action.derivedFromUntrusted === true) return false;
  if (action.riskLevel === 'high') return false;
  return true;
}

/** Back-link the approval act onto the action row (set once at enqueue). */
export async function setPendingActionApproval(tenantId: string, actionId: string, approvalId: string): Promise<void> {
  await casUpdatePendingAction(tenantId, actionId, (existing) => ({ ...existing, approvalId, updatedAt: now() }));
}

/** §12 T6 — record the dispatched execution run (set once by the winning claim). */
export async function setPendingActionExecution(tenantId: string, actionId: string, executionRunId: string): Promise<void> {
  await casUpdatePendingAction(tenantId, actionId, (existing) => ({ ...existing, executionRunId, updatedAt: now() }));
}

/** Decide a pending action. Send/execution is the action layer's concern (later
 *  phase, behind the Connections write scopes); this records the decision only.
 *  The approval CAS upstream is the lock, so the decision always applies — it is
 *  CAS'd here only so it is written onto the CURRENT row rather than a stale spread —
 *  with ONE exception: an erasure's cancel is final, so a row erased to `rejected` is
 *  never re-decided (returns null). Before ADR 0862 a late approve flipped it back to
 *  `approved` and only the execution guard's re-reject restored it. */
export async function decidePendingAction(
  tenantId: string,
  actionId: string,
  decision: { status: Extract<PendingActionStatus, 'approved' | 'rejected' | 'sent' | 'failed' | 'suppressed'>; approvedByUserId?: string },
): Promise<PendingAction | null> {
  const out = await casUpdatePendingAction(tenantId, actionId, (existing) => (existing.erasedAt !== undefined && existing.status === 'rejected' ? null : {
    ...existing,
    status: decision.status,
    updatedAt: now(),
    ...(decision.approvedByUserId !== undefined ? { approvedByUserId: decision.approvedByUserId } : {}),
  }));
  if (!out.ok && out.reason === 'refused') {
    log.warn('assistant_decide_refused_erased_action', { tenantId, actionId, attempted: decision.status });
  }
  return out.ok ? out.action : null;
}

// ─── test-only ──────────────────────────────────────────────────────────────

export async function __resetActionQueueStore(): Promise<void> {
  await pendingActions.__clear();
}
