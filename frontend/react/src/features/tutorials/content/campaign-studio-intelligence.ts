/**
 * Tutorial: Campaign Studio — Campaign Intelligence (`/campaign-intelligence`, the
 * Results view).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-intel/i18n/en.ts`), pinned by `campaignTutorialLabels.test.ts`.
 * Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioIntelligence: TutorialData = {
  id: 'campaign-studio-intelligence',
  category: 'marketing',
  title: 'Campaign Studio: Campaign Intelligence',
  description: 'Plan a budget from a goal, compare splits, cap spend, move budget with an approved plan, and read forecasts and attribution for what they are.',
  hero: {
    title: 'Campaign Intelligence',
    subtitle: 'Budget decisions across every campaign, and how sure the numbers are',
  },
  goal: 'Learn each section of the Results view, which actions change something on an ad platform, and which figures are measured, reported, modelled or estimated.',
  learningObjectives: [
    'Plan a budget from a goal and compare other splits',
    'Set spend caps',
    'Act on advice and move budget with an approved plan',
    'Save a forecast and check it later',
    'Tell measured figures from estimates',
  ],
  prerequisites: [
    'The feature “Campaign Intelligence” turned on by a workspace admin',
    'Performance records already imported or synced (see “Campaign Studio: Campaign Performance”)',
    'Permission to edit the organization, to save plans and add caps',
  ],
  estimatedMinutes: 18,
  difficulty: 'advanced',
  surfaces: ['/campaign-intelligence', '/campaign-intelligence?view=results'],
  phases: [
    {
      number: 1,
      title: 'Plan a budget',
      description: 'Everything in this phase is an estimate from past results. Nothing here is sent to an ad platform.',
      goal: 'Turn a goal into a budget split and test alternatives.',
      outcome: 'A saved plan you can come back to. Only saved forecasts are checked against real results.',
      steps: [
        {
          id: '1.1',
          title: 'Plan from a goal',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu and press “Cross-campaign intelligence” under “Library”. If your menu has no Campaign Studio entry, open Intelligence under Marketing. You are on “Results”.' },
              { text: 'Read the date after the words Data through, near the top before you quote any figure.' },
              { text: 'In “Plan a budget from a goal”, fill in “Total budget”, “Target conversions” and “Days” (at least 7).' },
              { text: 'Press “Plan”.' },
              { text: 'Read the verdict: “Feasible”, “Stretch” or “Not feasible on current data”. Then read the expected conversions, the range, the split per platform and “Weekly pacing”.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'Hold a platform within bounds', body: 'Open “Limits per platform”, set a minimum or maximum, and plan again.' },
          ],
        },
        {
          id: '1.2',
          title: 'Compare other splits',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Compare other splits”, set “Share to move (%)”, “From” and “To”.' },
              { text: 'Press “Add to comparison”. You can compare up to four splits against “The plan”.' },
              { text: 'The split with the best gain is marked “Most conversions”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Needs two platforms', body: 'Comparison appears when the plan covers at least two platforms. Nothing is saved or sent to a platform.' },
          ],
        },
        {
          id: '1.3',
          title: 'Save the plan',
          content: [
            { type: 'instructions', items: [
              { text: 'Optionally choose a campaign in “Save for campaign”.' },
              { text: 'Press “Save plan”. It appears under “Saved plans and forecasts”.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Control spend',
      goal: 'Put a ceiling on spend and move budget safely.',
      outcome: 'A cap is in place, and you know how a budget move is approved.',
      steps: [
        {
          id: '2.1',
          title: 'Spend caps',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Spend caps”, set “Applies to”: “Whole client”, or one campaign.' },
              { text: 'Enter the “Limit” and “Currency”, and set the “Period”.' },
              { text: 'Press “Add cap”.' },
              { text: 'Read the status: “Within cap”, “Near cap”, “Cap reached”, “Spend unreadable” or “Not read yet”.' },
              { text: 'To lower a cap, press “Change limit”, enter the new limit and press “Save”. To delete one, press “Remove” and confirm. Campaigns a cap paused stay paused.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A cap is not a guarantee', body: 'A cap pauses campaigns only when the workflow named Budget Pacing Check + Spend Caps runs on a schedule, and only on ad platforms your server operator has verified for pausing. Ask your workspace admin to confirm both. Until then, also set a spending limit in the ad platform itself.' },
            { type: 'callout', variant: 'warning', title: 'What a cap does and who can loosen it', body: 'The check also pauses campaigns when spend cannot be read for about 3 hours: if you see “Spend unreadable”, fix the ad platform sign-in or the ad account ids. While a cap shows “Not read yet”, “Cap reached” or “Spend unreadable”, launches and budget increases it covers are refused. Anyone who can edit may add or lower a cap, but only the organization owner can raise or remove one. Raising a cap never restarts paused campaigns.' },
          ],
        },
        {
          id: '2.2',
          title: 'Advice per campaign',
          content: [
            { type: 'prose', text: '“Advice per campaign” comes from fixed rules over each campaign’s own results, never from AI. A campaign needs 14 days and 1,000 impressions before a rule can apply.' },
            { type: 'instructions', items: [
              { text: 'Read the advice chip: “Scale”, “Reduce”, “Pause”, “Refresh creative”, “Retarget” or “Move budget”, and what it is based on.' },
              { text: 'Follow its link, when one is shown: “Propose a budget change”, “Propose a pause”, “Open Create” or “Open the audience”. A row that is not tied to one campaign has no link.' },
            ] },
            { type: 'callout', variant: 'info', title: 'The budget recommendation is for reading', body: '“Budget recommendation” shows a suggested shift from the lowest to the highest return. It has no apply button. To act on it, propose a reallocation plan.' },
          ],
        },
        {
          id: '2.3',
          title: 'Move budget with a plan',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Advice per campaign”, press “Propose a budget change”. At “Suggested action”, press “Propose a plan”.' },
              { text: 'Or open the link in a budget or spend cap alert. It brings you to this page with the action ready under “Suggested action”; nothing changes until you confirm it.' },
              { text: 'The plan covers the client’s Meta and Google campaigns published from here, not only the campaign you came from.' },
              { text: 'An approver presses “Approve” or “Not now” under “Budget reallocation plans”, or decides in the inbox.' },
              { text: 'Once approved, press “Apply plan”. This changes real daily budgets on the ad platform. The plan shows each change and its “Outcome”.' },
              { text: 'If the plan shows “Partly applied”, read the outcome of each row. Increases are held back after a decrease fails. Propose a new plan for the rest.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Approval comes first', body: 'Pressing “Apply plan” before approval is refused. By default the approver is an owner or admin of the client, not the person who proposed the plan; if you are the only owner or admin, you can approve it yourself. A plan expires 7 days after it is proposed, even if it is approved: apply it before then. Budgets in a plan are shown in the smallest currency unit, so 5000 means 50.00 in dollars.' },
          ],
        },
        {
          id: '2.4',
          title: 'Pause a campaign',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Advice per campaign”, press “Propose a pause”.' },
              { text: 'At “Suggested action”, press “Pause campaign”.' },
              { text: 'Read the result line. Any campaign counted as failed may still be spending: pause it in the ad platform.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A pause needs no approval, but may not reach the platform', body: 'Unlike a budget move, pausing needs no approval. It works only on ad platforms your server operator has verified for pausing. On any other platform nothing changes there, and the result line counts the campaign as failed.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Forecast and pacing',
      goal: 'See where spend and results are heading.',
      outcome: 'A saved forecast that will be scored against what really happens.',
      steps: [
        {
          id: '3.1',
          title: 'Read pacing and the forecast',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Budget pacing”, read the band of each campaign that has a budget on its brief: “On plan”, “Nearing budget” or “Over budget”.' },
              { text: 'In “Forecast”, each campaign shows “Healthy” or a creative-fatigue warning, and a projection.' },
              { text: 'Read “Anomalies” when it appears: it lists results that moved sharply.' },
            ] },
          ],
        },
        {
          id: '3.2',
          title: 'Save a forecast and check it',
          content: [
            { type: 'instructions', items: [
              { text: 'At the top of “Forecast”, press “Save forecast”. It saves a 30-day forecast for every campaign listed, scored once that period ends.' },
              { text: 'Later, under “Saved plans and forecasts”, read the actual result and whether it landed “Inside the range” or “Outside the range”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Accuracy needs a track record', body: 'An accuracy figure appears once three campaign forecasts with a range have been scored. A campaign with a missing day of results is not scored.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Attribution and customers',
      goal: 'Read who gets credit for a conversion, and how sure that is.',
      outcome: 'You can say which figures are measured and which are a model.',
      steps: [
        {
          id: '4.1',
          title: 'Last click and other models',
          content: [
            { type: 'instructions', items: [
              { text: 'Read “Attribution (last-click)”: spend, the platform’s own conversions and the conversions measured on your site, per campaign. A “Session last click” column, when shown, is another view of the same site conversions: never add it to them.' },
              { text: 'If “Multi-touch attribution” is shown, choose a “Model”: “Last click”, “First touch”, “Linear”, “Time decay” or “Position-based (40/20/40)”.' },
              { text: 'Press “Make this client\'s default” to keep the model for this client.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Do not add the two conversion columns', body: 'Platform conversions and site conversions overlap, so they are never summed. Multi-touch models are different ways of sharing credit; no model is the true one. Multi-touch is hidden until a workspace admin turns on the feature “Multi-touch attribution”, which is off by default.' },
          ],
        },
        {
          id: '4.2',
          title: 'Claims against measurement',
          content: [
            { type: 'instructions', items: [
              { text: 'Read “Platform claims vs measured”: what each platform reported beside what your site measured, and the ratio between them.' },
              { text: 'Look for flags such as “Claims with no site conversions”.' },
            ] },
          ],
        },
        {
          id: '4.3',
          title: 'Customers over time',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Customers over time”, set “Group customers by” and “Source”.' },
              { text: 'Read “Lifetime value by source”. It is observed from paid orders, not predicted.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Needs the store and enough customers', body: '“Customers over time” reads paid orders, so it needs the feature “E-Commerce”. Averages are shown once a group has at least 20 customers.' },
            { type: 'callout', variant: 'info', title: 'AdMap is separate', body: '“AdMap”, when shown, is its own section with its own data: which ad led to which landing page, and how many sessions and conversions followed.' },
          ],
        },
      ],
    },
    {
      number: 5,
      title: 'How sure is each number',
      goal: 'Never present an estimate as a fact.',
      outcome: 'You know the kind of every figure on the page.',
      steps: [
        {
          id: '5.1',
          title: 'Four kinds of figure',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Measured', desc: 'Conversions recorded on your own site, and lifetime value from paid orders.' },
              { label: 'Reported by the platform', desc: 'Spend and the platform’s own conversion counts.' },
              { label: 'Modelled', desc: 'Multi-touch attribution: a rule for sharing credit.' },
              { label: 'Estimated', desc: 'Goal plans, comparisons, forecasts and projected returns. Saved items list their assumptions.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'Not enough data yet?', body: 'When the page says “Not enough data yet”, import or sync results on Campaign Performance. You can still add spend caps. The goal planner needs conversion history, so it answers “Not feasible on current data” until results arrive. “Ask the Analyst” opens the chat with the Analyst agent for questions in plain language.' },
          ],
        },
      ],
    },
  ],
};
