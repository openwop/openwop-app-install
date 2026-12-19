/**
 * Subject erasure, access export and PII declaration for the host action queue
 * (`assistant:pending-action`).
 *
 * Core-shrink S10 (ADR 1241 P5) — this is the QUEUE half of what used to be
 * `features/assistant/erasure.ts` (COS-1, ADR 0878 D4), moved with the store and
 * behaviour identical. The queue is host substrate, so its eraser must run in a
 * build without the assistant, registered from the host eraser boot list
 * (`host/hostSubjectErasers.ts`). The assistant's memory-graph half (commitments,
 * decisions, meetings, stakeholders) stays with the feature.
 *
 * THE DECISION, unchanged (see the assistant eraser's header for the full
 * per-store argument): REDACT `payload` / `recipientDiff` / `draft` and the two
 * `*ByUserId`s, KEEP the row and its `status`; and if it is still `pending`,
 * CANCEL it. The row's EXISTENCE is the audit record that an action was drafted
 * and how it was decided. The cancel is the load-bearing half: a pending action
 * is EXECUTABLE, and approving it after the subject's erasure would send a
 * message to a person who asked to be forgotten. The `erasedAt` stamp makes
 * `executeApprovedAction` refuse, so a later approval of the surviving host
 * approval row cannot undo the cancel.
 *
 * THE ONE CROSS-STORE LINK. An action can be the subject's through the
 * commitment it was drafted from (`sourceCommitmentId`): that commitment's OWNER
 * is the evidence, and it lives in the assistant's graph. The queue cannot read
 * the graph (a host module must not import a feature), so the graph's owner
 * registers a SOURCE LINKER (`registerPendingActionSubjectLinker`) that names the
 * subject's source ids, read only. Two callers keep the ordering the old single
 * eraser had (link BEFORE the graph redacts the owner that proves the link):
 *  - this eraser, registered from the host boot list, so it runs before every
 *    feature eraser for a key;
 *  - the assistant eraser, which calls `erasePendingActionsForSubject` with the
 *    ids it has just computed, before its own redaction leg. Both are idempotent,
 *    so the second is a no-op over rows the first already redacted.
 */

import { declarePiiFields } from '../dataClassification.js';
import { createLogger } from '../../observability/logger.js';
import { registerSubjectEraser, subjectEraserRowGuard, type SubjectEraserRowGuard } from '../subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../subjectExport.js';
import { casUpdatePendingAction, listPendingActions, type PendingAction } from './store.js';

const log = createLogger('host.actionQueue.erasure');

/** What an erased identifier becomes — the SAME literal every eraser in the app
 *  uses (`crm/erasure.ts`, `documents/erasure.ts`, the assistant's), so one grep
 *  finds every tombstone. */
export const ERASED_VALUE = 'erased:subject';

// Entity-aware only: `payload` and `draft` are generic names that must not join
// the app-wide log-mask union (the ANL-3 R2 split, kept from the assistant).
declarePiiFields('assistant.pendingAction', ['payload', 'draft', 'recipientDiff', 'approvedByUserId', 'editedByUserId'], { maskGloballyByFieldName: false });

/** Case-folded comparison key for an address-shaped subject key. */
const fold = (v: string): string => v.trim().toLowerCase();

/**
 * Addresses a pending action would egress to, folded.
 *
 * `payload.to` is a UNION — `string[]` OR a bare `string`. Both arms are
 * SENDABLE (the pack's `email.send` leg coerces a scalar), so both are matched.
 * BRACES ARE LOAD-BEARING: an unbraced `if … for … if … else` once bound the
 * scalar arm inside the loop, and a `pending` send to a bare-string recipient
 * kept its draft and its status through a successful erasure.
 * `test/assistant-erasure.test.ts` covers BOTH arms.
 */
export function actionAddresses(a: PendingAction): string[] {
  const out: string[] = [];
  const to = (a.payload as { to?: unknown }).to;
  if (Array.isArray(to)) {
    for (const v of to) {
      if (typeof v === 'string') out.push(fold(v));
    }
  } else if (typeof to === 'string') {
    out.push(fold(to));
  }
  for (const v of a.recipientDiff?.before ?? []) out.push(fold(v));
  for (const v of a.recipientDiff?.after ?? []) out.push(fold(v));
  return out;
}

/** The source ids (commitment ids) that are the subject's, per the graph owner. A
 *  linker records a malformed row on `guard` when one is passed (ADR 1237 P5), and
 *  otherwise fails after its walk; it never drops a row silently. */
export type PendingActionSubjectLinker = (tenantId: string, subjectKey: string, guard?: SubjectEraserRowGuard) => Promise<ReadonlySet<string>>;

const linkers = new Map<string, PendingActionSubjectLinker>();

/** The graph owner (the assistant) registers how a subject reaches an action's
 *  `sourceCommitmentId`. Idempotent by id. */
export function registerPendingActionSubjectLinker(id: string, fn: PendingActionSubjectLinker): void {
  linkers.set(id, fn);
}

async function linkedSourceIds(tenantId: string, subjectKey: string, guard?: SubjectEraserRowGuard): Promise<Set<string>> {
  const out = new Set<string>();
  for (const fn of linkers.values()) for (const id of await fn(tenantId, subjectKey, guard)) out.add(id);
  return out;
}

/**
 * Leg 1 of the old assistant eraser: redact, and CANCEL anything still
 * executable. Matches the subject as a recipient, as the approver or editor, or
 * through a linked source id. Returns how many rows it redacted.
 */
export async function erasePendingActionsForSubject(
  tenantId: string,
  subjectKey: string,
  linkedSources: ReadonlySet<string>,
  guard: SubjectEraserRowGuard,
): Promise<number> {
  let touched = 0;
  for (const listed of await listPendingActions(tenantId)) {
    await guard.row(async () => {
      const matches = (a: PendingAction): boolean =>
        actionAddresses(a).includes(fold(subjectKey))
        || a.approvedByUserId === subjectKey || a.editedByUserId === subjectKey
        || (a.sourceCommitmentId !== undefined && linkedSources.has(a.sourceCommitmentId));
      if (!matches(listed)) return;
      // ADR 0862 D2 (architect H2) — redact the CURRENT row through the shared CAS, never a
      // spread of the list read: a stale `put` here could wipe an `executionRunId` (or a
      // decision) written since the list, which is exactly what the reopen guard reads.
      const out = await casUpdatePendingAction(tenantId, listed.actionId, (a) => {
        const ts = new Date().toISOString();
        const next: PendingAction = {
          ...a,
          payload: {},
          draft: ERASED_VALUE,
          // The cancel. A `pending` row is executable; every other status is already
          // terminal and must keep its decided value (the audit trail is the point).
          status: a.status === 'pending' ? 'rejected' : a.status,
          erasedAt: a.erasedAt ?? ts,
          updatedAt: ts,
        };
        delete next.recipientDiff;
        if (a.approvedByUserId !== undefined) next.approvedByUserId = ERASED_VALUE;
        if (a.editedByUserId !== undefined) next.editedByUserId = ERASED_VALUE;
        return next;
      });
      if (out.ok) touched += 1;
    }, listed.actionId);
  }
  return touched;
}

/** The registered eraser for the queue. Fail-closed on an empty tenant or key. */
export async function eraseActionQueueSubject(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return; // fail-closed — never a tenant-wide sweep
  // ADR 1237 P5 — one malformed row is a failed row, never the end of this erasure.
  const guard = subjectEraserRowGuard('eraseActionQueueSubject');
  const touched = await erasePendingActionsForSubject(tenantId, subjectKey, await linkedSourceIds(tenantId, subjectKey, guard), guard);
  if (touched > 0) log.info('action_queue_subject_erased', { tenantId, rows: touched });
  guard.done();
}

/**
 * ADR 0878 D4 — the service-desk eraser's hop into the approval queue. A drafted
 * support reply carries no subject ref (`payload` is `{ ticketId }`), so the
 * predicates above can never match it — but its `draft` answers, and its `reason`
 * names, the erased requester's thread. Redact + cancel every `servicedesk.reply`
 * on the ticket, and its approval's proposal. Same CAS; idempotent.
 */
export async function eraseServiceDeskReplyDrafts(tenantId: string, ticketId: string): Promise<number> {
  if (!tenantId || !ticketId) return 0;
  let touched = 0;
  for (const listed of await listPendingActions(tenantId)) {
    if (listed.kind !== 'servicedesk.reply' || (listed.payload as { ticketId?: unknown }).ticketId !== ticketId) continue;
    const out = await casUpdatePendingAction(tenantId, listed.actionId, (a) => {
      const ts = new Date().toISOString();
      return {
        ...a,
        draft: ERASED_VALUE,
        ...(a.reason !== undefined ? { reason: ERASED_VALUE } : {}),
        status: a.status === 'pending' ? 'rejected' : a.status,
        erasedAt: a.erasedAt ?? ts,
        updatedAt: ts,
      };
    });
    if (out.ok) touched += 1;
    if (listed.approvalId) {
      const { redactApprovalProposal } = await import('../approvalService.js');
      if (await redactApprovalProposal(tenantId, listed.approvalId)) touched += 1;
    }
  }
  return touched;
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseActionQueueSubject`, matched the
 * SAME way. Section `assistantActions` (the name it had in the assistant's export):
 * drafted actions addressed to the person or decided or edited by them, or drafted
 * from a commitment that is theirs: kind, status, times and which role is theirs.
 * Left out: the draft body, the payload, other recipients and the other approver or
 * editor ids. Read only.
 */
export async function exportActionQueueSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const mineIds = await linkedSourceIds(tenantId, subjectKey);
  const actionRows: unknown[] = [];
  for (const a of await listPendingActions(tenantId)) {
    if (a.tenantId !== tenantId) continue;
    const roles: string[] = [];
    if (actionAddresses(a).includes(fold(subjectKey))) roles.push('recipient');
    if (a.approvedByUserId === subjectKey) roles.push('approver');
    if (a.editedByUserId === subjectKey) roles.push('editor');
    if (a.sourceCommitmentId !== undefined && mineIds.has(a.sourceCommitmentId)) roles.push('commitment-owner');
    if (!roles.length) continue;
    actionRows.push({
      actionId: a.actionId, kind: a.kind, status: a.status, roles,
      ...(a.sourceCommitmentId !== undefined && mineIds.has(a.sourceCommitmentId) ? { sourceCommitmentId: a.sourceCommitmentId } : {}),
      ...(a.editedAt !== undefined && a.editedByUserId === subjectKey ? { editedAt: a.editedAt } : {}),
      createdAt: a.createdAt, updatedAt: a.updatedAt,
    });
  }
  return actionRows.length ? { assistantActions: actionRows } : {};
}

/** Host boot (`host/hostSubjectErasers.ts`): the queue's eraser and its export mirror. */
export function registerActionQueueErasure(): void {
  registerSubjectEraser(eraseActionQueueSubject);
  registerSubjectExporter(exportActionQueueSubject, { mirrors: ['eraseActionQueueSubject'] });
}
