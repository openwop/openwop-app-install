/**
 * Tutorial: Campaign Studio — Tagged Links (`/campaign-intelligence`, the Tagged
 * links view).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-intel/i18n/en.ts` or `common`), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioTaggedLinks: TutorialData = {
  id: 'campaign-studio-tagged-links',
  category: 'marketing',
  title: 'Campaign Studio: Tagged Links',
  description: 'Build links whose visits can be traced to a campaign, set naming rules for them, check existing links, and fix names that do not match a campaign.',
  hero: {
    title: 'Tagged Links',
    subtitle: 'Consistent link labels, so every visit is counted for the right campaign',
  },
  goal: 'Learn to build a tagged link that follows your rules, set the rules, and use aliases so mislabelled links still count.',
  learningObjectives: [
    'Build and copy a tagged link',
    'Set naming rules',
    'Check a batch of existing links',
    'Add an alias for a campaign name that does not match',
  ],
  prerequisites: [
    'The feature “Campaign Intelligence” turned on by a workspace admin',
    'Permission to edit the organization, to save rules and aliases; without it you can still build and check links',
  ],
  estimatedMinutes: 8,
  difficulty: 'beginner',
  surfaces: ['/campaign-intelligence?view=links'],
  phases: [
    {
      number: 1,
      title: 'Build a link',
      goal: 'Make a link that follows your naming rules.',
      outcome: 'A tagged link on your clipboard.',
      steps: [
        {
          id: '1.1',
          title: 'Build and copy',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu and press “Cross-campaign intelligence” under “Library”. If your menu has no Campaign Studio entry, open Intelligence under Marketing.' },
              { text: 'Choose the “Tagged links” tab.' },
              { text: 'In “Build a tagged link”, enter the “Destination address”. It must start with https:// or http://.' },
              { text: 'Fill in “Source (utm_source)”, “Medium (utm_medium)” and “Campaign (utm_campaign)”. “Term (utm_term)” and “Content (utm_content)” are optional.' },
              { text: 'For “Campaign (utm_campaign)”, use the exact “UTM campaign” value set on the campaign’s brief. Any other name counts toward no campaign until you add an alias (step 3.1).' },
              { text: 'Read the result under “Your tagged link”. It is checked as you type and says “Follows your rules” or how many problems it has.' },
              { text: 'Press “Copy tagged link”.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'Links are not saved', body: 'The page builds the link and checks it; it does not keep a list. Paste it where you need it. If the button reads “Copy anyway”, the link breaks a rule: fix it, because an ad whose link breaks a rule is not published. If it reads “Copy without checking”, the check failed: press “Retry” first. Labels already on the address you pasted are kept, and the page lists them; edit the address to change one.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Naming rules',
      goal: 'Decide what a valid link looks like for this client.',
      outcome: 'Rules that every new link is checked against.',
      steps: [
        {
          id: '2.1',
          title: 'Set the rules',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Naming rules”, edit “Allowed sources” and “Allowed mediums”. Separate values with commas. Leave a box empty to allow any value.' },
              { text: 'Tick what is mandatory under “Labels every link must have”.' },
              { text: 'Leave “Values must be lowercase” ticked unless you have a reason not to.' },
              { text: 'Press “Save”. It becomes available once you change a rule, and the page then says “Naming rules saved.”.' },
            ] },
            { type: 'callout', variant: 'info', title: 'If someone else changed the rules', body: 'The page will not save over a newer version. Press “Discard my edits and load the current rules”, then make your change again.' },
          ],
        },
        {
          id: '2.2',
          title: 'Check links you already use',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Check existing links”, paste up to 100 links, one per line.' },
              { text: 'Press “Check links” and read which links have problems, and why.' },
              { text: 'After you change the rules, press “Check links” again: the page says when a result is from the old rules.' },
            ] },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Aliases',
      description: 'An alias tells the app that a campaign name used on a link means one of your campaigns, so conversions from those links count toward it. It does not change the link or any past visit.',
      goal: 'Count conversions from links whose campaign name does not match.',
      outcome: 'Unmatched names are tied to the right campaign.',
      steps: [
        {
          id: '3.1',
          title: 'Add an alias',
          content: [
            { type: 'instructions', items: [
              { text: 'In “Aliases”, press “Add an alias”. When the list “Names on conversions that match no campaign” is shown, you can instead press “Add alias” beside a name in it.' },
              { text: 'Enter “Campaign name on the link” exactly as it appears after utm_campaign= in the link, including capital letters. A campaign’s own name is refused.' },
              { text: 'Choose the campaign in “Count it toward”.' },
              { text: 'Press “Add alias”.' },
              { text: 'Use “Change” to correct an alias later. “Remove” asks you to confirm; its conversions go back to matching no campaign.' },
            ] },
          ],
        },
      ],
    },
  ],
};
