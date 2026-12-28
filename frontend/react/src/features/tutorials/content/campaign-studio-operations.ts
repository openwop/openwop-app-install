/**
 * Tutorial: Campaign Studio — Clients and Change Requests (`/campaign-ops`, the
 * Requests tab and client setup).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-ops/i18n/en.ts`), pinned by `campaignTutorialLabels.test.ts`.
 * Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioOperations: TutorialData = {
  id: 'campaign-studio-operations',
  category: 'marketing',
  title: 'Campaign Studio: Clients and Change Requests',
  description: 'Add a client, finish its setup, then ask for a change to a client page, read exactly what will change, and approve it.',
  hero: {
    title: 'Clients and Change Requests',
    subtitle: 'Ask for a change, see the before and after, approve, and get proof it was written',
  },
  goal: 'Learn the Operations page: adding and setting up a client, the difference between preview and live, and the life of a change request from asking to done.',
  learningObjectives: [
    'Add a client and finish its setup',
    'Know what preview and live mean',
    'Add a page and ask for a change to it',
    'Read the before and after and send it for review',
    'Approve or reject a change',
    'Go live after rehearsing in preview',
  ],
  prerequisites: [
    'The feature “Campaign operations” turned on by a workspace admin, and at least one CMS page for the client',
    'To add clients and change client settings: a workspace admin',
    'To ask for changes: permission to edit the client',
    'To approve: an owner, admin or editor of the client, signed in to their own account',
  ],
  estimatedMinutes: 18,
  difficulty: 'intermediate',
  surfaces: ['/campaign-ops'],
  phases: [
    {
      number: 1,
      title: 'Add and set up a client',
      goal: 'Have a client ready to receive changes.',
      outcome: 'A client is selected and its setup list is complete.',
      steps: [
        {
          id: '1.1',
          title: 'Add a client',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu and press “Clients” under “Library”. If your menu shows Operations instead of Campaign Studio, open that.' },
              { text: 'Press “Add a client”. Only workspace admins see this button.' },
              { text: 'Choose “New client” and fill in “Client name”, or choose “Existing organization”, pick the “Organization” and check the “Client name” that is filled in for you.' },
              { text: 'Press “Add a client”. The dialog closes and you can keep working while the client is added.' },
            ] },
            { type: 'callout', variant: 'info', title: 'A new client starts in preview', body: 'It is selected automatically, in preview, with agency approval. If the outcome could not be confirmed, press “Check client list” before trying again, so you do not add it twice. If a notice says the client limit is reached, your plan’s client count is used up: press “See your plan”. Archived clients are not counted.' },
            { type: 'callout', variant: 'tip', title: 'Working on your own business?', body: 'Press “Set up your own business” once. You can then copy your workspace brand kit to it with “Use your workspace brand kit for it”.' },
          ],
        },
        {
          id: '1.2',
          title: 'Finish the setup list',
          content: [
            { type: 'instructions', items: [
              { text: 'Choose the client in “Client”, then find “Setup” further down the page.' },
              { text: 'Read the rows: “Domain”, “Brand”, “Tracking”, “Email sender” and “Integrations”. Each shows “Done”, “Needs attention”, “Not set up” or “Off”.' },
              { text: 'On a row that is not “Done”, press “Fix” to open the page where it is set, for this client. Rows marked “Off” are not counted.' },
              { text: 'Come back and press “Check now”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Check now has a short wait', body: 'A client can be checked again 30 seconds after the last check. Checking needs edit access to the client; without it you can still read the list.' },
          ],
        },
        {
          id: '1.3',
          title: 'Preview and live',
          content: [
            { type: 'prose', text: 'In preview you can ask, review and approve changes, but no page is changed. Use it to rehearse. Live writes approved changes to the client’s pages.' },
            { type: 'instructions', items: [
              { text: 'Read the chip beside the client: “Preview” or “Live”.' },
              { text: 'When the client is ready, a workspace admin presses “Switch to live” and confirms.' },
              { text: '“Switch back to preview” returns to rehearsing.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Ask for a change',
      goal: 'Turn a plain-language request into a prepared change.',
      outcome: 'A card under “In progress” is ready to send for review.',
      steps: [
        {
          id: '2.1',
          title: 'Add the pages a request may change',
          content: [
            { type: 'instructions', items: [
              { text: 'On the “Requests” tab, under “Pages to include”, press “Add a page”.' },
              { text: 'Choose the “Page” and edit its “Name in requests”.' },
              { text: 'Under “Editable parts”, tick the parts a request may change. Requests can change only the parts you tick.' },
              { text: 'Press “Add page”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What this dialog covers', body: 'It adds pages from the CMS. This page has no control to remove a page from the list.' },
          ],
        },
        {
          id: '2.2',
          title: 'Describe the change',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Ask for a change”, write what you want in “Describe the change”.' },
              { text: 'Untick any page the change should leave alone. All start ticked. A request can cover up to 10 pages and 2,000 characters.' },
              { text: 'Press “Submit”. A card appears under “In progress”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'If it looks like a repeat', body: 'The page warns “This looks like a request you already made”. Explain in “Why send it again?” and press “Send anyway”, or press “Keep the earlier one”.' },
          ],
        },
        {
          id: '2.3',
          title: 'Follow the card',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Reading your request', desc: 'The request is being understood. Wait.' },
              { label: 'Needs an answer', desc: 'A fact is missing. Type or pick an answer to every question on the card, then press “Answer”.' },
              { label: 'Preparing the change', desc: 'The before and after are being worked out.' },
              { label: 'Ready to send for review', desc: 'The change is prepared. Go to the next phase.' },
              { label: 'Nothing to change', desc: 'Shown under “Needs attention”. Nothing in the chosen pages matched. Press “Edit request” and quote the text to change. To use a different page, send a new request.' },
              { label: 'Could not prepare this change', desc: 'Shown under “Needs attention”. Press “Edit request”, reword it, and press “Send updated request”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'The board refreshes itself', body: 'The lists update about every 15 seconds while the tab is visible. Most confirmations on this page are announced to screen readers only: watch the card move instead of waiting for a message.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Review and approve',
      goal: 'Check the exact change and decide it.',
      outcome: 'The change is written and confirmed, or rejected.',
      steps: [
        {
          id: '3.1',
          title: 'Read the before and after',
          content: [
            { type: 'instructions', items: [
              { text: 'Find the card “Ready to send for review”. Everything is shown on the card; it does not open.' },
              { text: 'For each page, read “Before” and “After”. Removed text is marked in Before and added text in After. An empty value reads “(empty)”.' },
            ] },
          ],
        },
        {
          id: '3.2',
          title: 'Send it for review',
          content: [
            { type: 'instructions', items: [
              { text: 'Optionally set “Review due (optional)”, between one hour and 13 days from now.' },
              { text: 'Press “Send for review”. The card moves to “Waiting for review” and reads “Waiting for approval”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'A due time is a reminder only', body: 'Once it passes the card shows “Overdue”. It never approves or rejects on its own.' },
          ],
        },
        {
          id: '3.3',
          title: 'Approve or reject',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Approve”.' },
              { text: 'For a live client, a job card shows “Writing the change”, then appears under “Done recently” with how many pages were confirmed.' },
              { text: 'For a client in preview, the card appears under “Needs attention” as “Some pages need attention”, and each page reads “Preview: not written”. That is expected: nothing is written in preview.' },
              { text: 'Or press “Reject”, add a “Reason (optional)”, and press “Reject change”. Rejected changes leave the board.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'You cannot approve your own request', body: 'If you wrote the request or sent it for review, someone else must approve it, unless you are the only person who can.' },
            { type: 'callout', variant: 'info', title: 'No Approve button?', body: 'If this client approves its own changes, you see “Send to client” instead. If both sides must approve, nothing is written until the client approves too. See “Campaign Studio: Client Approvals, Collaborators and Reports”.' },
          ],
        },
        {
          id: '3.5',
          title: 'Go live after rehearsing',
          content: [
            { type: 'prose', text: 'A change approved in preview is never written later. After you switch the client to live, ask for it again.' },
            { type: 'instructions', items: [
              { text: 'Press “Switch to live” beside the client and confirm.' },
              { text: 'Submit the request again. If the repeat warning appears, press “Send anyway”.' },
              { text: 'Send it for review and approve it. This time the pages are written.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'Two settings for admins', body: 'Beside the client, “Review policy” sets what needs a person’s approval (it needs the feature “Campaign autonomy policy”). “Outside AI agents” sets whether outside AI tools may read campaigns or request changes: choose a level and press “Apply”.' },
          ],
        },
        {
          id: '3.4',
          title: 'When a card needs attention',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Out of date', desc: 'The page, the request or the approval rules changed after the change was prepared. The card gives the reason and has no button. Submit the same request again under “Ask for a change”; when the repeat warning appears, fill in “Why send it again?” and press “Send anyway”.' },
              { label: 'Some pages need attention', desc: 'Not every page could be written. Read each page’s reason on the card, such as “Someone edited this after it was prepared”. Check the page, then ask again. The card has no retry button.' },
              { label: 'Couldn\'t load your clients', desc: 'This replaces the whole page. It is a failed load, not an empty list. Press “Try again”.' },
            ] },
          ],
        },
      ],
    },
  ],
};
