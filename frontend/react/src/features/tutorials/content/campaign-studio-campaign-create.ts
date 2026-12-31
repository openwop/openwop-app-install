/**
 * Tutorial: Campaign Studio — The Create Step
 * (`/campaign-studio/campaigns/:campaignId/create`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-orchestration/i18n/en.ts`), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioCampaignCreate: TutorialData = {
  id: 'campaign-studio-campaign-create',
  category: 'marketing',
  title: 'Campaign Studio: The Create Step',
  description: 'Draft each channel of a campaign, check the drafts, reject single items, run a channel again, and download approved ads for upload.',
  hero: {
    title: 'The Create Step',
    subtitle: 'From a confirmed brief to drafts for every channel',
  },
  goal: 'Learn to start channel drafts, read their states, send back what is wrong, and follow the runs that produce them.',
  learningObjectives: [
    'Generate a channel draft and watch its run',
    'Read the automatic checks on a draft',
    'Reject single items and ask for more like a good one',
    'Run a rejected channel again with a different direction',
    'Download approved ads and follow runs in Command',
  ],
  prerequisites: [
    'A campaign with a confirmed brief',
    'The feature “Campaign Channels” turned on by a workspace admin, plus Email for emails and texts, Documents for social posts and Creative Briefs for creative briefs',
    'A role that can edit the client and start runs',
    'An AI key for the workspace: drafting uses it',
  ],
  estimatedMinutes: 15,
  difficulty: 'intermediate',
  surfaces: ['/campaign-studio/campaigns/*/create'],
  phases: [
    {
      number: 1,
      title: 'Draft the channels',
      goal: 'Start a draft for each channel the brief switched on.',
      outcome: 'Every channel has a draft waiting in Review.',
      steps: [
        {
          id: '1.1',
          title: 'Read the board',
          content: [
            { type: 'prose', text: 'To get here, open a campaign and press “Create” in the numbered row under its title. “Channel drafts” has one card for each channel switched on in the brief: “Landing page”, “Ad variants”, “Email sequence”, “Creative briefs”, “Social posts” or “Text messages (SMS)”.' },
            { type: 'feature-grid', items: [
              { label: 'Not started', desc: 'No draft yet. Generate one.' },
              { label: 'Drafting', desc: 'A run is writing it.' },
              { label: 'Awaiting review', desc: 'The draft is ready and waiting for a decision on the Review step.' },
              { label: 'Approved', desc: 'A person approved it.' },
              { label: 'Rejected', desc: 'A person sent it back. Run the channel again.' },
              { label: 'Stopped before approval', desc: 'The run failed or was cancelled. Run the channel again.' },
              { label: 'Out of date', desc: 'The core message changed after this draft was made. Run the channel again before launch. For an approved draft, the button appears once the brief has an approved core message, while the campaign is still a draft.' },
            ] },
          ],
        },
        {
          id: '1.2',
          title: 'Generate a channel',
          content: [
            { type: 'instructions', items: [
              { text: 'On a channel that has not started, press “Generate”.' },
              { text: 'Optionally narrow it with “Write for”, “Buyer stage”, “Pain point” and “Tone”.' },
              { text: 'Press “Start the run”.' },
              { text: 'Press “Watch the run” to follow it. The finished draft goes to Review on its own.' },
              { text: 'Unsure what to make? Press “Ask the Creative Director” to talk it through in chat.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'If the run does not start', body: 'You need a role that can edit this client and start runs; ask an admin. A campaign that is completed or archived cannot be drafted. If someone else is already running the channel, no second run is started.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Check and correct a draft',
      goal: 'Fix what is wrong without throwing the whole draft away.',
      outcome: 'Only the items you are happy with go forward.',
      steps: [
        {
          id: '2.1',
          title: 'Read the checks',
          content: [
            { type: 'instructions', items: [
              { text: 'On a channel card, press the button that starts with Checks for and names the channel. The panel covers “Claims”, “Duplicates”, “Reading level”, “Length” and “Brand”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Checks advise; they do not block', body: 'A failed check does not stop anyone approving the draft. Read them before you decide.' },
          ],
        },
        {
          id: '2.2',
          title: 'Reject single items',
          content: [
            { type: 'instructions', items: [
              { text: 'At the bottom of the checks panel, under “Review each item”, tick the items that should not go out.' },
              { text: 'Choose a “Reason” (required) and add a “Note (optional)”.' },
              { text: 'Press the Reject button, which says how many items you ticked. The page confirms with “Saved.”.' },
              { text: 'Changed your mind? Press “Reconsider” on a rejected item.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What rejecting an item does', body: 'Rejected items are left out when the draft is approved. This is where you give a reason; the approval card on the Review step has no note field. Do not reject every item: approval then fails and nothing is created. Reject the whole draft on the Review step instead.' },
          ],
        },
        {
          id: '2.3',
          title: 'More like this',
          content: [
            { type: 'instructions', items: [
              { text: 'On a channel marked “Rejected” or “Stopped before approval”, open its checks panel.' },
              { text: 'On an item you like, press “More like this”. A new run replaces that draft. The button is not shown on drafts that are approved or waiting for review.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'It starts a run straight away', body: 'There is no confirmation, and the run uses your AI key.' },
          ],
        },
        {
          id: '2.4',
          title: 'Run a channel again',
          content: [
            { type: 'instructions', items: [
              { text: 'On a channel that was rejected or stopped, or approved but out of date, press the button that says Run, the channel’s name, and again.' },
              { text: 'Optionally answer “How should the new draft differ?”.' },
              { text: 'Press “Start the run”.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Use the results',
      goal: 'Take approved ads out, add search articles and follow the runs.',
      outcome: 'You have upload files for your ads and know where every run stands.',
      steps: [
        {
          id: '3.1',
          title: 'Download ads for upload',
          content: [
            { type: 'instructions', items: [
              { text: 'On “Ad variants”, once approved, press “Download for upload”.' },
              { text: 'Enter the “Landing page” address (it must start with https), and optionally a “Daily budget (optional)”.' },
              { text: 'Choose the format: “Google Ads Editor file”, “Meta Ads Manager file”, “TikTok sheet to paste” or “LinkedIn sheet to paste”.' },
              { text: 'To include pictures, press “Add images” and use the .zip download.' },
            ] },
            { type: 'callout', variant: 'info', title: 'When to use the file', body: 'With an ad account chosen on the Plan step, approving the ad variants creates one paused campaign on the platform, with the first approved ad. Use the file when no account is chosen, or to take the other approved ads there.' },
            { type: 'callout', variant: 'warning', title: 'Check the file after importing it', body: 'These files have not been checked against a real import on each platform. Look over the ads in the platform before you turn them on.' },
          ],
        },
        {
          id: '3.2',
          title: 'Search articles',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Search articles”, press “Show”, then “Write a search article”.' },
              { text: 'Enter a “Topic (optional)” and press “Start the run”. This makes only the research brief.' },
              { text: 'When “Research brief” shows “Done”, press “Write the draft”. The article then waits for approval.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Limit', body: 'A campaign can have up to 10 search articles.' },
          ],
        },
        {
          id: '3.3',
          title: 'Follow runs in Command',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Command”, read “Waiting on someone” and “Runs”. They refresh about every 10 seconds. The section also shows the AI cost of finished runs so far.' },
              { text: 'Press “Show graph” on a run.' },
              { text: 'With the graph open, a failed run offers “Resume from the failed step”: press it and confirm with “Resume”. A finished run offers “Replay this run”; a replay sends nothing and spends nothing.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Variants are for reading', body: 'If the “Variants” section is shown, you can open a set and switch between versions. Sets cannot be created or edited here.' },
          ],
        },
      ],
    },
  ],
};
