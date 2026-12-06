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
import { registerAccessControlErasure } from './accessControlService.js';
import { registerOperatorAccessErasure } from './operatorAccess.js';
import { registerWorkspaceJoinErasure } from './workspaceJoinLedger.js';
import { registerConversationErasure } from './conversationStore.js';
import { registerReadStateErasure } from './conversationReadState.js';
import { registerToolSummaryErasure } from './chatToolSummaries.js';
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
}
