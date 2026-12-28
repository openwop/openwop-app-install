/**
 * Tutorial: Campaign Studio — Campaign Briefs (the `/campaign-brief` page, Briefs tab).
 *
 * One of the per-section Campaign Studio tutorials: each teaches one page, so the
 * "Teach me this" hint on that page opens the tutorial for exactly that page.
 *
 * NARRATIVE ONLY: no phase carries a `chainId` and no step a `run`. The guided
 * walkthrough for a first brief is “Campaign Studio: Your First Brief”.
 *
 * Every “quoted” label is the page's own copy (`campaign-brief/i18n/en.ts`, or the
 * shared `common` table); `campaignTutorialLabels.test.ts` fails when one is renamed
 * there and not here. Mirrored in the backend seed (`seedTutorials.ts`).
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioBriefs: TutorialData = {
  id: 'campaign-studio-briefs',
  category: 'marketing',
  title: 'Campaign Studio: Campaign Briefs',
  description: 'Write a campaign brief section by section, check it, give it a core message and confirm it, so a campaign can be made from it.',
  hero: {
    title: 'Campaign Briefs',
    subtitle: 'Every field on the brief page, and what makes a brief ready',
  },
  goal: 'Learn to take a brief from a blank draft to Confirmed: fill each section, save and validate, approve a core message, and know where the brief becomes a campaign.',
  learningObjectives: [
    'Create a brief, by hand or from a web page or document',
    'Fill in Product, Audience, Channels, Messaging, Offer and Plan',
    'Tell a draft from a saved brief, and fix what validation reports',
    'Get a core message and confirm the brief',
    'Rename, duplicate and delete briefs safely',
  ],
  prerequisites: [
    'The feature “Personas & Campaign Brief” turned on by a workspace admin (it is off by default)',
    'An organization (a client) to put the brief in; a workspace owner creates organizations',
    'An AI provider connected, to generate the core message',
    'Permission to edit that organization; without it the page shows an error when you save',
  ],
  estimatedMinutes: 20,
  difficulty: 'beginner',
  surfaces: ['/campaign-brief', '/campaign-brief?tab=briefs', '/campaign-studio/campaigns/*/brief'],
  phases: [
    {
      number: 1,
      title: 'Create a brief',
      goal: 'Start a brief and, if you have one, let a source fill in the first draft.',
      outcome: 'A brief exists with the status Draft.',
      steps: [
        {
          id: '1.1',
          title: 'Start a new brief',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu. Under “Library”, press “Personas”, then press the “Briefs” tab.' },
              { text: 'If your menu shows Campaign Briefs instead of Campaign Studio, open that. You land on the “Briefs” tab.' },
              { text: 'Press “New brief”. With more than three briefs, a search box and a status filter above the list help you find an existing one.' },
              { text: 'Choose the “Organization” and type a “Campaign name”. Both are required. “Product” can wait.' },
              { text: 'If the dialog offers “Start with this client\'s usual setup”, leave the brand and persona ticked to reuse them, or untick what this campaign should not use.' },
              { text: 'Press “Create”. The brief opens with the status “Draft” and every channel switched off.' },
            ] },
            { type: 'callout', variant: 'info', title: 'No organization yet?', body: 'Briefs and personas belong to an organization. If the page says “No organization yet”, ask a workspace owner to create one, then come back.' },
            { type: 'callout', variant: 'tip', title: 'The quicker route', body: 'On the Campaign Studio home, “New campaign” creates a brief and its campaign together and opens this same editor on the campaign’s Brief step.' },
          ],
        },
        {
          id: '1.2',
          title: 'Start from a web page or a document',
          content: [
            { type: 'prose', text: 'A source saves typing. The app reads it and proposes personas, a product summary and competitors. Nothing is applied until you tick it.' },
            { type: 'instructions', items: [
              { text: 'In “Start from a source”, set “Source” to “Web page” or “Document”.' },
              { text: 'Enter the “Web address” (it must start with https:// or http://), or choose a file of up to 32 MB.' },
              { text: 'Press “Read and propose”. “Last read” shows “Reading” and then “Done”.' },
              { text: 'Tick the proposals you want under “Personas”, “Product summary” and “Competitors”. All start unticked.' },
              { text: 'Press the Apply button. The editor reopens with the new content.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Two things to know before applying', body: 'A ticked product summary replaces the product description you already have. And proposals cannot be applied over unsaved edits: save or discard your changes to the brief first. Applying counts as a content change, so a confirmed brief returns to “Draft”. If the read fails, check the address or the file and press “Read and propose” again.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Fill in the sections',
      description: 'The brief is one long page. The section list beside the form and the Back and Next buttons only move you around; no section is locked.',
      goal: 'Give the brief everything generation will use.',
      outcome: 'Product, audience, channels, messaging and plan are filled in.',
      steps: [
        {
          id: '2.1',
          title: 'Product',
          content: [
            { type: 'instructions', items: [
              { text: 'Fill in “Objective”, “Product”, “Product description” and “Industry / vertical”.' },
              { text: 'Leave “Buying stage for this campaign” on its first option to use each persona’s own stage, or pick one stage for the whole campaign.' },
              { text: 'Choose a “Brand” so copy follows its voice and rules, or leave “No brand”. “Edit in Library” opens the brand page.' },
              { text: 'Choose a “Knowledge collection” if copy should be grounded in your documents. Research needs one. Workspace admins add documents with “Manage source documents”.' },
              { text: 'Set “Knowledge grounding”: “Best effort (ground when possible)”, “Strict (fail instead of guessing)” or “Off (no knowledge retrieval)”.' },
              { text: 'List rivals in “Competitors (comma-separated)”. The first 10 are kept, and each is cut to 80 characters.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Strict needs a collection', body: 'With strict grounding and no knowledge collection, validation fails: no claim can be checked against a source.' },
          ],
        },
        {
          id: '2.2',
          title: 'Audience and channels',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Audience”, tick the personas this campaign speaks to. At least one is required.' },
              { text: 'No suitable persona? Press “Add a persona”, give it a “Persona name” and a “Role / title”, and press “Add persona”. It is added and ticked for this brief. Press “Save” to keep it on the brief.' },
              { text: 'Under “Channels”, tick what the campaign should produce: “Landing page”, “Ad variants”, “Email sequence”, “Creative briefs”, “Social posts” or “Text messages (SMS)”. At least one is required.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'A quick persona is only a start', body: 'A persona added here has a name and a role. Add its pain points, objections and wording on the “Personas” tab; see the tutorial on personas and research.' },
          ],
        },
        {
          id: '2.3',
          title: 'Messaging and the offer',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Messaging”, write the “Primary value proposition” (required), the “Proof points” (one per line), the “CTA strategy” and, if the brand voice should bend for this campaign, a “Tone override”.' },
              { text: 'Under “Offer”, fill in only the terms that are real: “Promise”, “Price”, “Price currency”, “Price note”, “Guarantee”, “Deadline”, “Why act now” and “Risk reversal”.' },
              { text: 'Press “Add a bonus” for each bonus, up to 10. A bonus value needs a price first, because it uses the price currency.' },
              { text: 'Check three pairs before saving: a price needs a currency, a price note without a price is dropped, and a bonus value without a bonus name is dropped.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Copy states only what the offer says', body: 'With an offer set, generated copy states only its terms. With no offer, copy names no price, bonus or guarantee. Enter money as you would write it, such as 499.00; use whole numbers for currencies without cents.' },
          ],
        },
        {
          id: '2.4',
          title: 'Plan and tracking',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Plan & tracking”, enter the “Total budget” and its “Currency (ISO code)”, a three-letter code such as USD or EUR.' },
              { text: 'Fill in “UTM source”, “UTM medium” and “UTM campaign” so visits can be traced back to this campaign. “UTM term” and “UTM content” are optional. Each value can be up to 120 characters; a longer one stops the save. An empty “UTM campaign” is filled in with the brief’s id when you publish.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Budget per channel is read-only here', body: 'If the brief carries a per-channel plan, this section shows it. It cannot be edited on this page.' },
          ],
        },
        {
          id: '2.5',
          title: 'Read the review',
          content: [
            { type: 'prose', text: 'The last stop in the section list, “Check and confirm”, opens the section “Review — what generation will use”. It the brief as a row of chips. Read it before you generate anything.' },
            { type: 'checklist', items: [
              { label: 'Brand: “Brand bound”, or “No brand — voice/guardrails off”' },
              { label: 'Personas: a count, or “No personas”' },
              { label: 'Knowledge: “Knowledge base bound”, or “No knowledge base — ungrounded”' },
              { label: 'Offer: “Offer set: copy states only its terms”, or “No offer: copy names no price, bonus or guarantee”' },
            ] },
            { type: 'callout', variant: 'info', title: 'The knowledge chip shows the saved brief', body: 'It does not reflect a collection you picked but have not saved yet. Save, then read it again.' },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Save and validate',
      goal: 'Apply your edits to the brief and clear every issue.',
      outcome: 'Validation says the brief is ready to generate.',
      steps: [
        {
          id: '3.1',
          title: 'Drafts and saving',
          content: [
            { type: 'prose', text: 'Your edits are kept as a draft a moment after you stop typing. The draft is stored with the brief: there is only one, and anyone who can open the brief sees it. The brief itself changes only when you press “Save”.' },
            { type: 'instructions', items: [
              { text: 'Watch the line at the bottom of the editor. It reads “Unsaved changes”, then “Saving draft…”, then says when the draft was saved and reminds you to save.' },
              { text: 'A saved draft is not a saved brief. If the line says the draft could not be saved, press “Save” or edit again.' },
              { text: 'Press “Save” at the top. The page confirms with “Brief saved.” and the line reads “No unsaved changes”.' },
              { text: 'If you come back to a brief with a draft, a notice offers “Discard draft”. If the brief changed after your draft was kept, the draft is held back and you can press “Load my draft”.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Saving a content change resets the status', body: 'Changing the content of a validated or confirmed brief returns it to “Draft”, raises its revision and marks its core message as out of date. Changes to UTM values alone do not.' },
          ],
        },
        {
          id: '3.2',
          title: 'Validate',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Validate”. With unsaved edits the button reads “Save & validate” and saves first.' },
              { text: 'If issues are listed, follow each link to its section, fix it, and validate again.' },
              { text: 'Read anything under “Worth checking before you generate:”. These are warnings, not blockers.' },
            ] },
            { type: 'checklist', items: [
              { label: 'A campaign name' },
              { label: 'A product' },
              { label: 'At least one persona' },
              { label: 'A primary value proposition' },
              { label: 'At least one channel' },
              { label: 'A knowledge collection, if grounding is strict' },
            ] },
            { type: 'callout', variant: 'info', title: 'Validating does not change the status chip', body: 'The chip stays “Draft” after a clean validation. It becomes “Validated” when a core message is saved or approved on a brief that passes these checks.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Core message and confirmation',
      description: 'The core message is the one argument every channel repeats: a headline, a supporting statement, proof points, a call to action and a tone.',
      goal: 'Give the brief a core message and confirm it.',
      outcome: 'The brief shows the status Confirmed.',
      steps: [
        {
          id: '4.1',
          title: 'Generate the core message',
          content: [
            { type: 'instructions', items: [
              { text: 'Above the Product section, find the notice “No core message yet.” and press “Generate with the Brief Strategist”. With unsaved edits it reads “Save and generate with the Brief Strategist”.' },
              { text: 'The main chat opens with a prepared message. Send it and let the Brief Strategist work.' },
              { text: 'Approve or reject the result on the card that appears in the chat.' },
              { text: 'If you return to the brief first, a notice says a new core message is waiting for your approval. Workspace admins can press “Review it” there; everyone else approves in the chat.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Nothing is saved until you approve', body: 'A generated core message is saved to the brief only when you approve it. Once a current core message exists, the generate button is gone: change it with “Edit”, or change the brief and generate again.' },
            { type: 'callout', variant: 'tip', title: 'Rather talk it through?', body: 'Save first, then press “Draft with the Strategist” in the panel beside the form and choose “Write the core message for this brief”. Unlike the main button, this panel does not save your edits for you.' },
          ],
        },
        {
          id: '4.2',
          title: 'Or write it yourself',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Write it yourself”, or “Edit” if a core message already exists.' },
              { text: 'Fill in “Headline”, “Supporting statement”, “Core message proof points”, “CTA” and “Tone”. All five are required.' },
              { text: 'Optionally add a “Secondary CTA” and up to 6 objections with “Add an objection”. An objection with only one half filled in is dropped when you save.' },
              { text: 'Press “Save core message”. The page confirms with “Core message saved”.' },
              { text: 'If the brief was already Confirmed, saving a new core message returns it to “Validated”. Confirm it again.' },
            ] },
          ],
        },
        {
          id: '4.3',
          title: 'Confirm the brief',
          content: [
            { type: 'prose', text: 'The card “Confirm this brief” appears only when the brief is Validated, its core message is current, no core message is waiting for review, and you have no unsaved edits.' },
            { type: 'instructions', items: [
              { text: 'Press “Confirm brief”. The page confirms with “Brief confirmed.” and the chip reads “Confirmed”.' },
            ] },
            { type: 'callout', variant: 'tip', title: 'No confirm card?', body: 'Fix every issue “Validate” reports and save. Then give the brief a fresh core message: generate it again, or press “Edit” and “Save core message”. A core message saved while the brief was incomplete does not count. The brief becomes “Validated” and the card appears.' },
          ],
        },
        {
          id: '4.4',
          title: 'Turn the brief into a campaign',
          content: [
            { type: 'prose', text: 'This page does not create the campaign. Campaign Studio or the Campaigns page does. Both need the feature “Campaign Studio — orchestration” turned on.' },
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio. Under “Briefs with no campaign yet”, press the brief’s name. Its draft campaign is created and opens at the Brief step.' },
              { text: 'If Campaigns is in your menu, you can instead open it and press “Finalize a brief”. That needs a brief whose core message is current.' },
              { text: 'Back on the brief, a chip in the header now names the campaign. Press it to open the campaign.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 5,
      title: 'Manage your briefs',
      goal: 'Keep the list tidy without losing work.',
      outcome: 'You can reuse a brief and know what deleting one costs.',
      steps: [
        {
          id: '5.1',
          title: 'Rename, duplicate and delete',
          content: [
            { type: 'instructions', items: [
              { text: 'Rename: press the pencil beside the name (“Rename brief”), type the new name and save. A rename counts as a content change: a confirmed brief returns to “Draft” and its core message must be generated or saved again.' },
              { text: 'Reuse: press “Save”, then “Duplicate”. You return to the list with a draft copy of the saved brief, with the word copy added to its name. The copy has no core message and no research.' },
              { text: 'Delete: press the bin on the brief’s row in the list and confirm “Delete this brief?”.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Deleting a brief that has a campaign', body: 'The campaign stays, but it loses its brief and can never be finalized again from it. Deleting also removes the brief’s core message and its research: quotes, ad angles and targeting packs. Hooks already in the hook bank stay. A duplicate keeps only the brief’s fields, so duplicate first only if those are what you need.' },
          ],
        },
        {
          id: '5.2',
          title: 'When something goes wrong',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Save is greyed out', desc: 'A budget, currency or offer value is invalid. Fix the field marked in red; drafts also pause until it is fixed.' },
              { label: 'The brand is not available', desc: 'The brand was removed or belongs to another client. Choose a listed brand or “No brand”, or reload to check again.' },
              { label: 'The saved collection is unavailable', desc: 'Choose another collection, or press “Clear knowledge collection”.' },
              { label: 'Collections did not load', desc: 'Press “Retry knowledge collections”. Your saved choice is unchanged.' },
              { label: 'The core message would not save', desc: 'The brief changed while you were editing. Your text is kept: copy what you need, cancel, and edit again.' },
              { label: 'A list did not load', desc: 'A failed load is not an empty list. Reload the page.' },
            ] },
          ],
        },
      ],
    },
  ],
};
