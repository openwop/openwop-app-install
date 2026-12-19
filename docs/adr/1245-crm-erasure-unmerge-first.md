# ADR 1245 — CRM erasure by a merged address: unmerge first, erase only that contact

Status: implemented (2026-12-17; #6817, merged e8da2538cf and live in production at
dd861ce217). Host work only; no wire change. The review lane blocked eight heads before
the train merged the ninth; that head was reviewed after the merge and passed.

Composes: ADR 0264 (contact unmerge), ADR 0381 (subject-key resolvers), ADR 0627 D4
(tombstone erasure), ADR 0657 D7 (erasure request context), ADR 1024 D5 (erasure
reaches merged-away contacts), ADR 1170 (subject access export).

Requested by CasaVoga (casavoga-f8, routed by openwop-app-76 on 2026-12-14). CasaVoga
ships its #1378 without contact merging until this lands.

## Context

`mergeContacts(A, B)` folds contact B into contact A. It re-points B's identifiers,
including B's email, at A (ADR 0263), records a merge event with the absorbed
identifiers and filled fields (ADR 0264), and leaves B as a tombstone with
`mergedInto: A`.

A data-subject erasure keyed by B's address `b` then resolves to A:

- `resolveCrmSubjectKeys(b)` returns A, A's merged-away contacts (ADR 1024 D5.2) and
  A's phone numbers;
- `eraseCrmSubject(b)` resolves `b` through the identifier index to A and anonymizes A
  and every tombstone merged into it.

So every registered eraser erases A, the client's whole record, although the request
came from the person whose record was merged into it: a spouse, an assistant, a
second address for the same household. The merge record is the evidence that `b`
was B's, not A's.

A hook in an adopter's feature cannot fix it. Resolvers run in registration order and
CRM's runs first, so A is already among the keys before an adopter's resolver runs.

## Boundaries audit

- **Single owner.** CRM owns contacts, the identifier index, merge events and
  unmerge: `crmMergeService.unmergeContacts`, which runs under the per-tenant merge
  lock (ADR 0837 D3) and replays the merge event through
  `contactsService.unmergeRestore`, which re-points the restored contact's
  identifiers back at it. The fix composes that function and adds no second unmerge.
- **The erasure seam** (`host/subjectErasure.ts`) is unchanged. It already runs
  resolution and the fan-out inside `currentErasureRequest()` (ADR 0657 D7), which is
  how CRM tells an erasure from an access export.
- **The access export** (`host/subjectExport.ts`, ADR 1170) runs the same resolvers
  outside that context and must stay read only.

## Decision

**D1 — the eraser unmerges first.** `eraseCrmSubject` calls
`unmergeAddressForErasure(tenantId, key)` before anything else. For an email or phone
key, while the key resolves to a contact that holds it only through a merge, it
unmerges that merge, outermost first. Each unmerge re-points the restored contact's
identifiers at it, so the next step resolves one level deeper. The loop stops when the
key resolves to the contact that holds it as its own. The usual erasure then runs
against that contact.

An address reached a holder "only through a merge" when a live (not unmerged) merge
event into the holder names it in `absorbedIdentifiers`, or filled it in as the
holder's email, and the source is still the holder's tombstone. The holder's own
primary email, not filled by a merge, is always its own. When several merges brought
the same address, the most recent is unmerged first.
> **CORRECTED 2026-12-14 (D5):** several live merges into one contact that each
> brought the same address mean two merged-away contacts held it. That is ambiguous
> (D5): CRM erases nothing and reports the DSAR incomplete.

**D2 — under an erasure, the resolver unmerges too.** `resolveCrmSubjectKeys` runs
before every eraser and decides which keys every feature erases. Inside
`currentErasureRequest()` it calls the same function first, so it returns the restored
contact and never the survivor. The restored contact's refs and cross-feature records
(`fireCrmRecordUnmerged`) are back on it before any eraser runs. This is the one
resolver that writes. The write is scoped to erasures by the request context, and it
is idempotent: a second call finds nothing to unmerge.

**D3 — a refused unmerge erases nothing in CRM** (user decision, 2026-12-14). An
unmerge can be refused: the merge lock is held, or the contacts changed so the event
no longer replays (409). `unmergeAddressForErasure` then throws `CrmMergedAddressError`
before any write. The resolver failure and the eraser failure are both counted, so
the DSAR reports `erasure_partial` with `eraseCrmSubject` named. The survivor is never
among the keys. The merge event keeps the address, so a retry can find the merge
again. Other features still erase what they key on the address itself.

Rejected: strip `b` from A and erase B's tombstone without an unmerge. It always
completes, but B's deals, tasks, activities and cross-feature records moved onto A
at merge time would stay there unerased.

**D4 — the access export never returns the survivor** (user decision, 2026-12-14).
Outside an erasure, the resolver and `exportCrmSubject` walk the merges that brought
the address, survivor → source, to the contact that held it as its own. They return
that contact (still a tombstone: an export never unmerges) and its own merged-away
contacts, never A. This keeps ADR 1170's rule that an export reaches what an erasure
would.

**D5 — an address both contacts held is ambiguous: CRM erases nothing and says so**
(user decision, 2026-12-14, after the review lane blocked the first version).

A merge records every identifier of B as absorbed (`crmMergeService.ts`,
`absorbed = [...source.identifiers]`), including ones A already held. A shared phone is
the duplicate finder's strongest reason to merge (`matchCandidatesService.ts`,
`shared-identifier`, 0.95), so this is the common case, not an edge. The first version
treated such an address as B's. It unmerged, which strips the phone from A
(`unmergeRestore`), and erased only B. A was left with the requester's name, email and
address, and the DSAR reported `failed: 0`. That is an under-erasure reported as
complete (ADR 0381).

- Each merge event now records `survivorHeldIdentifiers`: the absorbed identifiers the
  survivor already held, its own primary email included. The eraser tombstones it, it
  is declared PII, and the CDP read masks it like `absorbedIdentifiers`.
- An address is **ambiguous** when a live merge that brought it lists it in
  `survivorHeldIdentifiers`. On a merge recorded before D5 the field is absent.
  There, an absorbed phone or other non-email identifier is ambiguous too (sharing
  unknown; user decision). An absorbed email is still B's, because a merge absorbs B's
  email only when it differs from A's primary. A filled-in email was blank on A, so it
  is always B's.
  > **CORRECTED 2026-12-14 (review lane, second block on #6817):** the last two
  > sentences are false. Identifiers accept type `email` (`IDENTIFIER_TYPES`; the
  > `…/contacts/:id/identifiers` route; and every merge appends one). So A can hold an
  > address as an email identifier without it being A's primary. That breaks two
  > things. A merge can fill A's blank primary email with an address A already held.
  > And a pre-D5 absorbed email can be one A held itself. Either way, the first D5
  > version erased only B and left A with the requester's address under a clean report.
  > Applying the user's D5 rule (ambiguous whenever sharing cannot be known):
  > - `survivorHeldIdentifiers` also records a filled-in email the survivor held as an
  >   identifier, and the record wins over "filled".
  > - On a pre-D5 event, an email (absorbed or filled) is B's only when A's own entry
  >   for it is the one the merge appended (`source: 'merge'`); `unionIdentifiers`
  >   keeps A's entry when both held it. Any other source is ambiguous. B's primary
  >   email absorbed by the merge, which is CasaVoga's case, still resolves to B.
  > - Two live merges into one contact that each brought the address are ambiguous:
  >   two merged-away contacts held it.
  >
  > **CORRECTED AGAIN 2026-12-14 (review lane, third block on #6817): an erasure by
  > B's OWN address could still strip an identifier A held.** Take A and B sharing
  > phone `p`, and a DSAR for B's own email. The email is not shared, so the run
  > unmerges. But `unmergeRestore` took back EVERY absorbed identifier, `p` included,
  > and re-pointed `p` at B. Hop 2 then erased A's phone-keyed rows on B's request,
  > under a clean report. The fixes:
  > - **The unmerge leaves on the survivor what it held first.** `unmergeRestore`
  >   gets `survivorHeldIdentifiers`. It keeps those on A and points them back at A
  >   after re-indexing B. This applies to every unmerge, not just erasure-driven
  >   ones; before, a manual unmerge also stripped A's own shared phone.
  > - **A pre-D5 merge cannot say what A held,** so an erasure that would unmerge it
  >   is ambiguous for ANY key. The exception is when every absorbed identifier is
  >   attributable to B: an email whose entry on A is the merge's own. B's primary
  >   email with no phones, CasaVoga's case, still erases only B.
  > - **The eraser's address set leaves out only what a merge record proves is the
  >   survivor's.** For a reversed merge whose `survivorHeldIdentifiers` lists an
  >   identifier the survivor still holds, that identifier is left out of the
  >   restored source's erasure (`leaveOutSurvivorHeld`). The contact's own primary
  >   email and the requested address are never left out. The access export applies
  >   the same rule. When it exports a still-merged owner (D4), it leaves out the
  >   identifiers the walked merges record as shared.
  > - **Only the address the DSAR named can be ambiguous, or B's** (fifth review block,
  >   user yes 2026-12-14). The seam re-resolves every key it derives (hop 2). The
  >   client's own shared phone, derived from an erasure of the client by its own email
  >   or contact id, hit the ambiguity refusal and turned a clean erasure into
  >   `erasure_partial`. Measured by the reviewer against `origin/main`, which reports
  >   it clean. The unmerge and the refusal now apply only to the requested key
  >   (`requestedSubjectKey()`: the erasure context's `requestedKey`, and a new
  >   export-side twin, `runUnderExportRequest`, set by `exportSubject`). A derived
  >   key is resolved and erased as before ADR 1245. This restores the "Unchanged"
  >   list above exactly.
  >   *(Sixth review block, user yes 2026-12-14: "equals the requested key" was the
  >   wrong test. An erasure by USER ID reaches CRM through the users feature's
  >   resolver (user id → email), and that email is not the requested key. So CRM
  >   skipped the unmerge, a merged-in email resolved to the client again, and the
  >   client was erased on the spouse's request: the original bug. The rule now trusts
  >   only the keys CRM ITSELF derived in this request from a contact it had already
  >   resolved: that contact's phones and merged-away contacts, recorded per request in
  >   a `WeakMap` keyed by `currentSubjectRequest()`. Every other key, named or derived
  >   by another feature, gets the full treatment.)*
  > - **The export leaves the shared identifiers out on every path** (seventh review
  >   block, measured; user yes 2026-12-15). The full export asks CRM for the
  >   still-merged owner twice: once by the requested address, where the walk leaves
  >   out what the survivors held too, and once by the owner's contact id, a key CRM
  >   derived, where no walk runs. On the second call the client's SMS suppression
  >   note on the shared phone reached the spouse's export. The walk now records the
  >   shared set per request against the owner id (`recordSharedForOwner`), and the
  >   contact-id call applies it.
  >   *(Eighth review block, measured: the set was recorded under the owner's id
  >   only. The export also asks for each contact merged INTO the owner by contact
  >   id. In the chain C→B→A, with A and C sharing a phone, C's call kept the phone,
  >   and the client's note reached the export. The set is now recorded for every
  >   contact on the owner's chain, and a contact-id call subtracts it for its whole
  >   chain.)*
  > - **Known limit (stated, ADR 0464 §9):** after a reversed merge with a shared
  >   phone, the phone stays on A. B's free-text note on a suppression row keyed by
  >   that phone therefore survives B's erasure, under a clean report. This is the
  >   existing shared-number limit, now named for this case.
  > - **Known limit (post-merge review, 2026-12-17):** a contact-id export call
  >   subtracts the shared set recorded for every contact on its chain. If one access
  >   export ever reached BOTH a merged-in address and the survivor's own contact id,
  >   the survivor's own rows on a shared identifier would be left out of that export,
  >   though an erasure would reach them. It errs toward disclosing less, never toward
  >   exposing another person. No built-in resolver reaches both keys in one request
  >   (the users resolver maps a user id to an email only; CRM never derives an
  >   email).
  >   *(Fourth review block: the first version of this bullet left out every address
  >   the last-writer-wins index assigned to another contact. That silently skipped a
  >   never-merged contact's own primary email whenever another contact also listed
  >   it, an under-erasure under a clean report. It was narrowed to the proven case.)*
- **Erasure:** `unmergeAddressForErasure` first walks the whole chain read only. An
  ambiguous address anywhere on it throws `CrmAmbiguousAddressError` before the first
  unmerge writes anything. As with D3, the resolver failure and the eraser failure are
  counted, so the DSAR reports `erasure_partial` with `eraseCrmSubject` named, and a
  person decides. Other features still erase what they key on the address itself.
- **Access export:** the same walk throws, so the export reports itself incomplete.
  It never hands either contact's record to a request that may be the other person's.

Rejected:
- Erasing both contacts (the pre-1245 behaviour). It always completes, but a
  household member's request wipes the client, which is the case CasaVoga raised.
- Treating the address as B's (the first version). It under-erases and reports clean.

> **CORRECTED 2026-12-17 (composition with ADR 0464 §10): the walk no longer starts from
> the index alone.** An erasure by email now also finds a contact by its own row when the
> index has no live contact for it. That row can be A's, holding `b` only through the
> merge, so an unguarded row match would erase A, which is what this ADR forbids.
> `addressHolder`, the resolver, the eraser and the export all resolve an address through
> one function, `contactIdsByAddress`:
> - one contact found by its row enters D1's and D4's walk like an indexed one. The first
>   unmerge writes `b`'s index entry back to its owner, so the loop ends as before;
> - when several live contacts hold the address and any of them got it through a merge,
>   the address is ambiguous (D5): nothing is unmerged, erased or exported;
> - phones are still resolved by the index only.
>
> Known limit, not new: the walk knows a merge by its event. A merge whose process died
> before writing its event looks like the survivor's own address, indexed or not.

Unchanged:
- an erasure by A's own address or by A's contact id (A and its tombstones, ADR 0627
  D4 and ADR 1024 D5.2);
- an erasure by an address that was never merged.

## Consequences

- An erasure by a merged address leaves the merge reversed. B is live again,
  anonymized, and A no longer lists `b`. That is `unmergeRestore`'s existing
  behaviour.
  > **CORRECTED 2026-12-14 (D5, review lane):** this paragraph went on to say that
  > when A and B both held the same address, the address "is treated as B's", and that
  > the failure direction "is under-erasing A, never wiping A on someone else's
  > request". The review showed that is wrong for a shared phone. The phone was A's
  > own too, so treating it as B's left the REQUESTER's data on A under a clean
  > report. A shared address is now ambiguous, and CRM erases nothing for it (D5).
- An address both contacts held now needs a person: the DSAR reports
  `erasure_partial` until someone decides which record to erase. On merges recorded
  before D5, an erasure by an absorbed phone also needs a person, even when only B
  held it, because the merge did not record whether it was shared.
- In a chain (C into B, then B into A), an erasure by C's address restores B as a
  live, unerased contact on the way to C. That is the reversal of a merge, not an
  erasure of B.
- An unmerge emits the usual `contact.updated` event and audit row with actor
  `system:crm-erasure`.

## Implementation

| Phase | What | Where |
|---|---|---|
| P1 | D1–D4 | `backend/typescript/src/features/crm/erasure.ts` |
| P1 | Tests: merged address erases only B; multi-hop chain; idempotent re-run; A's own address unchanged; never-merged address unchanged; refused unmerge erases nothing and a retry succeeds; export returns B, never A | `backend/typescript/test/adr1245-crm-erasure-unmerge-first.test.ts` |
| P1 | Corrected pin: an absorbed address now unmerges and erases the source | `backend/typescript/test/crm-tombstone-erasure.test.ts` |
| P1 | D5: `survivorHeldIdentifiers` recorded, erased, declared and masked; the ambiguous refusal | `crmMergeService.ts`, `crmMergeEventsService.ts`, `erasure.ts`, `cdp/routes.ts` |
| P1 | D5 tests: shared-identifier record; shared phone is incomplete and unmerges nothing; a phone only B held still erases only B; a pre-D5 event (absorbed phone ambiguous, absorbed email B's); a shared address deep in a chain refuses before any write; export by a shared phone is incomplete; a filled-in email the survivor held as an identifier; a pre-D5 absorbed email the survivor held; two merges into one contact bringing one phone | `backend/typescript/test/adr1245-crm-erasure-unmerge-first.test.ts` |
| P1 | Review blocks 3–8: `unmergeRestore` keeps the survivor's own identifiers; the eraser and the export leave out only what a reversed merge proves is the survivor's (`leaveOutSurvivorHeld`); only keys CRM itself derived skip the unmerge (`currentSubjectRequest`, `runUnderExportRequest`); the export leaves a still-merged owner's shared identifiers out for its whole chain (`recordSharedForOwner`) | `contactsService.ts`, `erasure.ts`, `host/subjectErasure.ts`, `host/subjectExport.ts` |
| P1 | Tests for blocks 3–8: shared phone plus B's own email (the client keeps its phone, never an erasure key); a pre-D5 merge with no phones; a never-merged contact whose email another contact holds; the client's own email and contact id with a shared phone report clean; the client's export is complete; erasure and export by user id; a user-id erasure on a shared address; the full export by B's email never carries the client's row on a shared phone, also through a chain | `backend/typescript/test/adr1245-crm-erasure-unmerge-first.test.ts` |
| P1 | Six sabotage witnesses on the merged head (D1 unmerge-first, D5 ambiguity, unmerge keeps held identifiers, CRM-derived keys, user-id keys, export by contact id) | review lane `local/witness` on b925fe086c |
| P1 | 2026-12-17: an address with no index entry goes through the same walk (`contactIdsByAddress`); five tests | `erasure.ts`, `backend/typescript/test/adr1245-crm-erasure-unmerge-first.test.ts` |

Sabotage witness (review lane, area `erasure-tenant`): `unmergeAddressForErasure`
returning 0 at once turns the merged-address case red. A is anonymized.

## Open questions

- None for P1. If an adopter needs the opposite policy for a household address that
  both contacts held (erase both), that is a per-tenant setting for a later ADR.
