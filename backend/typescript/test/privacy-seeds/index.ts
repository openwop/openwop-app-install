/** ADR 1227 D1/D3 — every privacy seed. A seed's `covers` is what makes a
 *  catalog namespace SEEDED in the D3 ratchet. */
import type { PrivacySeed } from './kit.js';
import { hostChatSeed } from './host-chat.js';
import { hostCanvasSeed, hostDeactivatedMembersSeed, hostKanbanSeed, hostMembersSeed, hostMemorySeed, hostSchedulerSeed } from './host-workspace.js';
import { consentSeed, usersSeed } from './users-consent.js';
import { SEEDS_A } from './batch-a.js';
import { SEEDS_B, SUPERADMIN_SEEDS_B } from './batch-b.js';
import { SEEDS_C } from './batch-c.js';
import { actorTrailSeed } from './actor-trail.js';
import { emailScheduleSeed } from './email-schedule.js';
import { adUploadReportSeed } from './ad-upload-report.js';
import { brandRuleProposalSeed } from './brand-rule-proposal.js';
import { campaignIntelPredictionSeed } from './campaign-intel-prediction.js';
import { funnelVisitSeed } from './funnel-visit.js';
import { cmsSiteSeed } from './cms-site.js';
import { priorityMatrixIdeaSeed, priorityMatrixSeed } from './priority-matrix.js';
import { documentsSeed, goalsSeed, promptsSeed, proposalsSeed, strategySeed } from './docs-prompts-goals.js';
import { biMetricSeed, marketplaceReviewSeed, mediaCollectionSeed, socialPostSeed } from './authored-content.js';
import { assistantSeed } from './assistant.js';
import { kbSeed, podcastShowSeed } from './shows-and-knowledge.js';

export const PRIVACY_SEEDS: readonly PrivacySeed[] = [
  usersSeed,
  consentSeed,
  hostMembersSeed,
  hostDeactivatedMembersSeed,
  hostChatSeed,
  hostKanbanSeed,
  hostSchedulerSeed,
  hostMemorySeed,
  hostCanvasSeed,
  ...SEEDS_A,
  ...SEEDS_B,
  ...SEEDS_C,
  actorTrailSeed,
  emailScheduleSeed,
  adUploadReportSeed,
  brandRuleProposalSeed,
  campaignIntelPredictionSeed,
  funnelVisitSeed,
  cmsSiteSeed,
  priorityMatrixSeed,
  priorityMatrixIdeaSeed,
  documentsSeed,
  promptsSeed,
  goalsSeed,
  proposalsSeed,
  strategySeed,
  socialPostSeed,
  biMetricSeed,
  marketplaceReviewSeed,
  mediaCollectionSeed,
  assistantSeed,
  podcastShowSeed,
  kbSeed,
];

/** Seeds for host-global stores, run from a superadmin workspace (D1 step 7b). */
export const SUPERADMIN_SEEDS: readonly PrivacySeed[] = [...SUPERADMIN_SEEDS_B];
