/**
 * Tutorial: Campaign Studio — Brand & Guardrails (`/brand`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`brand/i18n/en.ts` or `common`), pinned by `campaignTutorialLabels.test.ts`.
 * Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioBrand: TutorialData = {
  id: 'campaign-studio-brand',
  category: 'marketing',
  title: 'Campaign Studio: Brand & Guardrails',
  description: 'Define how a brand sounds and looks, set the rules copy must follow, check a draft against them, and decide when an ad is held for approval.',
  hero: {
    title: 'Brand & Guardrails',
    subtitle: 'Define the voice once; every campaign is written and checked against it',
  },
  goal: 'Learn to create a brand, write its voice and phrase rules, set per-channel and visual rules, read a compliance score, and control who may edit.',
  learningObjectives: [
    'Create a brand and describe its voice',
    'Set approved and banned phrases and per-channel rules',
    'Check a draft and read its score',
    'Import rules from a website or a brand guide',
    'Set visual rules, the edit lock and when ads are held',
  ],
  prerequisites: [
    'An organization for the brand to belong to',
    'Permission to edit that organization',
    'For “Governance” and “Visual rules”: an org admin, or the brand’s creator while its “Edit lock” is “Anyone with write access”',
  ],
  estimatedMinutes: 15,
  difficulty: 'beginner',
  surfaces: ['/brand'],
  phases: [
    {
      number: 1,
      title: 'Create a brand',
      goal: 'Describe the brand so writers and checks can use it.',
      outcome: 'A brand with a voice, key phrases and positioning.',
      steps: [
        {
          id: '1.1',
          title: 'Identity and voice',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Brand from the Marketing section of the menu, or press the “Brand” card under “Library” on the Campaign Studio home.' },
              { text: 'Press “New brand”, or “Create a brand” if there are none yet. If the page says “No organization yet”, an organization must be created first.' },
              { text: 'Under “Identity”, choose the “Organization” and enter the “Brand name”. Both are required. Add a “Description”.' },
              { text: 'Under “Voice”, describe the “Voice” in a few words, and set “Formality” from “Very casual” to “Very formal”.' },
              { text: 'In “Writing guidelines”, say how the brand should write. AI writers apply this to tone and wording only.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Parent brands', body: 'If you choose a “Parent brand”, this brand adds the parent’s banned phrases to its own, and “Check a draft” applies them. Voice, positioning and visual rules are not inherited. The field shows only when the organization has another active brand.' },
          ],
        },
        {
          id: '1.2',
          title: 'Phrases and positioning',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Key phrases”, list “Approved phrases” (taglines and claims to reach for first) and “Banned phrases”, one per line.' },
              { text: 'Under “Positioning”, write the “Tagline” and the “Elevator pitch”.' },
              { text: 'Press “Save”. The dialog closes and the brand appears in the list; no other message is shown.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Long text is cut without warning', body: 'The name, tagline and a channel tone hold 160 characters. The description, voice, guidelines and pitch hold 4,000. Each phrase list holds 100 entries, and each phrase 400 characters. Anything beyond that is dropped when you save.' },
          ],
        },
        {
          id: '1.3',
          title: 'Rules per channel',
          content: [
            { type: 'instructions', items: [
              { text: 'Edit the brand and find “Per-channel rules”.' },
              { text: 'Press “Add channel rule”, choose the “Channel”, and set its “Tone” and “Max length”.' },
              { text: 'Add a rule for each channel that should differ from the brand voice. Each channel can have one rule. To remove a rule, press the bin beside it.' },
              { text: 'Press “Save”. Channel rules are part of the editor and are lost if you close it without saving.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Check a draft',
      goal: 'See which rules a piece of copy breaks, and where.',
      outcome: 'You can read a compliance score and fix what lowered it.',
      steps: [
        {
          id: '2.1',
          title: 'Run a check',
          content: [
            { type: 'instructions', items: [
              { text: 'If you have several brands, pick one in the “Brand” list at the top of the page first. Pressing a brand under “All brands” opens its editor instead.' },
              { text: 'Press “Check a draft”.' },
              { text: 'Paste the copy into “Text to check”, up to 20,000 characters.' },
              { text: 'Optionally choose a “Channel” to apply that channel’s rules too.' },
              { text: 'Press “Check”. Nothing is saved.' },
            ] },
          ],
        },
        {
          id: '2.2',
          title: 'Read the score',
          content: [
            { type: 'prose', text: 'The result says “Passes” or “Does not pass” with a score out of 100. A draft passes at 70 or more with no banned phrase. Each match is marked in your text. A draft that is only too long scores 75 and still passes, so read the list as well as the verdict.' },
            { type: 'feature-grid', items: [
              { label: 'Banned', desc: 'A banned phrase, from this brand or, marked “Banned by a parent brand”, from its parent. The score cannot go above 30.' },
              { label: 'Avoid', desc: 'A phrase to avoid, for the brand or, marked “Avoid on this channel”, for one channel. 8 points each. The editor has no field for these: brand-wide ones arrive through “Import rules” as “Phrase to avoid”.' },
              { label: 'Too casual', desc: 'Casual words in a brand set to “Formal” or “Very formal”, from a short fixed list of English words. 6 points a word, up to 20.' },
              { label: 'Too long', desc: 'Over the channel’s length limit. 25 points.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What the check does not judge', body: 'It looks for banned and avoided phrases, casual words and length. It does not judge tone or whether a claim is accurate.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Import rules',
      goal: 'Start from an existing website or brand guide.',
      outcome: 'Proposed rules reviewed and accepted into the brand.',
      steps: [
        {
          id: '3.1',
          title: 'Find and accept rules',
          content: [
            { type: 'instructions', items: [
              { text: 'If you have several brands, pick one in the “Brand” list at the top of the page first. Then press “Import rules”.' },
              { text: 'Set “Read from” to “A website” and enter the “Website address”, or to “A guide file” and choose a file of up to 10 MB.' },
              { text: 'Press “Find rules”. If it says no AI is available to read the source, connect an AI provider and try again.' },
              { text: 'Under “Waiting for review”, press “Accept” or “Reject” on each proposed rule.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Accepting saves at once', body: 'An accepted rule is written to the brand immediately. An accepted voice, formality, tagline, elevator pitch or competitive frame replaces the current value; phrases and guidelines are added to what is there. Read each one before accepting. The button that accepts all of them shows when more than one rule is waiting, and stops at the first rule that fails to save.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Looks, locks and holds',
      goal: 'Control how ads must look, who may edit the brand and when an ad waits.',
      outcome: 'The brand is protected and ads are held on your terms.',
      steps: [
        {
          id: '4.1',
          title: 'Visual rules',
          content: [
            { type: 'instructions', items: [
              { text: 'If you have several brands, pick one in the “Brand” list at the top of the page first. On the “Looks” card, press “Visual rules”.' },
              { text: 'Set whether “Every ad must show the logo” and the “Smallest logo width (pixels)”.' },
              { text: 'List the allowed text colours, background colours and fonts, and any required disclaimer.' },
              { text: 'To keep part of an ad clear for the logo, press “Add a logo area” and enter the four percentages. A brand can have up to 8.' },
              { text: 'Press “Save”. It stays greyed out while a field is invalid.' },
            ] },
          ],
        },
        {
          id: '4.2',
          title: 'Who may edit',
          content: [
            { type: 'instructions', items: [
              { text: 'Edit the brand and find “Governance”.' },
              { text: 'Set the “Edit lock”: “Anyone with write access”, “Creator + listed editors + org admins” or “Org admins only”.' },
              { text: 'With the middle option, tick the people under “Allowed editors”.' },
              { text: 'Press “Save”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'A lock is enforced on save', body: 'Someone who may not edit a locked brand can still open the editor; they are refused when they press save. The dialog says so at the top.' },
            { type: 'callout', variant: 'warning', title: 'You can lock yourself out', body: 'If you are not an org admin, you cannot undo a lock yourself, and “Org admins only” shuts you out of the brand entirely.' },
          ],
        },
        {
          id: '4.3',
          title: 'When ads are held',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Governance”, set “Hold ads for approval”: “Never on brand compliance”, “When the ad uses a banned phrase” or “When the compliance score is below a number”.' },
              { text: 'For the last option, set “Lowest score that may go out (0 to 100)”. Left blank, it is 60.' },
              { text: 'Press “Save”.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'This rule covers ads only', body: 'It applies to ads whose brief uses this brand. Pages, emails and social posts are not checked against it. The hold number is separate from the pass mark of 70 used by “Check a draft”.' },
          ],
        },
        {
          id: '4.4',
          title: 'History, conflicts and deleting',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Edit brand”, then press “Change history” near the bottom of the editor to open it. It shows who changed which rule.' },
              { text: 'To use your own typeface in exported ads, open “Ad fonts” in the editor, tick the box confirming you have the right to embed the font, and choose a TTF or OTF file of up to 2 MB. It uploads at once, without “Save”.' },
              { text: 'If saving says the brand changed since you opened it, close the editor, reload and make your edits again.' },
              { text: 'To delete, press the bin beside the brand in “All brands” and confirm “Delete this brand?”. With more than three brands, a search box and a status filter help you find one.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Deleting cannot be undone', body: 'Campaign assets that were written against the brand lose their brand reference.' },
          ],
        },
      ],
    },
  ],
};
