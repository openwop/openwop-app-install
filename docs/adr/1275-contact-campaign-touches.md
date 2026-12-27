# ADR 1275 — A contact's campaign touches (Campaign Studio CRM-03)

Status: implemented (P1; Campaign Studio CRM-03)

## Context

Campaign Studio requirement **CRM-03** (R1): "First, last and all known campaign
touches" per contact. The gap analysis graded it D. The data already existed in two
places:
- the analytics events carry UTMs, ad click ids and email-click tokens;
- a public form submit and an email click deterministically link the visitor's session
  to the contact (ADR 0226, ADR 0857).

What was missing was any read that put the two together for one contact, and any
screen that showed it. Attribution (ADR 0956) already builds touch paths from the same
rows, but only per conversion, to credit campaigns.

ADR 0956 also settled one constraint: **there is no derived touch store**. A stored
copy of touches would be confidential personal data with its own eraser, retention
purger and rebuild sweep, and it could serve an erased touch between sweeps. Reading
the source rows keeps the analytics eraser and retention purger as the only copies to
clean.

## Decision

### D1 — touches are read, not stored

`GET /host/openwop-app/crm/contacts/:contactId/touches` reads the contact's linked
sessions (`sessionsForContact`, fresh). It then reads those sessions' touch events in
one tenant-indexed scan (`listTouchEventsForSessions`, `analyticsService.ts`). The
answer is:

```
{ status: 'ok', first, last, touches (≤ 200, newest last), total, linkedSessions }
| { status: 'unavailable' }
```

- A touch is exactly what attribution counts as one (`touchPaths.ts` `isTouch`), and it
  is mapped by the same function (`toTouch`) and the same campaign resolver
  (`orgCampaignResolver`, the attribution resolver for one org, with names). So the
  contact and the attribution report can never name different campaigns for one visit.
- Each touch carries the campaign (id and name, or the raw `utm_campaign` when it maps
  to none), the source, medium and content, the ad reference (`utm_id`, ADR 0956 D6),
  the click-id kind, the channel and **the page the visitor landed on**.
- Consecutive identical touches in one session collapse to the first, as in the touch
  paths: a site that re-sends its UTMs on every page view is one visit.
- `first` is taken from the full list before the cap, so the cap can never drop it.

### D2 — who sees which touches

The route uses the one contact access check (`requireVisibleContact`, ADR 1256 D2): a
contact the caller cannot see is the same 404 as a missing one. Within a visible
contact, a touch is shown only from an org the caller sees the contact through:

- an **assigned** contact (`contact.orgId`): only that client's events, even for an
  admin who can read every org. A visitor who also browsed another client's site never
  shows that client's campaigns on this client's contact;
- a **not-assigned** contact: the orgs the caller can read (the root with root read, a
  client with read on it; everything for an admin).

A form's contact belongs to the form's org (ADR 1256 P3), so the usual case is the
first rule.

### D3 — a host seam, because `crm` cannot import `campaign-intel`

`crm` owns the contact and its access check. `campaign-intel` owns touches and the
campaign resolver, and imports `email`, which imports `crm`: a direct import would be
a cycle. `campaign-intel` registers a reader on `host/contactTouches.ts` at boot. In a
build without it, the route answers `unavailable`, never an empty list, so a missing
feature is not mistaken for a contact with no touches. The reader is not gated on the
campaign-intel toggle: the touches are CRM data about the contact, and the route is
gated on the `crm` toggle.

### D4 — on the contact

The contacts table (list and card view) gains a **Touches** action, named per contact
for screen readers. It opens a dialog (`ContactTouchesModal.tsx`) that reads on open
for that contact only, never across the list, as the lead score does. The dialog shows:
- the first touch, and the last when there is more than one: the campaign, source /
  medium, time and landing page;
- every touch, newest first, in a `TableScroll` table: when, campaign, source, ad, page;
- each state in words: loading, a failed read, a build without touches, no linked visit
  yet ("a visit is linked when they send a form or click a tracked email"), and linked
  visits that carry no tag.

## Alternatives weighed

- **Store first and last touch on the contact at form capture.** The obvious design,
  and what the gap's wording ("stored first, last and all touches") suggests. Rejected
  for ADR 0956's reason: it is a second copy of personal data that the analytics eraser
  and retention purger do not reach, and an email click after capture could not update
  it without a writer of its own.
- **Put the read in `campaign-intel`'s routes.** Rejected: the contact's access check
  lives in `crm`, and the CLAUDE.md rule is one predicate shared by every door, not a
  second copy in another feature.
- **Show every org's touches to anyone who can see the contact.** Rejected: an agency's
  client would see another client's campaign names through a shared visitor.

## Implementation record

| Phase | Commit | Tests |
|---|---|---|
| D1–D4 | `7d843dbca` | `analytics-identity-link` (form-to-contact capture: an ad visit before a public form submit is the first touch with campaign, ad and page, a later email visit the last, repeats collapsed, a stranger's visit excluded; an assigned contact shows only its org; a not-assigned one shows the orgs the reader can read; a stranger 404; a build without the reader says unavailable), `adr1185-iso10-cross-tenant-routes` (the new route), `contactCustomFieldValues` (the dialog: on demand for that contact, first and last, newest first, every state) |

Sabotage: 11 backend and 8 frontend breaks, each red.

Not covered by a test: the 200-touch cap keeping the first touch (it is one line,
`touches[0]` before `slice(-200)`).

## Open questions

None for the user. An agent tool for touches (so the CRM agent can read them) is a
follow-up. It should call the same `readContactTouches` behind the same access check.
