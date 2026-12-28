# ADR 0490 — User-facing tutorials (the MyndHyve tutorial system, ported)

> **Renumbered 2026-07-25 (was ADR 0303).** `0303` was issued twice on 2026-07-06:
> `0303-rfc-0123-connection-pack-provider-vendor.md` merged at 20:58 (#1430) and this
> file at 21:02 (#1431). Per the first-created-wins duplicate-number policy the
> connection-pack ADR keeps `0303`, and this one moves to the verified next-free slot.
> Compounding it, **nine source files under `features/tutorials/` cited "ADR 0301"** —
> which is actually `0301-cdp-f-audit-hash-chain.md` — so the code↔decision link this
> repo relies on was broken in both directions. Both were fixed in ADR 0488 P0.
> Nothing about the decision below changed; only its number.

**Status:** implemented (2026-07-06)
**Relates to:** ADR 0183 (manual-tests — the content-posture precedent), ADR 0144 (access-hub — the always-on FE-surface precedent), ADR 0293–0297 (the Funnel Program the flagship tutorial teaches)

## Context

MyndHyve ships a comprehensive user-facing tutorial section (`/docs/tutorials`):
data-driven walkthroughs defined as typed JSON (`TutorialData` — hero, goal,
learning objectives, phases → steps → discriminated content blocks) rendered by
one renderer with per-step progress, seeded from TS files with a registry and a
CMS-backed lane for user-authored tutorials. Its flagship is the 12-phase
"Complete Marketing Setup" walkthrough. openwop-app had no tutorial surface at
all (verified: zero hits), and the newly-shipped Funnel Program needs exactly
this kind of guided on-ramp.

## Decision

1. **Port the MODEL, not the code**: `frontend/react/src/features/tutorials/` —
   a trimmed `TutorialData` (phases/steps + the content union: instructions,
   feature-grid, callout, prose, checklist, code; `prose` renders bounded
   `**bold**` text, never HTML — no `dangerouslySetInnerHTML`), one renderer
   (`TutorialsPage`) on the HOUSE design system (PageHeader/Notice/StateCard/
   chips), and a seed registry (`registry.ts` + `content/<id>.ts`) mirroring
   MyndHyve's add-a-tutorial workflow. Per-step progress persists in
   `localStorage` (`openwop-app.tutorials.<id>`), best-effort.
2. **Always-on, frontend-only** (the access-hub posture): tutorials teach
   features a workspace may not have enabled yet, so the reader itself is never
   toggle-gated. Routes `/tutorials` + `/tutorials/:tutorialId`, workspace tier.
3. **Content posture** (the manual-tests precedent, verbatim): reader CHROME is
   localized (4-locale catalogs, parity-gated); walkthrough CONTENT is authored
   English data. Localizing authored walkthroughs is a recorded follow-on.
4. **Flagship tutorial**: `build-your-first-funnel` — a 10-phase full
   walkthrough in the MyndHyve lp-complete format, grounded in THIS app's real
   surfaces (toggles → CMS pages → funnel assembly → publish/share → routing →
   commerce/affiliates/bumps → one-click upsells → per-step analytics →
   experiments → the Funnel Architect). Where a capability is API-only
   (routing rules) or operator-gated (one-click money movement), the tutorial
   says so explicitly — tutorials never overclaim the product.

## Alternatives considered

- **CMS-backed tutorials day-1** (MyndHyve's Firestore lane): deferred — the
  seed registry covers authored walkthroughs; a CMS entity type + loader is the
  follow-on once user-authored tutorials are actually wanted.
- **Serving tutorials as CMS pages**: rejected — tutorials need typed,
  progress-trackable steps; flattening to page sections loses the model and
  the per-step progress semantics.
- **Backend-stored progress**: deferred — localStorage matches MyndHyve's UX
  for anonymous-friendly docs; account-synced progress can layer on later
  without a model change.

## Verification

Registry sanity vitest (unique tutorial/step ids — step ids are the progress
keys — non-empty phases, known block types); `npm run build` green through all
gates (i18n parity ×4, classnames, budgets); eslint 0 warnings (the DESIGN.md
no-emoji-icons rule enforced — checklist glyphs render via `ui/icons`).

## Follow-ons (recorded)

- Localize authored walkthrough content (the manual-tests posture applies until then).
- CMS-backed user-authored tutorials (entity type + loader).
- More seeds: workflows, CMS, CRM — the MyndHyve catalog is the menu.

### Phase H note (2026-07-06)

Two more seeds shipped — **Connect Your AI** (getting-started: managed vs
BYOK, the Keys page, Models, the one chat + agents) and **Open Your
Storefront** (commerce: catalog → public store → promotions → order lifecycle
→ revenue summary), both grounded in shipped surfaces with the honesty rules
(keyless demo posture, money verification) stated in-content. The two
remaining follow-ons were re-affirmed as DELIBERATE deferrals per their
recorded triggers: CMS-backed tutorials wait for actual user-authoring demand;
content localization waits for the manual-tests-posture revisit — neither is
forgotten work.

### Per-page Campaign Studio tutorials and the main menu (2026-12-26)

**Correction to where the entry lives.** Decision 2 put the routes on the
workspace tier. A product ruling the same day (2026-07-06) moved the nav entry to
the admin menu ("Learning & support"). Only admins see the admin menu, so most
learners had no menu entry for tutorials at all. By user direction on 2026-12-26
the entry is back in the main menu: tier `workspace`, group `Workspace`, order 90
(just above Settings). Guided walkthroughs stay in the admin menu.

**Sixteen tutorials, one per Campaign Studio page.** Each teaches one page and
declares that page as its `surfaces`, so the "Teach me this" hint on a page opens
the tutorial for that page: the home and campaign list, Brand & Guardrails,
campaign briefs, personas and research, the campaign page with its Plan, Create,
Review, Launch and Measure steps, the plan editor, Operations (two), Campaign
Performance, Campaign Intelligence, tagged links and Playbooks. The two existing
tutorials stay as the overviews. All are narrative only (no `chainId`, no `run`).

- **Most specific surface wins.** `/campaign-studio` is a prefix of a campaign
  page and of the plan editor. `TutorialHint` now offers the tutorial whose
  matching surface is longest; registry order breaks a tie, so a page with
  several tutorials offers the next once one is finished or dismissed.
- **Labels are pinned.** Every “quoted” label in these tutorials must be a string
  the page's own i18n table holds (`campaignTutorialLabels.test.ts`, one case per
  tutorial). They were written from the page code, not from a running app.
- **They state what is missing.** Where a page cannot do something a reader would
  expect (no draft editor on Playbooks, no direct publish for a computed report,
  the launch button not checking every checklist item), the tutorial says so.
- **No new category.** They stay in `marketing` and share the title prefix
  "Campaign Studio:", so the index search groups them. A new category would add
  an option to the kernel-minted `category` enum that workspaces already hold.
- **Corrections to the existing review-to-results tutorial** (seed 1.0.0 → 1.1.0):
  the "Campaigns tab" no longer exists, the Review card has no reason field, the
  label is "Review policy", the status is "Live", and Launch state now shows the
  platform's last reported state. Its surface is now `/campaign-studio/campaigns`.
- **A build with Campaign Studio ships them.** A tenant sees every shipped
  tutorial without a seed run (`listTutorials` fills gaps from `SEED_TUTORIALS`),
  so the full white-label build needs nothing more. An include-mode distribution
  leaves `tutorials` out unless it is named, which would ship Campaign Studio
  with no tutorials. `campaigns` and `campaign-orchestration` now declare
  `buildRequires: ['tutorials']`: `gen-distribution` refuses such a manifest.
  Build scope only, so the `tutorials` toggle can still be turned off. An adopter
  whose own manifest names the marketing bundle must add `tutorials` to it.

### Audit and page mapping (2026-12-26)

Six independent read-only audits checked all nineteen Campaign Studio tutorials
against the components and the backend rules. They found about 170 defects, 26 of
them steps a reader could not follow or claims that were false. The label test
could not catch any: it proves a quoted label exists, not where it is, when it
shows or what it does. The corrections are in the content. The main classes:

- **Navigation.** With the Campaign Studio menu entry on (the default), each
  campaign page loses its own menu entry. Every tutorial now gives the route
  through the Campaign Studio home's Library, then the old entry as a fallback.
- **Consequences.** What approval creates for ads, what a review level really
  holds, what preview does to an approved change, what a spend cap and a pause
  can do on an ad platform, and what launching submits and in what order.
- **Conditions.** Controls that show only in some states, saves that need a
  second button, and feature switches named by the label an admin sees.

`D7` surfaces now take two narrowings, so the hint can name a campaign step or a
tab: `*` stands for one path segment (`/campaign-studio/campaigns/*/launch`), and
`?key=value` names a tab the page keeps in the URL (`/campaign-brief?tab=personas`).
More segments beat fewer, a named segment beats `*`, and a matching query beats
the bare path. Every tutorial declares at least one surface, and a test requires
each surface to match a route.

Two more ratchets: prerequisites are held to the label rule too, and the feature
names tutorials quote are a closed list that the backend drift test requires to
be switch labels in the backend source.

The audits also found product behaviour the tutorials now describe as it is, and
that the product's own copy describes differently. These are not fixed here:

- Ad variants drafted from the campaign page are never created on the ad
  platform: no path from that page passes an ad account to the publish step.
  `noDispatches` and `estimateCreates_ad_variants` say they are.
- Alert links for a suggested pause or budget move point at
  `/campaigns?tab=campaign-intelligence`, which the campaign list ignores.
- `goalIntro` says the Plan step finishes with a goal; it also needs a
  production plan.
- A rejected channel is not stored as a state, so "Redo the rejected drafts"
  never shows and Go live reports the channel as waiting for review.
- The walkthrough narration still says a confirmed brief becomes a running
  campaign on a Campaigns tab that was retired.

> **UPDATED 2026-12-26 — all five are fixed, and the tutorials now describe the fixed
> behaviour.** Ads: the campaign holds an ad account, chosen on the Plan step, and
> approving the ad copy creates one paused campaign there (ADR 0167 addition). Alert
> links open Campaign Intelligence (ADR 0952 correction). The goal text and the
> walkthrough's last step say what happens (ADR 1154 correction). A rejected draft is
> recorded as rejected (ADR 1154 D4 correction).

