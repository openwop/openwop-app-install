# ADR 1370 — Site delivery: fresh, light and measured

Status: implemented (P1 to P5)
Date: 2026-12-23
Program: ADR 1361. Reverses ADR 0205 D7. Extends ADR 0018, ADR 0352 P5 and ADR 0384
RFC verdict: none

## Context

- **Stale:** page HTML is kept in memory for up to an hour, and publishing does not clear it (`BE/features/publishing/prerenderService.ts:526`).
- **Heavy:** every visitor downloads the original image. No page offers sizes. Public files are cached for 60 seconds (`BE/host/assetAccess.ts:376`).
- **Unmeasured:** INP, one of the three Core Web Vitals, is not collected (`FE/platform/measureWebVitals.ts`), and results are not shown by page.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Page cache | `TtlLruCache`, `publicReadCache.ts`; key built in `prerenderPageCached` | Extend the key |
| "This page changed" | `BE/host/cmsPageLifecycle.ts` | Reuse |
| Image files, access, revocation | Media library; ADR 1122 and ADR 1211 decide each read | Extend. Every size follows the same decision |
| Crop boxes | `MediaAsset.renditions` (ADR 0352 P5): shapes only, no files | Reuse for focal point. The new field needs another name |
| Image size on record | `width`, `height` on the asset | Reuse |
| Speed collection | `measureWebVitals.ts`, one observer for app and sites | Extend |
| Speed as a page check | ADR 1316 | It reads what this collects |

## Decision

### D1 — A site sequence number ends stale pages

`host/siteState.ts` keeps one small row per organisation, `{ orgId, contentSeq }`. It rises on anything a visitor can see: page publish, unpublish or live edit, shared section, menu, SEO, style, and records shown on pages.

The page cache key includes the number, read once per request. So a publish is visible at once **on every server**, with no message between them. Old entries age out.

- Raising is a compare-and-swap retry after the content write. If it fails, the publish still succeeds, the failure is logged, and the page is stale for one cache lifetime, as today.
- If the row cannot be read, the page is drawn fresh and not stored.
- Cost: one keyed read per page view. It replaces up to an hour of wrong content.
- `Cache-Control` for shared caches falls from an hour to 60 seconds with `stale-while-revalidate`. The number also goes into the `ETag`. Not every edge here honours `If-None-Match`, so freshness does not depend on it.

ADR 1366 adds `activeReleaseId` to the same row.

*Corrections while building P1 (2026-12-23):*

- **Records do not raise the number.** A record list on a page may read another workspace's published records, so there is no one site whose number to raise. A page that shows records is instead kept for 60 seconds.
- **The number is not put in the `ETag`.** Express already derives the tag from the page's bytes, which is stricter: an unchanged page keeps its tag when some other page changes.
- **The list of published pages uses the number too** (menu, sitemap, feed, blog). It was a second cache with its own minute of staleness, and ADR 1362's menu reads it.
- The page cache works only where `OPENWOP_PUBLIC_BASE_URL` is set, so a host without it was never stale.
- What raises it: any page a visitor can see changing, shared sections, search settings, languages and one language's release, and the organisation's name. The site brand has its own one-minute cache and is added in ADR 1363.

### D2 — Image sizes are made in the browser that uploads

On upload, the editor makes 480, 960 and 1600 px wide copies in WebP, or in the original format where the browser cannot, and never enlarges. They are stored as `sizes` on the asset.

- The server checks each copy: real type from its bytes, header size, the same proportions within 1%, and smaller than the original. A bad copy is dropped and the upload succeeds.
- Copies share the original's owner, access decision, quota, replacement and deletion. Revoking the image revokes every size.
- Pages emit `srcset`, `sizes`, `width`, `height` and `loading`. The first hero image loads at once with high priority; the rest are lazy.
- Images with no copies, such as older or AI-made ones, are served as today. Opening one in the media library offers **Make sizes**.

*Notes from building P3 (2026-12-24):*

- **The measurement this ADR asked for:** of the 25 public pages in the sitemap of `app.openwop.dev`, 24 have no image at all. The other has two, 185 KB together, beside 9 KB of HTML. So this does nothing for our own site today. The gain is for customer sites built from photos, and it is still unmeasured there.
- A copy has no address of its own. It is asked for through its original, `?w=480`, so one access decision, one withdrawal and one deletion cover every size. A width that does not exist returns the original.
- The copies are made after the upload has succeeded. If the browser cannot make them, or there is no room left for them, the upload still stands and the page uses the original.
- A GIF gets no copies, because a copy would lose its movement.
- The page adds these to its finished HTML in one pass, so no section type had to change. "First" is the first image in the page's own content, not a logo in the site's header.

### D3 — Longer caching where it is safe

A public image's address names fixed bytes: no media call rewrites an asset in place, and P4 adds a test that keeps it so. A page's grant can still be withdrawn, and ADR 1122 chose 60 seconds so that withdrawal acts quickly. The limit becomes one hour, **only** for images on a published page. Private and signed reads do not change. An operator can set it back.

*Notes from building P4 (2026-12-23):*

- The setting is `OPENWOP_PAGE_IMAGE_TTL_S` (seconds, at most 3600). `60` restores the old behaviour.
- "On a published page" is read from the image's own list of public places, so an image that only a share link or a product shows keeps the 60 seconds, and so do videos and files.
- Unpublishing a page stops new visitors at once. Somebody who already loaded the image may keep seeing it for up to an hour, on that device.

### D4 — Measure INP and show it by page

- `measureWebVitals` adds INP: the slowest interaction, ignoring one in every fifty, as the metric defines. Pages with no interaction send nothing.
- Site analytics shows LCP, INP and CLS at the 75th percentile by page and device over 28 days. Under 50 samples it says "Not enough visits yet".
- Collection stays behind the visitor's analytics consent.

*Notes from building P2 (2026-12-23):*

- The by-page table uses the period chosen on the page (7, 30 or 90 days, or all time), as every other figure there does, and not a fixed 28 days.
- A reading now carries its page's path. Readings stored before this have none and appear only in the overall table.
- The visitor script loads the measuring code after the page starts. That took about 1.2 KB out of its first file.

### D5 — One address for each language

Every `hreflang` points at the same address today, so search engines cannot index a language. On customer sites, a non-base language gets a path prefix: `/pt/p/<slug>`. The base language keeps its address.

- The prefix decides the language. The visitor's browser setting only picks the language of an address without one, and never redirects.
- Each language page has its own canonical, `hreflang` set and sitemap entry. A withheld language is a 404.
- A language prefix is reserved the same way ADR 1315 reserves paths. An existing page with that address wins, and the settings screen says so.

*Notes from building P5 (2026-12-24):*

- Nothing can clash with a prefix today: every page but home and pricing sits under `/p/` or `/blog/`. So there is nothing to reserve and nothing for the settings screen to warn about. It shows what the addresses look like instead.
- The base language has no second address. `/en/p/about` on an English site is a 404, so a page never has two.
- Links inside a page keep the visitor in the language they are reading. A link to a page that is withheld in that language goes to the base address.
- An address on the app's own origin does not change, and podcast pages have no language address.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `publishing`, `media`, `analytics`, `custom-domains`; core `host/siteState.ts` |
| 2 | Toggle | None for D1 to D4: they change speed, not features. D5 follows `cms-localization` |
| 3 | Workflow surface | None |
| 4 | Node pack | None. ADR 1369's `find-pages` can filter on speed |
| 5 | Chat | None |
| 6 | Agent pack | None |
| 7 | Public surface | Same routes; sizes use the asset route and its access decision. Uniform 404 |
| 8 | RBAC | Copies need the original's upload right |
| 9 | Replay | Not a run |
| 10 | Frontend | Upload step, speed table, language addresses, four locales |

## Privacy and erasure

`siteState` holds no personal data. Image copies are deleted with their original, through the same erasure and quota paths. Drawing a copy in the browser also drops hidden camera data such as location. INP adds no text or element names.

## Alternatives weighed

- **`sharp` on the server.** Good quality and works for every image. Rejected for now: it parses untrusted files in the main server process. It can return as a separate job if many images lack copies.
- **A hosted image resizer.** Rejected as the default: another vendor sees customer images, and self-hosted operators would need one.
- **Tell every server to clear its cache.** Rejected: messages get lost, and a server that was asleep would serve old content.
- **`?lang=pt` addresses.** Rejected: they work, but people do not share or trust them as well as paths.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 | A second server shows a publish on its next request | `publishing-route.test.ts`. Leave the number out of the key: red |
| P2 | D4 | INP is reported and shown by page | Web-vitals and analytics tests. Report the fastest interaction: red |
| P3 | D2 | A phone downloads the 480 px file; a wrong-shape copy is dropped; a revoked image is refused at every size | Media and `asset-serve-path.test.ts`. Skip the access decision for copies: red |
| P4 | D3 | Withdrawn images stop within the limit; private reads do not change | Asset access tests. Apply it to signed reads: red |
| P5 | D5 | Each language is one address with its own canonical | `custom-domain-canonical.test.ts`, `cms-withheld-locale-never-served.test.ts`. Serve a withheld language: red |

P1 comes first: ADR 1366 depends on it. Before P3, measure how much of page weight is images on real pages, so the gain is known and not assumed.

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `host/siteState.ts`; the number in both public cache keys; `publicPageCacheControl` (60 s) | `publishing-route.test.ts` "a visible change is served at the next request" |
| P2 | `interactionMeter` in `measureWebVitals.ts`, `pageVitals` in the summary, the table on the Analytics page | `siteRuntime.test.tsx` "INP", `analytics-route.test.ts` "ADR 1370 D4", `analyticsRound2.test.tsx` "speed by page" |
| P3 | `setMediaAssetCopies` and `mediaCopyOf` in `host/inMemorySurfaces.ts`, `PUT …/assets/:assetId/sizes`, `publishing/pageImages.ts`, `media/imageSizes.ts` in the browser | `media-byte-gc.test.ts`, `adr1122-asset-serve-access.test.ts` and `custom-domain-canonical.test.ts` "ADR 1370 D2", `assetDetailsDialog.test.tsx` "smaller copies" |
| P4 | `assetCacheControl` in `host/assetAccess.ts` | `adr1122-asset-serve-access.test.ts` "ADR 1370 D3" |
| P5 | `publishing/siteLanguage.ts`, `languageRewrite` in `middleware/customDomain.ts`, canonical, `hreflang` and sitemap per language | `custom-domain-canonical.test.ts` "ADR 1370 D5" |

*Correction (2026-12-25, ADR 1377 item 7):* the by-page table left the analytics summary. Speed by page is its own
report, `GET /host/openwop-app/analytics/orgs/:orgId/page-speed` (`analytics/pageSpeed.ts`), read when a person asks for
it, for phones by default. The site sends one message a visit with all its readings instead of one for each. Layout
movement is the largest burst, as the limits define it, not the total. A page with under 50 readings says so.
`adr1030-designed-pages.test.ts` holds the weight of rendered customer pages to a budget.

*Correction (2026-12-26, ADR 1377 item 7):* layout movement was sent as 0 by browsers that cannot measure it, so every
iPhone reported a perfectly still page. It is now sent only where the browser can tell, and nothing is sent from a tab
that opened in the background. Messages from before this change (one metric each) are left out of the by-page report
whole, and their layout movement out of the site-wide figure, so nobody waits for old zeros to age out. A page whose visitors could not
measure one part gets a result from the rest, and the screen names the missing part. Three visits a browser session count
on a page. The weight budget counts the pictures and fonts a page loads from its own site.

*Correction (2026-12-26, third review):* "could not be measured" is said only when under a tenth of the measured visits
have a part. With more than that and under 50 readings the result is withheld ("49 of 50 visits needed"), taps included,
so a page is never "good" beside a part that is still being counted. A part that stays poor even if every missing visit
were perfect is called poor at once. The stylesheet budget can hold each page design to a limit of its own.

Also: `siteLlmsTxt` serves `/llms.txt` on a customer address (`custom-domain-sitemap-robots.test.ts` case 6). Off a customer address the path stays the docs feature's (`docs-mcp-tools.test.ts`).

*Correction from the review of #7746 (2026-12-25):* `/faq`, `/old` and `/our-team` have the
shape of a language, so a redirect saved for one answered 404. An address whose language the
site does not have now asks for a redirect saved for the whole address first (ADR 1315 D3).

## Open questions, with the default used

1. AVIF as well? **No.** Browsers cannot reliably write it.
2. Our own site still sends people the full app. **Not solved here.** It is a separate decision with a different cost.
