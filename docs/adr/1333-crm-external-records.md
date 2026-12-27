# ADR 1333 — CRM records from outside: vendor sync, enrichment, intent and migration

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: CRM-09 (R2), CRM-10 (R3), CRM-11 (R3), LIF-15 (R3).
Owners: `features/destination-sync` (the sync), `features/crm` (every contact, company and
suppression write), `features/consent` (every consent write). Host-extension only.

## Context

Four requirements bring facts about people in from another system. They share one risk: an outside
record overwriting what a person told us, above all a "no".

### Boundaries audit (`f3d6e28813`, BE = `backend/typescript/src`)

| Concern | Owner today | Gap |
|---|---|---|
| Vendor accounts | Connection packs `examples/connection-packs/hubspot`, `…/salesforce` (OAuth, read and write scopes) | Nothing calls them for CRM records |
| Outbound sync config, field map, change cursor | `cdp:destination-sync`, `features/destination-sync/destinationSyncService.ts`; `applyFieldMap`, `selectChangedRecords`; kinds include `crm` | One way; the `crm` kind has no vendor call |
| Sync run history | `cdp:destination-sync-run`, `syncRunRecords.ts` | Outbound only |
| Fork and redrive guard, erasure check | `runStartGuard.ts`, `anySubjectErased` | Reused |
| Vendor HTTP | `host/brokeredEgress.ts:319` `brokeredFetch` | Reused |
| Scheduled per-connection sync as a chain | `features/crm/gmailSyncService.ts` (ADR 0252) with `registerJob`, `expandChain`, `recordOwnership` | The precedent to follow |
| Contact writes | `contactsService.ts:631` `createContact`, `:741` `updateContact`, identifiers with `external` type (`contactIdentityService.ts`) | No field provenance |
| Suppression | `suppressionService.ts:282` `addSuppression`; route adds one address | No bulk |
| Consent | `consentService.ts`; `recordClientChannelConsent` `:1191` | No import |
| Import with dry run | `orgRoutes.ts:752` | Contacts and companies only |
| Enrichment, intent | Not found (grep `enrich|intentSignal|accountStage` in BE `features/crm`, packs: only the triage node variant) | Everything |

## Decision

### D1 — Two-way sync extends the destination-sync record

`DestinationSync` with `destinationKind: 'crm'` gains:

```ts
crm?: {
  vendor: 'hubspot' | 'salesforce';
  orgId: string;                       // the client whose records these are
  objects: Array<'contact' | 'company' | 'deal'>;
  direction: 'pull' | 'push' | 'both'; // default 'pull'
  fields: Array<{ object; ours; theirs; owner: 'ours' | 'theirs' | 'latest' }>;
  pullCursor?: Partial<Record<object, string>>;
}
```

No new package. The feature already owns "send mapped records to a connection on a cursor"; pull is the
other half of the same config, history and screen. Destination-sync calls CRM through a registered
host port, `host/crmRecordPort.ts` (read changed, find, create, update), so it imports no CRM code and
CRM applies its own rules. The port takes `orgId` and refuses a record of another client.

### D2 — Link rows, loop guard and conflicts

Collection `cdp:crm-sync-link`: `{ syncId, tenantId, orgId, object, ourId, theirId, ourHash,
theirHash, theirUpdatedAt, state: 'linked' | 'conflict' | 'gone', conflict?: { field, ours, theirs,
at }[] }`. **Why a store:** a link needs a unique key on both sides and per-record hashes. An
`external` identifier on the contact gives neither, and companies and deals have no identifiers.

- **Match:** link, then vendor id identifier, then exact email (or domain) inside `orgId`. A near match is never linked.
- **Loop guard:** after a write in either direction, store the hash of the mapped fields as the vendor
  returned them. A change whose hash equals the stored one is our own echo and is skipped.
- **Conflict:** both hashes changed. `ours` and `theirs` decide by rule. `latest` compares times. If
  times are missing or within 60 seconds, the field is a conflict for a person; neither side is written.
- **Deletes** never cross. A record gone at the vendor marks the link `gone`.
- **Never mapped:** consent, suppression, owner emails, lead grade. A vendor "opted out" value may only
  **add** a suppression through D5, never remove one or grant consent.

### D3 — The sync runs as a chain

Chain `data-ops.crm-two-way-sync`: `crm-pull` → `crm-push`, both new nodes in
`feature.destination-sync.nodes`, `role: side-effect`. One scheduled job per sync (15 minutes, hourly,
daily), created by the ADR 0252 pattern. A page is at most 200 records and a run at most 5,000, then
it stops with its cursor saved. The cursor moves only after the page's writes are recorded. HTTP 429 and
5xx use the vendor's wait and three tries; a revoked connection pauses the sync with a notice.

The first run of any `push` or `both` sync is a **preview**: counts and 20 samples. It writes nothing
until a person with `workspace:write` confirms that exact mapping hash. Editing the mapping asks again.
Records written by a sync are silent for per-record events (as import is), so 5,000 pulled contacts do
not start 5,000 journeys. One `imported` event stands for the page.

### D4 — Field sources, enrichment and intent

`Contact.fieldSources?` and `Company.fieldSources?`: `Record<field, { source: 'person' | 'form' |
'import' | 'sync' | 'enrichment'; provider?; at; basis?; basisNote? }>`, at most 60 entries. It lives on the
record so it is erased, exported and merged with the value it describes. Sync and enrichment always
write it. A person's edit sets `person`.

**Enrichment** is a host port with one registered provider at a time:
`enrich({ object, keys }) → { fields, retrievedAt, providerRecordRef }`. It is a normal Connection
through `brokeredFetch`. Per client, an admin must first record the lawful basis, purpose and
provider terms reference (`crm:enrichment-policy`; one row per client; no existing CRM settings row is
per client and admin-gated for this purpose). No policy means `enrichment_not_permitted`, and nothing
is sent. A request sends only the keys the policy lists.

Results are proposals: `crm:enrichment-proposal`, deleted after 30 days. A person accepts field by
field. An empty field may be filled in bulk; a field whose source is `person` or `form` is never
overwritten without a click on that field. Special-category fields are refused by a closed allowlist of
business fields (title, seniority, company size, industry, revenue band, location to country).

**Intent** is about accounts, not people. `crm:account-signal`: `{ signalId, tenantId, orgId,
companyId, topic, strength: 1..5, source, observedAt, expiresAt }`, 180-day retention, no person
field accepted. It is filled by CSV through the CRM import (`entityType: 'account-signal'`) and, when a
partner exists, a pull node in D3's chain. `Company.accountStage` (`target`, `aware`, `engaged`,
`opportunity`, `customer`) is set by a person or import and never guessed. Both become segment fields
(`account.stage`, `account.intent.<topic>`) and an `account.intent` lead signal.

### D5 — Migration from another email provider

The import screen gains "Move from another provider". Built-in column maps for Mailchimp, Klaviyo and
HubSpot exports, each a data file with a fixture, plus "other". Three parts, each previewed:

1. **Suppressions first.** `POST …/crm/suppressions/bulk`, ≤5,000 rows a call, reasons mapped to the
   closed list. Always safe to repeat. An unknown status imports as suppressed.
2. **Contacts**, through the existing import. Rows on the suppression list are still created.
3. **Consent**, through a new `importConsent` in the consent service: `{ subject, channel, granted,
   sourceLabel, obtainedAt, method }`. A grant without `obtainedAt` and `method` is refused per row.
   A grant never replaces an existing refusal, topic opt-out or suppression, and never re-admits an
   erased person. SMS and WhatsApp grants also need an evidence reference, since both are strict
   opt-in; without it the row is skipped as `needs_proof`. The importer attests once, and the
   attestation (who, when, file hash) goes in the audit chain.

If part 1 has not finished for this migration, parts 2 and 3 are refused. The reconciliation report
compares source and result per status, lists every skipped row by number and reason, and downloads as
CSV. It is stored as counts and row numbers, not addresses. An import sends nothing to anyone.

## Evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `destination-sync` and `crm` extended; ports in `host/` |
| 2 | Toggle | Existing `destination-sync` and `crm`; sub-toggles `destination-sync.crm-two-way` and `crm.enrichment`, both off, because each moves personal data to a third party |
| 3 | Workflow surface | `ctx.features['destination-sync']` gains `crmPull`, `crmPush` |
| 4 | Node pack | `feature.destination-sync.nodes` + `crm-pull`, `crm-push`; one chain in `data-ops` |
| 5 | AI chat | None. An agent does not start a two-way sync or accept enrichment |
| 6 | Agent pack | None |
| 7 | Public surface | None. Polling, no vendor webhook |
| 8 | RBAC | Config `workspace:write` on the client and use of the connection; enrichment policy and consent import need `host:members:manage` |
| 9 | Replay | Nodes are served from the record on replay; a fork is refused by `runStartGuard` when it would write again or names an erased person |
| 10 | Frontend | `/destination-sync` gains the CRM form, conflict list and preview; contact and company pages show sources |

## RFC verdict

None. Vendor calls use the connection packs and host routes. No wire shape changes.

## Tenancy, erasure and export

- All new collections are tenant-indexed and declare owner, `pii`, erasure and retention.
- Contact erase: link rows deleted, proposals deleted, and the vendor is **not** told by us. The erasure
  receipt lists "also held by HubSpot/Salesforce" so the operator can act there.
- Before every pull write, the identity is checked against the erasure tombstone, so the next pull does
  not bring an erased person back. This is the most important test in the ADR.
- Export includes field sources, link vendor names and proposals. Contact merge moves links; two links
  to one vendor object become a conflict.

## Alternatives weighed

- **A new `crm-sync` feature.** Rejected: a second mapping, cursor, history and screen.
- **Vendor webhooks.** Faster, but needs a public route and secrets per vendor. Polling meets the need first.
- **Automatic merge by "last write wins" everywhere.** Rejected: clocks differ, and lost edits are silent.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D5 parts 1 and 3, report. `crm/routes.ts`, `consent/consentService.ts`, provider maps, FE import dialog | A fixture export lands with matching counts; a refusal is never turned into a grant | `campaign-audience-suppression.test.ts`, `consent-route.test.ts`, `crm-org-route.test.ts`. Let a grant overwrite: the refusal case goes red |
| P2 | D1, D2 pull, `crmRecordPort`, HubSpot client | Changed records pull, link, resume from the cursor; an erased person stays gone | `cdp-destination-sync.test.ts`, `cdp-destination-sync-node.test.ts`. Remove the tombstone check: the erased case goes red |
| P3 | Push, loop guard, conflicts, preview and confirm; screen | A local edit reaches the vendor once and does not echo; a double edit is listed | same files. Skip hash storage: the echo case goes red |
| P4 | Salesforce client and field names | The same contract suite passes with Salesforce fixtures | `cdp-destination-sync-node.test.ts`, run per vendor |
| P5 | D4 field sources, enrichment policy, port, proposals, review screen, with a fake provider in tests | No policy, no call; a person's value is not overwritten | `crm-feature.test.ts`, `crm-subject-erasure.test.ts`. Bypass the policy: the "no egress" case goes red |
| P6 | D4 account signals, account stage, segment and lead signal | A CSV of signals changes a segment and expires after its date | `crm-segments.test.ts`, `adr0954-p0-lead-model.test.ts` |

## What this ADR cannot finish alone

- CRM-09: a HubSpot and a Salesforce developer sandbox, for one live round trip per vendor. Fixtures
  prove our side only; the feature says "not yet verified with a live account" until then.
- CRM-10: the choice of provider, its contract and a legal review of the lawful basis.
- CRM-11: a partner feed. CSV works without one.

## Dependencies and overlaps

P1 needs import P2 of ADR 1332. P6 needs its segment P5 and the ADR 0954 addition P8. P3
touches deals, so ADR-1296 lands first.

## Open questions, with the default taken

1. Default direction? **Pull.** Push is a deliberate choice with a preview.
2. Who wins by default? **`theirs` for vendor-owned fields, `person` edits here become conflicts.**
3. Deal stages with no match? **Skipped and listed.** The mapping screen asks for each stage.

## Corrections from building P1 (2026-12-22, PR #7331)

- Bulk suppression is a step of each import, not its own route. A client's file stops only that client's sending.
- HubSpot's legal basis is not read as marketing consent. Mailchimp files have no status column, so the person says which
  file it is; the date always comes from the file.
- Only the CSV parser moved to `host/csvParse.ts`. ADR 1332 P2 was not needed.
- Provider column names are not checked against a live export. A person can correct any column first.
- **An unknown status holds marketing only.** Receipts and booking emails still arrive. Default until question 10 is answered.
- **Everyone imported without a recorded yes gets the same marketing-only hold** (`unconfirmed`), because `marketing.email` is
  allowed by default when the consent feature is off. A later real opt-in clears it. People who were already contacts, or
  already said yes here, are not held by an import.
- A version from before this reason exists refuses every email to a held address, so a rollback stops receipts to them too.
- **Owed:** text messages follow the same rule on every send path, in their own PR.
