/**
 * Tutorial registry (ADR 0490) — the MyndHyve seed-registry pattern: adding a
 * tutorial = author a `TutorialData` object in `content/` and append one entry
 * here. Order is display order within a category. CMS-backed (user-authored)
 * tutorials are the recorded follow-on; v1 ships authored seeds only.
 */
import type { TutorialData } from './tutorialTypes.js';
import { buildYourFirstFunnel } from './content/build-your-first-funnel.js';
import { connectYourAi } from './content/connect-your-ai.js';
import { openYourStorefront } from './content/open-your-storefront.js';
import { campaignStudioFirstBrief } from './content/campaign-studio-first-brief.js';
import { campaignStudioReviewToResults } from './content/campaign-studio-review-to-results.js';
import { campaignStudioHome } from './content/campaign-studio-home.js';
import { campaignStudioBrand } from './content/campaign-studio-brand.js';
import { campaignStudioBriefs } from './content/campaign-studio-briefs.js';
import { campaignStudioPersonasAndResearch } from './content/campaign-studio-personas-and-research.js';
import { campaignStudioCampaignPlan } from './content/campaign-studio-campaign-plan.js';
import { campaignStudioCampaignCreate } from './content/campaign-studio-campaign-create.js';
import { campaignStudioCampaignReview } from './content/campaign-studio-campaign-review.js';
import { campaignStudioCampaignLaunch } from './content/campaign-studio-campaign-launch.js';
import { campaignStudioCampaignMeasure } from './content/campaign-studio-campaign-measure.js';
import { campaignStudioPlanEditor } from './content/campaign-studio-plan-editor.js';
import { campaignStudioOperations } from './content/campaign-studio-operations.js';
import { campaignStudioClientApprovalsAndReports } from './content/campaign-studio-client-approvals-and-reports.js';
import { campaignStudioPerformance } from './content/campaign-studio-performance.js';
import { campaignStudioIntelligence } from './content/campaign-studio-intelligence.js';
import { campaignStudioTaggedLinks } from './content/campaign-studio-tagged-links.js';
import { campaignStudioPlaybooks } from './content/campaign-studio-playbooks.js';
import { modelYourFirstPart } from './content/model-your-first-part.js';
import { setUpClaudeCode } from './content/set-up-claude-code.js';

export const TUTORIALS: TutorialData[] = [
  connectYourAi,
  // Campaign Studio: the two overviews, then one tutorial per page, in the order
  // a campaign moves through them (home → brand → brief → the campaign's steps →
  // the pages around it).
  campaignStudioFirstBrief,
  campaignStudioReviewToResults,
  campaignStudioHome,
  campaignStudioBrand,
  campaignStudioBriefs,
  campaignStudioPersonasAndResearch,
  campaignStudioCampaignPlan,
  campaignStudioCampaignCreate,
  campaignStudioCampaignReview,
  campaignStudioCampaignLaunch,
  campaignStudioCampaignMeasure,
  campaignStudioPlanEditor,
  campaignStudioOperations,
  campaignStudioClientApprovalsAndReports,
  campaignStudioPerformance,
  campaignStudioIntelligence,
  campaignStudioTaggedLinks,
  campaignStudioPlaybooks,
  buildYourFirstFunnel,
  openYourStorefront,
  modelYourFirstPart,
  setUpClaudeCode,
];

export function getTutorial(id: string): TutorialData | null {
  return TUTORIALS.find((t) => t.id === id) ?? null;
}
