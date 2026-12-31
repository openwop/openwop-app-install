# ADR 1316 — Server page checks, social preview and structured data

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: PAG-12 (R1, quality check), PAG-09 (R1, search and social). Already done for PAG-09:
sitemap, robots and canonical addresses on a custom domain
(`publishing/publishingService.ts:496`, `:612`, `:901`). Remaining: a social preview card and a
structured data editor.

## Context

The pre-publish checklist runs in the browser (`frontend/react/src/features/cms/publishChecks.ts`).
The server enforces two rules, `todo` and `too_large` (`cmsService.ts:3531`). So publishing by API,
by an agent or on a schedule skips the rest, and nobody checks page weight, outside links or
whether visits are being recorded.

### Boundaries audit (paths under `backend/typescript/src`)

| Need | Existing owner, reused | Verdict |
|---|---|---|
| Hard publish blockers | `features/cms/cmsService.ts:3539` `publishBlockers`, `:3571` `assertNoPublishBlockers` | Stays the only hard stop |
| Page as readers get it | `features/publishing/prerenderService.ts:359` `prerenderPage`; `cmsService.ts:4054` `resolveSharedRefs` | Reuse |
| Search settings and structured data | `publishing/publishingService.ts:81` `PageSeo`, `:123` `putSeo`; `prerenderService.ts:243` `jsonLdBlocks` | Extend |
| Visits, forms, purchases recorded | `features/analytics/analyticsService.ts:930` `trackingCheck`, `:992` `pageBreakdown` | Reuse |
| Field speed | `web-vital` rows in the analytics store (`analyticsService.ts:626`) | Read per path |
| Fetching an outside address | `host/webhookEgressGuard.ts:608` `guardedEgressFetch` | The only fetch used |
| Background tick | `features/cms/publishSweep.ts` | No new daemon |

`publishing` already depends on `cms`; `cms` must not import `publishing` or `analytics`.

## Decision

### D1 — One check runner, `features/publishing/pageChecks.ts`

`runPageChecks(tenant, org, page, seo)` returns
`{ version, at, results: [{ id, level: 'fix' | 'warn' | 'ok' | 'unknown', sectionId?, detail? }] }`.
Rules are pure functions over the resolved page, plus three that read something:

| Group | Rules |
|---|---|
| Content | empty page, dead button, in-site link to a page that is not published, form missing or not published, no page title or description, no social picture, untranslated text |
| Accessibility | pictures with no description, heading order, link text, video captions |
| Speed | HTML and picture bytes (media asset sizes), pictures over 500 kB, embed count; measured load time when the path has at least 50 samples in 28 days, otherwise `unknown` |
| Links | each distinct outside link answers below 400 |
| Tracking | visitor runtime on, and `trackingCheck` has a page view for this org |

The browser list moves to a shared catalogue of ids: the server owns the rules, and
`publishChecks.ts` keeps only instant hints for unsaved text. A parity test pins every browser id
to a server id, as the TODO rule is pinned today.

A check that could not run is `unknown`, never `ok`.

### D2 — Outside links

At most 30 distinct links a run, 5 at a time, 5 s each, `HEAD` then a bodiless `GET` on 405. Redirects
are followed by hand, at most three, each hop back through `guardedEgressFetch`, which refuses
private addresses. No cookies, no referrer, a generic user agent. A link is reported by section and
host only, because a query string can carry a personal token. 401, 403 and 429 are `unknown`: the
site refused a robot, which is not a broken link.

### D3 — Where the result is kept, and who runs it

The last result is stored on the page (`Page.checks?`, façade metadata, no version bump), written
by swap and dropped if the page changed meanwhile. A result for an older `version` reads "Not run".

- Opening the checklist, submitting, publishing, scheduling, and the agent's submit all run the
  local rules inline. They never wait for outside links.
- Submit and schedule also start the link and speed rules in the same request with a 10 s budget;
  what did not finish is `unknown`.
- The scheduled publish runs the local rules before it fires.

### D4 — What blocks

`todo` and `too_large` keep blocking. **New `fix` results block publishing only when the client
asks for it**: `requirePageChecks` on the org's CMS settings, default off for existing orgs and on
for a client created by the guided setup. Then `transitionPage` refuses with the existing 422
`publish_blocked`, listing the blockers. `unknown` and `warn` never block. Cms reads the verdict
through a port in `host/pageCheckPort.ts` (the `host/publicFormPort.ts` shape), so the import
direction holds. With the setting on, a missing port or a thrown check blocks.

The approver sees the results on the review card.

### D5 — Social preview card

The page settings panel draws the card as large networks show it (picture, title, description,
host) from the same values `metaTags` emits, in light and dark. A missing picture falls back to the
first hero picture and says so. It is a drawing, not a claim about any one network.

### D6 — Structured data editor

`PageSeo` gains `structured?: { type, … }`, a **closed** set with typed fields: `Product`, `Event`,
`LocalBusiness`, `Service`, `Course`, `SoftwareApplication`. `jsonLdBlocks` emits the block after the
ones it derives. There is no free JSON field. Ratings, reviews and prices cannot be typed in:
`Product` price and stock come from the referenced catalogue product, so markup cannot state a price
the page does not charge. An inconsistent entity name (page, brand, settings) is a `warn` (GEN-13).

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `features/publishing` (runner, routes), `features/cms` (port call) |
| 2 | Toggle | None. A per-org setting beside the CMS language settings |
| 3 | Workflow surface | `ctx.features.publishing` read: `getPageChecks` |
| 4 | Node pack | None new. The CMS pack's submit node returns the check summary |
| 5 | Chat | `openwop:cms.submit-page` returns the summary; no new tool |
| 6 | Agent pack | The content editor prompt says to fix `fix` results before submitting |
| 7 | Public surface | None new. JSON-LD on existing documents |
| 8 | RBAC | Read and run: `workspace:read` and `workspace:write`. Setting: `host:members:manage` |
| 9 | Replay | A replay reads the recorded node output and does not probe again |
| 10 | Frontend | `PublishChecklist.tsx`, the page list column, `CmsPage.tsx` settings panel, four locales |

**RFC verdict:** none; host-extension routes and stored host metadata.

**Tenancy, privacy, erasure.** Every read is tenant and org scoped. Speed and tracking read counts,
never a visitor. `PageSeo.updatedBy` is already covered by the publishing eraser; `Page.checks` names
no person.

## Alternatives

- **Lighthouse in a headless browser.** Rejected: a browser in the API service, on tenant-supplied
  content, for a number that differs from what visitors see.
- **Block on every `fix` for everyone.** Rejected: scheduled pages that publish today would stop.
- **Raw JSON-LD box.** Rejected: it lets a page assert false ratings and prices.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | `pageChecks.ts` local rules, `Page.checks`, `GET/POST …/publishing/orgs/:org/pages/:id/checks`, parity with browser ids, checklist UI reads it, list column | API and agent submit report the same results as the editor | `publishing-route.test.ts`, `cms-agent-tools.test.ts`, `publishChecks.test.ts`. Remove one server rule: red |
| P2 | Port, `requirePageChecks`, the block in `transitionPage`, sweep and approval lanes | With the setting on, all publish lanes refuse a page with a dead form; off, unchanged | `cms-gate-bypasses.test.ts`, `cms-scheduled-publish-closes-review.test.ts`. Make a thrown check pass: red |
| P3 | Links, weight, measured speed, tracking | A private address is refused and never fetched; 403 is `unknown`; 49 samples is `unknown` | `publishing-route.test.ts`, `analytics-route.test.ts`. Replace the guarded fetch: red |
| P4 | Social card, structured types, editor | Card equals the emitted tags; product price follows the catalogue | `adr0384-prerender-routes.test.ts`, `CmsPage.test.tsx`. Emit a typed price: red |

## Dependencies and overlaps

- The analytics area owns the event store; P3 adds one exported read there (`pageVitals`; since 2026-12-25 `pageSpeedOf` in `analytics/pageSpeed.ts`).
- PLT-01 guided setup turns the setting on for new clients.
- PAG-10 and PAG-13 add rules to this runner; they do not make their own.

## Open questions (defaults chosen)

1. Byte budget? **2 MB total warn, 5 MB fix.**
2. Re-check live links nightly? **No.** A person or the next publish runs it.
