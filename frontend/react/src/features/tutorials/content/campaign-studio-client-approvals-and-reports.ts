/**
 * Tutorial: Campaign Studio — Client Approvals, Collaborators and Reports
 * (`/campaign-ops`: client approvers, the client's approval link, collaborators,
 * client memory, client reports and the Team tab).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-ops/i18n/en.ts`), pinned by `campaignTutorialLabels.test.ts`.
 * Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioClientApprovalsAndReports: TutorialData = {
  id: 'campaign-studio-client-approvals-and-reports',
  category: 'marketing',
  title: 'Campaign Studio: Client Approvals, Collaborators and Reports',
  description: 'Let a client approve changes from a link, bring in outside collaborators safely, keep notes the agents remember, and send client reports.',
  hero: {
    title: 'Working With the Client',
    subtitle: 'Approval links, collaborators, client memory, reports and the campaign team',
  },
  goal: 'Learn the parts of Operations that involve people outside your team, and the ones that shape what the agents know and who does the work.',
  learningObjectives: [
    'Add client approvers and choose who approves',
    'Send a change to the client and know what they see',
    'Invite a collaborator and review the files they send',
    'Manage client memory',
    'Create, publish and send a client report',
    'Change which agent fills a role for a client',
  ],
  prerequisites: [
    'A client already added (see “Campaign Studio: Clients and Change Requests”)',
    'A workspace admin, for approvers, collaborators and erasing memory',
    'The feature “Campaign operations”, plus as needed “Client approval portal”, “External collaborators” and “Client reports”',
    'To publish reports: also “Campaign Studio — orchestration” and “Campaign autonomy policy”, and a client that is live',
  ],
  estimatedMinutes: 18,
  difficulty: 'advanced',
  surfaces: ['/campaign-ops'],
  phases: [
    {
      number: 1,
      title: 'Client approval',
      description: 'This phase needs the Client approval portal feature. To reach the page, open Campaign Studio from the Marketing section of the menu and press “Clients” under “Library”; if your menu shows Operations instead, open that. Below the tabs the page runs in this order: “Setup”, “Client reports”, “Files from collaborators”, the collaborators, “Collaborator activity”, then client memory.',
      goal: 'Have the client approve a change without an account.',
      outcome: 'A change approved by the client from a link.',
      steps: [
        {
          id: '1.1',
          title: 'Add client approvers',
          content: [
            { type: 'instructions', items: [
              { text: 'Open “Client approvers” near the top of the page.' },
              { text: 'Fill in “Name” and “Email” and press “Add approver”. A client can have up to 20.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Approvers are people outside your workspace', body: 'A member of your workspace cannot be added as a client approver. Removing an approver takes effect at once, with no confirmation. The only approver cannot be removed while the client approves: press “Switch back to agency approval” first.' },
          ],
        },
        {
          id: '1.2',
          title: 'Choose who approves',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Switch to client approval', desc: 'The client decides. Needs at least one client approver.' },
              { label: 'Require both agency and client', desc: 'Both must approve, in either order. Needs at least one client approver and working email.' },
              { label: 'Switch back to agency approval', desc: 'Your team decides, as at the start.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Changing this closes open reviews', body: 'Changing who approves closes any change that is in review now: it moves to “Needs attention” as “Out of date”. There is no confirmation before the switch. To review it under the new rules, submit the same request again and, if the repeat warning appears, press “Send anyway”.' },
          ],
        },
        {
          id: '1.3',
          title: 'Choose who votes for the agency',
          content: [
            { type: 'prose', text: 'When both sides must approve, “Who votes for the agency” appears. Owners, admins and editors always vote.' },
            { type: 'instructions', items: [
              { text: 'Create the custom role in the client’s organization first; without one there is nothing to tick.' },
              { text: 'Press “Name other roles”.' },
              { text: 'Tick up to 10 custom roles. A role that cannot respond to approvals is greyed out.' },
              { text: 'Press “Save roles”. Open reviews of this client are closed.' },
            ] },
          ],
        },
        {
          id: '1.4',
          title: 'Send a change to the client',
          content: [
            { type: 'instructions', items: [
              { text: 'Set client approval first (step 1.2), then press “Send for review” on the change.' },
              { text: 'On its card, press “Send to client”. If only the client approves, someone other than the person who asked for the change must do this, unless nobody else can approve.' },
              { text: 'Check the delivery line. If a link was not emailed, press “Copy link” and send it yourself.' },
              { text: 'To replace the links, press “Make new links”. The old ones stop working. After a reload the button reads “Send to client” again and does the same.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What the client sees', body: 'The link opens without an account and lasts 7 days. The client may be asked to confirm their email with a 6-digit code. They read what was asked for and what will change, then press “Approve this change”, or “Request changes” with a comment. Codes expire after 10 minutes, and five wrong codes lock the link: send a new one.' },
            { type: 'callout', variant: 'warning', title: 'After the client answers', body: 'If the client approves, the change is written, or waits for your approval when both must approve. If they request changes, the card leaves the board and this page does not show their comment: ask them what to change, then send a new request. A client who sees “This link no longer works” needs a new link; so does one who sees “This change was updated”.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Outside collaborators',
      description: 'This phase needs the External collaborators feature. Inviting and giving access need a workspace admin; reviewing files needs only edit access to the client.',
      goal: 'Give a vendor or freelancer limited, time-boxed access.',
      outcome: 'A collaborator with access to exactly what they need.',
      steps: [
        {
          id: '2.1',
          title: 'Invite a collaborator',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Invite a collaborator”, set the “Type” and fill in “Name”, “Email” and “Company (optional)”.' },
              { text: 'Press “Create invite” and copy the link straight away.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'The link is shown once', body: 'It works once and expires in 7 days. The app does not email it: send it to the collaborator yourself. They must sign in with the email address you entered.' },
          ],
        },
        {
          id: '2.2',
          title: 'Give and take back access',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Give access” on the collaborator.' },
              { text: 'Choose what in “To”, how long in “For” (7, 30, 90 or 180 days) and what they may do in “They can”, then press “Give access”. There must be an active campaign or an approved brief to give access to.' },
              { text: 'Use “Take back” to end one grant, “Suspend” to pause the person and “Reactivate” to restore them. “Remove” asks you to confirm and ends all of their access.' },
              { text: 'After a client is archived and brought back, its collaborators stay suspended: press “Reactivate” for each.' },
              { text: 'Read “Collaborator activity” for a record of what each collaborator did, newest first.' },
            ] },
          ],
        },
        {
          id: '2.3',
          title: 'Review files they send',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Files from collaborators”, press a file name to download and check it.' },
              { text: 'Press “Accept into the media library” to keep the files.' },
              { text: 'Or press “Reject”, fill in “Why (the collaborator sees this)”, and press “Reject files”.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Check files marked “Not virus-scanned”', body: 'That chip means at least one file in the submission was not scanned. Open the files with care before accepting them.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Client memory and the team',
      goal: 'Shape what the agents know about a client and which agent does each job.',
      outcome: 'Notes the agents will use, and the right agent in each role.',
      steps: [
        {
          id: '3.1',
          title: 'Notes and what the agents search',
          content: [
            { type: 'instructions', items: [
              { text: 'At the bottom of the page, find the section headed Client memory, followed by the client’s name. Type under “Add a note” and press “Add note”. “Edit” appears only on notes a person wrote.' },
              { text: 'Under the heading that starts “Waiting for review”, press “Approve” or “Reject” on what an agent proposed to remember.' },
              { text: 'Under “Knowledge the agents search”, tick the collections to use and press “Save choice”.' },
              { text: 'Read “What the agents wrote”. Each item is marked “Unverified” or “Verified”.' },
              { text: 'To ask a question about the client, press “Ask the team” beside the heading.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Removing and erasing', body: '“Remove” deletes a note at once, with no confirmation. “Erase client memory” is for workspace admins and asks you to type the client name first.' },
          ],
        },
        {
          id: '3.2',
          title: 'The campaign team',
          content: [
            { type: 'instructions', items: [
              { text: 'Open the “Team” tab. Each row is a “Role”, the “Agent” filling it, its “AI setup” and its “Last quality check”.' },
              { text: 'Press “Change” (shown when you may edit the client), pick another “Agent” and press “Save”. The row is marked “Changed for this client”.' },
              { text: 'On a changed role, press “Use default” and confirm to go back. Press “Chat” to talk to that agent about this client.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Work in progress keeps its agent', body: 'A change applies to work that starts afterwards. Anything already started finishes with the agent it began with.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Client reports',
      description: 'This phase needs the Client reports feature. Sending to a client also needs the Client approval portal and at least one client approver.',
      goal: 'Publish a report and send it to the client.',
      outcome: 'The client has a link to a published report.',
      steps: [
        {
          id: '4.1',
          title: 'Create and publish a report',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Client reports”, fill in “New report title”, choose the “Period” (“Monthly” or “Weekly”) and press “Create report”.' },
              { text: 'Press “Compute report” to see a draft with current figures.' },
              { text: 'To publish, press “Generate with review”. This computes a new report, separate from the draft you looked at.' },
              { text: 'If the client’s review policy asks for approval, approve the report in the “Review inbox” in the chat’s side panel. Check its figures first. It is published once approved.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Computing does not publish', body: 'A computed draft is only for you to look at. This page has no button that publishes it directly; publishing goes through review.' },
            { type: 'callout', variant: 'warning', title: 'Publishing refused?', body: 'Publishing needs the client to be live, not in preview, and the features “Campaign Studio — orchestration” and “Campaign autonomy policy” turned on. A new client starts in preview.' },
          ],
        },
        {
          id: '4.2',
          title: 'Read the figures',
          content: [
            { type: 'instructions', items: [
              { text: 'Press the line that starts with the word Computed to open a report. The table has “Figure”, “Value” and “Source”. Expand a source to see how the figure was worked out.' },
            ] },
            { type: 'callout', variant: 'info', title: '“Not available” is not zero', body: 'A figure that could not be read says “Not available”. It is never shown as 0. Reports made here cover ad performance and attribution.' },
          ],
        },
        {
          id: '4.3',
          title: 'Send or withdraw',
          content: [
            { type: 'instructions', items: [
              { text: 'Open a report. If it says “Published”, press “Send to client”. It goes to the active client approvers. Links are shown once.' },
              { text: 'To send it again, press “Send again”; the old links stop working. Use “Copy link” for anyone marked as not emailed.' },
              { text: 'Press “Withdraw” and confirm to take a published report back. The status becomes “Withdrawn”, every client link stops working, and the report cannot be published again. You need permission to manage members.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'Send refused?', body: 'The report must be published, the client must be active, the approval portal must be on, and the client needs at least one approver to receive it.' },
          ],
        },
      ],
    },
  ],
};
