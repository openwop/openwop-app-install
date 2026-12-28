/**
 * Tutorial: Campaign Studio — Review, Launch and Measure (Campaign Studio PLT-18).
 *
 * The first-brief tutorial stops once a brief exists. This one covers the rest of a
 * campaign's life: deciding what is waiting, the launch checklist, results, and
 * recovering from a rejected draft or a paused campaign.
 *
 * NARRATIVE ONLY: no phase carries a `chainId` and no step a `run`, so there is no
 * "Show me". A guided walkthrough needs a campaign with drafts, decisions and
 * results already in it, which the walkthrough packs cannot yet set up.
 *
 * Every quoted label is the page's own copy (`campaign-orchestration/i18n/en.ts`);
 * `campaignTutorialLabels.test.ts` fails when one is renamed there and not here.
 * Mirrored in the backend seed (`features/tutorials/seedTutorials.ts`).
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioReviewToResults: TutorialData = {
  id: 'campaign-studio-review-to-results',
  category: 'marketing',
  title: 'Campaign Studio: Review, Launch and Measure',
  description: 'Take a campaign from its drafts to its results: decide what is waiting, pass the launch checklist, read the numbers, and recover when a draft is rejected or a campaign is paused.',
  hero: {
    title: 'From Drafts to Results',
    subtitle: 'What each campaign step asks of you, and what to do when one stops',
  },
  goal: 'Learn to read a campaign page: its six steps, the one next action, where decisions wait, what launching does and does not do, and how to get a stopped campaign moving again.',
  learningObjectives: [
    'Read the six campaign steps and the next action',
    'Decide the drafts that are waiting for you',
    'Pass the launch checklist and know what launching publishes',
    'Read results against the campaign goal',
    'Recover from a rejected draft or a paused campaign',
  ],
  prerequisites: [
    'The feature “Campaign Studio — orchestration” turned on by a workspace admin',
    'To launch: the feature “Campaign autopilot” turned on',
    'A campaign with a brief (see “Campaign Studio: Your First Brief”)',
  ],
  estimatedMinutes: 12,
  difficulty: 'intermediate',
  surfaces: ['/campaign-studio/campaigns'],
  phases: [
    {
      number: 1,
      title: 'Read the campaign page',
      description: 'This tutorial is the map of a campaign. Each step also has its own tutorial with every control: the Plan, Create, Review, Launch and Measure steps.',
      goal: 'Know where a campaign stands and what it needs next.',
      outcome: 'You can tell at a glance which step needs you.',
      steps: [
        {
          id: '1.1',
          title: 'The six steps',
          content: [
            { type: 'prose', text: 'Every campaign moves through the same six steps: Brief, Plan, Create, Review, Launch and Measure. Each step shows one state: Not started, In progress, Needs you, Done or Unknown.' },
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio and open a campaign from the list.' },
              { text: 'Find the numbered row of steps under the page title and read the state of each step.' },
              { text: 'Look for “Next:” in the bar at the bottom. It names the single action that moves the campaign forward, such as “Set the goal”, “Draft the channels” or “Decide what is waiting”.' },
            ] },
            { type: 'callout', variant: 'info', title: '“Unknown” is not “Done”', body: 'A step shows Unknown when the page could not read what it needs. Nothing is assumed. Reload the page; if it stays Unknown, press “Overview”, which says what could not be read.' },
          ],
        },
        {
          id: '1.2',
          title: 'Set the goal',
          content: [
            { type: 'prose', text: 'Results are measured against the goal. The Plan step finishes once the campaign has a goal and a production plan, which a full run with the Strategist or Autopilot writes.' },
            { type: 'instructions', items: [
              { text: 'On the Plan step, in “Campaign goal”, choose a metric (for example leads, purchases or revenue) and enter a target above zero.' },
              { text: 'Add a date if the goal has a deadline, then press “Set goal”.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Review the drafts',
      goal: 'Approve or reject what the campaign produced.',
      outcome: 'Nothing is waiting, and every channel is approved or sent back.',
      steps: [
        {
          id: '2.1',
          title: 'Find what is waiting',
          content: [
            { type: 'instructions', items: [
              { text: 'On the Create step, in “Channel drafts”, read each channel’s state: Not started, Drafting, Awaiting review, Approved, Rejected or Stopped before approval.' },
              { text: 'Press “Review it” on a channel that is waiting.' },
              { text: 'On the Review step, “Waiting for a decision” lists the drafts and steps on this campaign that need a person.' },
              { text: 'Press “Open the inbox” to see everything waiting across your workspace, including page and email approvals raised by a launch.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Who decides', body: 'Channel drafts always wait for a person, and you may approve one you started. The campaign’s review policy covers the core message and the steps after drafting: there, nobody can approve their own request unless they are the only admin.' },
          ],
        },
        {
          id: '2.2',
          title: 'Approve or reject',
          content: [
            { type: 'instructions', items: [
              { text: 'Read the draft, then approve it or reject it. To give a reason, reject single items on the Create step first.' },
              { text: 'An approved channel moves on. A rejected one shows “Rejected” on its card on the Create step, with a button to run the channel again.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Approving is not publishing', body: 'Approval turns a draft into a draft page, draft emails, a paused ad campaign or a document in the place that owns it. It does not put anything in front of customers; that happens at launch.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Launch',
      goal: 'Clear the checklist and launch knowing exactly what goes live.',
      outcome: 'The campaign is launched, and you know what still needs a person.',
      steps: [
        {
          id: '3.1',
          title: 'Pass the launch checklist',
          content: [
            { type: 'instructions', items: [
              { text: 'On the Launch step, read “Launch checklist”. Each line is Ready, Missing, Recommended or Advice.' },
              { text: 'Fix every line marked “required before launch”. Use the “Fix” link on a line to go where it is fixed.' },
              { text: 'Recommended and Advice lines do not block the launch. Read them anyway.' },
            ] },
          ],
        },
        {
          id: '3.2',
          title: 'What launching does',
          content: [
            { type: 'prose', text: 'Pressing “Launch campaign” does not publish everything at once. It raises approvals, and each approval puts one thing out.' },
            { type: 'instructions', items: [
              { text: 'If paused ads exist on an ad platform, launching asks for spend approval and then turns them on.' },
              { text: 'Launching then submits your pages and emails for approval in the inbox. Approving a page publishes it; approving an email sends it.' },
              { text: 'Social posts stay a document for you to post, and text messages stay templates.' },
              { text: 'Open “Launch state” to see what each channel produced and, once ads exist, what turned them on or paused them and the platform’s last reported state.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Choose the ad account before you approve ads', body: 'Paused ads exist only if an ad account was chosen under “Where approved ads go” on the Plan step before the ad copy was approved. Otherwise approved ads are a document: use “Download for upload” on the Create step to upload them yourself.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Measure',
      goal: 'Read the campaign’s numbers against its goal.',
      outcome: 'You know whether the campaign is on pace, and where to ask why.',
      steps: [
        {
          id: '4.1',
          title: 'Read the results',
          content: [
            { type: 'instructions', items: [
              { text: 'On the Measure step, read “Results”.' },
              { text: 'Read what was spent against the budget, and the goal line against the target you set.' },
              { text: 'If Results asks for it, ask a workspace admin to turn on Campaign Connectors: spend, orders and return come from there.' },
            ] },
            { type: 'callout', variant: 'info', title: 'No results yet?', body: 'Results appear once the ads have run and their numbers have synced or been imported. An empty panel right after launch is normal.' },
          ],
        },
        {
          id: '4.2',
          title: 'Ask why',
          content: [
            { type: 'instructions', items: [
              { text: 'If Campaign Intelligence is on, press “Ask the Analyst” to open the chat with the Analyst.' },
              { text: 'Name the campaign and ask a specific question, such as which channel is behind the goal and by how much.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 5,
      title: 'Recover',
      goal: 'Get a stopped campaign moving again without guessing.',
      outcome: 'You can handle a rejected draft, a paused campaign and a run that ended early.',
      steps: [
        {
          id: '5.1',
          title: 'A draft was rejected',
          content: [
            { type: 'instructions', items: [
              { text: 'On the Create step, find the channel marked “Rejected” and press the button that runs it again. Say how the new draft should differ.' },
              { text: 'The channel is drafted again and returns to “Awaiting review”. Decide it as before.' },
            ] },
          ],
        },
        {
          id: '5.2',
          title: 'A campaign is paused',
          content: [
            { type: 'prose', text: 'A paused campaign sends no marketing email or texts, posts nothing and starts no ads. Email broadcasts are kept, not sent.' },
            { type: 'instructions', items: [
              { text: 'Check the campaign’s status. If it reads Paused and the earlier steps are done, the next action is “Resume the campaign”.' },
              { text: 'Set the campaign’s status to Live to resume it. Held emails can send again, but ads stay paused: turn them on from the Launch step or on the ad platform.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Check the ads when you stop a campaign', body: 'Pausing or archiving a campaign then pauses its ads. If a pause could not be confirmed for an ad, the page names that ad and says why. Pause it on the platform yourself; it may still be running. Setting a campaign to Completed does not pause its ads.' },
          ],
        },
        {
          id: '5.3',
          title: 'A run ended early or looks wrong',
          content: [
            { type: 'instructions', items: [
              { text: 'On the Create step, a channel that ended without a decision shows “Stopped before approval”. Press “Open the run” to see which step stopped.' },
              { text: 'Under “Command” on the Create step, press “Show graph” on a finished run. “Replay this run” repeats it without spending, sending or publishing anything, and tells you whether every step gave the same result.' },
            ] },
            { type: 'checklist', items: [
              { label: 'Goal set' },
              { label: 'Nothing waiting for a decision' },
              { label: 'Launch checklist clear' },
              { label: 'Launch approvals decided in the inbox' },
              { label: 'Results read against the goal' },
            ] },
          ],
        },
      ],
    },
  ],
};
