# ADR 1289 — Google consent signals on published pages (PLT-11)

Status: Accepted

Companion analysis: `docs/research/campaign-studio-gap-analysis.html` (PLT-11, R1, Must).

## Context

PLT-11 asks for "Google consent signals for ads and analytics": a published page
that runs a Google tag tells Google, before the tag may use cookies, what the
visitor agreed to (Google Consent Mode v2: `ad_storage`, `ad_user_data`,
`ad_personalization`, `analytics_storage`). Google requires these signals for
visitors in the EEA and the UK.

Measured on `origin/main` (2026-12-20) before this ADR:

1. **No published page loads a Google tag at all.** A workspace can save a
   Google pixel id (`campaign-connectors:pixel`, ADR 0297 D1) and the public route
   `GET /host/openwop-app/public/:orgId/pixels` returns it, but nothing calls that
   route. The site runtime (ADR 1015, `frontend/react/src/site-runtime/main.ts`)
   loads only first-party modules.
2. **No visitor is ever asked about advertising.** The banner records `analytics`
   and, where offered, `analytics.replay` (ADR 0951). Nothing asks for or records
   an advertising choice.
3. **The pixel route checks the wrong subject.** It judges consent for the `vk`
   query parameter (the analytics visitor key), but the banner records consent
   under the subject of its consent token (ADR 0586). The two never match, so the
   route judges a visitor with no record by the regime default. On an opt-out
   site that default is `allowed` for any `vk` string.
4. **The prerender CSP admits only same-origin script** (ADR 1015 D7), so a
   Google tag would be blocked even if something loaded it.
5. **The `marketing` category is an umbrella** over `marketing.email|sms|push|
   whatsapp` (ADR 0227). Storing a banner "advertising: yes" as `marketing: true`
   would let that subject count as agreeing to marketing email.

## Decision

**D1 — A new strict category, `advertising`.** Added to `OPTIONAL_STRICT_CATEGORIES`
beside `analytics.replay`: only a recorded explicit `true` permits it. No umbrella,
no opt-out-region default and no toggle-off escape grants it, and it is not a
`marketing.*` channel, so it never implies marketing email (finding 5). It is
strict in every region, including opt-out ones: ad cookies are asked for
everywhere, the same posture the 16 December decision took for heat maps
(consenting visitors only).

**D2 — The banner asks only when the site uses an ad tag.** campaign-connectors
registers a visitor-choice provider (ADR 0951 D1 seam) that offers `advertising`
when its toggle is on for the tenant, the owner's public runtime has not lapsed,
and the site's org has an active pixel. The posture response then lists
`advertising` in `choices`. It says that the site uses advertising cookies, which
the law requires the banner to say anyway; it does not say which platform.

**D3 — The pixel route judges the consent token's subject.** `GET …/public/:orgId/pixels`
takes the consent token (`ct`) and answers pixels only when the token verifies
and its subject has `advertising: true`. The `vk` parameter is ignored. An absent,
invalid or unreadable token answers `{ pixels: [] }`, the same as today's refusal,
so the response still never distinguishes "none configured" from "not consented".
This fixes finding 3 for the pixel lane. The conversions relay keeps its current
check in this ADR (see Open questions).

> **CORRECTED 2026-12-21: D7 moves the relay too,** resolving that open question
> with its recorded default.

**D4 — Consent Mode v2, basic implementation.** The site runtime loads Google's
tag (`https://www.googletagmanager.com/gtag/js?id=<id>`) only after the visitor's
stored choice says `advertising: true` and the pixel route returned a Google id.
Before the tag script is added it pushes
`gtag('consent','default', {ad_storage, ad_user_data, ad_personalization: 'denied', analytics_storage: 'denied', wait_for_update: 500})`,
then `gtag('consent','update', …)` with the visitor's choices:
`advertising` → the three ad signals; the analytics decision → `analytics_storage`.
A later change of either choice sends another `update`; withdrawing advertising
sends all four as `denied`. A page cannot unload a script, so withdrawal relies on
Consent Mode, and no further tag is loaded. "Basic" (no tag before consent), not
"advanced" (cookieless pings before consent), because this host never sends a
visitor's data to a third party before they agree.

Only Google is loaded in this ADR (the 16 December decision: Google first). Meta
and TikTok ids stay stored and unloaded; their loaders are later work.

**D5 — The CSP widens only for a site that needs it.** A host seam
(`host/siteScriptOrigins.ts`) lets a feature add origins to the prerender CSP for
one bound site. campaign-connectors adds Google's tag origins only when it would
offer `advertising` (D2) and the active pixel is Google's. `sendPrerenderHtml`
asks the seam only when the runtime tag is injected; every other prerender
response keeps `PRERENDER_CSP` byte-for-byte. The additions are fixed literals
(Google's documented origins for Google Ads and GA4), never tenant input.

**D6 — A Google id has a known shape.** The runtime loads an id only if it matches
`^(AW|G|GT|DC)-[A-Z0-9-]{4,30}$`; anything else is skipped. New Google pixel ids
are validated to the same shape on save. Stored rows that do not match are left
alone and simply never load.

**D7 — The conversions relay judges the same subject and category** (added
2026-12-21, the open question's default). `POST …/public/:orgId/conversions`
takes the consent token in the body (`ct`) and records a row only when its
subject has `advertising: true`. The `vk` field is ignored. The row stores the
token's subject as `visitor`, the field erasure (ADR 0907 D8) and the send-time
check already key on, so a consent subject's erasure now finds its conversions.
The hourly send re-checks `advertising` for that subject: a withdrawal or an
erasure drops the row, an unreadable store holds it. One function,
`advertisingAllowedForSubject` in `adTags.ts`, serves both checks; the old
`marketingAllowedOrUnreadable` is deleted. Like the pixel route, the relay now
needs the visitor's own yes, so an opt-out site no longer accepts conversions
from visitors who never answered. Rows queued before this change carry a `vk`
with no `advertising` record, so the next send drops them rather than sending
them unverified. No frontend posted to this route, so no caller changes.

**D8 — A consented form lead is a server conversion** (added 2026-12-21, Campaign
Studio ADS-10, server half). A form-submission sink (`campaign-connectors-lead`,
`leadConversion.ts`, on the ADR 0330 seam) queues one `lead` row on the relay
when a live submit carried a consent token the server verified, that subject's
`advertising` is a recorded yes, the feature is on and not lapsed, and the org
has an active pixel. The event id is `form:<submissionId>`, so a repeat is one
row and a browser event sent with the same id can be de-duplicated by the
platform. The email is hashed by the relay; the row keeps the subject as
`visitor`. A quarantine release or a seed has no live request, so it queues
nothing. The sink never changes or fails the submission.

**D9 — A lead carries the ad click the visitor arrived with** (added 2026-12-22,
ADS-10). An ad platform matches a server conversion to its ad by the click id it put
on the landing address: Google's `gclid`, or `gbraid`/`wbraid` for iOS app traffic,
and Meta's `fbclid`. Without one, a lead matches only by its hashed email.
- **Kept on the device only under an advertising yes** (`features/site/adClick.ts`).
  The site runtime reads the click id from the address bar and keeps it per site
  (`owp:adclick:<orgId>`), with the click time, for 90 days (Meta's window). A yes
  given on the landing page keeps that page's id. A refusal, a withdrawal or a site
  that no longer asks about advertising deletes it at once. While the site's
  settings are still loading nothing is decided, so a page load never deletes a
  click the visitor allowed. The analytics beacon still sends only a marker (ADR
  1276 D2), never the value.
- **Sent with the form.** Under that yes, both form doors carry the consent token
  and the click: the server-rendered form as hidden fields (`owp_gclid`,
  `owp_gbraid`, `owp_wbraid`, `owp_fbclid`, `owp_fbclid_at`), and the SPA renderer as
  `adClick` in the submit body. Neither needs an analytics yes.
- **Checked on the server.** `adClickOf` (`forms/publicSubmit.ts`) keeps only the
  shapes a platform issues, and a Meta click only with a real past time inside 90
  days. The click reaches the sinks on `SubmissionCapture.adClick` only with a
  consent token the server verified, and it is never stored on the submission. The
  lead sink (D8) still checks the advertising choice for that token's subject before
  it passes the click to the relay, which builds `fbc` from the click time, never
  from "now".

**D10 — The thank-you page reports the lead in the browser, under the same id**
(added 2026-12-22, ADS-10). Google counts a conversion once per conversion action
and order id, and the server upload already sends the relay event id as its order
id (`host/adsWire.ts`).
- **A Google Ads tag carries a lead conversion label** (`leadConversionLabel` on the
  pixel row): the part after the slash in Google's `send_to` value. It is saved only
  in Google's shape and only for an `AW-` tag, absent keeps it, and `null` clears
  it. It is not a secret (Google's own snippet puts it on the page), so the public
  pixel route serves it, with the tag id, to a consented visitor only (D3).
- **The custom-domain thank-you names its lead.** After a clean submission whose
  post carried a consent token, and never on a redirect, the server adds a hidden
  `data-owp-lead="form:<submissionId>"` marker (the D8 `leadEventId`). It names only
  the visitor's own submission. A held submission gets no marker, because the
  server queues no conversion for it.
- **The Google tag reports it once.** When the tag starts under the advertising yes
  (D4), it reads the marker, removes it, and sends
  `gtag('event', 'conversion', { send_to: '<AW-id>/<label>', transaction_id })` to
  each Ads tag with a label. A marker of any other shape is ignored.

Not yet: Meta and TikTok browser tags are not loaded. The app's own form pages are
D11.

**D11 — The app's own published pages report leads from the server only**
(decided 2026-12-22, ADS-10). A form on a page the SPA renders (`/s/…`, a funnel
step, the front page) sends its lead, consent token and ad click to the same public
submit (D8, D9), so the server conversion goes out with the click id. The click is
kept there by the visitor consent banner, which runs the same `syncAdClick` on load
and on every change of the choice (the site runtime does it on custom domains), and
the form checks its own address at submit. It gets no browser event, because the
Google tag never loads there.
- **Why not load the tag there.** Those pages are served from the app's own origin,
  whose policy allows scripts only from itself and Google sign-in (`firebase.json`
  `script-src`). Adding `googletagmanager.com` would run an outside ad script on the
  same origin as signed-in users' sessions, for every page of the app, not only the
  public ones. A custom domain is its own origin, which is why D4 loads it there.
- **Alternatives weighed.**
  - (a) Server conversion only. Chosen. Google matches the lead on the click id the
    server sends; the browser event adds a second signal, not the only one.
  - (b) Widen the app origin's `script-src` for public pages. Rejected for the
    reason above: one policy covers the whole origin.
  - (c) A sandboxed frame on a separate origin that loads the tag and reports the
    lead. Possible later, if a design partner needs browser-side counting on
    app-hosted pages. It needs a new origin, its own CSP and a message channel,
    so it waits for a real need.
- **What a workspace should do** to get both signals: publish on a custom domain.

## Alternatives weighed

- **Store the banner answer as `marketing`.** Rejected: finding 5.
- **Consent Mode "advanced"** (tag loads before consent, cookieless). Rejected:
  it sends visitor data to Google before any agreement.
- **Load the tag from the server-rendered HTML.** Rejected: the HTML is cached
  and shared, and the decision is per visitor.
- **Widen the CSP for every site.** Rejected: ADR 1015 D7 keeps CMS content from
  adding script; only a site with an active Google tag should admit Google.

## Trade-offs

- A visitor who allows advertising but refuses analytics still gets the Google
  tag, with `analytics_storage: denied`. Google receives ad signals only.
- The SPA's public pages (`app.openwop.dev/…`, not a custom domain) are not
  covered: their CSP is the hosting config's. Custom domains are where campaigns
  publish (ADR 1015).

- **An ad tag now needs the consent feature on.** Before this, with consent off,
  `isAllowed` was permissive and the pixel route served pixels to any request that
  carried a `vk`. `advertising` is strict, and only a visitor can grant it through
  the public consent lane, so a site with consent off can never grant it and no ad
  tag loads there. That is deliberate: the alternative is loading a third-party ad
  tag with no recorded yes. An operator who adds a Google tag must turn on consent.
- **Existing Google pixels with ids that are not Google tag ids** stay saved, but
  are never loaded (the loader and the CSP check the shape too). Re-saving one is
  refused with the reason.

## Phases

| Phase | Scope | State |
|---|---|---|
| P1 | Backend: `advertising` category (D1), visitor-choice provider (D2), pixel route on the consent token (D3), CSP seam and Google origins (D5), Google id shape on save (D6). Tests: `test/campaign-connectors.test.ts` "ADR 1289" block | #7241 |
| P2 | Site runtime and banner: the advertising question, its stored choice, the Consent Mode loader (D4). Tests: `features/site/__tests__/replayConsent.test.tsx` "ADR 1289" block | #7241 |
| P3 | The conversions relay on the consent token (D7). Tests: `test/funnel-d-adjacent.test.ts` D1, `test/ads-conversion-delivery.test.ts` D7, `test/adr0849-consent-authority.test.ts` D4 | #7270 |
| P4 | A consented form lead queues a server conversion (D8). Tests: `test/campaign-connectors.test.ts` "ADR 1289" D8 | #7270 |
| P5 | A lead carries the ad click (D9). Tests: `test/campaign-connectors.test.ts` "ADR 1289" D9, `test/custom-domain-form.test.ts`, `features/site/__tests__/siteForm.test.ts` | this PR |
| P6 | The thank-you page reports the lead with the same id; a Google lead conversion label (D10). Tests: `test/campaign-connectors.test.ts` D10, `test/custom-domain-form.test.ts`, `features/site/__tests__/replayConsent.test.tsx`, `features/campaign-connectors/__tests__/pixelsGoogle.test.tsx` | this PR |

## Open questions

- [x] The conversions relay (`POST …/public/:orgId/conversions`) still judges the
  `vk` subject (finding 3). Move it to the consent token too, with the same
  `advertising` category. Default: yes, as a follow-up; it changes what an
  opt-out site accepts. **Done as D7 (P3).**
- [ ] The browser half of ADS-10: the thank-you page sends the platform event
  with the `form:<submissionId>` id, and the visitor runtime keeps click ids once
  advertising is allowed. Default: next, after D8 lands. **Done as D9 and D10
  (P5, P6) for custom-domain pages. App-hosted pages are server-only (D11).**
- [ ] Meta and TikTok loaders, each with its own consent signal. Default: after
  Google is proven live.
