/**
 * Tutorial: Campaign Studio — The Campaign Plan Editor
 * (`/campaign-studio/plans/:canvasId`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the editor's own
 * copy (`campaign-studio/i18n/en.ts`, the shared `canvas` and `documents` tables,
 * or `campaign-orchestration/i18n/en.ts` for the Plans section), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioPlanEditor: TutorialData = {
  id: 'campaign-studio-plan-editor',
  category: 'marketing',
  title: 'Campaign Studio: The Campaign Plan Editor',
  description: 'Lay out a campaign plan as channels, funnel stages and content assets, save versions of it, and link it to a campaign.',
  hero: {
    title: 'The Campaign Plan Editor',
    subtitle: 'Channels, funnel stages and assets in one plan',
  },
  goal: 'Learn to create a plan, edit its three parts, save and restore versions, and connect the plan to the campaign it belongs to.',
  learningObjectives: [
    'Create, open and rename a campaign plan',
    'Add and edit channels, funnel stages and assets',
    'Save, and restore an earlier version',
    'Link a plan to a campaign and unlink it',
  ],
  prerequisites: [
    'The feature “Campaign plans (canvas)” turned on (it is on by default)',
    'Documents turned on, to create a plan by hand',
    'Permission to edit; without it the plan opens for viewing only',
  ],
  estimatedMinutes: 10,
  difficulty: 'intermediate',
  surfaces: ['/campaign-studio/plans'],
  phases: [
    {
      number: 1,
      title: 'Get a plan',
      goal: 'Open a plan in the editor.',
      outcome: 'The editor is open on your plan.',
      steps: [
        {
          id: '1.1',
          title: 'Create one from Documents',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Documents from the Workspace section of the menu and press “New document”.' },
              { text: 'Under “Design”, choose “Campaign plan”.' },
              { text: 'Enter a “Name” and press “Create and open”. The plan opens with one email channel called “New channel”.' },
              { text: 'To come back to a plan later, open Documents and click it. Plans are listed there with your other documents.' },
            ] },
          ],
        },
        {
          id: '1.2',
          title: 'Or open one made in chat or linked to a campaign',
          content: [
            { type: 'instructions', items: [
              { text: 'In chat, ask the Campaign Planner for a campaign. On the campaign card in its reply, press “Open in editor”.' },
              { text: 'On a campaign’s Plan step, the “Plans” section lists the plans linked to it. Press “Open plan”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Asked to pick a workspace?', body: 'If you belong to several workspaces, the editor may ask which one the plan is in. Press the button for the right workspace.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Edit the plan',
      description: 'The left side adds things. The board in the middle draws the funnel stages only. The “Outline” lists every channel, stage and asset: click one there to edit it in “Properties” on the right.',
      goal: 'Describe the campaign as channels, stages and assets.',
      outcome: 'A plan with a goal, an audience and at least one of each part.',
      steps: [
        {
          id: '2.1',
          title: 'Objective and audience',
          content: [
            { type: 'instructions', items: [
              { text: 'To rename the plan, edit the name at the left of the toolbar.' },
              { text: 'Click an empty area so nothing is selected.' },
              { text: 'In “Properties”, fill in “Objective” and “Audience”.' },
            ] },
          ],
        },
        {
          id: '2.2',
          title: 'Channels, funnel stages and assets',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Channels”, press “Channel”. Fill in “Channel name” and “Type” (both required), and optionally “Tactic” and “Budget”.' },
              { text: 'Under “Funnel”, press “Funnel stage”. Choose the “Stage” (required), write a “Description” and list “KPIs (one per line)”, up to 8.' },
              { text: 'Under “Assets”, press “Asset”. In “Channel”, type the channel’s name exactly as it appears in its “Channel name”. Then fill in “Format”, “Headline”, “Body” and “Call to action”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'A new plan’s board looks empty', body: 'The board shows “No funnel stages yet — add one to map the journey.” until you add a stage. Your channel is still there: find it in the “Outline”.' },
            { type: 'callout', variant: 'info', title: 'Limits', body: 'A plan holds up to 40 channels, 12 funnel stages and 60 assets. An add button greys out at its limit, and the last channel cannot be deleted.' },
          ],
        },
        {
          id: '2.3',
          title: 'Arrange and switch views',
          content: [
            { type: 'instructions', items: [
              { text: 'Select an item in the “Outline”. In “Properties”, the arrow icons “Move up” and “Move down” reorder it and the copy icon “Duplicate component” copies it. Hover over an icon to see its name.' },
              { text: 'Press “Delete element” below the fields to remove the item.' },
              { text: 'Made a mistake? Press the “Undo” icon in the toolbar, or “Redo” to bring the change back.' },
              { text: 'In the board view, drag a stage card, or select it and nudge it with the arrow keys.' },
              { text: 'Use the view button to switch between the board and a read-only rendering of the whole plan. The button names the view you are in: “Graph” for the board, “Edit” for the read-only view. In either view you edit in “Properties”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Connections follow the order', body: 'The lines between stages follow their order in the list. They cannot be drawn or deleted by hand; reorder the stages instead.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Save and restore',
      goal: 'Keep your work and get an old version back.',
      outcome: 'Your plan is saved and you can undo a bad change.',
      steps: [
        {
          id: '3.1',
          title: 'Save',
          content: [
            { type: 'instructions', items: [
              { text: 'While you have changes, the toolbar shows “Unsaved”. Press “Save”.' },
              { text: 'When the save lands, “Unsaved” disappears and the version number goes up.' },
              { text: 'If a message says the plan was saved with reference warnings, it is saved, but an asset names a channel that does not exist. Correct the asset’s “Channel” and save again.' },
              { text: 'If an error appears and “Unsaved” stays, fix what the message names (for example more than 8 KPIs on a stage) and press “Save” again.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'If the plan changed elsewhere', body: 'The editor refuses to save over someone else’s newer version. “Reload latest” loads theirs and discards your unsaved edits, so copy anything you need first. Leaving the editor by a link or the back button also drops unsaved edits without asking: save before you leave.' },
          ],
        },
        {
          id: '3.2',
          title: 'Restore a version',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Save” first: restoring discards unsaved edits.' },
              { text: 'Press “History”. On a narrow window it is under “More actions”.' },
              { text: 'Press “What changed?” on a version to compare it.' },
              { text: 'Press “Restore” on the version you want, then “Restore” again to confirm. The old version becomes a new, latest version, and the editor confirms with “Version restored.”.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Link the plan to a campaign',
      description: 'A linked plan shows on its campaign’s Plan step. The link controls appear when the campaign list is turned on and you may edit the plan; otherwise you see only the chip.',
      goal: 'Connect the plan to the campaign it describes.',
      outcome: 'The toolbar chip names the campaign.',
      steps: [
        {
          id: '4.1',
          title: 'Link, move or unlink',
          content: [
            { type: 'instructions', items: [
              { text: 'When the chip reads “Not in a campaign”, press “Link to a campaign”.' },
              { text: 'Choose the “Campaign” and press “Link plan”. Archived campaigns are not offered.' },
              { text: 'The chip now reads “Part of” and the campaign’s name. Save your work, then press the chip to open that campaign.' },
              { text: 'Press “Change” to move the plan to another campaign.' },
              { text: 'Press “Unlink” and confirm to detach it. The plan and the campaign are both kept.' },
            ] },
            { type: 'callout', variant: 'info', title: 'From the campaign side', body: 'On a campaign’s Plan step, press “Link a plan”, choose the “Plan” and press “Link plan”. A plan belongs to one campaign: linking one that is already in another campaign moves it.' },
          ],
        },
        {
          id: '4.2',
          title: 'Delete a plan',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Delete campaign” in the toolbar and confirm.' },
              { text: 'The message says “Campaign deleted.”, and you land on the app’s home page.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'The button deletes the plan, not the campaign', body: 'Despite its label, this removes this plan and its version history for good. The campaign it was linked to is not deleted.' },
          ],
        },
      ],
    },
  ],
};
