# ADR 1339 — On-page overlays, testimonials with permission, and live activity notices

Status: Accepted (2026-12-22, user direction: build all planned work)
Requirements: ENG-07 (R2), ENG-08 (R3), ENG-09 (R3)
Pop-up forms (FRM-10) and page questions (BEH-15) are decided in ADR 1324
Extends: ADR 0204 C4 (shared sections), ADR 0836 (publish checks), ADR 1015 (visitor runtime)
Paths are under `backend/typescript/src/` unless they start with another top folder.

## Context

Published pages have no announcement bar or guide. A quote on a page has only text, a
name and a role (`features/cms/cmsService.ts`, the `quotes` case), so a quote with no name and
no permission goes live. Nothing shows real recent activity. The app's tutorials and
walkthroughs are for signed-in users and are not reused here.

| Need | Existing owner | Use |
|---|---|---|
| Reusable page content | `cms:sharedsection` (`cmsService.ts:3803`), at most 100 per client | An overlay is one of these |
| Shared content on a page | `resolveSharedRefs` (`cmsService.ts:4054`) | Quotes resolve the same way |
| Publish checks | `publishBlockers` and the `publish_blocked` refusal | Two new rules |
| Script on a client's own domain | `frontend/react/src/site-runtime/main.ts`, served by `features/publishing/siteRuntime.ts` | One lazy module |
| Same page in the app | `frontend/react/src/features/site/FrontPage.tsx` | Same module |
| Visitor choice and id | `visitorConsent.ts`, `getVisitorKey` in `visitorBeacon.ts` | Reuse |
| Events | `postEvent` and `sendCtaClick` (`visitorBeacon.ts`) | Shown, closed, clicked |
| When to open, how often | `features/site/displayRules.ts`, decided in ADR 1324 D2 | The one rule engine. A form opens through the form's own `displays` |
| Orders and bookings | `registerOrderPaidObserver` (`features/commerce/commerceService.ts:1918`), `claimSlot` | Source of notices |

## Decision

### D1. A guide or announcement is a shared section with a placement

```ts
interface SharedSection { /* existing fields */ placement?: OverlayPlacement }
interface OverlayPlacement {
  as: 'bar' | 'popup' | 'slide-in';
  enabled: boolean; startsAt?: string; endsAt?: string;
  pages: { all: true } | { pageIds: string[] };       // same shape as FormDef.displays
  trigger: { kind: 'load' } | { kind: 'delay'; seconds } | { kind: 'scroll'; percent } | { kind: 'leave' };
  audience?: 'everyone' | 'returning'; everyDays: number;   // default 30
}
```

No new store, route family or toggle. **A pop-up form or a page question is not made here:**
it is a form with a display rule, owned by the form display ADR. A placement whose section
type is `form` is refused on save with a link to that form's display panel. Both kinds call
`displayRules.ts`, so the limit of one overlay per page view covers forms, guides and notices
together. `load` is allowed only for a bar, which does not count as an overlay.

Defaults are safe: off, once every 30 days, never again after the visitor acts. Turning a
placement on is publishing, so it needs the publish permission and, where the client requires
review, the existing `content-publish` approval. Only published pages show it.

### D2. Public read and runtime

`GET /host/openwop-app/public/:orgId/overlays?page=<slug>` returns active placements for that
page, already localised and with only public fields. The page's Markdown and no-script forms
include an active bar as ordinary text, and never a modal.

`frontend/react/src/features/site/overlays.ts` is loaded lazily by both the app page and the
site runtime. A page with no active overlay downloads nothing extra.

**Frequency and consent** follow the form display ADR's D3: what was seen is kept in
`localStorage` when analytics consent allows it, otherwise in `sessionStorage`. The server
stores nothing about views. `returning` needs a consented visitor key. Shown, closed and
clicked counts are sent only with analytics consent.

**Accessibility** follows that ADR's D4 (focus, Escape, visible Close, reduced motion, half
height on small screens). A bar is a labelled region at the top of the page. It pushes content
down, never covers it, and never takes focus. The hard limits of the engine also apply:
nothing opens on a checkout step, over an open dialog, or while the visitor types.

### D3. Testimonials carry source, permission and date (ENG-07)

One new store, `cms:testimonial`. A shared section cannot hold it, because a permission
record must outlive any page and must be withdrawable, and a section's data is public.

```ts
interface Testimonial {
  testimonialId; tenantId; orgId; quote; name?; role?; company?;
  source: { kind: 'email' | 'form' | 'review-site' | 'interview' | 'other'; url?; note? };
  givenOn: string;                       // when they said it
  permission: { state: 'ask-first' | 'granted' | 'withdrawn'; at?; expiresOn?; method?: 'form' | 'recorded-by-staff'; evidence? };
  relationship: 'customer' | 'employee' | 'paid' | 'gifted'; disclosure?: string;
  contactId?; version; createdBy; createdAt; updatedAt;
}
```

- A `quotes` item may hold `testimonialId`. The server fills the text at read time and drops
  an item that may not be used, so a withdrawal takes effect at once on every page.
- `publishBlockers` gains `quote_no_permission` (a linked quote that is not granted or has
  expired) and `quote_unattributed` (a typed quote with no name or no link). Pages already
  live are not taken down. They show a warning and are checked at their next publish.
- These rules report through the one existing `publish_blocked` list in
  `features/cms/cmsService.ts` (`publishBlockers`, `assertNoPublishBlockers`). They add no list
  or refusal of their own, and a brand override does not lift them.
- `paid`, `gifted` and `employee` always print a disclosure under the quote.
- "Ask a customer" creates a form from a fixed preset with the exact quote, the name to be
  shown and a permission box that is not ticked in advance. The request email is sent by a
  person through the existing one-to-one email approval. The answer arrives through
  `registerSubmissionSink` and sets `granted` with the form submission as evidence.
- A daily job inside the CMS sweep tells the owner 30 days before a permission ends.
- An AI draft may only choose from granted testimonials. It cannot write a quote. The brief
  tools read them through one new read-only surface method on `ctx.features.cms`.

### D4. Live activity notices are real, recent and anonymous (ENG-08)

A notice is an overlay whose section type is the new `activity`, with data
`{ source: 'orders' | 'bookings'; windowHours: 1 to 72; minimum: number; productId? }`.

- The public answer is a **count and a period**, for example "7 people booked a visit this
  week". It never contains a name, a place, a time of one event or an order value.
- The server counts paid, not refunded, live-mode orders, or confirmed bookings, from the
  owner's own store when asked, cached for five minutes. Demo and test records and orders
  created by staff are excluded. There is no field in which to type a number.
- Below `minimum` (default 5, never under 3) it answers nothing and the page shows nothing.
  This also stops a small count from pointing at one person.
- A visitor who closes a notice does not see it again for 30 days in that browser, or for
  that visit when analytics consent was not given.
- The count reads people who bought or booked. The client's privacy page must say so, and
  turning a notice on requires confirming that once. The confirmation is stored on the row.
- A person who asked not to be used for statistics is left out when a `contactId` links them
  to an analytics refusal (`isPermittedForPurpose`, `features/consent/consentService.ts:568`).

### D5. Measuring

Overlay events carry the shared section id and go through the existing visitor event route.
The Guides list shows shown, closed and clicked, and links to the form displays beside them. An overlay can be tested later
as a page change through experiments. This ADR adds no second testing engine.

## Matrix

| Row | Answer |
|---|---|
| Feature-package | `features/cms`, extended |
| Toggle + admin UI | Existing `cms` toggle. Overlays appear on client domains only with `custom-domains.visitor-runtime` on |
| Workflow surface | None |
| Node pack | None in P1 to P4. `ctx.features.cms.listUsableTestimonials` is a read surface |
| AI-chat / envelopes | None new |
| Agent pack | None |
| Public surface | One read route, rate limited as other public page reads, uniform empty answer for an unknown client |
| RBAC + isolation | Edit `workspace:write`. Turning on uses the publish permission. Every read is by tenant and client |
| Replay / fork | No run involvement. The read surface returns ids and versions, so a recorded run keeps what it saw |
| Frontend | "On the site" page composes a Guides list, a Testimonials list and the existing Widgets page |

**RFC verdict:** host-only. No wire change.

**Erasure and export.** `cms:testimonial` declares `name`, `role`, `company`, `quote`,
`contactId` and `createdBy` as personal. Erasing the person deletes the testimonial, and
pages drop it at the next read. The exporter mirrors the eraser. Overlays hold no visitor data.

## Alternatives rejected

- **A pop-ups feature with its own store.** It would duplicate localisation, versions,
  sharing and form display.
- **Forms as overlays here.** The form display ADR already owns them.
- **Server-side frequency.** It would need an identifier before consent.
- **Named notices ("Maria from Leeds just bought").** Real names need consent, and invented
  ones are deceptive.
- **Permission as a tick box on the page section.** It would be lost when copied.

## Phases

| Phase | One PR | Files | Done when | Extend | Sabotage |
|---|---|---|---|---|---|
| P1 | D1, D2: bars, modals, slide-ins with frequency | `cms/{cmsService,routes}.ts`, `publishing/routes.ts`, `features/site/overlays.ts`, `site-runtime/main.ts`, `FrontPage.tsx` | A pop-up closes with Escape and returns focus. A guide and a form display never open on one page view. A second visit inside the limit shows nothing | `adr1015-site-runtime.test.ts`, `site-runtime/__tests__` | Give guides their own per-view limit |
| P2 | Editor and Guides list; D5 | `frontend/.../cms/*`, i18n | Turning on needs publish permission | cms screen tests | Allow turning on with edit permission |
| P3 | D3: testimonials and publish checks | `cms/testimonials.ts`, `cmsService.ts`, `publishing/sectionHtml.ts`, `SectionRenderer.tsx` | A withdrawn quote leaves the page and the no-script page at the next read | `faq-quotes-sections.test.ts` | Copy the text into the section |
| P4 | D3: "Ask a customer" | `cms/testimonialRequest.ts`, forms sink | Permission is granted only by a ticked box | `faq-quotes-sections.test.ts`, `cms-form-section.test.ts` | Tick the box in advance |
| P5 | D4: activity notices | `cms/activityNotice.ts`, section type | Four orders with a minimum of five answer nothing. A refunded order is not counted | `adr1015-site-runtime.test.ts` | Count demo orders |

ENG-09 is met by P1 and P2, ENG-07 by P3 and P4, ENG-08 by P5.

**Dependencies and overlaps.** P1 follows P1 and P2 of the form display ADR, which create
`displayRules.ts` and its place in the site runtime. If P1 lands first, it creates the file
with that ADR's contract. P3 shares `publishBlockers` with the
webinar ADR and with page work in area pages. A white-label image needs the site runtime.

## Outside steps (not ours)

Counsel should confirm testimonial and disclosure wording and the notice text per market.

## Open questions, with the default taken

1. How long is permission good for? Default: two years, editable.
2. Smallest count for a notice? Default: 5.
3. Block or warn on pages already live? Default: warn, then block at the next publish.
