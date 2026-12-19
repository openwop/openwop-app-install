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
    'Campaign Studio enabled',
    'A campaign created from a confirmed brief (see “Campaign Studio: Your First Brief”)',
  ],
  estimatedMinutes: 12,
  difficulty: 'intermediate',
  surfaces: [
    '/campaign-studio',
  ],
  phases: [
    {
      number: 1,
      title: 'Read the campaign page',
      goal: 'Know where a campaign stands and what it needs next.',
      outcome: 'You can tell at a glance which step needs you.',
      steps: [
        {
          id: '1.1',
          title: 'The six steps',
          content: [
            {
              type: 'prose',
              text: 'Every campaign moves through the same six steps: Brief, Plan, Create, Review, Launch and Measure. Each step shows one state: Not started, In progress, Needs you, Done or Unknown.',
            },
            {
              type: 'instructions',
              items: [
                {
                  text: 'Open Campaign Studio, go to the Campaigns tab and open a campaign.',
                },
                {
                  text: 'Find the “Campaign steps” row at the top and read the state under each step.',
                },
                {
                  text: 'Look for “Next:”. It names the single action that moves the campaign forward, such as “Set the goal”, “Draft the channels” or “Decide what is waiting”.',
                },
              ],
            },
            {
              type: 'callout',
              variant: 'info',
              title: '“Unknown” is not “Done”',
              body: 'A step shows Unknown when the page could not read what it needs. Nothing is assumed. Reload the page; if it stays Unknown, the message under the step says what could not be read.',
            },
          ],
        },
        {
          id: '1.2',
          title: 'Set the goal',
          content: [
            {
              type: 'prose',
              text: 'The Plan step finishes once the campaign has a goal. Results are later measured against it.',
            },
            {
              type: 'instructions',
              items: [
                {
                  text: 'In “Campaign goal”, choose a metric (for example leads, purchases or revenue) and enter a target above zero.',
                },
                {
                  text: 'Add a date if the goal has a deadline, then press “Set goal”.',
                },
              ],
            },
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
            {
              type: 'instructions',
              items: [
                {
                  text: 'In “Channel drafts”, read each channel’s state: Not started, Drafting, Awaiting review, Approved, Rejected or Published.',
                },
                {
                  text: 'Open “Waiting for a decision”. It lists every item on this campaign that needs a person.',
                },
                {
                  text: 'Press “Review it” on a channel, or “Open the inbox” to see everything waiting across your workspace.',
                },
              ],
            },
            {
              type: 'callout',
              variant: 'info',
              title: 'Who decides',
              body: 'Which steps wait for approval, and who approves them, is set in the campaign’s autonomy settings. Nobody can approve their own request.',
            },
          ],
        },
        {
          id: '2.2',
          title: 'Approve or reject',
          content: [
            {
              type: 'instructions',
              items: [
                {
                  text: 'Read the draft, then approve it or reject it with a reason.',
                },
                {
                  text: 'An approved channel moves on. A rejected one shows “Rejected”, and the next action becomes “Redo the rejected drafts”.',
                },
              ],
            },
            {
              type: 'callout',
              variant: 'warning',
              title: 'Approving is not publishing',
              body: 'Approval lets a draft move forward. It does not put anything in front of customers; that happens at launch, and for most channels in the place that owns the content.',
            },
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
            {
              type: 'instructions',
              items: [
                {
                  text: 'Open “Launch checklist”. Each line is Ready, Missing, Recommended or Advice.',
                },
                {
                  text: 'Fix every line marked “required before launch”. Use the “Fix” link on a line to go where it is fixed.',
                },
                {
                  text: 'Recommended and Advice lines do not block the launch. Read them anyway.',
                },
              ],
            },
          ],
        },
        {
          id: '3.2',
          title: 'What launching does',
          content: [
            {
              type: 'prose',
              text: 'Launching hands each channel’s output to the place that owns it. It is deliberately not a single button that publishes everything.',
            },
            {
              type: 'instructions',
              items: [
                {
                  text: 'Pages, emails and posts land as drafts in their own area. A person publishes them there.',
                },
                {
                  text: 'Ads are created on the ad platform as paused campaigns. You turn them on in the platform.',
                },
                {
                  text: 'Open “Launch state” to see the dispatched ad campaigns. Statuses there are as of dispatch time; they are not read live from the ad platform.',
                },
              ],
            },
            {
              type: 'callout',
              variant: 'warning',
              title: 'With no ad account connected',
              body: 'Approved ads land as a document handoff instead of a platform campaign. Connect an ad account first if you want them created for you.',
            },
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
            {
              type: 'instructions',
              items: [
                {
                  text: 'Open “Results” on the campaign page.',
                },
                {
                  text: 'Read what was spent against the budget, and the goal line against the target you set.',
                },
                {
                  text: 'If Results asks for it, turn on Campaign Connectors: spend, orders and return come from there.',
                },
              ],
            },
            {
              type: 'callout',
              variant: 'info',
              title: 'No results yet?',
              body: 'Results appear once the ads have run and their numbers have synced or been imported. An empty panel right after launch is normal.',
            },
          ],
        },
        {
          id: '4.2',
          title: 'Ask why',
          content: [
            {
              type: 'instructions',
              items: [
                {
                  text: 'Press “Ask the Analyst” to open the chat on this campaign’s numbers.',
                },
                {
                  text: 'Ask a specific question, such as which channel is behind the goal and by how much.',
                },
              ],
            },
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
            {
              type: 'instructions',
              items: [
                {
                  text: 'The next action reads “Redo the rejected drafts”. Follow it.',
                },
                {
                  text: 'The channel is drafted again and returns to “Awaiting review”. Decide it as before.',
                },
              ],
            },
          ],
        },
        {
          id: '5.2',
          title: 'A campaign is paused',
          content: [
            {
              type: 'prose',
              text: 'A paused campaign sends no marketing email or texts, posts nothing and starts no ads. Email broadcasts are kept, not sent.',
            },
            {
              type: 'instructions',
              items: [
                {
                  text: 'Check the campaign’s status chip. If it reads Paused, the next action is “Resume the campaign”.',
                },
                {
                  text: 'Set the campaign to Active to resume it.',
                },
              ],
            },
            {
              type: 'callout',
              variant: 'warning',
              title: 'Check the ads when you stop a campaign',
              body: 'Stopping a campaign pauses its ads first. If a pause could not be confirmed for an ad, the page names that ad and says why. Pause it on the platform yourself; it may still be running.',
            },
          ],
        },
        {
          id: '5.3',
          title: 'A run ended early or looks wrong',
          content: [
            {
              type: 'instructions',
              items: [
                {
                  text: 'In “Channel drafts”, a channel that ended without a decision shows “Stopped before approval”. Press “Open the run” to see which step stopped.',
                },
                {
                  text: 'Once a run has finished, “Replay this run” repeats it without spending, sending or publishing anything, and tells you whether every step gave the same result.',
                },
              ],
            },
            {
              type: 'checklist',
              items: [
                {
                  label: 'Goal set',
                },
                {
                  label: 'Nothing waiting for a decision',
                },
                {
                  label: 'Launch checklist clear',
                },
                {
                  label: 'Ads turned on in the platform',
                },
                {
                  label: 'Results read against the goal',
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};
