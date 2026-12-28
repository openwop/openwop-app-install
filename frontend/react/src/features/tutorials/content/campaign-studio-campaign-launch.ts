/**
 * Tutorial: Campaign Studio — The Launch Step and Autopilot
 * (`/campaign-studio/campaigns/:campaignId/launch`, and Autopilot on the Overview).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-orchestration/i18n/en.ts` and `campaign-autopilot/i18n/en.ts`),
 * pinned by `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioCampaignLaunch: TutorialData = {
  id: 'campaign-studio-campaign-launch',
  category: 'marketing',
  title: 'Campaign Studio: The Launch Step and Autopilot',
  description: 'Work through the launch checklist, launch a campaign now or at a set time, read what went live, and use Autopilot to draft a whole campaign.',
  hero: {
    title: 'The Launch Step',
    subtitle: 'What launching does, in what order, and what still waits for you',
  },
  goal: 'Learn to read the launch checklist, start a launch, schedule one, and tell exactly which parts of a campaign went out.',
  learningObjectives: [
    'Read the launch checklist and fix what is missing',
    'Launch a campaign and approve what it asks for',
    'Schedule a launch for later',
    'Read the launch state of pages, emails and ads',
    'Draft a campaign with Autopilot',
  ],
  prerequisites: [
    'A campaign whose channel drafts are approved (see “Campaign Studio: The Review Step and Review Policy”)',
    'The Campaign Autopilot feature turned on: without it the Launch step has no launch button',
    'Permission to edit the client',
  ],
  estimatedMinutes: 12,
  difficulty: 'intermediate',
  surfaces: ['/campaign-studio/campaigns/*/launch'],
  phases: [
    {
      number: 1,
      title: 'Get ready',
      goal: 'Know what is missing before you launch.',
      outcome: 'Nothing on the checklist is marked Missing.',
      steps: [
        {
          id: '1.1',
          title: 'The launch checklist',
          content: [
            { type: 'instructions', items: [
              { text: 'Open a campaign and press “Launch” in the numbered row under its title. Read “Launch checklist”. Each item is “Ready”, “Missing”, “Recommended” or “Advice”.' },
              { text: 'Press “Fix” on an item to go where it is set. When the ad account item says to choose one, “Fix” opens the Plan step. To connect an account, or to turn on a channel’s feature, ask a workspace admin.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Check ad account and channel items yourself', body: 'The launch button is held back by the brief items and by channel drafts that are still drafting, waiting or rejected. It does not check the ad account and channel feature items, even though the checklist marks them as required. Make sure they are Ready before you launch.' },
          ],
        },
        {
          id: '1.2',
          title: 'What the launch will create',
          content: [
            { type: 'instructions', items: [
              { text: 'Read “What this launch will create”: what each channel will produce and a minimum AI cost. It is information only.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Launch',
      goal: 'Start the launch and approve what it asks for.',
      outcome: 'The campaign is Live.',
      steps: [
        {
          id: '2.1',
          title: 'Launch now',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Go live”, read the plan, then press “Launch campaign”.' },
              { text: 'Press “Open the inbox”. If there are paused ads, approve the spend first.' },
              { text: 'Return to the inbox afterwards: the page and email approvals appear only after the ad approval.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What the launch does, in order', body: 'It checks the plan again, asks to turn on the paused ads and waits for that approval, submits the draft pages (approving publishes them), submits the draft emails (approving sends them), then marks the campaign Live. Social posts and text messages are not sent by the launch.' },
            { type: 'callout', variant: 'warning', title: 'Live does not mean everything went out', body: 'The campaign is marked Live without waiting for the page and email approvals, and even if a page or email could not be submitted (for example, no sender address). If the ad spend is rejected, the run stops before pages and emails and the campaign is not marked Live. Check the launch state below, your inbox, and the run under Command on the Create step, before you tell anyone it is all out.' },
            { type: 'callout', variant: 'info', title: 'No ads to turn on?', body: 'If “Go live” says “No ad campaign was created on a platform, so nothing is turned on.”, no ad account was chosen on the Plan step when the ads were approved, or it was not connected, so your ads are a document. Use “Download for upload” on the Create step and upload them yourself. Choosing an account now does not send ads that are already approved.' },
            { type: 'callout', variant: 'info', title: 'Who can approve', body: 'Approving a page needs publishing rights. Approving an email needs an admin of the client or a named approver.' },
          ],
        },
        {
          id: '2.2',
          title: 'When the button is held back',
          content: [
            { type: 'prose', text: 'The reasons are listed under “Not ready to launch”.' },
            { type: 'checklist', items: [
              { label: 'The campaign is paused, completed or archived' },
              { label: 'The brief is not linked or not complete' },
              { label: 'A channel is still drafting, waiting for review, or was rejected: run a rejected one again on the Create step' },
              { label: 'You can see the plan but lack edit access to this client' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A channel you never drafted does not hold the launch back', body: 'The campaign goes Live without it. In the plan, look for a channel marked “no recorded review for this channel”.' },
          ],
        },
        {
          id: '2.3',
          title: 'Launch later',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Launch later”, set “Launch at” and press “Schedule launch”.' },
              { text: 'Use “Change time” or “Cancel scheduled launch” to alter it. The control is hidden on a campaign that is paused, completed or archived, and a campaign that is already live cannot be scheduled.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Readiness is checked when the time comes', body: 'Readiness is not checked when you set the time. At the scheduled moment the launch runs its checks, as the person who scheduled it. If it is not ready, it does not start, and the page says why. The time can be from a minute to 366 days ahead; launching now cancels a schedule.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'After the launch',
      goal: 'See exactly what is out.',
      outcome: 'You can state the status of every page, email and ad.',
      steps: [
        {
          id: '3.1',
          title: 'Read the launch state',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Launch state”, use “Open Pages”, “Open Email”, “Open Documents” and “Open Creative Briefs” to see what each channel produced.' },
              { text: 'For ads, read what turned them on or paused them (such as the launch or a person) and the platform’s last reported state. “Change history” lists each change. Both appear only once ads exist on a platform.' },
              { text: 'To relaunch after a pause: set “Status” to “Live”, open the Launch step, press “Launch campaign” and approve the spend again.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Not every platform reports back', body: 'For some platforms the page says live status is not available yet. Check those ads on the platform itself.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Autopilot',
      description: 'Autopilot is on the campaign’s Overview, not on the Launch step. It drafts a campaign end to end; it does not launch one.',
      goal: 'Draft every channel in one run.',
      outcome: 'Drafts for the whole campaign, waiting for review.',
      steps: [
        {
          id: '4.1',
          title: 'Run Autopilot',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Overview” and find Autopilot.' },
              { text: 'Read its checklist. Fix what is required, then press “Check again”.' },
              { text: 'Press “Launch autopilot”. In the dialog, optionally choose “AI key for this run”, then press “Run”.' },
              { text: 'Approve the core message first, on the Brief step or in the inbox. The channels are drafted after that. With the review policy on, someone else may have to approve it.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Autopilot only drafts', body: 'Nothing is published and nothing is spent on ads. Drafting does use your AI key. Here every required checklist item holds the button back, including the ad account and channel features.' },
          ],
        },
      ],
    },
  ],
};
