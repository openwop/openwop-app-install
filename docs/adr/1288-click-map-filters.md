# ADR 1288 — The click map by source, and on every app-served page (Campaign Studio BEH-01)

Status: implemented

## Context

Campaign Studio requirement BEH-01, "Click map by page, device, date, source and
variant", was graded with four gaps:

1. Stop wrapper ids swallowing clicks.
2. Draw the map on the page.
3. Add source and variant filters.
4. Cover the app-served blog, pricing, catalog and funnel pages.

What `main` already had when this ADR started:

- **Gap 1 was mostly fixed** by `f0bd89bfe` (2026-12-15). Every click now carries
  its position, and naming stops at `html`, `body`, `main` and any element that
  holds sections. One case was left: on a page with no sections (blog, pricing,
  store), an outer `<div id="…">` that is not `main` still named every click on it.
- **The variant filter exists.** BEH-08 added it: the experiment arm, classified on
  the server, with arms under 30 page views withheld.
- **Gap 2 is BEH-09's work.** PR #7247 (BEH-09, unmerged) draws the map on the page layout
  the visitor saw. This ADR does not rebuild it.
- **Source was missing entirely.** Campaign tags and referrers reach analytics
  pageviews (`visitorSignal.ts`), but no heat batch carries them, and the heat row
  had no such dimension.
- **Coverage was partial.** The SPA starts heat capture only on CMS pages
  (`FrontPage`). The blog, blog posts, pricing, the storefront (`/store/:orgId`) and
  funnel steps (`/fn/:orgId/:slug`) started none. The custom-domain runtime covered
  `/`, `/p/x`, `/blog/x` and `/pricing`, but not the blog index.

## Decision

### D1. Source is one closed word, classified on the server

Each heat batch gains `source: { utmSource?, utmMedium?, referrerHost? }`:

- the visit's campaign source and medium;
- the host of the site that linked to it, never its path or query;
- no other campaign tags (campaign name, term, content).

The server sorts these into one of eight sources (`heatSource.ts`). The first match
wins:

| Source | When |
|---|---|
| `ai` | an AI answer engine on ANL-15's maintained list, by referrer host or campaign source |
| `paid` | the campaign medium names paid traffic (`cpc`, `ppc`, `paid…`, `display`, `cpm`…) |
| `email` | the medium is `email`, `newsletter`… |
| `social` | the medium is `social`… |
| `campaign` | any other campaign tag |
| `search` | the referrer is a search engine (Google on any country domain, Bing, DuckDuckGo…) |
| `social` | the referrer is a social site (Facebook, X, LinkedIn, Reddit, YouTube, TikTok…) |
| `referral` | any other referrer |
| `direct` | nothing |

Hosts match exactly or as a parent domain, never as a substring, as ANL-15 does:
`m.facebook.com` is social, `notfacebook.com` is a referral.

**Only the word is stored.** The tags and the referrer host are read once and
dropped, so the heat row still holds nothing that could identify a visitor or
repeat a link's contents. The row-schema test pins the field list, and an ingest
test with sentinel values checks that none of them is stored.

A malformed `source` (not an object, or a field that is not text of up to 253
characters) is a typed 400 naming the field, like every other heat field. A batch
from a tab opened before this change sends no `source`. It is stored as `''` and
counts only in "every source".

### D2. One more row dimension, and old rows keep their ids

`HeatRow.source` is `''` or a source word, and joins the pinned field set. The row
id gains `:<source>` only when there is a source. So rows written before this change
keep their ids, and a later batch without a source still lands on them.

Reading by source follows the arm rules (BEH-08):

- `GET …/heatmap?source=<word>` reads one source. `all`, or no value, reads every
  source.
- An unknown word is a typed 400.
- `sources` lists the sources seen in the window, with the device and arm filters
  applied, each with its views.
- A source under 30 page views is suppressed: it is listed with its count but
  returns no clicks of its own. So a filter can never single out a handful of
  visits. Sources are filtered after arms, so the two filters combine.

### D3. The panel and the comparison

`HeatmapPanel` gains "Where visitors came from":

- **What it lists.** It shows only once a source has enough page views, and lists
  only those sources. A note says that some sources were withheld, and that older
  page views count only in "Every source".
- **Comparing.** The comparison (BEH-08) offers each other shown source as one more
  "one difference at a time" choice. When either side is filtered by source, both
  side labels name their source.
- **The live page link** is unchanged.

### D4. Every app-served public page captures

`usePublicHeat(orgId, page, experimentId?)` follows FrontPage's rules:

- nothing loads until the visitor's analytics decision allows it;
- `heatCapture` then asks whether the site collects heat data at all;
- leaving the page stops capture.

Unlike FrontPage's version, it also starts capture when the visitor answers the
banner after the page opened. It is used by:

| Page | Heat page key | Starts when |
|---|---|---|
| Blog index | `/blog` | the list has loaded |
| Blog post | its CMS slug (the key `/p/<slug>` and a custom domain's `/blog/<slug>` already use) | the post has loaded |
| Pricing | `pricing` (a custom domain's `/pricing` key) | the page or its fallback has loaded |
| Storefront | `/store` | the products have loaded |
| Funnel step | `/fn/<funnel slug>/<step id>` | the step is on screen |

Keys that are not CMS slugs start with `/`, so they cannot collide with a CMS page
named `blog` or `store`. They live in a React-free `heatPages.ts`. The
custom-domain runtime maps its `/blog` index to the same `/blog` key, so the app's
blog and a custom domain's blog fill one map.

### D5. An element covering most of the page names no click

`heatCapture` now also treats as a wrapper any element at least ¾ of the page tall
and 9/10 of the window wide. On pages with no sections, a click inside such an
element is still placed on the grid, but no longer filed under that element's id.
A smaller element with an id still names the clicks on it.

## Alternatives weighed

- **Store the raw `utm_source` or referrer host.** This would allow finer filters,
  but it puts a link's free text, and possibly a person's own site, into a 13-month
  aggregate. It would also break the row's "nothing a visitor typed or linked" rule.
  Eight classes answer the question the requirement asks.
- **Classify in the browser.** The list of engines and media would then ship to every
  visitor and age with each cached bundle. On the server it is one place, next to
  ANL-15's list.
- **Reuse the analytics pageview's source.** A heat batch and a pageview are separate
  requests with no shared key. The row deliberately holds no visit identifier, so
  there is nothing to join on.

## Limits (honest)

- **Not covered:** the public form page (`/f/:formId`), `site`-tier routes inside
  SiteShell, and the app's default front page fallback. None of them is a page an
  operator designs in Campaign Studio.
- **Funnel steps share no experiment arm.** The viewer does not pass its step
  variant to capture; step experiments are read through the funnel's own stats.
- **The classifier lists are maintained, not exhaustive.** An unlisted search engine
  counts as a `referral`, and a campaign medium outside the lists counts as
  `campaign`.
- **Source is the visit's, read when the page opens.** A visit that arrives from
  search and then follows a tagged link keeps "search" for the pages it had already
  opened.
- **PR #7247 (BEH-09) changes the same files.** Its page version and this source are
  separate row dimensions, so whichever lands second needs a small merge in
  `heatStore.ts` (the row id, the field list, the filter chain), `routes.ts` and
  `HeatmapPanel.tsx`.
- **Not run on this machine:** backend `tsc`, the frontend build and `npm run ci`.
  They are asked of the build machine.

## Implementation record

| Part | Where | Test |
|---|---|---|
| Source classifier | `analytics/heatSource.ts` | `adr0951-p1-heatmaps.test.ts` (BEH-01) |
| Ingest field, typed 400, word only stored | `heatIngest.ts`, `routes.ts` | same |
| Row dimension, stable ids, filter and suppression | `heatStore.ts` | same, `heatmap-minimum-sample.test.ts` |
| Read route `?source=` | `routes.ts` | `adr0951-p1-heatmaps.test.ts` |
| Panel filter, comparison | `HeatmapPanel.tsx`, `HeatCompare.tsx`, `analyticsClient.ts` | `heatmapPanel.test.tsx` |
| Source sent, page-wide wrapper | `site/heatCapture.ts` | `heatCapture.test.ts` |
| App-served pages | `site/usePublicHeat.ts`, `heatPages.ts`, blog, post, pricing, store, funnel viewer | `heatCapture.test.ts` |
| Custom-domain blog index | `site-runtime/main.ts` | `siteRuntime.test.tsx` |

### Verification (MacBook-Pro-4, 2026-12-22)

- **Related tests:** 113 backend files (heat, analytics, consent, beacon, visitor,
  experiment and replay) and 78 frontend files (`features/site`, `analytics`,
  `commerce`, `funnels`, `site-runtime`; 524 tests) pass. The first backend run
  showed three reds, all in tests: the shared heat fixture did not yet list
  `sources`, and my own new route case expected a single view to be shown although
  the 30-view floor withholds it. The case now seeds the floor.
- **Page tests that don't test heat:** three of them now stub the capture hook.
  Without the stub, the hook would read the consent posture over the network, which
  unit tests refuse (ADR 0661), and one of them mocks the consent module without
  `getVisitorKey`.
- **Static checks:** ESLint, `check-i18n`, `check-css-tokens` and
  `check-tsx-color-literals` are clean.
- **Deliberate breaks:** 13 backend breaks all went red (classifier rules and host
  matching, raw tag stored, source dropped at ingest or by the route, a malformed
  source accepted, the filter, the suppression, an unknown source accepted, an empty
  source list). Of 19 frontend breaks, 18 went red.
- **The one break that stayed green is a double guard.** It made the hook start
  capture without a visitor key. `startHeatCapture` re-reads the visitor's decision
  before any read and returns a no-op, so nothing is sent either way. That check is
  the one `heatCapture.test.ts`'s first case witnesses.
- **Not witnessed:** that a row written before sources keeps its id. The row id is
  private, and the case covers only that a batch without a source lands on the same
  row as another without one.

