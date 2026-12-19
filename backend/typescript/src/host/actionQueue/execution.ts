/**
 * Action execution (ADR 0023 §12 T6) — what an approved action DOES.
 *
 * Per the architect review: the winning approval claim is the only dispatch
 * site (the CAS in `resolveApproval` already guarantees exactly one winner),
 * and execution rides the shared `runStarter` — replay/fork/observability and
 * the budget rails are inherited, never re-implemented.
 *
 * Per kind:
 *   - `nudge` executes INTERNALLY: it IS a notification (ADR 0010 inbox) —
 *     no provider write, marked `sent` immediately.
 *   - `email.send` / `calendar.invite` / `calendar.reschedule` dispatch the
 *     boot-registered `assistant.action.<kind>` workflow: a pure
 *     `prepare-action-request` transform feeding `core.openwop.http.fetch`
 *     with the ADR 0024 Phase D `config.connection` annotation. The run
 *     executes AS the approving human (`metadata.actingUserId` = the
 *     decider — D2: send-authority is the principal's alone), so the
 *     resolver picks THEIR write-scoped connection and fails closed when
 *     write re-consent (Phase C) was never granted.
 *
 * Core-shrink S10 (ADR 1241 P5) — this module is the HOST half, moved from
 * `features/assistant/actionExecution.ts`, behaviour identical: the erasure
 * guard, the per-kind policy check, the failure receipt and the built-in `nudge`
 * run here for every kind. What a kind DOES on approval comes from its owner
 * through `registerActionExecutor` — the assistant registers the three provider
 * kinds (its chain-backed send workflows), the service desk registers
 * `servicedesk.reply`. This module used to import both features (and
 * Connections) directly.
 *
 * Outcome tracking: the action records `executionRunId`; `onRunTerminal`
 * projects the run's terminal state onto the action (`sent` / `failed`).
 * A lost in-process listener (cold start) leaves the action `approved` with
 * the run still inspectable via /v1/runs — degraded visibility, never a
 * duplicate send (the run itself is the single execution).
 */

import type { StartRunDeps } from '../runStarter.js';
import { actionPolicyOf } from '../governanceService.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { runNoticeAudience } from '../../notifications/runNoticeAudience.js';
import { sanitizeFreeText } from '../../byok/textRedaction.js';
import { createLogger } from '../../observability/logger.js';
import { decidePendingAction, type PendingAction, type PendingActionKind } from './store.js';

// The SAME logger name the execution logged under inside the assistant feature.
const log = createLogger('features.assistant.execution');

/**
 * AST-UX-1 — the approver's FAILURE RECEIPT.
 *
 * WHAT WAS WRONG. Approving an outbound action toasts "Approved — {{persona}}
 * will carry it out", the row leaves the inbox, and execution then runs
 * asynchronously. Every `failed` branch below stamped the action row and
 * logged — and told the human who authorised the send NOTHING. The only
 * human-visible `failed` signal was `AgentHealthPanel`'s counter, which is
 * behind the superadmin-gated `/assistant/health` endpoint, on a different
 * page. An authorized email that failed to send was indistinguishable, to the
 * person who authorized it, from one that sent.
 *
 * CORRECTING THE FINDING RATHER THAN INHERITING IT: it is not true that
 * *nothing* reports the failure. `executor/executor.ts:364` fires
 * `emitRunFailureNotification` on every failed RUN, so the two workflow-backed
 * kinds already produced a generic, TENANT-WIDE "Workflow failed:
 * assistant.action.email-send" row. What did not exist is a receipt ADDRESSED
 * TO THE APPROVER that names the action they approved — and for the three
 * branches that never start a run (`nudge`, `servicedesk.reply`, and a missing
 * execution workflow) there was no notification of any kind. Both gaps are what
 * this closes; the generic run-failure row is left alone (it is the operator's
 * signal, this one is the approver's).
 *
 * `type: 'workflow.failed'` is deliberate REUSE, not laziness — it inherits the
 * danger tone, the alert glyph, the type chip, the preference row and the
 * four-locale label that a bespoke type would have to re-declare in six places.
 * `actionUrl` is set ONLY when a run exists: the type's action label is "View
 * run", so pointing it at anything else would ship a link that lies about where
 * it goes. A branch with no run therefore renders no link rather than a wrong
 * one.
 *
 * DELIBERATELY NOT A RETRY. The sibling precedent (Email's partial-failure
 * receipt) offers one, and an assistant action cannot today: the approval is
 * resolved and its CAS consumed, so a re-dispatch would need a new
 * egress-capable route re-deriving `hasAssistantWriteAuthority` — the one thing
 * this feature's reference-grade approval gate exists to make single-winner.
 * Adding that here would risk the exact double-send the gate prevents. The
 * receipt therefore reports and links; the retry is named as deferred work.
 */
export async function notifyActionFailed(
  tenantId: string,
  action: PendingAction,
  decidedByUserId: string | undefined,
  detail: { reason: string; runId?: string },
): Promise<void> {
  try {
    await getNotificationEmitter().emit({
      tenantId,
      // Addressed to the human who approved it. Undefined ⇒ tenant-wide, which
      // is the emitter's existing semantic and the honest degradation: better
      // that everyone hears than nobody does.
      // ADR 0710 — "better that everyone hears than nobody does" was the honest
      // reading of a binary choice between a broadcast and silence. There is a
      // third option and it is the right one: address the OPERATOR role. The
      // decider is still preferred when known.
      ...(decidedByUserId !== undefined
        ? { recipientUserId: decidedByUserId }
        : (runNoticeAudience({ tenantId }).recipientRole
            ? { recipientRole: runNoticeAudience({ tenantId }).recipientRole }
            : {})),
      type: 'workflow.failed',
      priority: 'high',
      title: 'The action you approved did not go out',
      // notify.ts discipline — the draft may derive from untrusted connected
      // content; redact before persist + Web-Push.
      message: sanitizeFreeText(`${describeAction(action)} — ${detail.reason}`),
      ...(detail.runId !== undefined ? { runId: detail.runId, actionUrl: `/runs/${detail.runId}` } : {}),
      metadata: { actionId: action.actionId, kind: action.kind, ...(action.approvalId !== undefined ? { approvalId: action.approvalId } : {}) },
    });
  } catch (err) {
    // A swallowed emit here would recreate the exact silence this exists to
    // end, so it is logged rather than dropped (COS-13).
    log.warn('action_failure_notification_failed', { actionId: action.actionId, error: String(err) });
  }
}

/** What the approver approved, in enough detail to recognise it — the same
 *  shape `actionApproval.summarize` puts on the approval card. */
export function describeAction(action: PendingAction): string {
  const rawTo = (action.payload as { to?: unknown }).to;
  const to = Array.isArray(rawTo) ? (rawTo as string[]).join(', ') : typeof rawTo === 'string' ? rawTo : undefined;
  const head = action.draft.length > 80 ? `${action.draft.slice(0, 77)}…` : action.draft;
  return `${action.kind}: "${head}"${to ? ` → ${to}` : ''}`;
}

/**
 * What an approved action of one kind DOES, once the generic guards above have
 * passed. Called at most once per action (the caller holds the approval CAS win).
 * It stamps the row's terminal status itself and returns the execution runId when
 * it dispatched one.
 */
export type ActionExecutor = (deps: StartRunDeps, tenantId: string, action: PendingAction, decidedByUserId?: string) => Promise<string | null>;

const executors = new Map<PendingActionKind, ActionExecutor>();

/** Core-shrink S10 — a kind's owner registers its executor at boot. */
export function registerActionExecutor(kind: PendingActionKind, fn: ActionExecutor): void {
  executors.set(kind, fn);
}

/**
 * Execute an action whose approval claim just WON (the caller holds the CAS
 * win — this is never reached twice for one action). Marks the action
 * `sent`/`failed` per the outcome; returns the execution runId when one was
 * dispatched.
 */
export async function executeApprovedAction(
  deps: StartRunDeps,
  tenantId: string,
  action: PendingAction,
  decidedByUserId?: string,
): Promise<string | null> {
  // ADR 0028 — per-kind policy, consulted at the ONE dispatch site:
  // 'draft-only' records the human's decision but egresses nothing
  // (the action stays 'approved'; the card shows the decided state);
  // 'disabled' should never reach here (enqueue refuses) — treated the same,
  // fail closed.
  // COS-1 — the SEND half of the erase/send symmetric pair. A data-subject
  // erasure redacts a pending action and cancels it, but the MIRRORED host
  // approval row is deliberately left alone (`approvalService` made its own
  // argued call), so a human can still approve it afterwards —
  // `decideActionViaApproval` would then flip this row back to `approved` and
  // reach here. Fixing only the erase half would have inverted the property it
  // was fixing: the cancel would look like it held while the send still fired.
  // Refuse, terminally, and say so.
  if (action.erasedAt !== undefined) {
    log.warn('action_execution_refused_erased', { actionId: action.actionId, kind: action.kind, erasedAt: action.erasedAt });
    await decidePendingAction(tenantId, action.actionId, { status: 'rejected' });
    return null;
  }

  const policy = await actionPolicyOf(tenantId, action.kind);
  if (policy !== 'approval-required') {
    log.info('action_execution_policy_skip', { actionId: action.actionId, kind: action.kind, policy });
    // COS-8 — stamp the honest terminal state. `decideActionViaApproval` set the
    // row to `approved` before dispatch; leaving it there was a triple lie —
    // `approved` implies a send that this policy blocks, it inflates
    // `approvalRate` (health counted `approved` as accepted), and it puts a
    // non-human-gated action in the oversight denominator. Under a
    // non-`approval-required` policy the send is suppressed, so say so. The
    // status is stamped on the durable row and read verbatim on :fork (never
    // re-derived), preserving replay/fork determinism.
    await decidePendingAction(tenantId, action.actionId, { status: 'suppressed' });
    void deps.storage
      .appendAudit({
        timestamp: new Date().toISOString(),
        principalId: decidedByUserId ?? 'unknown',
        action: 'assistant.action.execution_policy_skipped',
        resource: `assistant-action:${action.actionId}`,
        outcome: 'skipped',
        payload: { tenantId, kind: action.kind, policy },
      })
      // WF-COS-8 — the fourth swallow in this feature. The audit row is the
      // record that a human's approval was DELIBERATELY not executed under a
      // non-`approval-required` policy; losing it silently makes a policy skip
      // indistinguishable from a lost dispatch.
      .catch((err) => log.warn('action_execution_policy_skip_audit_failed', {
        actionId: action.actionId,
        error: err instanceof Error ? err.message : String(err),
      }));
    return null;
  }

  if (action.kind === 'nudge') {
    // A nudge IS the notification — internal write, no provider egress.
    try {
      await getNotificationEmitter().emit({
        tenantId,
        type: 'assistant.nudge',
        priority: 'normal',
        title: 'Nudge from your assistant',
        // notify.ts discipline — draft text may derive from untrusted
        // connected content; redact before persist + Web-Push.
        message: sanitizeFreeText(action.draft),
        actionUrl: '/inbox',
        metadata: { actionId: action.actionId },
      });
      await decidePendingAction(tenantId, action.actionId, { status: 'sent' });
    } catch (err) {
      log.warn('nudge_delivery_failed', { actionId: action.actionId, error: String(err) });
      await decidePendingAction(tenantId, action.actionId, { status: 'failed' });
      // A nudge IS a notification, so this emit can fail for the same reason the
      // nudge did — `notifyActionFailed` logs rather than throws, so a doubly
      // broken emitter degrades to a log line instead of an unhandled rejection.
      await notifyActionFailed(tenantId, action, decidedByUserId, { reason: 'the nudge could not be delivered' });
    }
    return null;
  }

  const executor = executors.get(action.kind);
  if (!executor) {
    // The kind's owner is not in this build (or never registered). The same
    // terminal state and receipt a missing execution workflow always produced:
    // nothing was sent, the row says `failed`, and the approver is told.
    log.error('action_execution_workflow_missing', { actionId: action.actionId, kind: action.kind });
    await decidePendingAction(tenantId, action.actionId, { status: 'failed' });
    await notifyActionFailed(tenantId, action, decidedByUserId, { reason: 'it could not be dispatched (no execution workflow was available)' });
    return null;
  }
  return executor(deps, tenantId, action, decidedByUserId);
}
