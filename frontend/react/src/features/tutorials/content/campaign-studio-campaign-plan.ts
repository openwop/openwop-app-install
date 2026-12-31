/**
 * Tutorial: Campaign Studio — The Campaign Page and the Plan Step
 * (`/campaign-studio/campaigns/:campaignId`, Overview and `/plan`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-orchestration/i18n/en.ts`, plus `campaign-intel` for the budget
 * card), pinned by `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioCampaignPlan: TutorialData = {
  id: 'campaign-studio-campaign-plan',
  category: 'marketing',
  title: 'Campaign Studio: The Campaign Page and the Plan Step',
  description: 'Find your way around one campaign, then set its goal, dates, owner, products and linked plans on the Plan step.',
  hero: {
    title: 'The Campaign Page and the Plan Step',
    subtitle: 'How a campaign page is laid out, and everything the Plan step holds',
  },
  goal: 'Learn the frame every campaign step shares (the steps row, the status, the overview) and each card on the Plan step.',
  learningObjectives: [
    'Move between a campaign’s steps and its overview',
    'Change a campaign’s status and know what pausing does',
    'Set the goal, dates and owner',
    'Choose the ad account approved ads go to',
    'Link products and plans',
  ],
  prerequisites: [
    'The feature “Campaign Studio — orchestration” turned on by a workspace admin',
    'A campaign (see “Campaign Studio: Home and the Campaign List”)',
    'Permission to edit the client; without it you can read, and saving is refused',
  ],
  estimatedMinutes: 12,
  difficulty: 'beginner',
  surfaces: ['/campaign-studio/campaigns/*/plan'],
  phases: [
    {
      number: 1,
      title: 'The campaign page',
      goal: 'Know what is on every step of a campaign.',
      outcome: 'You can reach any step and read where the campaign stands.',
      steps: [
        {
          id: '1.1',
          title: 'Steps, next action and overview',
          content: [
            { type: 'instructions', items: [
              { text: 'Open a campaign from the Campaign Studio home. The numbered row under the page title shows Brief, Plan, Create, Review, Launch and Measure. Press “Plan”, or any other step, to open it.' },
              { text: 'Read “Next:” in the bar at the bottom. It names the one action that moves the campaign forward.' },
              { text: 'On any step, press “Overview” in the bar at the bottom to see the whole campaign: “Everything in this campaign”, “Decided so far” and “Still ahead”.' },
              { text: 'If the Overview shows a warning you have dealt with, press “Mark as reviewed” to dismiss it.' },
            ] },
            { type: 'callout', variant: 'info', title: 'The Brief step is the brief editor', body: 'The Brief step shows what the brief still needs, what is optional, and the same editor as the Campaign Briefs page. See “Campaign Studio: Campaign Briefs” for every field.' },
          ],
        },
        {
          id: '1.2',
          title: 'Status',
          content: [
            { type: 'instructions', items: [
              { text: 'In the header, “Status” is “Draft”, “Live”, “Paused”, “Completed” or “Archived”. Choosing another saves at once.' },
              { text: 'Choosing “Live” by hand launches nothing: use the Launch step. “Completed” leaves ads running, so set “Paused” first and check that the ads stopped.' },
              { text: 'Pausing or archiving a campaign pauses its ads. If a pause could not be confirmed, the page warns that ads may still be running; press “Pause its ads now”.' },
              { text: 'To restart a paused campaign, set “Status” back to “Live”. Held emails can send again, but ads stay paused: turn them on from the Launch step or on the ad platform, and start any stopped run again.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'Prefer to describe it?', body: '“Run with the Strategist” opens the chat with a prepared message about this campaign. Nothing is sent until you send it.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Goal, dates and owner',
      goal: 'Say what the campaign is for, when it runs and who looks after it.',
      outcome: 'The campaign has a goal that results are measured against.',
      steps: [
        {
          id: '2.1',
          title: 'Set the goal',
          content: [
            { type: 'instructions', items: [
              { text: 'On the Plan step, in “Campaign goal”, choose the “Metric”. ROAS is the return on ad spend, CPA the cost per order and CPL the cost per lead.' },
              { text: 'Enter a “Target” above zero, and a date in “By (optional)” if there is a deadline.' },
              { text: 'Press “Set goal”. The card then shows the goal. Later the button reads “Update goal”, and “Clear goal” removes it.' },
            ] },
            { type: 'callout', variant: 'info', title: 'The step may stay open after the goal', body: 'The Plan step is finished when the campaign has a goal and a production plan. The production plan is written at the end of a full run, started with the Strategist or with Autopilot on the Overview; no button on this step creates it. Until then “Next:” may read “Make the plan” and lead back here. You can still draft channels on the Create step.' },
          ],
        },
        {
          id: '2.2',
          title: 'Dates',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Campaign dates”, set “Start date (optional)” and “End date (optional)”.' },
              { text: 'Press “Save dates”. The card then shows the dates. An end date before the start date is refused. “Clear dates” removes them.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Dates are for planning only', body: 'Nothing starts or stops on these dates. To launch at a set time, use “Launch later” on the Launch step.' },
          ],
        },
        {
          id: '2.3',
          title: 'Where approved ads go',
          content: [
            { type: 'prose', text: 'This card appears when the campaign has the ad variants channel. Choose an ad account before you approve the ad copy: the choice is read at the moment the draft is approved.' },
            { type: 'instructions', items: [
              { text: 'Ask a workspace admin to connect the client’s ad account first, if it is not connected.' },
              { text: 'In “Where approved ads go”, choose the “Ad platform” and enter the “Ad account ID”.' },
              { text: 'Fill in what the platform needs: “Facebook Page ID” for Meta, “TikTok identity ID” for TikTok, or an answer to “EU political advertising” for Google. LinkedIn needs nothing more.' },
              { text: 'Enter the “Landing page” (it must start with https), the “Starting daily budget” and the “Currency” of the ad account.' },
              { text: 'Press “Save ad account”. The card then names the account and the daily budget. “Clear” removes the choice.' },
            ] },
            { type: 'callout', variant: 'info', title: 'One paused campaign, one ad', body: 'Approving the ad copy creates one paused campaign with the first approved ad for that platform. Nothing spends until someone turns it on. With no account chosen, approved ads become a draft document instead.' },
            { type: 'callout', variant: 'warning', title: 'Use the account’s own currency', body: 'Amounts are not converted, and the currency you enter is not checked against the account. Check the budget on the ad platform before you turn the ads on.' },
          ],
        },
        {
          id: '2.4',
          title: 'Owner',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Campaign owner”, choose the “Owner” and press “Save owner”. The card then names the owner.' },
            ] },
            { type: 'callout', variant: 'info', title: 'A label, not a permission', body: 'The owner is shown on the campaign. It grants no access and sends no notification.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Products and plans',
      goal: 'Connect the campaign to what it sells and how it is laid out.',
      outcome: 'The campaign names its products and shows its linked plans.',
      steps: [
        {
          id: '3.1',
          title: 'Link products',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Products”, press “Choose products” and search the client’s catalog.' },
              { text: 'Give each product a role: “Primary”, “Secondary” or “Not linked”. Only one product can be primary.' },
              { text: 'Press “Save products”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Needs the store', body: 'Products come from the store catalog. With the feature “E-Commerce” off, the card says products cannot be linked.' },
          ],
        },
        {
          id: '3.2',
          title: 'Link a plan',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Plans”, press “Link a plan”, choose the “Plan” and press “Link plan”.' },
              { text: 'Press “Open plan” on a row to edit it.' },
              { text: 'Press “Unlink” and confirm to detach it. The plan and the campaign both stay.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Linking moves a plan', body: 'A plan belongs to one campaign. Linking one that is in another campaign moves it here. To make a plan, see “Campaign Studio: The Campaign Plan Editor”.' },
          ],
        },
        {
          id: '3.3',
          title: 'Budget plan',
          content: [
            { type: 'instructions', items: [
              { text: 'If Campaign Intelligence is on, “Budget plan” shows the plan saved for this campaign. Press “Plan a budget in Campaign Intelligence” to make or change one.' },
            ] },
          ],
        },
      ],
    },
  ],
};
