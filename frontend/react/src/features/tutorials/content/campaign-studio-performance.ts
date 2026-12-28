/**
 * Tutorial: Campaign Studio — Campaign Performance (`/campaign-performance`).
 *
 * NARRATIVE ONLY: no `chainId`, no `run`. Every “quoted” label is the page's own
 * copy (`campaign-connectors/i18n/en.ts`), pinned by
 * `campaignTutorialLabels.test.ts`. Mirrored in the backend seed.
 */
import type { TutorialData } from '../tutorialTypes.js';

export const campaignStudioPerformance: TutorialData = {
  id: 'campaign-studio-performance',
  category: 'marketing',
  title: 'Campaign Studio: Campaign Performance',
  description: 'Bring ad results into the app by live sync or a CSV export, read the figures honestly, and set up tracking pixels and the product feed.',
  hero: {
    title: 'Campaign Performance',
    subtitle: 'Get results in, then read spend, conversions and return',
  },
  goal: 'Learn the two ways results arrive (live sync and CSV import), what each figure means, and what to do when a sync does not run.',
  learningObjectives: [
    'Set up and run a live sync',
    'Import a CSV export safely',
    'Read the figures, including “Not reported”',
    'Fix a sync that does not run',
    'Set up tracking pixels and the product feed',
  ],
  prerequisites: [
    'The feature “Campaign Connectors & Performance” turned on by a workspace admin',
    'Permission to edit the organization, to import, sync or save settings',
    'For live sync: the ad platform signed in on the Connections page',
    'For the product feed: the feature “E-Commerce” turned on, with active products that have a price and an image',
  ],
  estimatedMinutes: 15,
  difficulty: 'intermediate',
  surfaces: ['/campaign-performance'],
  phases: [
    {
      number: 1,
      title: 'Live sync',
      description: 'Live sync reads results straight from the ad platform. Today it reads Meta and Google; other platforms come in by CSV.',
      goal: 'Read results from a connected ad platform.',
      outcome: 'A sync has run and the page shows figures.',
      steps: [
        {
          id: '1.1',
          title: 'Set what to sync',
          content: [
            { type: 'instructions', items: [
              { text: 'Open Campaign Studio from the Marketing section of the menu and press “Import and sync results” under “Library”. If your menu has no Campaign Studio entry, open Performance under Marketing.' },
              { text: 'With more than one client, set “Organization” first. Everything on the page is for that client.' },
              { text: 'Sign in to the ad platform on the Connections page. This page has no connect button.' },
              { text: 'In “Live sync settings”, choose the “Platform”.' },
              { text: 'Set “Campaigns to sync”: “Campaigns published from here”, or “Every campaign in the ad accounts”.' },
              { text: 'For every campaign in the accounts, fill in “Ad account ids”, separated by commas. An ad account can belong to one client only: one that another client uses is refused.' },
              { text: 'For Meta, optionally list what counts as a conversion in “Conversion action types”. Left empty, purchases, leads and completed registrations count.' },
              { text: 'Press “Save sync settings”. The next sync uses them.' },
            ] },
          ],
        },
        {
          id: '1.2',
          title: 'Sync now',
          content: [
            { type: 'instructions', items: [
              { text: 'Press the Sync button for the platform at the top of the page. It reads “Syncing…” while it works.' },
              { text: 'Read the result line: how many campaigns, how many new rows, how many updated and how many failed.' },
              { text: 'Read the sync status line below the figures for the last successful sync of each platform.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What one sync reads', body: 'A sync reads the 7 days ending yesterday. After a sync, the same organization and platform cannot sync again for 15 minutes.' },
          ],
        },
        {
          id: '1.3',
          title: 'Fill in older history',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Backfill history”, enter “Days to backfill”, from 1 to 90.' },
              { text: 'Press “Start backfill”. Each run covers about four weeks.' },
              { text: 'While days remain, the button reads “Continue backfill”. Press it until the page says the backfill has finished.' },
            ] },
          ],
        },
        {
          id: '1.4',
          title: 'When a sync does not run',
          content: [
            { type: 'feature-grid', items: [
              { label: 'Cooling down', desc: 'A sync ran in the last 15 minutes. Try again after the time shown.' },
              { label: 'No campaigns to sync', desc: 'Nothing has been published from here with a connected account. Publish ads first, switch to syncing every campaign in the ad accounts, or import a CSV.' },
              { label: 'No ad account set', desc: 'Account sync is on with no ids. Add them under “Live sync settings”.' },
              { label: 'Not connected', desc: 'Sign in to the ad platform on the Connections page, then sync again once the wait is over.' },
              { label: 'Rate limited or failing', desc: 'The platform is limiting requests or the sync failed. Fix the cause and sync again once the wait is over.' },
              { label: 'No Sync button for a platform', desc: 'That platform is not read live on this server. Import a CSV export instead.' },
            ] },
            { type: 'callout', variant: 'warning', title: 'A failed sync also starts the wait', body: 'The 15-minute wait starts when a sync is tried, not when it succeeds. After a failure, fix the cause and wait until 15 minutes after that try. Pressing Sync earlier only repeats the cooling-down message.' },
          ],
        },
      ],
    },
    {
      number: 2,
      title: 'Import a CSV',
      goal: 'Load an ad platform export without saving bad rows.',
      outcome: 'The export is imported and the figures include it.',
      steps: [
        {
          id: '2.1',
          title: 'Check the file first',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Import CSV”.' },
              { text: 'Choose a “File” of up to 1 MB, or paste into “CSV data”.' },
              { text: 'Set the “Export format” to the platform the file came from, or leave “Detect columns automatically”.' },
              { text: 'Set the “Default platform”. A Platform column in the file overrides it.' },
              { text: 'Press “Check file”. Nothing is saved yet.' },
            ] },
            { type: 'callout', variant: 'info', title: 'What the check tells you', body: 'How many rows are new, how many will replace rows already stored, and how many will be skipped, with the reason for each. “Columns read” shows how each column was understood.' },
          ],
        },
        {
          id: '2.2',
          title: 'Import',
          content: [
            { type: 'instructions', items: [
              { text: 'Press “Import”. It is offered only after a check that found rows to save.' },
              { text: 'The dialog closes and the page says how many rows were new, updated and skipped.' },
              { text: 'If you change the file or a setting, check it again; the earlier check is cleared.' },
            ] },
            { type: 'checklist', items: [
              { label: 'Every row needs a readable date; rows with a future date are skipped' },
              { label: 'Negative or unreadable numbers skip the row' },
              { label: 'A date such as 03/04 is read as month then day, with a warning' },
              { label: 'A file over 1 MB must be split into smaller date ranges' },
            ] },
          ],
        },
      ],
    },
    {
      number: 3,
      title: 'Read the figures',
      goal: 'Know what each number does and does not say.',
      outcome: 'You can explain the page to a client without overstating it.',
      steps: [
        {
          id: '3.1',
          title: 'Totals and the platform table',
          content: [
            { type: 'instructions', items: [
              { text: 'Read the cards: “Spend”, “Impressions”, “Clicks”, “Conversions”, “Revenue” and “ROAS”.' },
              { text: 'Read “By platform” for spend, clicks, conversions and ROAS per platform, and the line under it for how many records and which dates they cover.' },
            ] },
            { type: 'callout', variant: 'warning', title: '“Not reported” is not zero', body: 'It means no record supplied that figure. Records with no revenue are left out of ROAS; they are not counted as zero. When records use more than one currency, or name none, amounts show without a symbol and are not converted.' },
          ],
        },
      ],
    },
    {
      number: 4,
      title: 'Pixels and the product feed',
      goal: 'Set up the tracking and catalog pieces ad platforms need.',
      outcome: 'A pixel is saved and the feed has an address the platforms can fetch.',
      steps: [
        {
          id: '4.1',
          title: 'Tracking pixels',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Tracking pixels”, choose the “Platform” and enter the “Pixel ID”.' },
              { text: 'For Google Ads, also fill in “Google Ads customer id” and “Conversion actions”, one per line. Events without a line are not sent to Google.' },
              { text: 'Press “Save pixel”. It joins the list; no other message appears.' },
              { text: 'Read “Conversion delivery” for how sending went on each platform. When the page shows conversions queued, press “Dispatch to platforms” to send them now.' },
              { text: 'To remove a pixel, press “Delete” and confirm. Tracking for that platform stops at once.' },
            ] },
            { type: 'callout', variant: 'info', title: 'This section appears once there is data', body: 'The cards, the platform table and “Tracking pixels” show after the first records arrive. Sending conversions from the server is verified for Meta; other platforms show “Server-side sending not verified yet”.' },
          ],
        },
        {
          id: '4.2',
          title: 'Product feed',
          content: [
            { type: 'instructions', items: [
              { text: 'Under “Product feed”, tick “Publish the product feed”.' },
              { text: 'Press “Copy URL” and add that address as a scheduled fetch in the ad platform’s catalog tool.' },
              { text: 'Press “Show what is left out” to see products left out for a missing image, a missing price or an unsupported currency.' },
              { text: 'If the address leaks, press “Replace URL” and confirm. The old address stops working at once, so update it in the ad platform straight away.' },
            ] },
            { type: 'callout', variant: 'info', title: 'Sending changes directly', body: '“Send to Meta” and “Send to Google” push changes without waiting for a fetch. They can be pressed once the feed is published and the catalog id is saved, but until your server operator has verified them they only answer that sending is not verified yet. The feed address is the route that works today.' },
          ],
        },
      ],
    },
  ],
};
