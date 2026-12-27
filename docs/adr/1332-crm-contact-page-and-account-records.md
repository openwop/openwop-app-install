# ADR 1332 — The contact page, buying groups, stage history, duplicates, segment rules and imports

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: CRM-01 (R1), CRM-12 (R1), CRM-02 (R2), CRM-05 (R2), CRM-06 (R2), CRM-07 (R2).
Owner: `features/crm`. Host-extension only.

Siblings: the ADR 0954 addition (lead screens decay arrival) (scoring, routing), ADR 1333
(vendor sync, enrichment, migration), ADR 1334.

## Context

The CRM has most of its rules on the server and few of its screens. Measured on `f3d6e28813`
(BE = `backend/typescript/src`, FE = `frontend/react/src`).

### Boundaries audit

| Concern | Owner today | What is missing |
|---|---|---|
| Contact row | `crm:contact`, BE `features/crm/contactsService.ts:155`; `updateContact` `:741` | Company and deal have detail routes (FE `features/crm/routes.tsx:28-29`); a contact has none |
| Who may see a contact | `contactVisibility.ts` (`requireVisibleContact`, `requireWritableContact`, `canSeeContact`) | Nothing: every new read uses it |
| Campaign touches | `GET /crm/contacts/:contactId/touches`, `features/crm/routes.ts:315`, over `host/contactTouches.ts:44` (ADR 1275) | Shown only in a modal |
| Timeline | `crm:activity`, `entities/activities.ts`; org routes `orgRoutes.ts:652` and `:668`; FE `ActivityTimeline.tsx` | Not mounted for a contact |
| Consent decision | `features/crm/channelEligibility.ts:78` `checkChannelEligibility`; proof log in `features/consent/consentService.ts:210` | No per-contact read |
| Source | `formsSubmissionSink.ts` `leadSourceOf` stamps a new contact | Shown nowhere as a fact |
| Company | kernel type `crm.company`, `entities/companies.ts` | No buying group |
| Deal stage history | `crm:stagehistory`, `entities/deals.ts:175` | Contacts have a current `stage` only |
| Won and lost stages | `stageOutcomeOf`, `entities/pipelines.ts:42` | Done: outcome is data, not an English name |
| Exact duplicates | FE `DuplicatesTab.tsx`; merge, undo and events on `features/crm/routes.ts:494-557` | Near matches are an API only |
| Near matches | `matchCandidatesService.ts:80` `matchCandidates`, route `routes.ts:512` | No screen |
| Company merge and undo | `orgRoutes.ts:298-343`, `crmCompanyMergeEventsService.ts` | No screen |
| Segments | `segmentsService.ts:68` `crm:segment`; `validateSegmentDraft`, `resolveSegmentMembers`, `segmentVocabulary` | Flat AND list; no purchase, page, form, booking or account fields; the form builds stage only |
| CSV text parsing | `features/cdp/csvImportService.ts:38` `parseCsv` | Used by CDP only |
| Import | `orgRoutes.ts:752`, with `mapping`, `dedupeBy`, `dryRun` and per-row verdicts | No screen (grep `previewImport|dryRun|/import` in FE `features/crm`: none) |
| Export | `CrmExportButton.tsx` | Done |
| Bulk owner assign | `AssignContactsBar.tsx`, `routes.ts:391` | No other bulk edit, no undo |

No new package, toggle, node, agent tool or approval kind is needed.

## Decision

### D1 — `/crm/contacts/:contactId` is the one contact page

A `detail` route in the existing CRM frontend module. It composes reads that exist and adds two:

- `GET /host/openwop-app/crm/contacts/:contactId/timeline`: activities of the contact in orgs the
  caller can read, newest first, at most 200, with a cursor.
- `GET /host/openwop-app/crm/contacts/:contactId/reachability`: for email, SMS and WhatsApp, the
  answer of the evaluator that a send uses, with its closed reason, plus the recorded grant's date and
  source. It never returns the raw consent record. An unreadable store answers `unknown`, never
  "allowed".

Sections: identity and custom fields, owner picker (writes through the existing PATCH), stage,
source, touches (`ContactTouchesModal` content becomes a section and the modal is removed), timeline
with "add note", deals, reachability, lead grade (from the ADR 0954 addition). Every list row, duplicate row,
deal and task that names a contact links here.

### D2 — A buying group is fields on the company, not a new record

`Company.buyingGroup?: { members: BuyingGroupMember[]; updatedAt; updatedBy }`, at most 30 members:

```ts
interface BuyingGroupMember {
  contactId: string;
  role: 'decision-maker' | 'economic-buyer' | 'champion' | 'influencer' | 'user' | 'blocker' | 'other';
  influence: 'high' | 'medium' | 'low' | 'unknown';
}
```

It has one parent, one life cycle and one access rule, so a store would add a second owner. A company
with two groups is not in the requirement; the default is one. Group engagement is computed when
read: each member's last touch, activity count over 90 days and grade. It is not stored. Members the
caller cannot see are counted as `hidden`, without a name. A deleted or erased contact leaves the
group through `onCrmRecordDeleted`; a merge moves the member through `onCrmRecordMerged`
(`host/crmRecordLifecycle.ts:121`).

### D3 — Contact stage history shares the deal pattern

Store `crm:contact-stage-history`. **Why a new store:** `crm:stagehistory` rows require `orgId`,
`dealId` and `pipelineId`, are read by pipeline reports without a kind filter, and are
kept when a person is erased. A contact's moves are about that person and must be deleted with them.
Putting both in one collection gives one collection two erasure rules.

Row: `{ historyId, tenantId, orgId?, contactId, from: ContactStage | null, to: ContactStage, at,
sequence, cause: 'manual' | 'import' | 'workflow' | 'merge' | 'sync', actor }`. `updateContact` and
`createContact` are the only writers. A failed history write logs and does not fail the stage change;
the report states the first date it covers. Existing contacts are not back-filled: their history
starts at the first change after this ships.

`GET …/crm/orgs/:orgId/reports/contact-stages?from&to` returns entries per stage, conversion between
adjacent stages and median days, over contacts the caller can see. It joins `ReportsTab.tsx`.

### D4 — Near matches and company duplicates join the Duplicates tab

`DuplicatesTab` gains a second list from `match-candidates`: the two people, the score and the plain
reasons (same phone, similar name and company). A near match is never merged in bulk; each opens the
existing side-by-side merge. A caller without merge rights gets "Propose merge", which uses the
existing `contact-merge` approval (`contactMergeApproval.ts`). A "Companies" switch does the same over
the company routes, including undo. No new endpoint. The candidates read is filtered by
`canSeeContact` for both sides; P4 proves it.

### D5 — A segment is a rule tree; the flat list is one shape of it

`Segment.rules?: RuleGroup`, where `RuleGroup = { match: 'all' | 'any'; items: Array<RuleGroup |
SegmentFilter> }`, at most 3 levels and 50 leaves. A stored segment with only `filters` is read as
`{ match: 'all', items: filters }`. On write, a pure-AND tree is also stored as `filters`, so older
readers keep working. A mixed tree stores `filters: []` and `rulesVersion: 2`. **Every reader goes
through `resolveSegmentMembers`; a reader that looks at `filters` directly would see an empty list
and match everyone, so P5 adds a ratchet that refuses direct reads outside `segmentsService.ts`.**

New calculated fields, each a bounded read through its owner:

| Field | Source |
|---|---|
| `orders.paidCount`, `orders.paidTotal.<currency>`, `orders.daysSinceLast` | paid orders with this `contactId` (`commerceService.ts:1041`) |
| `page.viewed` (path prefix, days) | `eventsForVisitors` (`cdp/visitorEventIndex.ts:303`) over `sessionsForContact` (`analytics/identityLinkService.ts:254`) |
| `form.submitted` (formId, days) | submissions that carry this `contactId` (`formsService.ts:209`) |
| `booking.count`, `booking.daysSinceLast` | `entities/bookings.ts` |
| `account.industry`, `account.size`, `account.tags`, `account.stage` | the linked company |

CRM must not import commerce, and form facts use the same route. Each registers a reader through one
keyed host seam with the shape of `host/contactTouches.ts`; when a reader is absent, the rule answers `segment_field_unavailable` and the
segment **refuses to resolve**. It never drops the rule, since dropping a rule widens an audience. The
same holds when a read is truncated.

Segments stay tenant-wide definitions. Who a send reaches stays with `applyOrgAudience`
(`contactAudience.ts:40`). Order and page fields count only events of the client the audience is
resolved for; a resolve without an org uses only orgs the caller can read.

The visual builder is a CRM component driven by `segmentVocabulary`, shows the live count from the
existing estimate route, and serves create and edit. The segment agent tools read the same vocabulary,
so the model sees the new fields from their source.

### D6 — Import and bulk edit screens

**Import:** upload a file, map columns, see the dry run, confirm. The browser reads the file; a new
`POST …/crm/orgs/:orgId/import/parse` runs `parseCsv` and returns headers, sample rows and suggested
mapping. The file is not stored. CRM and CDP are separate packages, so `parseCsv` moves to
`host/csvParse.ts` and CDP re-exports it. Files above 1,000 rows are sent in chunks of 1,000 with one
`importId` and an idempotency key per chunk. Imported contacts get `leadSource: "Import: <file name>"`
unless a column supplies one. An import never writes consent (ADR 1333 D5 owns that).

**Bulk edit:** `POST …/crm/contacts/bulk-edit` with ids or a segment (≤1,000), one change (`stage`,
`owner`, or one custom field) and `dryRun`. The dry run returns counts and a before/after sample. The
write stores an undo set in `crm:bulk-edit`: `{ editId, tenantId, orgId?, field, rows: [{contactId,
before, after}], actor, at }`, kept 7 days (`scratch` retention, 168 hours). **Why a store:** nothing
else holds a before-image of a contact field; the audit chain is append-only and must not hold
personal values. Undo writes a row back only when the field still equals `after`, and lists the rest.

## Evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Extends `features/crm`. One host reader seam for order and form facts, one moved parser |
| 2 | Toggle | Existing `crm`. No new toggle |
| 3 | Workflow surface | Unchanged verbs. `validate-segment` and `persist-segment` accept `rules` |
| 4 | Node pack | `feature.crm.nodes` minor bump for the segment schema only |
| 5 | AI chat | Existing segment-author tools; vocabulary generated from the service |
| 6 | Agent pack | None new |
| 7 | Public surface | None |
| 8 | RBAC | `contactVisibility` for contacts; `workspace:read` / `workspace:write` on the org for company, import and reports; uniform 404 |
| 9 | Replay | No run reads these live except segment nodes, whose output is recorded. A fork uses the recorded members |
| 10 | Frontend | One route, three tab changes, one dialog; four languages; `DataTable`, `Field`, `ConfirmDialog` from `ui/` |

## RFC verdict

None. Routes are under `/host/openwop-app/*`; no run event, capability or schema changes.

## Consent, erasure, export and privacy

- Reachability reads the one evaluator; the page never decides consent itself.
- `crm:contact-stage-history` and `crm:bulk-edit` declare `pii`, get an eraser and an exporter in
  `features/crm/erasure.ts`. A contact erase deletes its history rows and removes it from every undo
  set; a staff erase tombstones `actor`. Undo cannot restore an erased person.
- Buying-group members are contact ids; the company export lists them only for a caller who can see them.
- Dry runs log counts, never values.

## Alternatives weighed

- **A person record joining CRM, CDP and support.** Rejected: a second contact owner.
- **A buying-group collection.** Rejected in D2.
- **A materialised segment table.** Rejected: a second truth to erase. The entry daemon keeps its own diff.
- **Importing through the CDP importer.** It writes events, not contacts. Only its parser is shared.

## Phases (one PR each)

| Phase | Scope and files | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1. `crm/routes.ts`, new FE `ContactDetailPage.tsx`, `routes.tsx`, `ContactsTab.tsx`, i18n | A form lead opens on a page showing source, owner, touches, timeline and reachability; owner change persists | `crm-feature.test.ts`, FE `CrmPage.test.tsx`. Replace `requireVisibleContact` in timeline with a plain read: the other-client case goes red |
| P2 | D6. `orgRoutes.ts`, `crm/routes.ts`, `host/csvParse.ts`, FE import dialog and bulk bar | A mapped CSV previews then imports; a bulk stage change previews, applies and undoes | `crm-org-route.test.ts`, `crm-tenant-scope-rbac.test.ts`, FE `CrmPage.test.tsx`. Make undo skip the `after` check: the "changed since" case goes red |
| P3 | D3. `contactsService.ts`, `reportService.ts`, `erasure.ts`, `ReportsTab.tsx` | Each stage change makes one row; the report shows conversion; erasure leaves none | `crm-stage-history-order.test.ts`, `crm-subject-erasure.test.ts`, FE `ReportsTab.test.tsx`. Skip the eraser: the erasure case goes red |
| P4 | D4. `DuplicatesTab.tsx`, client files; route filter if missing | A near match shows reasons and merges one at a time; a company merge can be undone | FE `duplicatesTab.test.tsx`, `crm-merge-lifecycle.test.ts`. Drop the visibility filter: the two-client case goes red |
| P5 | D5 server. `segmentsService.ts`, reader seam, `commerce` and `forms` registrations, pack bump | (A or B) and C resolves; old segments give the same members; a missing reader refuses | `crm-segments.test.ts`, `cdp-segment-copilot.test.ts`, `campaign-audience-suppression.test.ts`. Return "rule ignored" for an unavailable field: the refusal case goes red |
| P6 | D5 screen. FE segment builder | A person builds, edits and counts a mixed segment by keyboard | FE `CrmPage.test.tsx` |
| P7 | D2. `entities/companies.ts`, `orgRoutes.ts`, `CompanyDetailPage.tsx` | Members have role and influence; hidden members are counted, not named | `crm-company-kernel.test.ts`, `crm-unlink-cascades.test.ts`, FE `CompanyDetailPage.test.tsx`. Remove the delete handler: the dangling-member case goes red |

## Dependencies and overlaps

- `feat/cs-crm13-com13-revenue-credit` (ADR-1296) edits `entities/deals.ts`, `orgRoutes.ts` and
  `DealDetailPage.tsx`. Land it before P2 and P3.
- ADR 1323 D5 adds a "This person sent new details" card to P1's page.
- ADR 1343 adds a section to the company page. It takes account people from deals;
  D2's members are a person's choice and may be added to that rule later.
- P1 leaves a named slot for the grade card from the ADR 0954 addition; either order works.
- P5 adds a registration in `features/commerce/feature.ts` and `features/forms/feature.ts` (commerce and forms areas).

## Open questions, with the default taken

1. Can a company have several buying groups? **One.** A list is an additive change later.
2. Should custom lifecycle stages replace the four fixed ones? **No.** Reports, segments and email
   audiences depend on the closed list.
3. Does bulk edit need approval? **No.** It contacts nobody and can be undone; it needs write access.

## Corrections from building P1 (2026-12-22, PR #7315)

- WhatsApp consent is stored per phone number, and its send does not use the evaluator that email and texts use. The page
  repeats that send's own checks. A failed consent read shows "Unknown", never "Allowed".
- The stored consent source holds form, campaign and contact ids, so the page returns only its kind, such as "on a form".
- Deal and task screens do not name a contact yet, so they have no link to this page.
