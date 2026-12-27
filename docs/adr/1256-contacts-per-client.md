# ADR 1256 — Contacts per client

Status: implemented (P1–P5). Q2 holds for every audience; on single-contact sends Q4 is decided (keep for now, assign at capture first, then apply Q2; see Open questions)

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

> **Linking a contact (2026-12-24).** Putting a contact on a deal, a task, an activity, an
> order, a quote or a subscription asks the same question as reading it, plus one: the
> contact must be not assigned or belong to the client the row is in, for an admin too. Any
> other id gets the answer a missing contact gets on that route. The workspace root is not a
> client, so a row there takes any contact the caller can see. One check,
> `canLinkContact` (`crm/contactVisibility.ts`), serves the routes, the workflow steps that
> take a contact (the create-task step takes none) and the chat tool. Saving a deal with the contact it already has is not a new link. The Gmail sync
> names no client, so it checks only that its person can see the contact. Lanes that resolve
> the contact themselves (a booking, a form, a webinar, a storefront checkout, a paid order)
> are unchanged, and so are existing links. Cases: `test/crm-org-route.test.ts`,
> `test/commerce-route.test.ts`.
>
> The same check covers three more places that name a contact: a support ticket a person files
> (the inbound lanes resolve the contact in the ticket's own client, as before), the buyers
> of a price list, and a custom field that points at a contact, on a deal, a company, a contact
> or an imported row. A contact the record already has in such a field, or a price list already
> names, is not asked again, even if it was deleted since. A quote's company and
> deal, and a price list's companies, must be ones of the store's own org. Cases also in
> `test/adr0878-service-desk-security.test.ts`. The service desk asks through
> `host/contactLinkCheck.ts`, which `crm` fills at boot; in a build without the CRM a ticket
> can name no contact.

> **An id already in use (2026-12-24).** The create-contact step returns the contact already
> at the id it was given only when its person can see that contact, or when the same run made
> it. Any other is "Contact not found.", as an id of another workspace is. The row records the
> run that made it (`createdByRun`), so a repeated step still gets its own contact, until someone
> gives it a client: then that client's rule decides. Reads,
> contact answers and the access export leave that field out. A fork is another run: a
> replay is served the recorded contact, and a branch that runs the step again gets the
> contact at a named id (when its person can see it) or the "email already in use" answer. With neither a
> named id nor an email, a branch makes a new contact, as it did before.

> **Sub-workflows (2026-12-24).** Contacts in a sub-workflow follow the same client
> rules as in the run that started it. `contactViewerForRun` resolves the person the
> nearest run in the parent chain acts for (`host/actingRun.ts`), in the same tenant and
> for the same person; the owner of a personal workspace is read off that run's own
> stamp, never copied onto the child. A run that acts for nobody (a trigger, a webhook,
> a schedule with no person on it) sees every contact, as before, and so does a
> sub-workflow it starts. A schedule a person created acts for that person. A run started
> with a server-configured key acts for the key, which no membership names, so neither it
> nor its sub-workflow reaches a contact. Cases: `test/crm-org-route.test.ts`.
>
> **Correction (2026-12-24): Run on a board card.** Pressing Run is a person acting, so the
> run and its sub-workflows follow that person's client rules. The run still has no
> `actingUserId`: `actingPersonBehind` reads the cause the host stamped, the
> `orgScopeSubjectStartedRun` flag and the `kanbanWorkItem` block together. The owner of a
> personal workspace is recorded as `kanbanWorkItem.startedByOwner`, which only this rule
> reads; it is not the `personalTenant` stamp and passes no gate. A card the board starts by
> itself, and one moved into a column that starts a workflow, act for nobody, as before. So
> does an approved proposal, pending a product decision; `STARTED_BY_HAND` in
> `host/actingRun.ts` lists the starts that count. Cases: `test/crm-org-route.test.ts`,
> `test/adr0832-kanban-delivery-subject.test.ts`.

### D3. One person, one contact per client

The primary-email claim moves from `(tenant, email)` to `(tenant, org, email)`,
with a separate `unassigned` namespace for not-assigned contacts. The same
person at two clients is two contacts, each owned by its client. This is the
point of the decision: a shared record would carry one client's notes, stage,
deal links and custom fields into the other's view.

It follows that identity resolution (`contactIdentityService`, the CDP identity
graph), duplicate detection and merge work **within one client**. A merge across
clients is refused (409 `contacts_in_different_clients`).

> **Corrections from P3 (2026-12-19).** Building the per-client claim settled five
> details this section did not:
> - **The not-assigned contacts are a namespace of their own, under the original
>   key.** A not-assigned contact keeps `${tenantId}::email::<address>` for its
>   claim and `${tenantId}::<type>::<value>` for its index entries; a client's
>   contact adds `::org::<orgId>` to both. No existing row is re-keyed, because
>   every contact that existed before this ADR is not assigned.
> - **Two lookups, and every caller picks one.** `resolveContactIdByIdentifier` now
>   takes a required `{ orgId }` and reads one namespace: everything that creates,
>   matches, merges or imports uses it. `resolveContactIdsByIdentifier` reads every
>   namespace (one prefix read, then an exact match on the stored value, so
>   `a@b.co` never returns `a@b.com`'s contact): everything that belongs to the
>   person across the workspace (D6) uses it.
>   - **Erasure.** Every client's contact is resolved, each client's merge chain is
>     walked and unmerged (a merge never crosses clients, so one person can have a
>     chain in each), and the row scan for a contact with no index entry runs for
>     every namespace the index did not answer for.
>   - **The email send guard.** Until the send names its client (P5), a marketing
>     send needs consent on *every* contact holding the address.
>   - **The unsubscribe token.** It names a contact only when exactly one holds the
>     address. With several it names none, and following it suppresses the address
>     for every client.
>   - **An inbound SMS keyword** reaches every contact holding the number.
> - **A capture finds only its own client's contact.** Under client A, a capture at
>   an address that only a not-assigned contact (or client B's) holds creates A's own
>   contact. That is D3's point: A's lead must be a record A's people can see. The
>   not-assigned one is left alone. Before P3 the capture returned it (the D4 P2
>   correction), which left the client with a lead it could not see. One effect to
>   know: a guest checkout in client A's store by someone who is only a
>   not-assigned contact files the order under A's new contact, so A's lead score
>   counts it on that contact and the not-assigned one does not.
> - **An admin may merge a not-assigned contact INTO a client's contact.** Without
>   this, the pair the previous point leaves could not be joined: the assign would
>   be a collision (D5) and the merge "across clients". This merge is an assignment,
>   which only an admin makes, then a merge inside one client. It exposes nothing an
>   assign does not (an assigned contact's deal links come with it either way). The
>   other direction would take a client's record out of its client, and two
>   clients' contacts still never merge. The not-assigned claim and index entries
>   are released (`repointContactKeyClaimForMerge`).
> - **The CDP resolver needs a client when the identifier is in several.** The route
>   (`?orgId=`), the chat tool and the surface take an optional `orgId`. Without it
>   they resolve the one contact the caller can see; when the caller can see
>   several, the answer is a 409 `identity_in_several_clients` naming them, never a
>   guess (D1). The service desk resolves a ticket's contact in the ticket's own
>   client (the form's client, or the intake settings' client for WhatsApp), so a
>   ticket never links a contact its own client's people cannot open.
> - **The workflow surface's email match (`ctx.features.crm.findContactByEmail`,
>   used by the Gmail sync) names no client.** It takes the workspace's own
>   (not-assigned) contact when there is one, else the contact of the one client
>   that holds the address, else none. Logging a synced email on one of several
>   clients' contacts would show that client's people mail that may be about another.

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

> **Corrections from P2 (2026-12-19).**
> - **Agent tool: not assigned, for now.** `AgentToolCallScope` carries no org, so
>   the anonymous widget's lead capture (`crm.lead-capture`) has no client to
>   stamp. Its contacts are not assigned until a scope field carries the
>   widget's org. That would be a change to the scope composer that every
>   transport shares (ADR 0308), so it is not made here.
> - **SMS inbound creates no contact.** It records keyword consent only, so
>   there is nothing to stamp.
> - **A capture that finds an existing contact by email returns it unchanged.**
>   It does not move the contact to the capturing client, because only an admin
>   moves a contact (D5). The per-client email claim in P3 is where two clients
>   holding the same address is settled.
>   > **Superseded by P3 (2026-12-19):** the capture now looks only in its own
>   > client, so it finds a contact there or makes one (see D3's P3 corrections).
> - **One helper, `captureClient(tenantId, orgId)`,** maps the capture's org to
>   the stamp. The workspace root maps to none.

### D5. Assigning and moving

- `POST /host/openwop-app/crm/contacts/assign` `{ contactIds[], orgId }`:
  workspace admin only. It assigns not-assigned contacts in bulk, up to 500 per
  call, with a per-contact result.
- Moving an assigned contact to another client is also admin only. It is
  audited (`crm.contact.assign`, from and to). It refuses a move that would
  collide with the target client's own contact for the same email (409, with
  that contact's id), so the admin merges instead.

  > **Correction from P3 (2026-12-19):** the bulk call reports a collision per
  > contact (`outcome: 'conflict'`, `existingContactId`) rather than failing the
  > whole call, and changes nothing for that contact. A move claims the address in
  > the target client first, writes the row, moves every index entry, and only
  > then releases the old claim. The assign bar on the contacts page says how many
  > were not assigned and that the admin should merge them.

### D6. What stays per person across the workspace

Consent records, the suppression list and subject erasure stay keyed by the
person (email or subject) across the whole workspace, as today. An unsubscribe
or an erasure reaches every client's copy of that person, which is the safe
direction. For the other direction (an opt-in given to one client) see D7.

### D7. Email consent belongs to the client that collected it (Q1, user decision 2026-12-19)

This extends ADR 0955 Q7's per-client channel consent (`consent/clientChannelConsent.ts`,
today SMS only) to email, with the same evaluator rules:

- **An opt-in belongs to one client.** A form opt-in is recorded as a grant for the
  form's client. `isAllowed(…, 'marketing.email', {client: {orgId}})` permits only
  when that client holds a grant.
- **A workspace-level "no" wins everywhere.** "Unsubscribe from all", a spam
  complaint, a hard bounce or an erasure stops every client, as D6 already says.
- **A per-client unsubscribe stops only that client.** The unsubscribe page names
  the client.
- **Existing opt-ins:**
  - A workspace-level opt-in whose `source` names a form (`form-optin:<formId>:…`)
    becomes a grant for that form's client.
  - Any other existing opt-in (an import, manual entry, the API) keeps working
    for the client an admin assigns the contact to, and the consent log records
    that assignment as its evidence.
  - No existing list goes silent.
- **A new phase, P5**, carries this out after P4, once sends read one client's
  contacts. The migration is one-time and idempotent, and it goes through the
  review lane.

> **CORRECTED 2026-12-20 (P5, while building it).** Three points above changed:
>
> - **No grant store and no migration.** Since P3 a person has one contact per client,
>   and a form opt-in is recorded on the form client's own contact (P2 stamps it). So an
>   email opt-in already belongs to one client, and an ADR 0955-style grant row would
>   duplicate it. The bullet about form opt-ins "becoming a grant" does not apply. The
>   user was asked about existing not-assigned contacts with form opt-ins and answered
>   "There are only test contacts, if any. Do whatever you need to do". They are not
>   migrated. They get client email once an admin assigns them, and the assignment is in
>   the audit chain (`crm.contact.assign`: who, when, from, to), which is the evidence the
>   bullet asked for.
> - **A per-client unsubscribe is a client-scoped SUPPRESSION row, not only consent.**
>   With the `consent` feature off (the shipped default) a consent read is permissive, so
>   an unsubscribe recorded only as consent would stop nothing. It writes ADR 0955 D2's
>   scoped row (`senderOrgId` = the client), which the send pass's eligibility check
>   already reads, plus the contact's own opt-out.
> - **The one-click default is "this client".** An RFC 8058 POST, or the page's first
>   button, stops only the client whose email carried the link. "Unsubscribe from all
>   senders on this account" is the second button and writes the workspace-wide row.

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

> **Correction to D2 (P1, 2026-12-19): not-assigned contacts belong to the
> workspace's own members, not to admins only.** As first written, D2 made a
> not-assigned contact admin-only. Every existing contact starts not assigned, so
> that rule hid the whole contact list from every non-admin member of every
> workspace, including workspaces with no clients at all (the wider test run
> showed it: 11 existing cases went red). Now a not-assigned contact is visible
> with `workspace:read` on the workspace root and writable with its
> `workspace:write`. A member of a client only (the client's own people) still
> never sees one, which is what the decision protects. Assigning stays admin-only.
> A member of the workspace itself may add a contact with no client; a client's
> people must name their client. Visibility is resolved over every spelling of the
> caller (ADR 0774 D5), as `requireTenantScope` is. **This narrows the user's
> 2026-12-19 choice ("visible only to workspace admins") and is reported to them.**

> **Correction (P1, 2026-12-19).** Building P1 moved four items and settled two
> details the table below did not:
> - **A developer key sees what its creator sees.** A key is a delegation (ADR
>   0601), so `contactViewerForRequest` resolves the key's `issuer`, not the key.
> - **Convert.** Converting a not-assigned contact into a client assigns it to
>   that client in the same step; converting another client's contact is a 409
>   (`contact_in_other_client`). The workspace root is not a client, so a convert
>   there assigns nothing.
> - **Merge across clients is refused now** (`contacts_in_different_clients`, 409,
>   even for an admin), not in P3. It costs one comparison at the route, and
>   waiting would let P1's assignments be undone by a merge.
> - **The org import stamps its client now** (one D4 capture path moved from P2):
>   an editor importing into their client would otherwise create contacts they
>   cannot see.
> - **A client's pipeline report funnel counts that client's contacts** (moved
>   from P4). The root's report counts what the viewer can see. Until an admin
>   assigns the existing contacts, a client's funnel reads zero.
> - **Duplicate groups and match candidates** show only when the caller can see
>   every contact in them; merge events only when they can see the survivor.


| Phase | What | Gate |
|---|---|---|
| P1 | `orgId` on the row and the API; `contactVisibleTo` on every list and by-id read (routes, agent tools, `ctx.features.crm`, exports, reports, segments); not-assigned visible to admins only; the assign route and a bulk-assign screen | review lane (authz); ISO-10 cases |
| P2 | Every capture path in D4 stamps its client | per-path tests |
| P3 | Per-client email claim and identity resolution; merge within one client only | review lane (identity); pg-live |
| P4 | Email lists, segments, journeys and reports read one client's contacts | per-surface tests |
| P5 | D7: per-client email consent, the one-time carry of existing opt-ins, the unsubscribe page naming the client | review lane (consent); pg-live |

P1 must land before P2. Until P2 lands, new captures are not assigned and so
admin-only: safe, but invisible to client members. P1 and P2 should ship in the
same release.

## Open questions

- **Q1 — DECIDED 2026-12-19 by the user: email consent is per client, like SMS.** See D7.
- **Q2 — DECIDED 2026-12-20 by the user: "Own contacts; not-assigned only outside
  clients".** A campaign in a client reaches only that client's contacts. A campaign
  in an org that is not a client (a single business's own org, the workspace root)
  reaches its own contacts plus the not-assigned ones, so workspaces without clients
  keep sending as before. A client's campaign never reaches a not-assigned contact,
  which may be another client's. The review and the send confirmation say how many
  not-assigned contacts were left out and where to assign them. See the P4 record.

  > **CORRECTED 2026-12-21 (P4 remaining lanes, #7266): Q2 is enforced on every
  > segment-based lane, not yet on the per-contact send check.** Campaign sends, their
  > review estimate, journey segment fan-out, ad audiences, the segment-entry daemon and
  > storefront promotion and recommendation targeting all apply Q2 through `orgAudience`.
  > The per-contact check every single-contact send passes (`crm/channelEligibility.ts`:
  > a client's welcome or re-engagement journey for one contact) refuses another
  > client's contact, but a client's sender still reaches a NOT-ASSIGNED contact there.
  > Applying Q2 on that lane would silence a client's welcome journey for a fresh lead
  > that no capture path has assigned yet (the ADR 0955 P5 blueprints create such a
  > contact and went red when it was tried). So "a client's campaign never reaches a
  > not-assigned contact" holds for audiences, not for single-contact sends. That half
  > is open as Q4.
- **Q4 — OPEN (product decision): should a client's single-contact send reach a
  not-assigned contact?** Today it does (per-contact eligibility refuses only another
  client's contact). Options: (a) keep it, and rely on capture paths assigning new
  contacts (D4) so the case shrinks; (b) apply Q2 here too, after every capture path a
  client's journey can start from assigns the contact to that client. Also note: the
  legacy journey `eligibility` node checks as the workspace sender, so it now refuses
  any client-assigned contact (the safe direction).
  > **DECIDED 2026-12-22 (user): (a) now, then (b).** A client's single-contact send keeps
  > reaching a not-assigned contact. Applying Q2 here today would silence the ADR 0955 P5
  > welcome journeys for a new lead that no capture path has assigned yet, which is
  > worse than the gap it closes. The gap is narrow: it never covers another client's
  > contacts. Next, every capture path a client's journey can start from assigns the new
  > contact to that client (D4), each with a witness. Then Q2 applies in
  > `crm/channelEligibility.ts` too, with the P5 blueprint tests kept green. Tracked in
  > issue 7278.
- **Q3.** Custom field definitions are tenant-wide (ADR 0213 §2). Per-client
  definitions are left out of this ADR.

> **CORRECTED after the related tests on the merged tree (2026-12-20):**
> - **No `crm` or `email` import of `campaign-ops`.** P4's `contactAudience.ts` and
>   P5's `engagementService.ts` imported `campaign-ops/clientService.ts`. A build that
>   ships `crm` or `email` without `campaign-ops` then failed generation (ADR 1106 D4;
>   `core-shrink-w2-w2d1.test.ts`). They now ask `host/campaignClients.ts`, which
>   `campaign-ops` registers at boot. With no `campaign-ops` there are no clients:
>   the not-assigned rule and a workspace-wide unsubscribe, as before clients existed.
> - **The ad audience upload always has an org.** P4 let the surface take an
>   optional org and stay tenant-wide without one, which the ADR 0832 D1 ratchet
>   (`adr0830-kb-ratchets.test.ts`) refuses. An org-less build now means the
>   workspace's own org, and is refused (`org_required`) once the workspace has
>   clients. That is the journeys rule from P4.

## Implementation record

| Phase | Where | Tests |
|---|---|---|
| P1 | `features/crm/contactVisibility.ts` (the one helper); `contactsService.ts` (`orgId`, `assignContacts`); `crm/routes.ts` (list, by-id, write, identifiers, duplicates, match candidates, merge events, merge, unmerge, convert, export, segment members/estimate/insights/overlap, `POST /crm/contacts/assign`); `segmentsService.ts`; `crm/surface.ts`; `cdp` resolve (route, agent tool, surface); `reportService.ts`; the org import; `ContactsTab` client column, client picker and `AssignContactsBar` | `crm-org-route.test.ts` (ADR 1256 cases), `crm-lifecycle.test.ts` funnel case |
| P2 | `captureClient` and `orgId` on `ensureContact` / `ensureContactWithOutcome` (`contactsService.ts`). Stamped by the forms sink (`formsSubmissionSink.ts`), booking (`bookingService.ts`), webinars (`webinarProcessor.ts`) and guest checkout (`commerce/routes.ts`). The org CSV import was done in P1. | `crm-lifecycle-one-site.test.ts`: each lane's new contact carries its client, and a root-level form's does not. |
| P3 | `contactIdentityService.ts` (client namespace in the index key and row; `resolveContactIdByIdentifier(…, { orgId })`; `resolveContactIdsByIdentifier`). `contactsService.ts` (the claim key and row per client; `claimAddressOf`; `findContactByEmail(…, { orgId })`; `ensureContact` per client; `assignContacts` moves claim and index, `conflict`). `erasure.ts` (`contactIdsByAddress` every client; `addressHolders`; `mergedAddressOwners`; the unmerge loop over every client; claim parse). `email/egressGuard.ts`, `email/marketingUnsubscribeMinter.ts`, `crm/smsInbound.ts` (every contact). `cdp/identityService.ts` (`identityCandidates`, `orgId`, the 409), its route, tool and surface; `service-desk/intake.ts`. `crm/routes.ts` (`requireMergeable`). `crm/surface.ts` (the email match). `crm/orgRoutes.ts` (import preview per client). Frontend: `AssignContactsBar.tsx` and four locales (`assignConflicts`). | `crm-org-route.test.ts` (one contact per address per client; assign moves keys and reports a conflict; the admin's not-assigned→client merge and its refusals; the CDP 409 and `orgId`). `adr1245-crm-erasure-unmerge-first.test.ts` (two clients each with a merge: the export reaches both spouses and neither client; an erasure unmerges both and erases both spouses). `email-egress-guard.test.ts` (consent from every holder). `marketing-unsubscribe-every-send.test.ts` (no preferences page, suppression for all). `adr0955-p1-sms-stop.test.ts` (STOPALL reaches the client's contact). `crm-lifecycle-one-site.test.ts` (the import preview's clash is per client). `contactEmail.test.tsx` (the conflict message). `crm-node-through-surface.test.ts` (the surface email match). `funnel-d-adjacent.test.ts` (the lead is the store's client's contact). 70 test calls now name the not-assigned namespace (`{}`). |
| P4 | **The one rule:** `features/crm/contactAudience.ts` (`orgAudience`, `applyOrgAudience`). A client's audience is its own contacts. Any other org's is its own plus the not-assigned (contacts carry only client org ids, so in practice the not-assigned). It counts the not-assigned contacts it leaves out. **Email:** `emailService.ts` `campaignAudienceDetail` behind `resolveCampaignAudience`, so the send pass and the scheduled sweep's `pendingCampaignRecipients` use it. `sendApproval.ts` uses it for the review's estimate, and its label names the left-out count; the label is in the review digest, so the approver approves what they read. New route `GET …/email/orgs/:orgId/campaigns/:campaignId/audience` (`workspace:read`, counts only). The email page's send confirmation reads it for stage and segment audiences alike: before, a stage audience had no count; now the confirmation says how many were left out (four locales). **Journeys:** `journeyService.ts` `resolveSegment(…, orgId)` and the `ctx.features` verb, bound to the run's client like every other org-scoped verb. Once the workspace has clients an unnamed fan-out is refused (`client_required`); the root is narrowed as a non-client. Pack `feature.campaign-journeys.nodes` 1.12.0 (`segment-members` 1.1.0 takes `orgId`). **Ad audiences:** `campaign-connectors/audienceService.ts` `buildAudienceUpload(…, orgId)`. The route passes its org; the node passes `orgId` when given (pack `feature.campaign-connectors.nodes` 1.8.0, `audience-sync` 1.2.0). With no org it stays the tenant-wide build that already requires workspace-wide write. `excluded.notAssigned` counts what the rule left out. **Reports:** segment estimate, insights and overlap already read through the viewer's visibility (P1); the pipeline funnel moved in P1. | `crm-org-route.test.ts` "who a send reaches (ADR 1256 P4)": the rule for a client and a non-client, the route, the real send pass (only the client's two contacts get mail), the review's estimate and label, journey fan-out (client, root, unnamed refused), ad upload counts. `emailRound2.test.tsx`: the confirmation's count and left-out note. Updated: `campaign-journeys.test.ts` (shape), `campaign-ops-email-adapter.test.ts` (its client campaign's recipient is now that client's contact). Deliberate breaks: see the PR. |
| P4 (remaining lanes, 2026-12-21) | Four lanes that read contacts with no client named, found when #7201 (a second implementation of P4, superseded by #7186) was reconciled. **Segment-entry daemon** (`cdp/segmentEntryDaemon.ts`): `crm.segment.entered` binds only a journey with no client, so its members go through `orgAudience` for the workspace; a client's contact entering a segment no longer fires it. **Storefront promotions and recommendations** (`promotionsService.ts`, `recommendationsService.ts`): segment targeting reads the store's org's audience through `orgAudience`. **Send eligibility** (`crm/channelEligibility.ts`): a contact assigned to a Campaign Studio client is `contact_not_found` to every sender but that client. Not-assigned contacts are unchanged on this per-contact lane: applying Q2 here would silence a client's welcome journey for a fresh, not-yet-assigned lead (the ADR 0955 P5 blueprints), so that half of Q2 is a product decision for this lane. | `adr0955-p0-channel-eligibility.test.ts` "another client's contact is answered as not found…"; `cdp-segment-entry-fleet-claim.test.ts` "the workspace lane never fires for a client contact"; `recommendationsHonesty.test.ts` "ADR 1256 P4: another org's contact…". Each was run red with its guard removed. |
| P5 | **Unsubscribe** (`email/engagementService.ts`): `unsubscribeClientOf(token)` is the client the link can stop on its own: the token names a client org and a contact of that client, else null (the safe direction). `recordUnsubscribe(token, { scope })` with scope `client` (the default) writes the contact's opt-out plus a suppression row scoped to that client's sender. `all`, or a link with no client, writes the workspace-wide row as before. **Page** (`email/routes.ts` `/public-email/u/:token`): names the client, offers "Unsubscribe from <client>" and "Unsubscribe from all senders on this account" (`scope=all`), and the done page says which (four locales, `publicPageStrings.ts`). **Send floor** (`email/egressGuard.ts`, `host/recipientEgressGuard.ts`, `host/marketingGroupSend.ts`, `host/emailAdapter.ts`): the guard receives the sending org. Suppression reads rows scoped to that org as well as workspace-wide ones. A client's marketing send is judged on that client's own contact for the address: another client's yes does not permit it, another client's no does not stop it, and a client with no contact for the address is refused. A send naming no org, or the workspace's own, still needs every holder's yes. | `crm-org-route.test.ts` "email consent per client (ADR 1256 P5, D7)": a real send's link; the page names the client and offers both; a one-click POST stops only Alpha (scoped row, Bravo clear, guard per org); "all" suppresses workspace-wide; a client with no contact is refused; the workspace's own email offers one button. |

