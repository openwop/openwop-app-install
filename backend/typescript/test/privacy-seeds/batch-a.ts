/** ADR 1227 P1 — seed batch A. See `kit.ts` for the seed contract. */
import type { PrivacySeed } from './kit.js';
import { hostApprovalDelegationSeed, hostApprovalDeliverySeed, hostApprovalSeed, hostApprovalSlaSeed, hostProposalPolicySeed } from './host-approval.js';
import { hostAutonomySeed, hostAutonomyVetoOpenSeed, hostAutonomyVetoSeed } from './host-autonomy.js';
import {
  hostAgentAllowlistSeed, hostAgentTwinSeed, hostEvalSuiteSeed, hostRunnerDispatchSeed, hostToolBoundarySeed, hostUserAgentRevisionSeed,
} from './host-agent.js';
import { hostCompensationSeed, hostWorkflowSeed } from './host-workflow.js';
import {
  hostAccessMemberIndexSeed, hostAccessOrgSeed, hostCanvasIdemSeed, hostChatToolSummarySeed, hostChatUiStateSeed, hostForgottenFactSeed, hostKanbanWorkSeed,
} from './host-workspace-a.js';

export const SEEDS_A: readonly PrivacySeed[] = [
  hostApprovalSeed,
  hostApprovalDelegationSeed,
  hostApprovalSlaSeed,
  hostApprovalDeliverySeed,
  hostProposalPolicySeed,
  hostAutonomySeed,
  hostAutonomyVetoSeed,
  hostAutonomyVetoOpenSeed,
  hostAgentTwinSeed,
  hostAgentAllowlistSeed,
  hostToolBoundarySeed,
  hostEvalSuiteSeed,
  hostUserAgentRevisionSeed,
  hostWorkflowSeed,
  hostCompensationSeed,
  hostForgottenFactSeed,
  hostChatToolSummarySeed,
  hostChatUiStateSeed,
  hostCanvasIdemSeed,
  hostKanbanWorkSeed,
  hostAccessOrgSeed,
  hostAccessMemberIndexSeed,
  hostRunnerDispatchSeed,
];
