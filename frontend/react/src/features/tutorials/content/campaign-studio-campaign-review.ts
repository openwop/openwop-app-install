/**
 * Tutorial: Campaign Studio — The Review Step and Review Policy
 * (`/campaign-studio/campaigns/:campaignId/review`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-orchestration/i18n/en.ts`), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioCampaignReview: TutorialData = {
  id: 'campaign-studio-campaign-review',
  category: 'marketing',
  title: 'Campaign Studio: The Review Step and Review Policy',
  description: 'Decide the drafts that are waiting, know what approving each channel creates, and set how much of a campaign may run without asking.',
  hero: {
    title: 'The Review Step',
    subtitle: 'What waits for a person, and how to change what has to wait',
  },
  goal: 'Learn to decide what is waiting on a campaign, and to set a review policy that matches how much you trust each step to run alone.',
  learningObjectives: [
    'Approve or reject a waiting draft',
    'Know what approval creates for each channel',
    'Choose a review level for a campaign',
    'Customize single steps and know who may loosen them',
  ],
  prerequisites: [
    'A campaign with drafts (see “Campaign Studio: The Create Step”)',
    'Permission to respond to approvals',
    'For review policy: the feature “Campaign autonomy policy” turned on by a workspace admin (it is off by default)',
  ],
  estimatedMinutes: 10,
  difficulty: 'intermediate',
  surfaces: ['/campaign-studio/campaigns/*/review'],
  phases: [
    {
      number: 1,
      title: 'Decide what is waiting',
      goal: 'Clear the decisions on this campaign.',
      outcome: 'Nothing is waiting for a decision on this campaign.',
      steps: [
        {
          id: '1.1',
          title: 'Approve or reject',
          content: [
            { type: 'instructions', items: [
              { text: 'Open a campaign and press “Review” in the numbered row under its title. “Waiting for a decision” lists the drafts and steps on this campaign that need a person.' },
              { text: 'Page and email approvals raised by a launch are not listed here. Press “Open the inbox” for those.' },
              { text: 'Read the evidence on a card, then approve or reject it. Rejecting asks you to confirm and ends that run: run the channel again on the Create step.' },
              { text: 'The card leaves the list and the steps row updates.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Reasons are given on the Create step', body: 'These cards have no note field. To say why something is wrong, reject single items with a reason on the Create step before you decide here.' },
            { type: 'callout', variant: 'warning', title: 'When you cannot approve your own step', body: 'You can approve a channel draft you started. With the review policy on, you cannot approve a policy step you requested, such as the core message, unless you are the only admin. To pass a decision on, press “Ask someone else to decide” on the card, pick a person and say why.' },
          ],
        },
        {
          id: '1.2',
          title: 'What approval creates',
          content: [
            { type: 'prose', text: 'Approving a channel draft creates drafts in the place that channel is published from. It does not put anything in front of customers or spend by itself.' },
            { type: 'feature-grid', items: [
              { label: 'Landing page', desc: 'A draft page in the CMS.' },
              { label: 'Ad variants', desc: 'With an ad account chosen on the Plan step, one paused campaign on that platform. With none chosen, an ad-copy document. A spending limit may ask for one more approval first.' },
              { label: 'Email sequence', desc: 'Draft email campaigns.' },
              { label: 'Creative briefs', desc: 'Drafts on the Creative Briefs page.' },
              { label: 'Social posts', desc: 'A draft calendar document.' },
              { label: 'Text messages (SMS)', desc: 'Message templates.' },
            ] },
          ],
        },
        {
          id: '1.3',
          title: 'Client requests',
          content: [
            { type: 'instructions', items: [
              { text: 'When “Client requests” is shown, press “Open in Operations” to deal with a request there.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Review policy',
      description: 'A review policy says, for each kind of step, whether it runs alone, tells people afterwards, needs approval or is blocked. This section appears when the review policy feature is on. Channel drafts always wait for a person, whatever the level: the policy covers the core message and the steps after drafting.',
      goal: 'Match the amount of review to the campaign.',
      outcome: 'The campaign has a policy you chose on purpose.',
      steps: [
        {
          id: '2.1',
          title: 'Pick a level',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Review policy”, under “How much runs on its own”, pick a level.' },
              { text: 'Press “Apply this level”. The page confirms with “Review policy saved.”.' },
            ] },
            { type: 'feature-grid', items: [
              { label: 'Review everything', desc: 'Only writing drafts runs alone. Everything else waits for a person. This applies when nothing else is set, but new clients start on Guarded, so most campaigns follow that. The chip beside the title says where the policy comes from.' },
              { label: 'Guarded', desc: 'The plan, creative review, launching ads, email campaigns, social posts and any budget increase need approval. Publishing pages and sending text messages are set to tell people afterwards, but in practice text messages and pages submitted at launch also ask for approval.' },
              { label: 'Autopilot', desc: 'The core message runs and people are told. Launching ads, budget increases, reports, journeys, vendor steps and resuming email still need approval. So does any step whose risk is not known, which today includes social posts and text messages.' },
            ] },
          ],
        },
        {
          id: '2.2',
          title: 'Customize single steps',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Customize steps”.' },
              { text: 'Set each step to “Runs on its own”, “Tells people after”, “Needs approval” or “Blocked”.' },
              { text: 'Choose who approves: “Owners”, “Admins” or “Editors”. The choice applies to every step.' },
              { text: 'Press “Save policy”. A refusal means you tried to loosen a step without being an admin of the client, or someone else changed the policy first: reload and try again.' },
              { text: 'To drop the campaign’s own policy, press “Use the client\'s default”. It shows only when the campaign has its own policy.' },
            ] },
          ],
        },
        {
          id: '2.3',
          title: 'What a policy cannot loosen',
          content: [
            { type: 'checklist', items: [
              { label: 'Only an admin of the client can make steps run with less review' },
              { label: 'Launching ads always needs approval' },
              { label: 'Resuming email sending always needs approval' },
              { label: 'A paused campaign cannot send, post or spend' },
              { label: 'Nobody can approve their own request, except a sole admin' },
            ] },
            { type: 'callout', variant: 'info', title: 'Risk rules can be changed', body: 'The levels also hold steps with large spend, a large audience, a regulated category, a serious finding or a first post to a new destination. An admin can change those thresholds under “Customize steps”, so do not treat them as fixed. A step with a missing fact counts as risky and waits for approval.' },
          ],
        },
        {
          id: '2.4',
          title: 'Veto a step in its review window',
          content: [
            { type: 'instructions', items: [
              { text: 'When “Waiting out a review window” is shown, a step will run unless someone stops it. Press “Veto”, add a “Reason (optional)” and confirm.' },
            ] },
            { type: 'callout', variant: 'info', title: 'You may never see this section', body: 'None of the three levels sets a review window, and the step editor has no field for one, so this list is usually empty.' },
          ],
        },
      ],
    },
  ],
};
