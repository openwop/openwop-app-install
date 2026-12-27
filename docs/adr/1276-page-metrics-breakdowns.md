# ADR 1276 — Page metrics by source, device, location, variant and visitor (Campaign Studio ANL-03)

Status: implemented (P1; Campaign Studio ANL-03)

## Context

Campaign Studio requirement **ANL-03** (R1): "Page metrics by source, device, location,
variant and new or returning visitor". The gap analysis graded it D: "Send a pageview
from every page type with tags, referrer, device and region, then per-page breakdowns
by source, device, location, variant and new/returning."

Measured on `origin/main` before this ADR:
- **Which pages send a pageview.** Only the CMS family sends one through `trackPageview`
  (`site/visitorSignal.ts`): CMS pages, the home page, docs pages, and prerendered pages
  on a custom domain (site runtime). The SPA blog listing and post, pricing, the
  storefront and the funnel viewer send none.
- **What a pageview carries.** Path, UTM tags and referrer. The variant is present on
  SPA CMS pages only. The intake accepts ad click ids, but no client sends them.
- **What an event stores.** No device, country or new/returning flag.
  `visitorRegionOf(req)` exists, but is read only for the consent decision. A device
  class is computed only for heat maps, in the browser.
- **Reporting.** Org-wide top paths and top UTM sources. No per-page breakdown, apart
  from the heat map's device and arm filters.

## Decision

### D1 — device and country are read by the server at ingest

The collect route reads two values and passes them to `recordEvent`, the same way it
passes `visitorHash` (ADR 0569):
- `device`: `deviceClassOf(user agent)` (`analytics/botTraffic.ts`), one of
  `mobile`, `tablet` or `desktop`. These are the heat map's classes.
- `country`: `visitorRegionOf(req)?.country`, an ISO alpha-2 code.

Only the class and the code are stored, never the agent string or a subdivision. A
body's `device` or `country` is ignored, so a page cannot claim a location.

The country needs a geo header (`OPENWOP_GEO_COUNTRY_HEADER`). None is configured by
default, and the user decided on 2026-12-18 to keep region lookup off for consent. So
on this host, Location reads **Unknown** until an operator configures the header. That
is shown, not hidden.

An iPad that reports a desktop Safari agent is counted as a desktop. The server cannot
tell the difference, and a guess would be worse than the agent's own answer.

### D2 — an ad click is named on arrival, as a marker

`clickIdsFrom` (`visitorSignal.ts`) reads `gclid`, `fbclid`, `ttclid` and `li_fat_id`
from the landing address. The first pageview of the document carries
`clickIds: { <kind>: '1' }`, the same way it carries the referrer. **The identifier
itself is never sent.**
- Analytics needs only the fact that the visit came from an ad click. Attribution reads
  the kind (`touchPaths.ts`), and the breakdown names the platform.
- The value is the ad platform's identifier for the visitor. The conversion upload
  already takes it under **marketing** consent through its own pixel lane (ADR 0952). It
  must not be taken here under **analytics** consent.

### D3 — one page's breakdown, read from the stored rows

`GET /host/openwop-app/analytics/orgs/:orgId/pages/breakdown?path=&days=` needs
`workspace:read` in the org, the same access as the summary. It returns views, visitors
and five dimensions, with at most 20 rows each and the rest summed:

| Dimension | Rule |
|---|---|
| Source | The **visit's** source: tags, an ad-click kind, an outside referrer host, else `(direct)`. A pageview that names none takes the source of the visit it is part of, so one arrival from an ad is not counted as one ad view plus several direct ones. A new visit (more than 30 minutes since the visitor's last event) without a source of its own is `(direct)`; it never inherits an older visit's source. |
| Device | Stored class; `unknown` on older rows. |
| Location | Stored country; `unknown` when none. |
| Variant | Only a variant the server derived (ADR 0651 D3), with its test id; anything else is `none`. |
| New or returning | Needs the persistent visitor key, which exists only after consent. A view is `returning` when it belongs to the visitor's second visit or later, counted over the org's rows that are kept. A long single visit never turns into a returning one. A view with no key is `unknown`, never guessed. |

There is no derived store, for ADR 0956's reason: the analytics eraser and the
retention purger stay the only copies to clean. Visitors are counted by the visitor
key, or by the daily hash when there is no key. Views with neither are counted as views
and reported separately.

### D4 — every public page type sends its own pageview

| Page | When |
|---|---|
| Blog listing | On open; each filter is its own address. |
| Blog post | Once the post exists, with its variant. A missing post counts nothing. |
| Pricing (the system site) | Once its read settles, because the page shows in every case. |
| Storefront | On open. This replaces the bare `noteLanding`. |
| Funnel | On open, for the funnel's address. Steps do not change the address, and per-step views stay in the funnel report. |

**Out of scope, on purpose:**
- **The standalone form page `/f/:formId`.** It names no site, and its submission is
  already a server-recorded conversion. An embedded form sits on a page that sends its
  own pageview.
- **The variant on prerendered pages.** The prerender does no assignment.
- **The page version.** That is BEH-09.

### D5 — on the analytics page

Each row of the top-pages table has a **Breakdown** action, labelled per path for
screen readers. It opens a dialog (`PageBreakdownPanel.tsx`) that reads that page for
the page's current window. The dialog shows:
- the totals, and the views that could not be tied to a visitor;
- one sentence on how source and returning are decided;
- five tables, using `TableScroll`. Device and visitor values are translated, country
  codes are named in the reader's language (`Intl.DisplayNames`), and the unknown,
  direct and no-test rows are said in words.

The dialog states loading, a failed read and no views as such.

## Alternatives weighed

- **Device from the browser (`innerWidth`), as heat capture does.** Rejected: it is a
  claim the page makes. The heat map tolerates that because it is an aggregate of the
  page's own layout. A breakdown is a count of visitors, so it should rest on what the
  server sees.
- **A stored first-seen record per visitor, for new or returning.** Rejected: it is a
  second copy of a visitor identifier, with its own erasure. The kept rows already hold
  the answer.
- **Send the click id value.** Rejected in D2.
- **Turn on region lookup to fill Location.** Not this ADR's call. The user decided
  against it for consent on 2026-12-18. Location is honest about being unknown.

## Implementation record

| Phase | Commit | Tests |
|---|---|---|
| D1–D5 | `f45cc3bdd`, `+1` | backend `analytics-route` (4 cases: the device classes; ingest stores the server-read device and country and ignores the body's; the breakdown over back-dated rows covering visit-source carry, a new visit with no source, a long single visit, a returning visitor, a variant that was not derived, keyless views, another page and the window; access, path refusal, stranger 404, anonymous 401), `adr1185-iso10-cross-tenant-routes` (the new route); frontend `visitorSignal` (ad-click markers only on arrival, never the identifier; each of the five page types sends one pageview with its arrival; a missing post sends none), `answerEngines` (the dialog reads that page for the window; every dimension in words; truncation; empty and failed states) |

Sabotage: 14 backend and 15 frontend breaks, each red.

Not run on this machine: `tsc`, the frontend build (and its bundle budgets: the site
runtime bundle takes `visitorSignal.ts`, and this adds about 15 lines), `npm run ci`.

## Open questions

None for the user. Follow-ups:
- ANL-02's visit join can now use the pageviews from every page type.
- BEH-09 owns the page version.
