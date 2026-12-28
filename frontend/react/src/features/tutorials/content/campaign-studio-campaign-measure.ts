/**
 * Tutorial: Campaign Studio — The Measure Step
 * (`/campaign-studio/campaigns/:campaignId/measure`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-orchestration/i18n/en.ts`, plus `campaign-intel` for the
 * reallocation card), pinned by `campaignTutorialLabels.test.ts`. Mirrored in the
 * backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioCampaignMeasure: TutorialData = {
  id: 'campaign-studio-campaign-measure',
  category: 'marketing',
  title: 'Campaign Studio: The Measure Step',
  description: 'Read one campaign’s results against its goal, bring in missing numbers, set up a test, and start the follow-up campaign.',
  hero: {
    title: 'The Measure Step',
    subtitle: 'What the campaign achieved, and what to do next',
  },
  goal: 'Learn to read a campaign’s results, fix an empty results card, and use what you learned for the next campaign.',
  learningObjectives: [
    'Read spend, cost and return against the goal',
    'Bring in results when the card is empty',
    'Set up an experiment from the campaign',
    'Decide a budget reallocation plan',
    'Start a follow-up campaign',
  ],
  prerequisites: [
    'A launched campaign with a goal',
    'The feature “Campaign Connectors & Performance” turned on by a workspace admin, to see results',
    'Optional: Campaign Intelligence, Experiments and Funnels, for the cards that depend on them',
  ],
  estimatedMinutes: 8,
  difficulty: 'beginner',
  surfaces: ['/campaign-studio/campaigns/*/measure'],
  phases: [
    {
      number: 1,
      title: 'Read the results',
      goal: 'Know how the campaign did against its goal.',
      outcome: 'You can state spend, cost per order and return, and how each ad platform did.',
      steps: [
        {
          id: '1.1',
          title: 'The results card',
          content: [
            { type: 'instructions', items: [
              { text: 'Open a campaign and press “Measure” in the numbered row under its title. Read “Results”: “Spent”, progress toward the goal, “Cost per order” and “Return on ad spend”.' },
              { text: 'Read “By channel” for spend, conversions, revenue and return on each ad platform. Cost per order is not broken down there.' },
              { text: 'Read “Unusual changes”, when shown, for results that moved sharply, and the budget pace line for whether spend is on pace or over budget.' },
              { text: 'Press “Sync now”, when it is shown, to read the latest numbers from a connected platform.' },
            ] },
            { type: 'callout', variant: 'warning', title: '“Not reported” is not zero', body: 'It means no record supplied that figure. Do not read it as nothing spent or nothing sold.' },
          ],
        },
        {
          id: '1.2',
          title: 'When there are no results',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Import results” to load an export from the ad platform.' },
              { text: 'Press “Connect a platform” to set up live sync.' },
              { text: 'If the card could not load, press “Try again”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'If the card asks for a feature', body: 'Results need Campaign Connectors. Ask a workspace admin to turn it on. Both buttons open Campaign Performance, and both are hidden while that feature is off; see “Campaign Studio: Campaign Performance”.' },
          ],
        },
        {
          id: '1.3',
          title: 'Ask and compare',
          content: [
            { type: 'instructions', items: [
              { text: 'If Campaign Intelligence is on, press “Ask the Analyst” to ask about the numbers in chat. Name this campaign in your question: the chat does not know which one you came from.' },
              { text: 'Press “Budget across all campaigns” to see this campaign beside the others in Campaign Intelligence.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Act on what you learned',
      goal: 'Turn results into the next decision.',
      outcome: 'A test, a budget move or a follow-up campaign is under way.',
      steps: [
        {
          id: '2.1',
          title: 'Set up a test',
          content: [
            { type: 'instructions', items: [
              { text: 'In the results card, press “Set up the experiment”. A form opens with the client and the funnel page to test filled in.' },
              { text: 'If a test already exists, press “Open the experiment”. An older test shows “Open the funnel” instead.' },
            ] },
            { type: 'callout', variant: 'info', title: '“Nothing to test yet”', body: 'A test needs a published funnel for this campaign. The test card is hidden when Experiments or Funnels is off.' },
          ],
        },
        {
          id: '2.2',
          title: 'Decide a budget move',
          content: [
            { type: 'instructions', items: [
              { text: 'When “Budget reallocation plans” is shown, press “Approve” or “Not now” on a plan.' },
              { text: 'Press “Apply plan” once it is approved. This changes real daily budgets on the ad platform. The button shows earlier too, and pressing it then only says approval is needed.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Where plans come from', body: 'Plans are proposed in Campaign Intelligence; see “Campaign Studio: Campaign Intelligence”. A plan that is not approved cannot be applied, and a plan expires 7 days after it is proposed.' },
          ],
        },
        {
          id: '2.3',
          title: 'Start the follow-up',
          content: [
            { type: 'instructions', items: [
              { text: 'In “When this campaign ends”, press “Start a follow-up campaign”.' },
              { text: 'A new draft campaign opens at its Brief step, ready for you to edit. This needs the feature “Personas & Campaign Brief”, and your plan’s limits can refuse it.' },
              { text: 'To end this campaign, set “Status” to “Paused” first and check that the ads stopped, then set it to “Completed”. “Completed” alone leaves ads running.' },
            ] },
          ],
        },
      ],
    },
  ],
};
