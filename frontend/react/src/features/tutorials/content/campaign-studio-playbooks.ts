/**
 * Tutorial: Campaign Studio — Playbooks (`/campaign-playbooks`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-playbooks/i18n/en.ts`), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioPlaybooks: TutorialData = {
  id: 'campaign-studio-playbooks',
  category: 'marketing',
  title: 'Campaign Studio: Playbooks',
  description: 'Publish a campaign method as a numbered version, see which client runs which version, and upgrade clients ring by ring with an approved plan.',
  hero: {
    title: 'Playbooks',
    subtitle: 'Publish once, upgrade clients in stages, roll back if it goes wrong',
  },
  goal: 'Learn what the Playbooks page does (publishing, rings, planned upgrades, roll back) and which playbook jobs are not on this page.',
  learningObjectives: [
    'Publish a draft as a new version',
    'Put clients in rollout rings',
    'Preview an upgrade and request approval',
    'Upgrade a ring, move to the next, and roll a client back',
  ],
  prerequisites: [
    'The features “Campaign playbooks” and “Campaign operations” turned on by a workspace admin (both are off by default); if either is off the page says “Playbooks is not turned on”',
    'An agency admin: other people see a failed load on this page',
    'A playbook with at least one published version (the first version is published through the API, not here), installed for at least one client',
  ],
  estimatedMinutes: 12,
  difficulty: 'advanced',
  surfaces: ['/campaign-playbooks'],
  phases: [
    {
      number: 1,
      title: 'What this page covers',
      goal: 'Know what you can and cannot do here before you start.',
      outcome: 'No time lost looking for a button that does not exist.',
      steps: [
        {
          id: '1.1',
          title: 'On this page, and not on it',
          content: [
            { type: 'feature-grid', items: [
              { label: 'On this page', desc: 'Publishing a draft as a version, setting each client’s ring, planning and requesting an upgrade, upgrading, moving rings and rolling back.' },
              { label: 'Not on this page', desc: 'Writing or editing a draft, installing a playbook for a client, and choosing which values a client may change. Those are done through the API today.' },
              { label: 'Somewhere else', desc: 'Approving an upgrade happens in Chat, on the “Reviews” tab of the side panel, by another agency admin.' },
            ] },
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu and press “Playbooks” under “Library”. If your menu has no Campaign Studio entry, press Playbooks under Marketing.' },
              { text: 'Choose a playbook in “Playbook”. The first is selected for you.' },
              { text: 'Read “Versions”: each “Version”, when it was “Published” and “What changed”.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Publish a version',
      goal: 'Freeze the current draft as a version.',
      outcome: 'A new version is listed. No client has changed.',
      steps: [
        {
          id: '2.1',
          title: 'Review and publish the draft',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Draft”, press “Review draft”.' },
              { text: 'Read “Title”, “What changed”, “Last saved”, “Holds” and “Latest published version”.' },
              { text: 'Check “Version to publish”. The next number is filled in; it must be three numbers, such as 1.2.0, newer than the latest published version.' },
              { text: 'Press “Publish version” and confirm. If it is refused, the number is already published or not newer: type a higher one.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A published version can never be changed', body: 'The draft is frozen as that version. Publishing changes no client: a version reaches clients only through a rollout that someone approves.' },
            { type: 'callout', variant: 'tip', title: 'Write what changed first', body: 'If the draft does not say what changed, whoever approves a rollout will see an empty note. After publishing, pick the new version yourself in “Upgrade to”; the page does not select it for you.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Rings and upgrades',
      description: 'A ring decides when a client gets an upgrade. Risky changes reach a few clients first.',
      goal: 'Plan an upgrade and get it approved.',
      outcome: 'An upgrade waiting for approval.',
      steps: [
        {
          id: '3.1',
          title: 'Put clients in rings',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Clients”, read each client’s “Version” and “State”: “As installed”, “Changed since install” or “Deleted”.' },
              { text: 'Set each client’s ring: “First”, “Early”, “Everyone else” or “Held”. It saves as soon as you choose.' },
              { text: 'Set rings before you request an upgrade. An upgrade keeps the rings it was requested with: changing one later does not move the client in that upgrade.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Held clients are skipped', body: 'A client set to “Held” is skipped by every rollout until you move it to another ring. Do not hold a client while an upgrade that includes it waits for approval: the approval then fails and the request is closed.' },
          ],
        },
        {
          id: '3.2',
          title: 'Preview the plan',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Plan an upgrade”, choose the version in “Upgrade to”.' },
              { text: 'Leave “Everyone, one ring at a time” ticked, or untick it and tick clients under “Clients to upgrade”.' },
              { text: 'Press “Preview the plan”. If it is greyed out, every client is already on that version or held: choose a newer version in “Upgrade to”.' },
              { text: 'Read each client’s “Readiness”, “Changes” and “Needs attention”.' },
            ] },
            { type: 'feature-grid', items: [
              { label: 'Ready', desc: 'The upgrade applies cleanly.' },
              { label: 'Changed by the client', desc: 'The client’s copy was edited after install. Upgrading replaces those edits, and asks you first. If “State” says “Deleted”, the copy is gone: the playbook must be installed again and cannot be upgraded.' },
              { label: 'Needs new values', desc: 'The client’s values do not fit the new version. This page has no field to supply new ones, so this client cannot be upgraded here.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'One stuck client blocks its whole ring', body: 'A ring moves on only when every client in it is upgraded or rolled back. Before you request approval, set any client that needs new values, or whose copy was deleted, to “Held”, then preview again.' },
          ],
        },
        {
          id: '3.3',
          title: 'Request approval',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Request approval”. It is available once a plan is shown; changing the version or the clients clears the plan.' },
              { text: 'The page confirms that it was sent for approval. Another agency admin approves it in Chat, on the “Reviews” tab. If you are the only agency admin, you can approve it yourself.' },
              { text: 'Until then the upgrade shows “Waiting for approval”. If it shows “Declined” or “Closed”, preview and request again.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Run the upgrade',
      goal: 'Upgrade clients ring by ring and undo a bad one.',
      outcome: 'Every ring is upgraded, or the affected clients are rolled back.',
      steps: [
        {
          id: '4.1',
          title: 'Upgrade a ring and move on',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Upgrades”, on an approved upgrade, press “Upgrade this ring”. Only clients that are ready are upgraded.' },
              { text: 'To upgrade one client, press “Upgrade” on its row. For a client marked “Changed by the client”, confirm with “Replace and upgrade”.' },
              { text: 'When every client in the ring is upgraded or rolled back, press “Move to the next ring”.' },
              { text: 'After the last ring, press “Move to the next ring” once more. The upgrade then shows “Finished”.' },
              { text: 'If you picked the clients yourself, there are no ring buttons: press “Upgrade” on each row. That upgrade stays “Approved” and never shows “Finished”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Rings wait', body: 'By default the first ring must run for 48 hours and the early ring for 72 hours before the next opens. The wait starts from the last upgrade or roll back in the ring, and rings with no clients are skipped. A client in a ring that is not open yet cannot be upgraded. A refusal may call the first ring the canary ring and the wait soaking.' },
          ],
        },
        {
          id: '4.2',
          title: 'Stopped upgrades and roll back',
          content: [
            { type: 'instructions', items: [
              { text: 'Nothing stops by itself. When you press “Move to the next ring”, the app checks for failed runs of the new version. If it finds any, the upgrade shows “Stopped” and names the clients.' },
              { text: 'Press “Roll back” on an upgraded client to return it to its earlier version.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Roll back has no confirmation', body: 'It acts as soon as you press it. The client then shows “Rolled back”.' },
          ],
        },
      ],
    },
  ],
};
