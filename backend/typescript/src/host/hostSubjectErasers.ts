/**
 * Host-store subject-eraser wiring (ADR 0464 Phase 2).
 *
 * The DSAR erasure seam (`host/subjectErasure.ts`) fans an `eraseSubject` out to
 * every registered `SubjectEraser`. Feature packages register theirs as a
 * side-effect of `feature.ts` `registerRoutes` (which runs for every feature
 * regardless of toggle). HOST-owned stores have no feature to hang off, so this
 * ONE boot step registers each host module's eraser — each eraser lives AT its
 * owning module (co-located with the store it erases, the ADR 0464 rule), and
 * every registration is idempotent-by-reference, so calling this more than once
 * (or a module also registering elsewhere) is harmless.
 *
 * Wired from `routes/registerAllRoutes.ts` after `hostExt:persistence`. The
 * approvals cluster (ADR 0464 §2.3, peer-owned) registers its store-level eraser
 * through the same mechanism — fold its `register…()` call in here alongside the
 * rest so there is a single host-eraser boot list.
 */

import { registerKanbanErasure } from './kanbanService.js';
import { registerCanvasErasure } from './canvasSurface.js';
import { registerSchedulingErasure } from './schedulingService.js';
import { registerTwinErasure } from './twinService.js';
import { registerDsarRequestLogErasure } from './dsarRequestLog.js';
import { registerSubjectExportLinkErasure } from './subjectExportLink.js';
import { registerAccessControlErasure } from './accessControlService.js';
import { registerOperatorAccessErasure } from './operatorAccess.js';
import { registerWorkspaceJoinErasure } from './workspaceJoinLedger.js';
import { registerConversationErasure } from './conversationStore.js';
import { registerReadStateErasure } from './conversationReadState.js';
import { registerToolSummaryErasure } from './chatToolSummaries.js';
import { registerActorTrailErasure } from './actorTrail.js';
import { registerMessageFeedbackErasure } from './messageFeedbackStore.js';
import { registerReactionsErasure } from './messageReactionsStore.js';
import { registerChatPostErasure } from './chatPostErasure.js';
import { registerRelayOwnerErasure } from '../messaging/relayOwner.js';
import { registerRelayDeliveryLogLifecycle } from '../messaging/deliveryLogRetention.js';
import { registerRelayOutboundRetention } from '../messaging/outboundRetention.js';
import { registerSubjectKnowledgeErasure } from './subjectKnowledge.js';
import { registerSubjectMemoryErasure } from './subjectMemory.js';
import { registerSelfHostedRunnerErasure } from './selfHostedRunner.js';
import { registerAgentProfileTwinErasure } from './agentProfileService.js';
import { registerCompensationErasure } from './compensationLedger.js';
import { registerApprovalErasure } from './approvalService.js';
import { registerFeatureToggleErasure } from './featureToggles/erasure.js';
import { registerApprovalDelegationsErasure } from './approvalDelegations.js';
import { registerTeamsDeliveryErasure } from './teamsApprovalDelivery.js';
import { registerReviewDecisionErasure } from './reviewDecisionLedger.js';
import { registerProposalPolicyErasure } from './workflowProposalPolicy.js';
import { registerWorkflowRevisionErasure } from './workflowRevisions.js';
import { registerUserAgentRevisionErasure } from './userAgentRevisions.js';
import { registerDebugPinErasure } from './workflowDebugPins.js';
import { registerEvalSetErasure } from './workflowEvalSets.js';
import { registerEvalSuiteErasure } from './evals/suiteStore.js';
import { registerToolBoundaryErasure } from './evals/toolBoundary.js';
import { registerEmailPrefErasure } from './emailApprovalDelivery.js';
import { registerWorkflowBudgetErasure } from './workflowBudgets.js';
import { registerApplyGrantErasure } from './applyGrant.js';
import { registerSubjectLinkErasure } from './auth/subjectLinkService.js';
import { registerAutonomyPolicyErasure } from './autonomyPolicy/erasure.js';
import { registerSiteBrandErasure } from './siteBrand.js';
import { registerOperatorAttributionErasure } from './operatorAttributionErasure.js';
import { registerConversationToolApprovalsErasure } from './conversationTools/approvalLedger.js';
import { registerEntitiesErasure } from './contentKernel/erasure.js';
import { registerPackEnablementErasure } from './packEnablementStore.js';
import { registerActionQueueErasure } from './actionQueue/erasure.js';
import { registerIntentLedgerErasure } from './intentLedger/store.js';

/** Register every host-owned store's DSAR subject-eraser (idempotent). */
export function registerHostSubjectErasers(): void {
  // ADR 0464 §2.3 — the approvals cluster (folded from module-load side effects
  // into this ONE explicit list; an import-graph change can no longer silently
  // unregister an eraser).
  registerApprovalErasure();
  registerApprovalDelegationsErasure();
  registerTeamsDeliveryErasure();
  registerReviewDecisionErasure();
  registerKanbanErasure();
  registerCanvasErasure();
  registerSchedulingErasure();
  registerTwinErasure();
  registerDsarRequestLogErasure();
  registerSubjectExportLinkErasure(); // ADR 1170 P3 — stored access exports (deleted)
  registerAccessControlErasure();
  registerOperatorAccessErasure(); // ADR 0910 — operator activation ledger
  // ADR 0684 §7 — the auto-join ledger is subject-keyed (ADR 0464 §2.1).
  registerWorkspaceJoinErasure();
  // ADR 0554 P1 — compensation obligations REDACT rather than delete: the row is
  // an audit fact (RFC 0151 §E requires overrides be audited), and deleting an
  // unresolved one would make `compensationStatusForRun` report `completed` for
  // a run whose unwind never finished.
  registerCompensationErasure();
  registerConversationErasure();
  registerReadStateErasure();
  registerToolSummaryErasure(); // ADR 1040 D7 F3
  registerActorTrailErasure();
  registerMessageFeedbackErasure();
  registerReactionsErasure();
  // ADR 0879 D6 — the subject's chat POSTS (tombstoned + author redacted).
  registerChatPostErasure();
  registerSubjectKnowledgeErasure();
  registerSubjectMemoryErasure();
  registerSelfHostedRunnerErasure();
  registerAgentProfileTwinErasure();
  registerProposalPolicyErasure(); // ADR 0464 §2.1 — the ADR 0473 auto-approve policy store
  registerWorkflowRevisionErasure(); // ADR 0474 — revision-history attribution (`createdBy` redacted)
  registerUserAgentRevisionErasure(); // ADR 1014 D8 — user-agent revisions the subject wrote (deleted unless serving)
  registerDebugPinErasure(); // ADR 0475 — debug pins DELETED (pinned output may quote the subject)
  registerEvalSetErasure(); // ADR 0477 — eval set/result attribution redacted (tenant work-product)
  registerEvalSuiteErasure(); // ADR 0889 — agent eval suite attribution redacted (tenant work-product)
  registerToolBoundaryErasure(); // ADR 0889 D9 — captured tool calls mentioning the subject are deleted
  registerEmailPrefErasure(); // ADR 0478 — email prefs DELETED (the row IS the subject's address)
  registerWorkflowBudgetErasure(); // ADR 0482 — budget attribution (`updatedBy` redacted)
  registerSiteBrandErasure(); // ADR 1030 P2 — site-brand pointer attribution (`updatedBy` redacted)
  registerApplyGrantErasure(); // WF-CONS-2 — was the ONE host eraser registering at module scope, outside this list
  registerAutonomyPolicyErasure(); // ADR 0942 — autonomy policy/binding attribution (`createdBy`/`updatedBy` redacted)
  registerSubjectLinkErasure(); // ADR 0464 §2.1 / RFC 0159 — the SCIM⟷SAML subject-link deny store (row IS the opaque externalId; DELETED)
  registerRelayOwnerErasure(); // ADR 1042 D8 — a relay device's owner row (DELETED; the device then fails empty)
  registerRelayDeliveryLogLifecycle(); // ADR 1043 RELAY-LOG-RETENTION-1 — delivery-log rows for a contact id (DELETED) + its 7-day age-out
  registerRelayOutboundRetention(); // ADR 1043 CHAN-F12 — undelivered relay egress ages out at the device token's lifetime
  registerFeatureToggleErasure(); // ADR 0464 §9 CHAN-F19 #12 — the subject leaves every beta cohort (host-global); `updatedBy` redacted
  registerOperatorAttributionErasure(); // ADR 1169/1170 CAT-10 — ten host config stores' actor fields re-attributed; the active-workspace pref deleted
  // Core-shrink S10 (ADR 1241) — the tool-approval ledger moved from
  // features/conversation-tools to host/conversationTools, so it is a host store and
  // its eraser + ADR 1170 exporter belong in this list. They were registered only from
  // the conversation-tools feature's boot, so a build that does not compose that
  // feature (while the host tool loop still writes the ledger) left `resolvedBy`
  // unerased and the HOST-classified manifest entry missing.
  registerConversationToolApprovalsErasure(); // ADR 0834 D6 — `resolvedBy` redacted, sealed input dropped; exporter mirrors it
  // Core-shrink W2c (ADR 1241) — the content kernel's attribution eraser (ENT2-M1):
  // createdBy/updatedBy on every entity type and row, cms pages and crm rows included.
  // It moved here from the entities feature, which a build may now leave out.
  registerEntitiesErasure();
  // Core-shrink S10 (ADR 1241 P5 Wave 2) — the per-workspace pack deny store moved
  // from features/marketplace to host/packEnablementStore.ts (the marketplace left
  // core), so its `disabledBy` eraser and exporter register here, not from the
  // marketplace feature's boot.
  registerPackEnablementErasure(); // MPL-7 — `disabledBy` anonymized, the deny row kept; exporter mirrors it
  // Core-shrink S10 (ADR 1241 P5 Wave 2) — the pending-action queue moved from
  // features/assistant to host/actionQueue/, and its half of the assistant eraser
  // with it, so a build without the assistant still erases (and cancels) drafted
  // actions, the service desk's replies included.
  registerActionQueueErasure(); // COS-1 — redact + cancel pending; exporter mirrors it (`assistantActions`)
  // Core-shrink Wave 4 (ADR 1241 U13) — the intent-ledger store moved from
  // features/intent-ledger to host/intentLedger/ (the tool gate reads it every turn,
  // so it exists in every build), and its eraser and ADR 1170 exporter with it. They
  // were registered only from the feature's boot, which a build may now leave out.
  registerIntentLedgerErasure(); // CONS-16 — approver/revoker redacted, a goal naming the subject blanked; exporter mirrors it
}
