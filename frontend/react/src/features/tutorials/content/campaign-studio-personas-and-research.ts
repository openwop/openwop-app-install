/**
 * Tutorial: Campaign Studio — Personas and Research (the `/campaign-brief` page:
 * the Personas tab and a brief's Intel view).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-brief/i18n/en.ts` or `common`), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioPersonasAndResearch: TutorialData = {
  id: 'campaign-studio-personas-and-research',
  category: 'marketing',
  title: 'Campaign Studio: Personas and Research',
  description: 'Describe who a campaign speaks to, then use a brief’s Intel view: customer quotes, ad angles, the copy bank, the hook bank and targeting packs.',
  hero: {
    title: 'Personas and Research',
    subtitle: 'Who you are talking to, and the evidence behind what you say',
  },
  goal: 'Learn to write personas that copy can use, and to read and manage the research a brief collects.',
  learningObjectives: [
    'Create and edit a persona',
    'Read a persona card',
    'Run research and read customer evidence and ad angles',
    'Write lines into the copy bank',
    'Mark hooks tested or retire them',
  ],
  prerequisites: [
    'The feature “Personas & Campaign Brief” turned on by a workspace admin',
    'An organization, and permission to edit it',
    'For research and the copy bank: a brief with an approved, current core message (see “Campaign Studio: Campaign Briefs”)',
    'For research: a saved “Knowledge collection” on the brief that holds your source documents',
  ],
  estimatedMinutes: 12,
  difficulty: 'intermediate',
  surfaces: ['/campaign-brief', '/campaign-brief?tab=personas'],
  phases: [
    {
      number: 1,
      title: 'Personas',
      description: 'A persona here is a description of a buyer for writing copy. It is not a contact in your CRM.',
      goal: 'Write a persona with enough detail to shape copy.',
      outcome: 'A persona card that shows what the buyer worries about and how they talk.',
      steps: [
        {
          id: '1.1',
          title: 'Create a persona',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu and press “Personas” under “Library”. If your menu shows Campaign Briefs instead, open it and choose the “Personas” tab.' },
              { text: 'Press “New persona”.' },
              { text: 'Choose the “Organization” and enter a “Persona name” (required) and a “Role / title”.' },
              { text: 'Set the “Buyer stage”: “Unaware”, “Problem-aware”, “Solution-aware” or “Product-aware”. It starts on “Problem-aware”.' },
              { text: 'Fill in “Pain points”, “Objections”, “Goals”, “Proof they need” and “Words they use”, one item per line.' },
              { text: 'Add “Audience notes” and a “Brand” if the persona belongs to one, then press “Save”. The dialog closes and the new card appears; no message confirms it.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'Put the most important item first', body: 'The card shows only the first line of each list, so lead with the pain point and the objection that matter most.' },
          ],
        },
        {
          id: '1.2',
          title: 'Read, edit and delete',
          content: [
            { type: 'instructions', items: [
              { text: 'Read a card: “Worries about”, “Pushes back with”, “Needs to see” and “Says it like”. A row shows only if you filled in that list.' },
              { text: 'Press “Edit”, or the persona’s name, to change it. The dialog is titled “Edit persona”.' },
              { text: 'To remove one, use its delete button and confirm “Delete this persona?”. Briefs that use the persona lose it.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Search appears when the list grows', body: 'Search and the filter show once there are more than three personas. If nothing matches, press “Clear filters”. Otherwise empty the search box and choose “All stages”.' },
            { type: 'callout', variant: 'tip', title: 'Personas from a source', body: 'On a brief, “Start from a source” reads a web page or a document and proposes personas for you to accept.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Research in the Intel view',
      description: 'Open a brief and switch from “Editor” to “Intel”. Evidence, angles and targeting packs are produced by research with the Brief Strategist; they cannot be typed in on this page.',
      goal: 'Read what research found and keep only what is useful.',
      outcome: 'You know where each kind of research lives and how it connects.',
      steps: [
        {
          id: '2.1',
          title: 'Run research',
          content: [
            { type: 'callout', variant: 'warning', title: 'What research needs', body: 'Research needs an approved, current core message and a saved knowledge collection that holds your source documents. Without both it cannot run.' },
            { type: 'instructions', items: [
              { text: 'Open a brief and choose “Intel”.' },
              { text: 'If “Voice-of-customer evidence” says “No evidence yet”, press “Run research with the Strategist”. Unsaved edits to the brief are saved first.' },
              { text: 'The main chat opens with the Brief Strategist. Send the prepared message and answer its question about which ad platform to target.' },
              { text: 'Come back to the brief and open “Intel”. Results are saved as they are found.' },
              { text: 'To run research again once quotes exist, switch to “Editor”, press “Draft with the Strategist” and choose “Research the market for this brief”.' },
            ] },
          ],
        },
        {
          id: '2.2',
          title: 'Customer evidence',
          content: [
            { type: 'prose', text: 'Evidence is what customers actually said, sorted by what it expresses.' },
            { type: 'instructions', items: [
              { text: 'Filter the quotes by “Pain”, “Desire”, “Objection” or “Praise”.' },
              { text: 'To remove a quote, delete it and confirm “Delete this quote?”.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A cited quote cannot be deleted', body: 'If angles or targeting packs cite the quote, delete those first, then remove the quote.' },
          ],
        },
        {
          id: '2.3',
          title: 'Ad angles and the matrix',
          content: [
            { type: 'instructions', items: [
              { text: 'Read “Ad angles”: each is one argument the campaign can make. You can delete an angle (“Delete this angle?”) but not edit it here.' },
              { text: 'Read “Angles by hook format”, shown once there is data. Each cell says how far that angle has been taken in that format.' },
            ] },
            { type: 'feature-grid', items: [
              { label: 'No hook', desc: 'There is no usable hook for this angle in this format: none was written, or the only ones were retired or rejected. This is a gap you can fill.' },
              { label: 'In the hook bank only', desc: 'The hook bank has a hook for this angle in this format, but the angle’s own list does not.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Copy bank, hook bank and targeting',
      goal: 'Produce ready-to-use lines and record which ones worked.',
      outcome: 'A bank of lines for this brief, and hooks with an honest status.',
      steps: [
        {
          id: '3.1',
          title: 'Write lines into the copy bank',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Copy bank”, if lines already exist, press “Write more” to open the form.' },
              { text: 'Set how many “Headlines”, “Subheads” and “Calls to action” you want, from 0 to 50 each. Ask for at least one line.' },
              { text: 'Press “Write lines”. Lines appear as they are written. New lines also land in the hook bank as candidates.' },
              { text: 'When it is done, “Last run” reads “Finished” and lists any lines it could not write.' },
              { text: 'Use the buttons above the lines to show only headlines, subheads or calls to action. A rejected line shows its reason.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'The copy bank needs a current core message', body: 'Every line argues the core message. If the brief has none, approve one first. If the brief changed after its core message was approved, regenerate and approve the core message first.' },
          ],
        },
        {
          id: '3.2',
          title: 'Keep the hook bank honest',
          content: [
            { type: 'prose', text: 'The “Hook bank (organization-wide)” is shared by every brief in the organization. A hook has a status: “Candidate”, “Tested”, “Rejected” or “Retired”.' },
            { type: 'instructions', items: [
              { text: 'When a candidate hook has run, press “Mark tested”. In the dialog, optionally add a “Performance reference (optional)” of up to 200 characters, such as where the result is recorded, and press “Mark tested” again.' },
              { text: 'When a hook should no longer be used, press “Retire”. It takes effect at once, with no confirmation, and cannot be undone.' },
              { text: 'Use “All statuses” above the bank to show hooks of one status.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Only tested hooks are used', body: 'When channels are generated, only hooks marked tested are fed in. A candidate is not used until you mark it tested.' },
            { type: 'callout', variant: 'info', title: 'No Reject button here', body: 'This page can mark a hook tested or retire it. It has no control that sets “Rejected”.' },
          ],
        },
        {
          id: '3.3',
          title: 'Targeting packs',
          content: [
            { type: 'instructions', items: [
              { text: 'Read “Targeting packs”: each covers one ad platform (Meta, Google, LinkedIn or TikTok) and lists audiences, interests and keywords, with the reason for them.' },
              { text: 'Remove one you will not use by deleting it and confirming “Delete this targeting pack?”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'When to reload', body: 'Copy bank progress refreshes on its own for about ten minutes. Quotes, angles and targeting packs do not refresh: reload the page to see new research.' },
          ],
        },
      ],
    },
  ],
};
