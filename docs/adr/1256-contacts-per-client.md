# ADR 1256 — Contacts per client

Status: Proposed

Date: 2026-12-19

Related: ADR 0008 (CRM), ADR 0213 (custom fields), ADR 0263 (contact identity),
ADR 0627 (contact key claims), ADR 1185 (ISO-10 cross-tenant routes), Campaign
Studio gap analysis (CRM and agency items).

## Context

Companies, deals, pipelines, tasks and activities already belong to one client
(an org inside the workspace, `crm/orgRoutes.ts`). **Contacts do not.** They are
tenant-wide (`crm/contactsService.ts`):

- `listContacts(tenantId)` returns every contact of the workspace;
- the primary-email claim that keeps one contact per address is keyed on the
  tenant (`contactKeyClaimId(tenantId, email)`);
- the org routes say so outright: "Contacts stay tenant-wide" (`orgRoutes.ts:160`),
  and an org's CSV import lands contacts in the tenant, not the org.

For a single business this is right. For an agency it is not: every client's
members see one contact list, so client A's leads are visible to client B.

**User decision, 2026-12-19:** each contact belongs to one client. New contacts
belong to the client they were created or captured under (a form on client A's
page makes a client A contact). Existing contacts are marked *not assigned to a
client*, are visible only to workspace admins, and an admin assigns them in
bulk. Client members then see only their client's contacts. Nothing is guessed.

## Decision

### D1. A contact carries `orgId`; absent means "not assigned"

`Contact.orgId?: string`. No migration and no backfill: every existing row reads
as not assigned, which is the state the user chose for them. A contact never
gets an `orgId` by inference (from its deals, its company, or the form that
first saw it).

### D2. Who sees a contact

One predicate, `contactVisibleTo(access, contact)`, shared by every route, agent
tool and surface that returns a contact (the CLAUDE.md "one helper, route and
tool both call it" rule):

- an **assigned** contact is visible to whoever can read its client
  (`workspace:read` on `contact.orgId`), and writable with the client's write
  floor;
- a **not assigned** contact is visible only to a workspace admin (the role that
  holds `host:members:manage` on the workspace).

A by-id read of a contact the caller cannot see is the same 404 as a missing
one (ADR 0921 D3). Every by-id contact route gains an ISO-10 case.

### D3. One person, one contact per client

The primary-email claim moves from `(tenant, email)` to `(tenant, org, email)`,
with a separate `unassigned` namespace for not-assigned contacts. The same
person at two clients is two contacts, each owned by its client. This is the
point of the decision: a shared record would carry one client's notes, stage,
deal links and custom fields into the other's view.

It follows that identity resolution (`contactIdentityService`, the CDP identity
graph), duplicate detection and merge work **within one client**. A merge across
clients is refused (409 `contacts_in_different_clients`).

### D4. Every capture path names its client

Each path that creates a contact stamps the client it ran under:

| Path | Client |
|---|---|
| Form submission (`crm/formsSubmissionSink.ts`) | the form's `orgId` |
| Booking (`crm/bookingService.ts`) | the booking link's client |
| Webinar registration (`webinars/webinarProcessor.ts`) | the webinar's client |
| Storefront order (`commerce/routes.ts` `ensureContact`) | the storefront's client |
| Org CSV import (`orgRoutes.ts`) | the org of the route |
| Agent tool (`crm/agentTools.ts`) | the org the run is scoped to; none ⇒ not assigned |
| Workspace route `POST /crm/contacts` | an `orgId` in the body, checked against the caller's write floor on it; none ⇒ not assigned, admin only |
| SMS inbound (`crm/smsInbound.ts`) | the client that owns the number; unknown ⇒ not assigned |

A path that has no client context creates a not-assigned contact. It never
picks one.

### D5. Assigning and moving

- `POST /host/openwop-app/crm/contacts/assign` `{ contactIds[], orgId }`:
  workspace admin only. It assigns not-assigned contacts in bulk, up to 500 per
  call, with a per-contact result.
- Moving an assigned contact to another client is also admin only. It is
  audited (`crm.contact.assign`, from and to). It refuses a move that would
  collide with the target client's own contact for the same email (409, with
  that contact's id), so the admin merges instead.

### D6. What stays per person across the workspace

Consent records, the suppression list and subject erasure stay keyed by the
person (email or subject) across the whole workspace, as today. An unsubscribe
or an erasure reaches every client's copy of that person, which is the safe
direction. See open question Q1 for the other direction.

## Alternatives weighed

- **Keep one tenant-wide contact and hide fields per client.** Rejected: the
  record's stage, notes, deal links and custom fields are each client's own
  data, and partial hiding across dozens of readers is where a leak hides.
- **Guess the client for existing contacts from their deals.** Offered to the
  user and declined: a contact with deals at two clients would have to be split
  or picked, and a wrong guess shows one client's contact to another.
- **A separate workspace per client.** Already possible, and what an agency
  avoids: it loses the shared team, billing and cross-client reporting.

## Phases

| Phase | What | Gate |
|---|---|---|
| P1 | `orgId` on the row and the API; `contactVisibleTo` on every list and by-id read (routes, agent tools, `ctx.features.crm`, exports, reports, segments); not-assigned visible to admins only; the assign route and a bulk-assign screen | review lane (authz); ISO-10 cases |
| P2 | Every capture path in D4 stamps its client | per-path tests |
| P3 | Per-client email claim and identity resolution; merge within one client only | review lane (identity); pg-live |
| P4 | Email lists, segments, journeys and reports read one client's contacts | per-surface tests |

P1 must land before P2. Until P2 lands, new captures are not assigned and so
admin-only: safe, but invisible to client members. P1 and P2 should ship in the
same release.

## Open questions

- **Q1 (needs the user). Marketing consent given to one client.** Consent is
  workspace-wide today, so a visitor who opts in on client A's form is treated as
  having opted in for client B's email to the same address. In an agency each
  client is usually its own data controller, so consent should probably be per
  client too. This ADR keeps today's behaviour and does not decide it.
- **Q2.** Should a not-assigned contact be emailable at all? Today it is. P4 could
  refuse sends to not-assigned contacts until an admin assigns them.
- **Q3.** Custom field definitions are tenant-wide (ADR 0213 §2). Per-client
  definitions are left out of this ADR.

## Implementation record

Not started.
