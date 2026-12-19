/**
 * Assistant action execution (ADR 0023 §12 T6) — what an approved PROVIDER
 * action does: `email.send` / `calendar.invite` / `calendar.reschedule`
 * dispatch the boot-registered `assistant.action.<kind>` workflow, a pure
 * `prepare-action-request` transform feeding `core.openwop.http.fetch` with the
 * ADR 0024 Phase D `config.connection` annotation. The run executes AS the
 * approving human (`metadata.actingUserId` = the decider — D2: send-authority is
 * the principal's alone), so the resolver picks THEIR write-scoped connection.
 *
 * Core-shrink S10 (ADR 1241 P5) — the generic half (the erasure guard, the
 * per-kind policy check, the failure receipt, `nudge`) moved to
 * `host/actionQueue/execution.ts` with the queue. This module keeps the
 * assistant's own kinds and registers their executor there, unchanged.
 */

import { registerChainBackedWorkflow } from '../../host/chainBackedWorkflows.js';
import { stripAutoTerminalOutputRole } from './chainBackedShape.js';
import { startWorkflowRun, type StartRunDeps } from '../../host/runStarter.js';
import { onRunTerminal } from '../../executor/runLifecycle.js';
import { createLogger } from '../../observability/logger.js';
import { decidePendingAction, setPendingActionExecution, type PendingAction, type PendingActionKind } from '../../host/actionQueue/store.js';
import { notifyActionFailed, registerActionExecutor } from '../../host/actionQueue/execution.js';
import { credentialStatusFor } from '../connections/connectionsService.js';
import { getProvider } from '../connections/providerRegistry.js';

const log = createLogger('features.assistant.execution');

type ProviderActionKind = Exclude<PendingActionKind, 'nudge' | 'servicedesk.reply'>;

const EXEC_WORKFLOW_BY_KIND: Record<ProviderActionKind, string> = {
  'email.send': 'assistant.action.email-send',
  'calendar.invite': 'assistant.action.calendar-invite',
  'calendar.reschedule': 'assistant.action.calendar-reschedule',
};

/**
 * The Google WRITE scope group each provider kind needs, by the registry's group
 * key. The scope strings themselves stay in `providerRegistry.ts` (the SSoT the
 * "Grant write access" consent requests); this map only says which group a kind
 * uses, and what Google's consent screen calls it.
 */
const WRITE_GROUP_BY_KIND: Record<ProviderActionKind, { group: string; consentLine: string }> = {
  'email.send': { group: 'gmail.send', consentLine: 'Send email on your behalf' },
  'calendar.invite': { group: 'calendar.events', consentLine: 'View and edit events on all your calendars' },
  'calendar.reschedule': { group: 'calendar.events', consentLine: 'View and edit events on all your calendars' },
};

function writeScopesForKind(kind: ProviderActionKind): string[] {
  const { group } = WRITE_GROUP_BY_KIND[kind];
  return getProvider('google')?.scopes.write?.find((g) => g.key === group)?.scopes ?? [];
}

/** Where a user manages their OWN connections (the profile tab renders `ConnectionsManager`). */
const OWN_CONNECTIONS_PATH = '/profile?tab=connections';

/**
 * The approver's way out, in the words the UI uses. A failed send used to end in
 * "Something went wrong. Check the server logs." while Google had named the cause
 * exactly (`ACCESS_TOKEN_SCOPE_INSUFFICIENT`, MEASURED on prod run 8ed3c3e7,
 * 2026-10-09). Each status gets numbered steps the user can follow without help.
 * The labels match `features/connections/i18n/en.ts` ("Connect {{label}}",
 * "Reconnect", "Grant write access").
 */
export function credentialFixSteps(kind: ProviderActionKind, status: 'missing' | 'expired' | 'insufficient_scope' | 'unavailable'): string {
  const { consentLine } = WRITE_GROUP_BY_KIND[kind];
  const what = kind === 'email.send' ? 'send email' : 'change your calendar';
  const open = `1) open Profile → Connections (${OWN_CONNECTIONS_PATH})`;
  const grant = `click “Grant write access”, then on Google's screen tick “${consentLine}” and click Continue`;
  const retry = 'ask your assistant to do it again';
  switch (status) {
    case 'missing':
      return `Google is not connected for your account. To fix it: ${open}; 2) click “Connect Google Workspace” and sign in; 3) on the new Google Workspace row, ${grant}; 4) ${retry}.`;
    case 'expired':
      return `your Google connection has expired. To fix it: ${open}; 2) on the Google Workspace row, click “Reconnect” and sign in; 3) if “Grant write access” then appears on that row, ${grant}; 4) ${retry}.`;
    case 'insufficient_scope':
      return `your Google connection is not allowed to ${what}. To fix it: ${open}; 2) on the Google Workspace row, ${grant}; 3) ${retry}.`;
    // ADR 1214 D2 — the grant is fine; Google could not be reached to refresh it.
    // Reconnecting would hit the same outage, so the steps say to wait.
    case 'unavailable':
      return `Google could not be reached to refresh your connection, so nothing was sent. Your connection is fine and does not need reconnecting. To fix it: wait a few minutes, then ${retry}.`;
  }
}

/** The receipt reason for a run that DID dispatch and then failed. A 401/403 from
 *  the provider is a credential problem the user can fix, so it gets the steps;
 *  anything else keeps the bare status. Scopes can be revoked at Google after the
 *  pre-dispatch check, which is why this path still needs them. */
export function runFailureReason(kind: ProviderActionKind, run: { status: string; error?: { code: string; message: string } } | null): string {
  if (!run) return 'the send run did not complete';
  const http = run.error?.code === 'send_failed' ? /\bHTTP (401|403)\b/.exec(run.error.message)?.[1] : undefined;
  if (http === '403') return `Google refused it (HTTP 403): ${credentialFixSteps(kind, 'insufficient_scope')}`;
  if (http === '401') return `Google refused it (HTTP 401): ${credentialFixSteps(kind, 'expired')}`;
  return `the send run ended \`${run.status}\``;
}

/**
 * Boot-time: register the three execution workflows CHAIN-BACKED (WF-COS-1),
 * tenant-agnostic and idempotent.
 *
 * WHAT CHANGED AND WHY. This used to build an in-tree `WorkflowDefinition`
 * literal per kind and hand it to `registerWorkflow()` — the second of this
 * feature's two `PIN_SITE_QUARANTINE` entries, and the pattern `CLAUDE.md`
 * § "Workflows — never hard-code" forbids: a code-pinned workflow is invisible
 * to `/builder` and the `/` picker and is not tenant-editable. The three graphs
 * now ship as `core.openwop.workflows.assistant`
 * (`examples/workflow-chain-packs/assistant`), registered under the SAME
 * workflowIds, so `EXEC_WORKFLOW_BY_KIND` dispatch, the approval's `runId`
 * back-link and every existing run stamp keep resolving.
 *
 * WHAT DID NOT CHANGE, and each is asserted by
 * `test/assistant-chain-backed-workflows.test.ts`: the ADR 0024 §4 Option-C
 * posture (nothing connection-shaped in node config — the opt-in is the
 * run-level `configurable: { connections: ['google'] }` set at dispatch below);
 * the `confirm-action-send` VERDICT GATE, without which a refused send records
 * as `sent` because an HTTP fetch completes on any outcome; and the absence of
 * any secret-shaped string in the definition.
 *
 * REPLAY NOTE: node ids move from the bare `prepare`/`send`/`confirm` to
 * expansion-prefixed ids, so a run created against the OLD definition does not
 * replay def-identically. The expansion is deterministic, so the new shape is
 * stable; the discontinuity is one-time and applies to the pre-existing run
 * population, which the deploy should state rather than assume is zero.
 */
export function registerAssistantActionExecutions(): void {
  for (const workflowId of Object.values(EXEC_WORKFLOW_BY_KIND)) {
    registerChainBackedWorkflow(workflowId, { postProcess: stripAutoTerminalOutputRole });
  }
  // Core-shrink S10 — the host queue dispatches an approved provider action here.
  for (const kind of Object.keys(EXEC_WORKFLOW_BY_KIND) as ProviderActionKind[]) {
    registerActionExecutor(kind, executeProviderAction);
  }
}

/**
 * Execute an approved provider action. The host's `executeApprovedAction` has
 * already refused an erased row and applied the per-kind policy; the caller holds
 * the CAS win, so this is never reached twice for one action. Marks the action
 * `sent`/`failed` per the outcome; returns the execution runId when one was
 * dispatched.
 */
async function executeProviderAction(
  deps: StartRunDeps,
  tenantId: string,
  action: PendingAction,
  decidedByUserId?: string,
): Promise<string | null> {
  if (!isProviderKind(action.kind)) return null; // registered for the provider kinds only
  // The send's credential, checked BEFORE dispatch. The header above promised
  // "fails closed when write re-consent was never granted", and nothing did: a
  // read-only Google token went to Gmail, and Gmail refused it (prod run
  // 8ed3c3e7, 2026-10-09). `credentialStatusFor` is the ONE answer the RFC 0199
  // credential gate and the node's own token fetch share, so this cannot pass a
  // connection the send would not get. No run is started on a refusal, so the
  // receipt carries steps instead of a run link.
  const requiredScopes = writeScopesForKind(action.kind);
  let credential: Awaited<ReturnType<typeof credentialStatusFor>> | undefined;
  try {
    credential = await credentialStatusFor({
      tenantId,
      provider: 'google',
      scopes: requiredScopes,
      ...(decidedByUserId !== undefined ? { actingUserId: decidedByUserId } : {}),
    });
  } catch (err) {
    // The check is the early, explainable refusal, not the authority: the run's
    // own egress seam still resolves the credential and Google still decides. A
    // failed CHECK therefore dispatches as before rather than failing a send that
    // might be fine.
    log.warn('action_execution_credential_check_failed', { actionId: action.actionId, error: err instanceof Error ? err.message : String(err) });
  }
  if (requiredScopes.length === 0 || (credential !== undefined && credential.status !== 'ok')) {
    const status = credential === undefined || credential.status === 'ok' ? 'missing' : credential.status;
    log.warn('action_execution_credential_refused', { actionId: action.actionId, kind: action.kind, status, requiredScopes });
    await decidePendingAction(tenantId, action.actionId, { status: 'failed' });
    await notifyActionFailed(tenantId, action, decidedByUserId, { reason: credentialFixSteps(action.kind, status) });
    return null;
  }

  const kind: ProviderActionKind = action.kind;
  const workflowId = EXEC_WORKFLOW_BY_KIND[kind];
  const runId = await startWorkflowRun(deps, {
    tenantId,
    workflowId,
    // ADR 0024 §4 / Option C — run-level credential opt-in for the send.
    configurable: { connections: ['google'] },
    inputs: {
      action: { actionId: action.actionId, kind: action.kind, payload: action.payload, draft: action.draft },
    },
    metadata: {
      // D2 — the execution acts AS the approving human; the Phase-D seam
      // keys the (write-scoped) credential off this identity and fails
      // closed when the user never granted write re-consent.
      ...(decidedByUserId !== undefined ? { actingUserId: decidedByUserId } : {}),
      assistantAction: { actionId: action.actionId, ...(action.approvalId !== undefined ? { approvalId: action.approvalId } : {}), source: 'assistant-action' },
    },
  });
  if (!runId) {
    log.error('action_execution_workflow_missing', { actionId: action.actionId, workflowId });
    await decidePendingAction(tenantId, action.actionId, { status: 'failed' });
    await notifyActionFailed(tenantId, action, decidedByUserId, { reason: 'it could not be dispatched (no execution workflow was available)' });
    return null;
  }

  await setPendingActionExecution(tenantId, action.actionId, runId);
  // Project the run's terminal state onto the action. In-process only —
  // a cold start mid-run leaves the action 'approved' with the run still
  // the source of truth (never a duplicate dispatch).
  onRunTerminal(runId, () => {
    void (async () => {
      const run = await deps.storage.getRun(runId);
      const outcome = run?.status === 'completed' ? 'sent' : 'failed';
      await decidePendingAction(tenantId, action.actionId, { status: outcome });
      log.info('action_execution_terminal', { actionId: action.actionId, runId, outcome });
      if (outcome === 'failed') {
        // The dominant case, and the one the toast promised. The run row is the
        // evidence, so this receipt DOES carry the `/runs/<id>` link. `run` may
        // be null here (the row vanished) — say `did not complete` rather than
        // inventing a status.
        await notifyActionFailed(tenantId, action, decidedByUserId, { reason: runFailureReason(kind, run), runId });
      }
    })().catch((err) => log.warn('action_terminal_projection_failed', { runId, error: String(err) }));
  });
  return runId;
}

function isProviderKind(kind: PendingActionKind): kind is ProviderActionKind {
  return Object.prototype.hasOwnProperty.call(EXEC_WORKFLOW_BY_KIND, kind);
}
