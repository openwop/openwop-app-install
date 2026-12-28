/**
 * Tutorial: Campaign Studio — Home and the Campaign List (`/campaign-studio` and
 * `/campaigns`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaigns/i18n/en.ts`, `campaign-orchestration/i18n/en.ts` or `common`),
 * pinned by `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioHome: TutorialData = {
  id: 'campaign-studio-home',
  category: 'marketing',
  title: 'Campaign Studio: Home and the Campaign List',
  description: 'Find your way around Campaign Studio: start a campaign, see what is waiting on you, follow every campaign on its six steps, and reach the Library.',
  hero: {
    title: 'The Campaign Studio Home',
    subtitle: 'One page that shows what needs you and where everything else lives',
  },
  goal: 'Learn to start a campaign, act on what is waiting, find any campaign, and reach the Library pages from the home.',
  learningObjectives: [
    'Start a campaign from the home',
    'Act on what is waiting for you',
    'Filter campaigns and read a campaign row',
    'Open each Library page',
    'Finalize a brief or delete a campaign from the Campaigns page',
  ],
  prerequisites: [
    'Campaign Studio in your menu (it shows when at least one campaign page is turned on)',
    'To create campaigns: the features “Campaign Studio — orchestration” and “Personas & Campaign Brief” turned on by a workspace admin',
    'Permission to edit the client you create a campaign for',
  ],
  estimatedMinutes: 10,
  difficulty: 'beginner',
  surfaces: ['/campaign-studio', '/campaigns'],
  phases: [
    {
      number: 1,
      title: 'Start a campaign',
      goal: 'Create a campaign and land on its first step.',
      outcome: 'A new campaign is open at the Brief step.',
      steps: [
        {
          id: '1.1',
          title: 'Create a campaign',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu.' },
              { text: 'If the page says “No campaign list here yet”, the campaign list is turned off. Ask a workspace admin to turn on “Campaign Studio — orchestration”.' },
              { text: 'Under “Start a campaign”, type a “Campaign name” if you have one, and press “New campaign”.' },
              { text: 'In the dialog, choose the “Client”, check the “Campaign name” and optionally fill in “Product”.' },
              { text: 'Press “Create campaign”. It stays greyed out until there is a name and a client.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What gets created', body: 'The brief and its campaign are created together, and the campaign opens at the Brief step. No message confirms it; the new page is the confirmation.' },
            { type: 'callout', variant: 'warning', title: 'If it does not work', body: 'If the dialog says “Your clients could not be loaded.”, press “Retry”. If it says “The campaign could not be created. Try again.”, the dialog stays open with what you typed: press “Create campaign” again.' },
          ],
        },
        {
          id: '1.2',
          title: 'Or ask the Strategist',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Ask the Strategist” to open the main chat with the Campaign Strategist, and describe the campaign you want.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'See what needs you',
      goal: 'Clear the items that are waiting on a person.',
      outcome: 'The section reads “Nothing is waiting on you.”',
      steps: [
        {
          id: '2.1',
          title: 'Work through “Needs you”',
          content: [
            { type: 'prose', text: 'Each card names a campaign, the step that needs you (usually “Brief”, “Create” or “Review”) and why.' },
            { type: 'instructions', items: [
              { text: 'Press the button on a card. It is named after the step, such as Open Brief or Open Review, and opens the campaign there. A card with a decision waiting opens the Review step.' },
              { text: 'Press “Open the inbox” to see every decision waiting across your workspace.' },
              { text: 'If Campaign operations is turned on and a client request is waiting, a “Client requests” section also appears. Its cards say “Answer a question” or “Send for review”. Press “Open request” to go to that request in Operations.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A failed check is not an empty list', body: 'If the page says it could not check what is waiting on you, press “Retry”. Do not read it as nothing waiting.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Find a campaign',
      goal: 'Read the campaign list and open the right step.',
      outcome: 'You can tell where any campaign stands from its row.',
      steps: [
        {
          id: '3.1',
          title: 'Filter the list',
          content: [
            { type: 'feature-grid', items: [
              { label: 'All', desc: 'Every campaign that is not archived. Completed campaigns appear only here.' },
              { label: 'In progress', desc: 'Campaigns still being prepared.' },
              { label: 'Live', desc: 'Campaigns that are live or paused.' },
              { label: 'Archived', desc: 'Campaigns that have been archived.' },
            ] },
          ],
        },
        {
          id: '3.2',
          title: 'Read a row',
          content: [
            { type: 'instructions', items: [
              { text: 'Read the name and the objective. “Goal not set yet” means the Plan step still needs a goal.' },
              { text: 'Read the six-part bar: it shows which step the campaign is at.' },
              { text: 'Press the button at the end of the row. It names the next action, such as “Finish the brief”, “Confirm the brief”, “Approve the message”, “Set the goal”, “Draft the channels”, “Decide what is waiting”, “Launch the campaign” or “See the results”.' },
              { text: 'Press the campaign’s name to open it without choosing a step.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Briefs with no campaign yet', body: 'Under “All” and “In progress”, the list “Briefs with no campaign yet” shows briefs marked “At the Brief step”. Press a name: its campaign is created or found, and opens at Brief.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'The Library',
      description: 'The Library holds what you set up once and every campaign reuses. A card shows only when its feature is turned on.',
      goal: 'Know which card leads to which page.',
      outcome: 'You can reach every Library page from the home.',
      steps: [
        {
          id: '4.1',
          title: 'Open a Library page',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Brand', desc: 'Voice, visuals and guardrails. Always shown.' },
              { label: 'Personas', desc: 'Who you are talking to. Opens the Personas tab of Campaign Briefs.' },
              { label: 'Playbooks', desc: 'Your repeatable campaign methods.' },
              { label: 'Clients', desc: 'Separate work, data and memory per client. Opens Operations.' },
              { label: 'Import and sync results', desc: 'Ad platform exports and live sync. Opens Campaign Performance.' },
              { label: 'Cross-campaign intelligence', desc: 'Budget moves and the forecast across every campaign.' },
              { label: 'Connections', desc: 'Ad accounts, email and other apps. Always shown.' },
              { label: 'Team directory', desc: 'Everyone’s profile and skills. Always shown.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'A card is missing?', body: 'Its feature is turned off for your workspace. Ask a workspace admin to turn it on.' },
            { type: 'callout', variant: 'info', title: 'Where is the list of briefs?', body: 'There is no Briefs card. Open “Personas” and press the “Briefs” tab on that page.' },
          ],
        },
      ],
    },
    {
      number: 5,
      title: 'The Campaigns page',
      description: 'The Campaigns page is a plain list. Use it to search campaigns, finalize a brief, delete a campaign or design a journey. When Campaign Studio is in your menu, this page has no menu entry of its own; open it at the address /campaigns.',
      goal: 'Make a campaign from a finished brief, and delete one safely.',
      outcome: 'You know what finalizing needs and what deleting does to running ads.',
      steps: [
        {
          id: '5.1',
          title: 'Finalize a brief',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Finalize a brief”.' },
              { text: 'Choose the “Organization” if you have more than one, then the “Brief”. Only a brief marked “ready” can be chosen.' },
              { text: 'Press “Finalize”. The campaign is created, or updated if the brief already has one. Its page opens and a message confirms it.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Why a brief cannot be chosen', body: 'A brief marked “no core message yet” needs a core message. One marked as out of date needs a fresh core message generated and approved. Each brief has one campaign. If the list of briefs does not load, close the dialog and open it again.' },
          ],
        },
        {
          id: '5.2',
          title: 'Find and delete a campaign',
          content: [
            { type: 'instructions', items: [
              { text: 'With more than three campaigns, search or filter by status: “Draft”, “Live”, “Paused”, “Completed” or “Archived”.' },
              { text: 'To delete, press the bin on a row, then “Delete” under “Delete this campaign?”. Ads are paused first, but the ad campaigns stay on the ad platform and you must remove them there. The brief is kept. This cannot be undone.' },
              { text: 'To keep a campaign but take it out of the lists, open it and set “Status” to “Archived” instead.' },
              { text: 'To build an automated journey, press “Design a journey”. The workflow builder opens.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'When ads could not be confirmed paused', body: 'The campaign is stopped but not deleted, and the dialog lists the ads that may still be running. Press “Cancel”, pause those ads on the ad platform, then press the bin again. The only other button, “Delete, leave these ads running”, deletes anyway: those ads may keep spending, and this page will no longer list them.' },
          ],
        },
      ],
    },
  ],
};
