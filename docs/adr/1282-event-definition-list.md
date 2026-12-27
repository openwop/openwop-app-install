# ADR 1282 — One versioned event list, checked by the site intake (Campaign Studio ANL-01)

Status: implemented

Date: 2026-12-21

## Context

Campaign Studio ANL-01 asks for "one event definition list with versions". The gap
names three parts:

- one list covering page, form, purchase, ad and customer-data events;
- a screen to add and version entries;
- the site event intake checking against it.

Mapped on `origin/main` (2026-12-21):

- **The public site intake** (`POST /public-analytics/:orgId/collect`) takes `name` as
  free text (capped at 1024). It refuses only the two server-recorded names
  (`form.submitted`, `commerce.order.paid`). Nothing records what a site sends, so a
  typo in a tag (`Sign_up` against `signup`) goes unnoticed until a report is empty.
- **Event names are scattered constants:**
  - `analyticsService` (the event types and the two server names, `web-vital`);
  - `experimentConversions` (`cta.clicked`);
  - funnels (`funnel.step_viewed`, `funnel.step_completed`);
  - the pixel relay (free-text `eventName`).
- **The CDP already has a versioned registry** (`cdp:event-schema`), but only for
  signed-in customer-data collection. It uses full JSON Schema, has a read-only table
  in the CDP console, and the public intake never reads it.
- Analytics has one page, with sections as cards. The tracking check (ANL-06) is the
  nearest relative: an aggregate, per-org check a person opens.

## Decision

### D1 — a per-client list of event definitions, each change a version

`features/analytics/eventDefinitions.ts`:

- **Fields:** a definition has a name (matched case- and edge-space-insensitively
  through the shared `eventNameKey`), a category (page, form, purchase, ad,
  customer-data, custom), an optional description, and up to 20 properties, each
  with a name, a type (string, number, boolean) and whether it is required.
- **Append-only versions:** every save writes a NEW row, version n+1, with an
  insert-if-absent compare-and-swap.
- **Retiring is a version too:** the same content, `status: 'retired'`. History is
  never edited.
- **Each write names the version it edited** (`expectedVersion`, 0 for a new event). A
  mismatch is `409 version_conflict` with `currentVersion`, so two editors cannot
  overwrite each other.
- **The name is fixed** once saved: a new name is a new definition.
- **Caps:** 200 definitions per client, 50 versions per definition, and bounded field
  lengths.
- **Built-in events are listed, read-only, and cannot be redefined:** `cta.clicked`,
  `web-vital`, `form.submitted`, `commerce.order.paid`, `funnel.step_viewed` and
  `funnel.step_completed`. The list is complete from the first day, and a custom
  entry can never shadow a name the app itself records.
- **Customer-data event types** show read-only, with their versions. They come from
  the CDP registry through a host seam (`host/customerDataEventTypes.ts`, filled by
  the CDP feature at boot), so analytics never imports CDP. They stay managed where
  they are. ADR 1024 D1 keeps CDP schema registration admin-only, and a JSON Schema is
  richer than this list's property shape.

### D2 — the site intake checks named events against the list

In the collect route, after the consent and automation decisions (an unconsented or
automated caller leaves no trace here either):

- **What counts as a problem:** a named event is checked only once the client has at
  least one definition of its own; before that there is nothing to check against.
  Built-in names always pass. An event is a problem when it is not on the list, is
  retired, or does not match its definition (a required property missing, or a
  property of the wrong type).
- **Problems are counted, by default:** per day, by name and problem, in
  `analytics:event-observation-daily`. A count keeps only the property NAMES at fault,
  never a value or anything about the visitor, and expires after 90 days. The event
  is still recorded as before.
- **Strict mode refuses them instead:** a 400 `validation_error` with
  `reason: event_unlisted | event_retired | event_mismatch` (and the property names),
  which a site developer sees. A refused event is not stored, and it is counted as
  refused.
- **Strict mode is an admin's switch** (`host:members:manage`, audited) and starts off.
  Refusing drops visitor data, so a workspace opts in after reading what its site
  actually sends. Turning it on with an empty list is refused on screen: it would
  check nothing.
- **A list that cannot be read never blocks an event:** the check fails open, the
  event is recorded, and nothing is counted.
- **The names counted per site per day are capped at 200.** The beacon is public, so
  without a cap every made-up name would be a new stored row. Past the cap, names
  share one "other names" row. A fresh instance learns the day's stored names before
  counting, so a restart does not reopen the cap.
- **A small per-instance cache** (30 s) keeps a definitions read off each beacon. A
  write on the same instance clears it at once. Another instance sees the change
  within 30 s.

### D3 — the screen

The Analytics page gains an **Event list** card beside the tracking check. It is its
own lazy chunk and loads when opened (like the tracking check, so ordinary visits to
the page make no extra read). It shows:

- **the problems** of the last 30 days: counts per problem, the property names at
  fault, how many were refused, when last seen, and "Add to list" for an unlisted
  name;
- **this client's events,** with category, properties, version, History, Edit and
  Retire;
- **the strict switch,** with a confirmation before turning it on and a warning while
  it is on;
- **the built-in and customer-data events,** collapsed.

Editing:

- **Who sees the controls:** editors (`workspace:write`) see the edit controls, and
  admins see the strict switch. The server enforces both.
- **A version conflict keeps the editor open,** with the user's text, says what
  happened, and re-reads the list.
- **History lists every version,** with its category, properties and description.

### Who did what

The rows name no person. Who added, changed, retired or switched what goes to the
tenant's audit chain (`analytics.event-definition.added|changed|retired|strict`),
which erasure already covers. So all three stores are `not-subject-keyed`, with
declared row schemas (ADR 1182 P5), and are reviewed in
`subject-erasure-feature-stores.test.ts`.

## Alternatives weighed

- **Extend the CDP schema registry and point the site intake at it.** Rejected:
  - JSON Schema is the wrong tool for a marketer listing events;
  - registration there is admin-only by decision (ADR 1024 D1);
  - CDP types are per tenant, while the site intake is per client (org).

  The list shows CDP types instead of duplicating them.
- **Refuse unlisted events by default.** Rejected: the first definition a client
  added would silently start dropping every other event its site sends. Counting
  first, and refusing only on an admin's choice, keeps data and shows the gap.
- **Edit definitions in place, with an audit trail.** Rejected: the gap asks for
  versions. Append-only rows make each version readable as it was, and the
  insert-if-absent write makes concurrent saves safe without a lock.
- **Store each unlisted event's properties for the screen.** Rejected: property values
  can carry personal data. Names of the properties at fault are enough to fix a tag.

## Limits

- **Only the analytics beacon is checked.** The ad conversions relay
  (`campaign-connectors`, free-text `eventName`) and CDP collection (which checks its
  own registry) are not. The relay would need its own seam to read this list without
  a cross-feature import.
- **Problems are per-day counts,** not a log of each event. Mismatches keep only the
  last offending property names for that day.
- **The cache is per instance:** another instance can apply an older list for up to
  30 s after a change.
- **In strict mode a refusal tells a caller whether a name is on the list.** Event
  names are not secret, but a workspace that treats them so should leave strict mode
  off.

## Implementation record

| Decision | Where | Witness |
|---|---|---|
| D1 | `backend/typescript/src/features/analytics/eventDefinitions.ts`, `host/customerDataEventTypes.ts`, `features/cdp/feature.ts` | `analytics-tracking-check.test.ts` cases 7, 10 |
| D2 | `eventDefinitions.ts` (`checkEvent`, `countProblem`, the cap), `features/analytics/routes.ts` (collect) | cases 8, 11 |
| D1–D2 routes | `routes.ts` (`/event-definitions`, `/event-definition-settings`) | cases 9, 10; `adr1185-iso10-cross-tenant-routes.test.ts` "event definitions" (6 routes) |
| D3 | `frontend/react/src/features/analytics/EventDefinitions.tsx`, `analyticsClient.ts`, `AnalyticsPage.tsx`, four locales | `trackingCheck.test.tsx` cases 5–10 |

Sabotage:

- **19 backend breaks, all red:** the empty-list bypass, built-ins, the type and
  required checks, retired, the strict refusal, the count, the version check, built-in
  redefinition, renaming through the path, the strict scope, the write scope, the cap
  and its learning from the store, the org filter, both cache invalidations,
  retirement, and the CDP registration.
- **21 frontend breaks, all red.**

Wider runs:

- **Backend:** 92 files (analytics, CDP, consent, tracking), 805 tests pass. Also the
  data-catalog ratchet, the erasure-store review and ISO-10 pass.
- **Frontend:** 16 analytics files, 248 tests pass. ESLint, i18n (four locales),
  `check-css-tokens` and `check-tsx-color-literals` are clean.

## Open questions

None for the user. Strict mode's default (off) and admin-only switch follow the
decisions already taken for refusal paths that lose visitor data.
