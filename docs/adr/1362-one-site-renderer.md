# ADR 1362 — One site renderer people can trust

Status: Accepted (2026-12-23, owner direction). P1 to P5 implemented
Date: 2026-12-23
Program: ADR 1361. Extends ADR 1015, ADR 1030 and ADR 1049
RFC verdict: none

## Context

Two renderers draw a page. React draws it in the editor and on our own site. `BE/features/publishing/sectionHtml.ts` writes the HTML that a customer's visitors get. The editor shows the first, so an author approves one page and visitors see another. Customer pages also have no menu or footer, lose section tone, are unstyled by default, and cannot take part in page tests.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Customer HTML | `BE/features/publishing/prerenderService.ts`, `sectionHtml.ts` | Extend |
| Menu data | `listPublicNav`, `publishingService.ts:542`. Not called by the HTML builder | Reuse |
| Styles and body mark | `siteStyleTagFor`, `withStyleTag`, `siteRuntime.ts`; `FE/site-runtime/site.css` | Extend |
| Brand on the page | `siteBrandCssFor`, `BE/host/siteBrand.ts:121` | Reuse |
| Site address, path prefix | `boundSiteOf`; `finishPagesHostHtml` (ADR 1349) | Reuse |
| Editor preview | `FE/features/cms/PublicPreviewFrame.tsx` clones the **app's** styles | Add a second source |
| Page tests | `publicPageBySlug` takes a visitor key; the prerender passes `null` (`prerenderService.ts:371`) | Pass it when allowed |

No new store and no new public route.

## Decision

### D1 — A site frame around every customer page

`buildHtmlDocument` gains a frame: skip link, header with the brand name and menu, `<main>`, footer. A pure `siteFrameHtml(frame)` in `features/publishing/siteFrame.ts` draws it.

- The menu comes from `listPublicNav`, grouped by `siteNav.group`. The footer lists the `company` and `legal` groups.
- It works without script: the narrow-screen menu is a `<details>`. `PRERENDER_CSP` does not change.
- A page may opt out with `frame: 'none'`, for paid landing pages. Default: shown.
- A site with one published page gets no menu. An empty menu is worse than none.
- `aria-current="page"` marks the current page. Links go through `customDomainPageUrl`, so ADR 1349's prefix still works.
- If the menu cannot be read, the page is served without it and a warning is logged. It is never a 500.

*Corrections while building P1 (2026-12-23):*

- **Only placed pages are listed.** The first design listed every published page. That would have put a private landing page into a menu nobody asked for, and changed every existing site. A site that placed no page has no frame at all. This replaces the one-page rule.
- **The editor had no control for `siteNav`**: only the API could set it. The Page tab now has a "Site menu" group.
- `frame: 'none'` lives in `siteNav`, so it is validated, saved and cached with the rest of the menu choice.
- An authored link to an app route such as `/discover` is left out, because a customer address answers 404 there.
- The frame is on the blog index too. Podcast pages do not have it yet.

### D2 — Presentation fields come from one list

`HOOK_KEYS` in `sectionHtml.ts` is a hand-kept list, which is how tone was lost. Every presentation key the CMS validator accepts (`tone`, `head`, `headSize`, `layout`, `visual`, `motion`, device settings) is declared once and marked `emitted` or `not-on-customer-pages` with a reason. A test fails when the validator accepts a key that has no entry.

### D3 — The editor shows the visitor's page

`POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/render` returns the HTML and styles that `prerenderPage` would send for unsaved sections. It uses the same functions, needs `workspace:write`, answers `private, no-store`, and never runs the visitor runtime.

- When the organisation has a customer address (a bound domain or the pages host), the preview draws this. It reads **Your site**.
- Our own system site is drawn by React for people, so there the preview stays as it is.
- Each section can be asked for alone, so ADR 1364 can redraw one section after an edit.

The body is capped like a save, and calls count against the write limit. The editor waits 300 ms after typing and cancels the previous request.

*Corrections while building P2 (2026-12-23):*

- The route is `POST /host/openwop-app/publishing/orgs/:orgId/pages/:pageId/render`, beside the SEO route, because the drawing code belongs to `publishing`.
- It answers `available: false` when the organisation has no address of its own.
- The server's drawing replaces the app's in the **Preview** tab. The Edit tab keeps the app's drawing until ADR 1364, which also adds the per-section request.
- A live form shows as its heading only, because a real form mints a visitor's token. Trying values for dynamic text keeps the app's preview.

### D4 — A parity test for every section type

One fixture per section type is drawn by both renderers. The test compares what a reader gets: visible text in order, heading levels, link targets, image descriptions, form fields and the D2 keys. It does not compare markup or pixels. A difference that is intended is listed with a reason, and that list may only shrink.

*Notes from building P3 (2026-12-23):*

- The sections live in `BE/test/fixtures/site-section-parity.json`: one per type and one per columns layout. The backend test keeps their HTML true; the frontend test draws them in the app and compares.
- It compares the words an author wrote, not the app's own labels, because a calculator's buttons have no counterpart on the page.
- **What it found, all fixed:** customer pages showed no hero picture, no logo pictures, no timeline picture, and no intro on an FAQ, a timeline or an incident list. In the app, the note under the grid was missing from seven layouts.
- **Still listed:** some columns layouts ignore item fields in the app (a badge on `cards`, say) that the customer page prints. ADR 1364's field list stops the editor offering them.

### D5 — Designed pages on by default for new sites

`custom-domains.designed-pages` is off by default, so a new customer site is unstyled. After D1 to D4 pass:

1. Every tenant with a bound domain and no explicit setting is stamped with its current state.
2. The default becomes on.

No existing site changes its look without a person choosing it.

*Notes from building P4 (2026-12-23):*

- App migration 28 writes one toggle row with every existing domain's workspace set to off.
- **An install that already saved this toggle keeps its saved setting for everyone.** There the default cannot apply, so an administrator turns it on for new sites.
- Sites on the shared pages host (ADR 1349) have no domain row, so they follow the new default.

### D6 — Page tests on customer domains

After a visitor allows analytics, the runtime copies their existing visitor key into a first-party cookie, `owp_vk` (`Secure`, `SameSite=Lax`, no other content). It deletes the cookie when consent is withdrawn. The page route reads it, checks consent again on the server through `BE/host/consentSeam.ts`, and passes the key to `publicPageBySlug`.

- The first view before consent is always the published page.
- A response for a key is `private, no-store` and skips the shared page cache.
- A missing, malformed or refused key gives the published page.
- Crawlers send no cookie and get the published page, so there is no cloaking.
- Never on the pages host: every organisation shares that origin.

*Corrections while building P5 (2026-12-23):*

- **The cookie also carries the consent token** (`<key>|<token>`). Where the law asks first, the server can only check a yes against that token. With the key alone, every visitor there would have got the published page.
- **It exists only while the organisation runs a page test.** The server marks the runtime's script tag (`data-owp-ab`), and the server removes the cookie once no test runs.
- The cookie lasts 90 days, renewed on each page, so a visitor stays in one arm between visits.
- The clicks on a page's main button are counted for the arm, as the app counts them.

This serves what ADR 0949, ADR 1290 and ADR-1318 (PR #7293) already decide. It assigns nothing itself.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `publishing`, `cms`, `custom-domains`. `cms` must not import `publishing`, so the render route lives in `publishing` and loads the page through its existing CMS read |
| 2 | Toggle | Existing `custom-domains.designed-pages`; default changes in P4 |
| 3 | Workflow surface | None. Drawing is not a run step |
| 4 | Node pack | None |
| 5 | Chat | None here; ADR 1368 |
| 6 | Agent pack | None |
| 7 | Public surface | Same routes, published pages only, uniform 404. The cookie is read only on a bound domain |
| 8 | RBAC | Render: `workspace:write` through the org-scoped page read. A foreign id is the uniform 404 |
| 9 | Replay | Not a run |
| 10 | Frontend | Preview source switch, page setting for the frame, four locales |

## Privacy and erasure

The cookie holds the visitor key that analytics already stores, erases and exports. It adds no new personal data store. The consent feature's withdrawal path must delete it, and a test covers that.

## Alternatives weighed

- **Run the React renderer on the server.** One renderer for good. Rejected for now: the sections depend on router, i18n and hooks, the backend image would carry the frontend bundle, and customer pages would need hydration script they do not ship today. D2 and D4 make this easier to revisit.
- **Swap test arms in the browser.** Rejected: the visitor sees the page change after it loads, and that harms the test.
- **Preview by opening the real site.** Rejected: unsaved work is not on it.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1, D2 | A customer page has a menu and footer without script; tone reaches the HTML | `publishing-route.test.ts`, `custom-domain-canonical.test.ts`. Remove `tone` from the list: red |
| P2 | D3 | The preview's section HTML equals the published HTML for the same content | `publishing-route.test.ts`, `CmsPage.test.tsx`. Draw with a different function: red |
| P3 | D4 | Every section type has a fixture | One case table in the section HTML test. Drop a heading in one renderer: red |
| P4 | D5 | An existing site keeps its look; a new one is styled | `appMigrations` test. Skip the stamp: red |
| P5 | D6 | A consenting visitor stays in one arm; others get the published page | `adr1015-site-runtime.test.ts`, experiments tests. Skip the server consent check: red |

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `siteFrame.ts`, `siteNav.frame`, `PageMenuFields.tsx`, `PRESENTATION_KEYS` with 11 listed gaps | `custom-domain-canonical.test.ts` "ADR 1362 D1", `adr0384-section-html.test.ts` "ADR 1362 D2", `CmsPage.test.tsx` "the site menu settings" |
| P2 | The render route, `editedPageProjection`, `SitePreview.tsx` | `custom-domain-canonical.test.ts` "ADR 1362 D3", `PublicPreviewFrame.test.tsx` |
| P5 | `pageTestVisitorOf`, `site-runtime/pageTest.ts` | `cms-page-experiments.test.ts` "a customer domain serves the arm", `siteRuntime.test.tsx` "page test" |
| P4 | `features/custom-domains/appMigrations.ts` (app migration 28) | `adr1030-p2-site-brand.test.ts` "designed pages are the default for a new site only" |

## Open questions, with the default used

1. Does a first view count in a test where the region allows measurement without asking? **No.** It would need the server to mint the key. Revisit with real traffic numbers.
2. Can an author edit the footer freely? **Not here.** A shared section can become the footer in ADR 1365.
