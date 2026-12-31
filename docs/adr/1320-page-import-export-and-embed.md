# ADR 1320 — Bring in a page by address, download a page, embed a page

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: PAG-14 (R3, import a page the user has rights to), PAG-15 (R3, static export or
embedding).

## Context

A client arrives with a page elsewhere and wants to edit it here, or has a site elsewhere and wants a
page or form from here on it. Neither exists: no import from an address in `features/cms`, no page
bundle, and every page document forbids framing (`features/publishing/siteRuntime.ts:37`
`PRERENDER_CSP`, `frame-ancestors 'none'`).

ADR 0295 rejected static export as the way to publish and allowed it "as an explicitly degraded
offline artifact". ADR 1015 keeps tenant documents off the platform origin. Both stand.

### Boundaries audit (paths under `backend/typescript/src`)

| Need | Existing owner, reused | Verdict |
|---|---|---|
| Fetching a stranger's address | `host/webhookEgressGuard.ts:608` `guardedEgressFetch` | The only fetch |
| What a model may write | `features/cms/sectionAuthoring.ts` (ADR-1292, in flight) | Its contract, no second list |
| Headless model call | `host/headlessAi.ts` `resolveHeadlessAi` | As the brand import does (ADR-1291, in flight) |
| Create a page | `features/cms/cmsService.ts:2374` `createPage` | Always a draft |
| Pictures | `host/inMemorySurfaces.ts:2310` `storeMediaAsset`, `features/media/mediaService.ts:828` `createAsset`, `:494` `withOrgCapacity`, `:1137` `findAssetByContentHash` | As the upload route does |
| Page document | `features/publishing/prerenderService.ts:359` `prerenderPage` | As is |
| Zip | `jszip`, as `features/app-builder/export/exportService.ts` | Same library and caps |
| Serving on a customer host | `middleware/customDomain.ts`, `siteRuntime.ts:210` `sendPrerenderHtml` | One new document path |

## Decision

### D1 — Import is a proposal, and nothing is saved until a person accepts it

`POST …/cms/orgs/:org/page-import` takes `{ url, rightsConfirmed: true }` and returns a proposal:
title, sections, pictures found, and what was left out. It stores nothing. The editor's review screen
shows the proposal with the source beside it; the person removes parts and picks pictures, then
`POST …/page-import/accept` copies those pictures and calls `createPage`. The page is a draft and goes
through the normal checks and review.

**Rights.** `rightsConfirmed` must be true on both calls. The accepted page records
`importedFrom: { url, confirmedBy, at }`, with the address stripped of query and fragment, and the
action is audited. The wording is plain: "I own this page or have permission to copy it."

### D2 — A safe read

- `https` only, one page, no crawl. Redirects are followed by hand, three at most, each through the
  guard. 15 s, 3 MB, `text/html` only. No cookies, no credentials in the address.
- `robots.txt` is honoured for our user agent; a refusal is a clear message, not a bypass.
- The HTML is parsed by a streaming parser (`htmlparser2`, a new dependency: none of the backend's
  present ones parses HTML). Script, style, form, frame and hidden content are dropped before
  anything else sees it.

### D3 — Mapping

The parser yields ordered text blocks and pictures. One model call maps them to the section kinds in
the ADR-1292 contract, with the source fenced as untrusted. Its answer is closed-world: every
sentence must appear in the source text (compared with whitespace folded), so the model arranges but
does not write. One error-fed repair, then a typed failure. With no model available, blocks become
`richText` sections in order, and the screen says so.

Prices, testimonials and form fields are listed as "not brought in", because each needs its real
owner here. The claims check of ADR-1292 marks figures without a source.

### D4 — Pictures

At most 20, 5 MB each, raster formats checked by content rather than by name, no SVG. They are fetched
through the same guard only when accepted, count against the org's storage, and reuse an existing
asset with the same hash. `createAsset` lineage records the source address.

### D5 — Download a page

`GET …/publishing/orgs/:org/pages/:id/export` returns a zip of the **published** page: `index.html`,
`site.css`, pictures at relative paths, and `README.txt`. It is `prerenderPage` output with asset
addresses rewritten, so there is no second renderer. Forms become a link to the live page, and no
visitor script is included. The file says: "A copy made on this date. It does not update, collect
answers or count visits." Limits: 200 files, 50 MB.

### D6 — Embed a page or one section on another site

- Off by default per page: `Page.embed?: { origins: string[] }`, up to 10 exact `https` origins.
- Served only on the org's bound host at `/embed/p/:slug`, with optional `?section=<id>`. The document
  is the page's prerender with `frame-ancestors` set to those origins. Every other page keeps
  `'none'`. A page with no list answers 404 at that path.
- The snippet is a `<script>` from that host that creates the frame and sets its height from
  messages. It accepts a message only from its own frame and origin, and only a bounded number.
- Tracking and consent are the runtime's own, inside the frame. Browsers partition storage there, so
  an embedded visit is not joined to other visits, and the settings panel says that. Session replay
  and heat maps do not run in an embed.
- The embed document has `noindex` and a canonical to the page.
- Refused for pages with a checkout, and on sites with custom code (ADR 1046).

The forms area's pop-up and embedded form (FRM-10) uses this same path and snippet with a form
section. There is one embed script for site content.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `features/cms` (`pageImport.ts`), `features/publishing` (`pageExport.ts`, embed) |
| 2 | Toggle | None new. Embed is per page and needs a live domain |
| 3–4 | Surface, nodes | None: rights confirmation is a person's act, so no run may import |
| 5–6 | Chat, agents | None, for the same reason. An agent may edit the draft afterwards |
| 7 | Public surface | `/embed/p/:slug` and its script, bound hosts only, same limits, uniform 404 |
| 8 | RBAC | Import `workspace:write`; export `workspace:read`; embed list `host:members:manage`, refused by the gate on a live page like SEO settings |
| 9 | Replay | No run is involved |
| 10 | Frontend | "Bring in a page" on the Pages screen, review screen, Export and Embed in page settings, four locales |

**RFC verdict:** none.

**Spend.** One model call per import, on the workspace's own provider and budget through
`resolveHeadlessAi`; ten imports an hour per user.

**Privacy and erasure.** `importedFrom.confirmedBy` joins `eraseCmsSubject` and `exportCmsSubject`. The
fetched HTML is never stored or logged. Text on the source page may name people; it is shown to the
person and saved only if accepted.

## Alternatives

- **Copy the HTML into a page.** Rejected: ADR 0009 and 1046 forbid stored markup.
- **A headless browser.** Rejected: heavy, and runs a stranger's script. Pages drawn only by script
  are reported as empty.
- **Publish by static export.** Rejected by ADR 0295; unchanged.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | `pageImport.ts` read, parse, map, both routes, pictures, provenance, erasure | A redirect to a private address is refused; an invented sentence is refused; no rights flag, no fetch | `cms-route.test.ts`, `web-research-ssrf.test.ts`, `cms-erasure.test.ts`. Follow redirects automatically: red |
| P2 | Review screen | Nothing is saved before Accept | `CmsPage.test.tsx`. Save on propose: red |
| P3 | Export | The zip opens offline with no request to our host; a draft is 404 | `publishing-route.test.ts`. Leave one absolute address: red |
| P4 | Embed document, snippet, settings | Frames only on listed origins; other pages still refuse framing; the frame resizes | `adr1015-site-runtime.test.ts`, `custom-domains.test.ts`, `siteRuntime.test.tsx`. Use `*`: red |

P1 needs ADR-1292 merged. P1's new dependency is added with `npx -y npm@10.9.8`, checking the
lockfile's added and removed lists.

## Dependencies and overlaps

- FRM-10 (forms area) builds on P4. PLT-16 (whole-client export) may call D5 per page.
- the ADR 1046 addition and this ADR both change the page policy builder in `siteRuntime.ts`: land in either order,
  rebase the second.

## Open questions (defaults chosen)

1. Import several pages at once? **No.** One address at a time keeps the rights question real.
2. Export a whole site? **No**, per page. Whole-client export is PLT-16.

## Corrections from building P1 (2026-12-22, PR #7316)

- **No invented sentences, by construction.** The model returns block numbers and the host inserts the source's own words.
  There is no field that could carry made-up text. This replaces the after-the-fact comparison.
- The section table is built on the CMS limits, because ADR-1292's contract is not on main. When it lands, its claims check
  applies to an imported page too.
- A picture's source address is in the asset's rights note; `derivedFrom` holds an asset id.
- Text hidden only by a stylesheet cannot be detected, so the person sees it in the proposal.
- A copy is held until its page is saved (`heldUntil` on the asset): the library does not show it, a lookup by its id finds
  nothing, and another page, a test version, a shared section or any other pick of its token is refused as a file that does not exist. The save shows it
  and lets it be found by its bytes (`shareHeldAsset`). An import that ends without a page removes its copies, which nothing can have used.
- A hold lasts one hour at most. If the server stops before the page is saved, the copy is then **shown**, not removed: it is an
  ordinary asset whose rights note says where it came from, and a person can delete it. The import does not remove a copy
  whose hold has passed. The organization's storage and asset count include a held copy.
- D2's reader calls `strictEgressFetch` (`host/webhookEgressGuard.ts`), the guarded fetch for an address a person typed or a
  run supplied. The operator's private-network settings do not apply to it. Web research reads its pages through it too.
- `htmlparser2` is a new dependency (7 lockfile packages added, none changed).
