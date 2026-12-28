/**
 * Tutorial: Campaign Studio — Your First Brief (ADR 0374) — the reference
 * GUIDED tutorial: a step carries `walkthroughId`, so the renderer shows a "Show me"
 * that DRIVES the app via the guided-tour player (ADR 0368). The tutorial is
 * authored data; the tour is the active layer by reference.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioFirstBrief: TutorialData = {
  id: 'campaign-studio-first-brief',
  category: 'marketing',
  title: 'Campaign Studio: Your First Brief',
  description: 'Create a campaign brief, the container for product, persona and channels, then find where it becomes a campaign. Watch it happen, or follow along.',
  hero: { title: 'Your First Campaign Brief', subtitle: 'Read the steps, or press “Show me this phase” and let the app drive' },
  goal: 'Learn the brief → campaign flow in Campaign Studio, with the option to watch a guided walkthrough perform each step.',
  learningObjectives: [
    'Open a new campaign brief',
    'Name and create it',
    'Find where a brief becomes a campaign',
  ],
  prerequisites: [
    'The features “Personas & Campaign Brief” and “Campaign Studio — orchestration” turned on by a workspace admin',
    'An organization (a client) you may edit',
    'For “Show me this phase”: guided walkthroughs turned on, and the sample walkthrough set up by an admin',
  ],
  estimatedMinutes: 5,
  difficulty: 'beginner',
  // The brief has its own page since ADR 1154 P6; the offer follows it there.
  surfaces: ['/campaign-brief'],
  phases: [
    {
      number: 1,
      chainId: 'walkthrough.campaign-studio.first-brief',
      title: 'Brief → Campaign',
      goal: 'Create your first brief and see where it becomes a campaign.',
      outcome: 'You have a brief, and you know where campaigns come from.',
      steps: [
        {
          id: '1.1',
          title: 'Create a brief, guided',
          content: [
            { type: 'callout', variant: 'info', title: 'Press “Show me this phase”', body: 'The guided walkthrough opens a new brief, pauses for you to name it, creates it, checks that your workspace has a brief, and ends at the Campaign Studio home, which lists every campaign and brief. Each step is spotlighted and narrated. Prefer to do it yourself? Follow the steps below.' },
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu. Under “Library”, press “Personas”, choose the “Briefs” tab and press “New brief”.' },
              { text: 'Choose the “Organization” and type a “Campaign name”, then press “Create”. The brief opens with the status “Draft”. For a practice brief, start the name with the word Walkthrough so it is easy to find and delete later.' },
              { text: 'Go back to Campaign Studio. Under “Campaigns”, find your brief in “Briefs with no campaign yet” and press its name. Its draft campaign is created and opens at the Brief step.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'What next', body: 'To fill the brief in, follow “Campaign Studio: Campaign Briefs”. A quicker start next time: “New campaign” on the Campaign Studio home creates the brief and its campaign together.' },
          ],
        },
      ],
    },
  ],
};
