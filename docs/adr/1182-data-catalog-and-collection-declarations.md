# ADR 1182 — Collection declarations and the data catalog

> **Renumbered 2026-11-28 from 1169.** ADR 1169 (the lights-out software
> factory) reached `main` first, so this record moved to the next free number.
> Commit subjects, code comments, test file names (`adr1169-*.test.ts`) and
> `declareCollection` call-site comments written before the renumber cite
> `ADR 1169` and mean THIS record, not the lights-out factory.

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR
(phase P1). Data A+ plan Wave 2, WS5.

A collection's owner, tenant keying, personal-data fields, erasure route,
retention and references are declared on the collection's namespace, through
`defineCollection` or `declareCollection`. `buildDataCatalog` joins the live
collection registry with those declarations. The result is committed as
`docs/data-catalog.json` and a test keeps it equal to what a booted app builds.
The count of undeclared namespaces is capped and only goes down. Host-only: no
wire change, no RFC.

## Context

Every `DurableCollection` registers itself when constructed (ADR 0284), so the
app knows which stores exist. Measured 2026-11-27: a booted app registers **606
namespaces**. What each one holds was nowhere in one place. Personal data was
declared with `declarePiiFields`, erasure with `registerSubjectEraser`, retention
with `registerRetentionPurger`, and the tenant keying and references only in the
code and reviewers' heads. The data-architecture review graded governance C and
the feature contract B for exactly this reason.

## Decision

### D1 — Declarations attach to the namespace, not to a feature manifest

The plan proposed a `data` field on `BackendFeature`. The pre-implementation
review overturned that: the collection registry already exists and is complete by
construction, and a second, feature-level list would duplicate it and could drift
from it. A declaration is attached to the namespace, where the registry entry
lives. `BackendFeature` does not change, and features migrate one at a time.

### D2 — What a declaration says

| Field | Meaning |
|---|---|
| `owner` | Feature id, or `host` |
| `description` | One sentence: what a row is |
| `tenantKey` | `id-prefix`, `indexed`, `field` or `host-global` |
| `pii` | Field names that hold personal data (`[]` for none) |
| `erasure` | `eraser`, `not-subject-keyed`, or `tenant-only` (a stated gap) |
| `retention` | `permanent` (with a reason), `operational`/`event` (days), `scratch` (hours) |
| `references` | `{ field, target, onDelete: cascade / unlink / refuse / keep }` |

Validated at import: declaring PII while saying no row names a person is
refused, retention values must be positive, a permanent class needs a reason.

> **Addition 2026-11-30 (P5, plan DOC-7):** the table gains an optional
> eighth field, `schema` (the JSON Schema of one row). It is additive, so
> nothing above is overturned; see D6.

> **UPDATED 2026-12-03 (ADR 1222 D7, D8):** a reference may carry `when: { field, in }`
> (it applies only to rows whose discriminator matches) and `idBefore` (the id is the text
> before that separator). A field declared against several targets, any of them not
> `keep`, must discriminate every one. A declaration may carry `retiredField` (a row with
> it `true` is gone).

### D3 — Set once per namespace

A namespace may have more than one handle (the WF-SHARE-1 shape). An identical
re-declaration is accepted; a different one throws at import, so two owners
cannot disagree silently.

### D4 — `defineCollection` builds what it declares

It constructs the `DurableCollection` and declares it in one call. A
`tenantKey: 'indexed'` declaration must pass `tenantOf`, and `tenantOf` (which
builds an index) requires `'indexed'`. Existing handles whose constructor shape
other code relies on may use `declareCollection` beside them instead.

### D5 — The committed catalog and the ratchet

`test/adr1169-data-catalog.test.ts` boots the app, builds the catalog and
requires it to equal `docs/data-catalog.json` (sorted by namespace, so it diffs
cleanly). `OPENWOP_UPDATE_DATA_CATALOG=1` regenerates it. A store added or
removed without regenerating fails, with a namespace-level diff first. The
undeclared count is capped at the measured **603** and may only go down.

> **CORRECTED 2026-12-03 (stale-text audit, ADR 1217 D4):** the 603 is history. The
> ceiling is `UNDECLARED_CEILING = 0`
> (`backend/typescript/test/adr1169-data-catalog.test.ts:41`, asserted at `:75`), and the
> committed `docs/data-catalog.json` summary reads 609 namespaces, 609 declared, 0
> undeclared. The schemaless ceiling beside it is 607 (`:46`). (ADR 1217 D4) The equality
> check and both ceilings live in `test/steward/adr1182-data-catalog-ratchet.test.ts`.
> That file does not exist yet: ADR 1217 is Proposed, and until it lands they are in the
> test cited above.
>
> > **Updated 2026-12-05 (ADR 1217 P1):** the file exists now, and the line numbers
> > above are history. `test/adr1169-data-catalog.test.ts` keeps declaration validation
> > and a tolerant check: an upstream namespace the app still registers must equal its
> > committed entry, and a namespace the committed catalog lacks is reported, not failed.

### D6 — A declared row schema, checked on write, warn by default (P5, plan DOC-7)

A declaration may carry `schema`, a JSON Schema (draft 2020-12) for one row.
`declareCollection` compiles it at import (a malformed schema fails the boot,
like any other malformed declaration) and registers it by namespace in
`host/hostExtSchema.ts`, so every handle over the namespace checks the same
schema. It is part of the declaration's identity: two declarations that differ
only in their schema are a conflict. The schema is JSON, so it appears in the
committed `docs/data-catalog.json`.

**Writes.** `put`, `putIfAbsent` and `compareAndSwap` check the serialized
value (parsed back, so the check sees exactly what a read will see) right after
the ADR 1180 value cap and before the tenant-index marker. The mode is the same
triple as the value cap, `OPENWOP_HOSTEXT_SCHEMA_MODE`:

| Mode | Default | An invalid value |
|---|---|---|
| `warn` | everywhere except the test runner | is written, counted, and logged as `hostext_value_schema_invalid` (namespace, JSON path, failing keyword; never the value), at most once per namespace per 5 minutes with a `suppressed` count |
| `enforce` | under the test runner (`NODE_ENV=test` or `VITEST`) | throws `HostExtValueSchemaError` (`hostext_value_schema_invalid`); nothing is written, marker included |
| `off` | — | is not checked or counted |

So an existing install is never broken by a schema: the default it runs is
`warn`. A writer that drifts from its declared shape fails in the suite that
exercises it. An `enforce` refusal is a server bug, so it is not mapped to a
4xx: it surfaces as the route's 500 in a test.

**Reads never fail on a schema.** A stored row that does not match is counted
and logged (`hostext_value_schema_invalid_read`) and returned unchanged. The
older optional `validate` constructor argument (DEBT-7) drops an invalid row at
read; DOC-7 deliberately does not reuse it, because "reads log, do not fail"
is the plan's contract.

**Surface.** The counts are per process since it started (like the ADR 1189
tenant counters). Data Health shows them as the `collection-schemas` check:
`clean` (ok), `invalid` (info, with the top five namespaces; never a warning,
because in `warn` mode the writes were stored), `none` or `off`. Strings in
en, es, fr and pt-BR.

**Writers that swallow errors (review, #6490).** `recordRevision` catches every
error so history never breaks a save, which made enforce unable to fail a
drifted revision writer. It now rethrows `HostExtValueSchemaError` only; warn
mode never throws it. A writer that catches broadly must do the same. The
Data Health action text differs under `enforce` (the writes were refused, so
"not lost data" would be false), and the top namespaces travel as indexed
params (`ns0`/`nsInvalid0` …) so the page formats each count in the reader's
locale.

**Ratchet.** `adr1169-data-catalog.test.ts` case 2b caps the namespaces with
no declared schema at the measured **607** (of 609). It only goes down.

**Reference consumers.** `workflow:ownership` (`WorkflowOwnershipRecord`) and
`workflow:revision` (`WorkflowRevisionRecord`; the definition is checked only
for presence, since the registry validates the wire shape). Both are closed
(`additionalProperties: false`), so a new field on the TypeScript record needs
a line in the schema, which is the drift the check exists to catch.

**Not covered.** `compareAndSwapRaw` (the ADR 1190 repair lane that rewrites
stored bytes; it skips the value cap too), kv writes that bypass the collection
(tenant reassign key rewrites, backfills), and the paged or projected read
paths that parse rows without `decode`. `indexes` (plan DOC-6) is a later
phase.

> **UPDATED 2026-12-03 (ADR 1220):** `indexes` is ADR 1220 D3.

## What this PR does not do yet

- Migrate the 603 undeclared namespaces (P2 onward, in batches by feature).
- An admin catalog page.

  > **CORRECTED 2026-12-03 (stale-text audit):** this bullet and the one above it are
  > done. No namespace is undeclared (see the note under D5). The admin page exists:
  > `frontend/react/src/settings/DataCatalogPage.tsx:65`, routed at `/data-catalog`
  > (`frontend/react/src/chrome/features.tsx:366`, tier `admin`), reading
  > `GET /host/openwop-app/data-catalog`
  > (`backend/typescript/src/features/data-health/routes.ts:37`).

- Replace the hand-kept eraser manifest and teardown classification with catalog
  checks (needs most namespaces declared first).

  > **UPDATED 2026-12-19 (P4a):** the teardown table is not replaced but checked: every
  > row must agree with its store's declaration (declared; `REACHABLE_ROW_TENANTID` not
  > host-global; a purge-hook row covered by a declared purge hook; `EXEMPT` host-global
  > or scratch; an exempt store with PII has an erasure; no reason denies declared PII).
  > Replacing it outright would lose the per-row reasons, which the catalog does not
  > carry. The check found five stale reasons that denied PII the catalog declares
  > (`analytics:replay-toggle-writes`, `claude-code:pairing`, `connections:oauth-client`,
  > `heartbeat-admin`, `managed-tier`); they are corrected. Witness: the new case over
  > `main`'s rows lists all five. The eraser manifest (P4b) cannot be checked yet: a
  > catalog entry says `erasure: 'eraser'` but not which eraser.

  > **UPDATED 2026-12-20 (P4b, step one):** a declaration may now name its eraser
  > (`eraser: '<id>'`, allowed only with `erasure: 'eraser'`, and only an identifier).
  > 37 do, each taken from an existing store-to-eraser map in the erasure tests or read
  > in the eraser's source. `subject-eraser-manifest.test.ts` checks that every named
  > eraser is one the booted app registers, and holds the count of unnamed `eraser`
  > declarations at a ceiling (292) that may only go down. Naming them showed one wrong
  > declaration: `feature-toggle` said it held no personal data, but its rows carry the
  > beta-cohort member ids and the last editor's id, which `eraseFeatureToggleSubject`
  > strips; it now declares both. Deriving `EXPECTED_SUBJECT_ERASERS` from the catalog
  > waits until the ceiling reaches 0.

  > **UPDATED 2026-12-23 (P4b, batch two: CRM and campaign ops):** all 27 of CRM's unnamed `eraser`
  > declarations now name their eraser, each read in the eraser's source.
  > `eraseCrmSubject` (the person's own data) writes `crm:contact`,
  > `cdp:contact-ident`, `crm:merge-event`, `crm:booking`, `crm:sign-request`,
  > `crm:signature-record`, `crm:suppression`, `crm:gmailsync`, `crm:contactkeyclaim`
  > and `crm:sender-health-seen`, and through `closeLeadBinding` (which replaces the
  > contact's lead rows with closed fences) `crm:lead-grade` and `crm:lead-profile-of`.
  > `eraseCrmTaskAssignees` (a workspace member named in
  > the org's records) writes `crm:task`, `crm:company-merge-event`, `crm:stagehistory`,
  > `crm:segment`, `crm:sender-state`, `crm:sms-sender`, the lead model, profile,
  > routing, SLA and round-robin stores, and the booking link and its slug.
  > `crm:lead-profile` is written by both (the contact's fence, and the member's
  > `boundBy`/`owner` redaction); it names `eraseCrmTaskAssignees` because its declared
  > PII fields are the member's. A store reached by two erasers can name only one, so
  > the field records the eraser for its declared PII, not every writer.

  > **UPDATED 2026-12-25 (P4b, batch three):** 24 more declarations name their eraser,
  > each read in the eraser's source. `eraseChannelIngressSubject` writes all seven
  > `channel-ingress:*` stores (settings, sender, pending, thread, conversation marker,
  > sender-thread index, owed reply). `eraseWhatsAppSubject` writes `whatsapp:conversation`,
  > `whatsapp:dispatch`, `whatsapp:dispatch-sid` and `whatsapp:delivery-failure`.
  > `eraseKbSubject` writes `kb:collection` and `kb:document`, and through
  > `deleteDocument` `kb:veccache` and `kb:docrev`. `eraseAssistantSubject` writes
  > `assistant:commitment`, `assistant:decision`, `assistant:meeting` and
  > `assistant:stakeholder`. `eraseCommerce` writes `commerce:order`, `commerce:cart`
  > and `commerce:saved-pm` directly, and `commerce:refund` and
  > `commerce:stock-movement` through its actor scrubbers. Ceiling 249 → 225.
  >
  > Campaign ops, same PR: all 16. `eraseCampaignOpsSubject` writes `client`, `asset`,
  > `approval-link`, `client-decision`, `agent-binding`, `report-def`, `report`,
  > `report-link`, `client-note-proposal`, `client-context-sources`, `request`,
  > `changeset` and `job` (its twelve helpers), and `client-approver`:
  > `eraseApproverCreators` first runs `adoptLegacyApprovers`, which moves each
  > pre-ADR 0958 P1 row into a collaborator record and deletes it. `intake` and
  > `intake-bytes` are written by `eraseExternalCollaboratorSubject`, through the
  > collaborator erase hook (`eraseIntakesOfCollaborator` → `deleteUnacceptedIntake` →
  > `dropHeldBytes`). Naming `client-approver` turned up one ordering gap: the
  > collaborator eraser runs first (registration order), so a record that the
  > adoption mints mid-DSAR keeps the person's email. That is fixed in its own PR.
  > Ceiling 292 → 249.
  >
  > **UPDATED 2026-12-26 (P4b, batch four):** 44 more, each read in the eraser's source.
  > - Campaign intelligence: `eraseCampaignIntelSubject` rewrites the actor field of
  >   `spend-cap`, `realloc-plan`, `utm-alias`, `utm-policy` and `attribution-settings`
  >   to the tombstone (CAS, one helper each).
  > - Campaign playbooks: `eraseCampaignPlaybooksSubject` redacts `draft`, `version`,
  >   `agency-layer`, `install` and `rollout`.
  > - Priority matrix: `eraseSubjectPriorityMatrix` deletes the subject's votes and
  >   tombstones `list`, `score`, `schedule`, `session`, `peer`, `priority:intake`,
  >   `priority:evidence` and `priority:score-change`. Every child row is scoped through
  >   the tenant's list ids, because the children carry no `tenantId`.
  > - Job search: one eraser per store (`eraseSubjectFollowUps`, `…Drafts`,
  >   `…CampaignQueue`, `…Steering`, `…Attestations`, `…Answers`, `…Parked`,
  >   `…CampaignDays`).
  > - Campaign brief: `eraseCampaignBriefSubject` tombstones all six stores.
  > - Email: `emailEraser` deletes `sendlog`, `engagement`, `engagement-by-contact`,
  >   `engagement-token` and `soft-bounce-count`. `eraseEmailSettingsSubject`
  >   tombstones `settings`.
  > - Team ledger: `eraseTeamLedgerSubject` (`ledgers`, `deltas`, `seen`),
  >   `eraseSuggestionSubject` (`suggestions`) and `eraseSuggesterQueueSubject`
  >   (`suggester-queue`).
  >
  > Ceiling 225 → 181.
  >
  > **UPDATED 2026-12-26 (P4b, batch five):** 27 more, each read in the eraser's source.
  > `eraseBrandSubject` reaches `brand:brand` and `brand:audit` (`eraseBrandStoreSubject`),
  > `brand:font` and `brand:workspace-identity`. `eraseCreativeBriefsSubject` tombstones
  > `creative-briefs:brief`, `:version`, `:render` and `:grounding-settings`.
  > `eraseSubjectStrategy` writes `strategy:record` and, through its helpers, `:cadence`,
  > `:checkin` and `:revision`. `erasePodcastsSubject` writes `podcasts:show` and, through
  > `erasePodcastTextMentions`, the episode, episode-profile and speaker-profile stores.
  > `eraseCmsSubject` writes `cms:localegrant`, `cms:sharedsection` and `cms:pageversion`
  > directly; `cms:pageexperiment` is not shown and stays unnamed. `eraseMediaSubject`,
  > `eraseProductionSubject`, `eraseDiscoverySubject` and `eraseSubjectPromptEntries` each
  > write both of their feature's stores. With batch four (#7776, merged first) the
  > unnamed ceiling is 225 − 44 − 27 = 154.
  >
  > **UPDATED 2026-12-26 (P4b, batch six):** 33 more, each read in the eraser's source.
  > - Analytics: `eraseSubjectAnalytics` (`analytics:event`), `identityLinkEraser`
  >   (`:identity-link`), `eraseSubjectReplays` (`:replay`, `:replay-subject`),
  >   `eraseReplayMemberSubject` (`:replay-playback-grant`) and
  >   `eraseReplayToggleWriteSubject` (`:replay-toggle-writes`).
  >   `analytics:replay-org-eligibility` is reached by no eraser and stays unnamed.
  > - CDP: `eraseCdpCollectedEvents` reaches `cdp:collected-event`, `:visitor-event`
  >   and `:visitor-event-of` (through `deleteCollectedEvent` and
  >   `finishProjectionCleanup`); `eraseSegmentSnapshotSubject` reaches
  >   `cdp:segment-snapshot`.
  > - `eraseClaudeCodeSubjectKey`: all four `claude-code:*` stores.
  > - `eraseSubjectConnections`: all four `connections:*` stores (the pairing through
  >   `purgeConnectionChildren` → `unpair`).
  > - `eraseSubjectTerritories`: the four `crm:territory*` stores.
  > - Consent: `eraseClientChannelGrants`, `consentSubjectEraser` and `eraseTopicOptOuts`.
  > - Documents: `eraseDocumentSubject`, all three.
  > - Forms: `eraseFormDefinitionsSubject` (`forms:def`) and `eraseFormsSubject`
  >   (`forms:submission`).
  > - Sharing: `eraseSharingSubject` (`sharing:link`) and
  >   `eraseSharingRecipientSubject` (`:verified`, `:verify-code`, through
  >   `clearVerification`).
  >
  >
  > **Batch seven, same PR:** 30 more. `eraseBuilderPairSubject` (three `builder-pair:*`
  > stores, through `eraseRows`), `eraseSalesCommissionsSubject` (plan, statement and
  > deal claim, through `eraseSubjectCommissions` → `eraseClaimSubjects`),
  > `eraseCampaignVariantSetSubject`, `eraseDashboard` (briefing, layout, note),
  > `eraseClientThreadSubject`, `eraseMemoryProposals`, `eraseSubjectProjects`,
  > `eraseAmbientWorkGraphSubject` (pause, suggestions), `eraseJourneyEnrollmentSubject`
  > and `eraseJourneySendPolicySubject`, `eraseCommerceConnectSubject` (two),
  > `eraseComputerUseSubject` (two), `eraseCreativeVideoSubject` (two),
  > `eraseDeveloperKeysForSubject` (`devkey:record`, `devkey:policy`), `profileEraser` and
  > `eraseWorkspaceShare`, `eraseSettingsSubject` (two) and `eraseCampaignConversions`
  > (connector settings and conversions). Left unnamed because no registered eraser
  > writes them: `campaign-orchestration:campaign` and `:campaignversion`.
  > (`devkey:policy` was first listed here, wrongly: `eraseDeveloperKeysForSubject`
  > tombstones its `updatedBy`. Found in review, named in the same PR.)
  >
  > Batch five (#7779) merged first, so the ceiling is 154 − 64 = 90.
  >
  > **UPDATED 2026-12-26 (P4b, batch eight):** 36 single-store features. Each pairing
  > was traced from the registered eraser to a write on the store: a direct
  > `put`/`delete`/CAS, `reattributeSubjectActors`, `tombstoneSubjectFields`, or a helper
  > (`deleteSubjectComments`, `erasePromotionSubject`, `eraseSocialPostSubjects`,
  > `erasePageExperimentSubject`, `casChat`, `mutateSource`, `mutate`).
  > `cms:pageexperiment` is now named: `eraseCmsSubject` reaches its legacy mirror
  > through `erasePageExperimentSubject`.
  >
  > **Left unnamed:** no write could be traced from the feature's eraser. Each needs a
  > reading, not a guess: `manual-tests:run`, `kb:enrichcache`, `goals`,
  > `marketplace:review`, `orgs:invite`, `users:user`, `notebook-source-summary`, and the
  > 34 `src/host/` stores.
  >
  > Ceiling 90 → 54.
  >
  > **UPDATED 2026-12-26 (P4b, batch nine):** the 51 left after batch eight, read one by
  > one, each traced from the registered eraser to a write on the store:
  > - the seven feature stores batch eight left (`manual-tests:run`, `kb:enrichcache` through
  >   `eraseSubjectKb` → `deleteDocument` → `purgeEnrichCacheForDoc`, `goals`,
  >   `marketplace:review`, `orgs:invite`, `users:user`, `notebook-source-summary`);
  > - 35 `src/host/` stores, each to its host eraser (`eraseSubjectAccessControl`,
  >   `eraseSubjectKanban`, `eraseCompensation` through `rewriteRowsWithCas`, …);
  > - the four `autonomy:*` stores to `eraseAutonomyPolicySubject`, the four `collab:*`
  >   stores to `eraseExternalCollaboratorSubject` (through the collaborator erase hooks'
  >   `forget`), and `experiments:experiment` to `eraseExperimentCreatorSubject`
  >   (`mutateExperimentRow` → `experiments.compareAndSwap`).
  >
  > **Left unnamed (3):** `analytics:replay-org-eligibility`,
  > `campaign-orchestration:campaign` and `campaign-orchestration:campaignversion`. No write
  > to them could be traced from an eraser; each needs a reading.
  >
  > Ceiling 54 → 3.
  >
  > **UPDATED 2026-12-26 (P4b, batch ten):** the last three, read:
  > - `analytics:replay-org-eligibility` → `eraseReplayMemberSubject`, which tombstones
  >   `attestedBy` (`tombstoneSubjectFields(eligibility, …)`);
  > - `campaign-orchestration:campaign` and `campaign-orchestration:campaignversion` →
  >   `eraseCampaignVariantSetSubject`, which calls `eraseCampaignAuthor`: `mutateCampaign`
  >   for the campaign's `createdBy`/`ownerUserId`, and `tombstoneSubjectFields` for each
  >   version's `actor`.
  >
  > Ceiling 3 → 0: every `erasure: 'eraser'` declaration names its eraser. What remains of
  > P4b is the derivation (`EXPECTED_SUBJECT_ERASERS` read from the catalog).

  > **CORRECTED 2026-12-26 (P4b, the derivation):** "derived from the catalog" now means
  > CHECKED against it, not computed from it at runtime. A declaration is registered by
  > the module that registers its eraser, so a module that was never imported drops both;
  > a runtime list computed from the catalog would then expect nothing it could miss, which
  > is exactly the WF-CONS-2 defect the literal manifest exists to catch (its LAYERS 2 and
  > 3). So `EXPECTED_SUBJECT_ERASERS` stays literal, and `subject-eraser-manifest.test.ts`
  > holds it EQUAL to (the erasers declarations name) ∪ `RESIDUAL_SUBJECT_ERASERS`.
  > The residual list holds the 12 erasers no declaration names, each with its reason:
  > 9 erase stores that are not catalog collections (the SQL tables `analytics_event_outbox`,
  > `notifications`, `messaging_delivery_log`, `chat_messages`, the managed and media usage
  > tables; object-storage analytics files and subject-export blobs; entity-kernel deals and
  > tickets), and 3 are second erasers over declared stores whose declarations name another
  > eraser or none (`eraseCliLoginSubject`, `eraseLeadIntelSubject`, `eraseProfileKnowledge`).
  > A residual that a declaration starts naming reds the test. The test does not stop a new
  > residual being added together with a new manifest entry, so each addition needs review.
  > Open: `devkey:cli-login` declares `pii: ['approvedBy']` with `erasure: 'tenant-only'`
  > while `eraseCliLoginSubject` deletes its rows by subject; whether it should declare
  > `erasure: 'eraser'` is left to the developer-keys owner.
- Act on `retention` (WS9) or `pii` for subject export (WS8). Both will read the
  declaration.

  > **UPDATED 2026-12-03 (ADR 1220 D4, ADR 1221, ADR 1227 D3):** `retention`: ADR 1220 D4
  > writes it; ADR 1221 acts on it. `pii`: ADR 1227 D3 is the consumer: the seed ratchet
  > reads `pii` from the catalog.

## Alternatives weighed

- **A `data` field on `BackendFeature`** — rejected (D1).
- **Extend the `DurableCollection` constructor** — it already takes seven
  positional arguments, and changing it touches every call site at once.
- **Generate the catalog with a script outside the test** — collections register
  at import, so building the catalog needs the app's module graph; the test
  already has it, and the gate runs it.

## White-label and existing installs

No runtime behaviour changes, no migration, no operator action. The catalog ships
in the bundle (`docs/` is shipped). Operator-added collections appear in it as
undeclared, owner hinted from the namespace prefix.

> **CORRECTED 2026-12-03 (ADR 1217 D3–D4):** 'operator-added collections appear as
> undeclared' was true of the catalog and false of the gate. The catalog test shipped in
> the bundle with `UNDECLARED_CEILING = 0` and an exact-match check on
> `docs/data-catalog.json`, so an operator's own collection failed their `npm test`. The
> ratchet cases move to `test/steward/`; the shipped test validates declarations and
> tolerates namespaces the upstream catalog lacks.

## Tests

`adr1169-data-catalog.test.ts` (5 cases): the committed catalog equals the built
one (1); population and ratchet, and the first three declared stores are joined
to their facts (2); re-declaration rules (3); malformed declarations refused (4);
`defineCollection` and the index rule (5).

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | Registry, `defineCollection`, catalog, committed file, ratchet; 3 stores declared | this PR |
| P2+ | Declare features in batches; lower the ceiling each time | Wave 2 — batch 1 (11 host and core stores, 603 → 592): the PR after this one |
| P3 | Admin catalog page: `GET /host/openwop-app/data-catalog` (superadmin) and Settings → Deployment → Data catalog | Wave 2 — the PR after batch 1 |
| P4 | Catalog-driven checks replace the hand-kept eraser and teardown lists | Wave 2 |
| P4a | The teardown classification table is checked against the catalog, row by row (`teardown-reachability-coverage.test.ts`, "ADR 1182 P4 (MAN-9)") | implemented 2026-12-19 |
| P4b | The eraser manifest: each `erasure: 'eraser'` declaration names its eraser id, and `EXPECTED_SUBJECT_ERASERS` is derived from the catalog | step one implemented 2026-12-20 (37 named, ceiling 292); batch two (CRM, campaign ops) 2026-12-23 (80 named, ceiling 249); batch three (channel ingress, WhatsApp, KB, assistant, commerce) 2026-12-25 (104 named, ceiling 225); batch four (campaign intel and playbooks, priority matrix, job search, campaign brief, email, team ledger) 2026-12-26 (148 named, ceiling 181); batch five (brand, creative briefs, strategy, podcasts, CMS, media, production, discovery, prompts) 2026-12-26 (175 named, ceiling 154); batches six and seven (analytics, CDP, Claude Code, connections, territories, consent, documents, forms, sharing; builder pair, commissions, dashboard, projects, journeys, computer use, creative video, profiles, settings and others) 2026-12-26 (238 named, ceiling 91); batch eight (36 single-store features) 2026-12-26 (ceiling 54); batch nine (the 51 host, autonomy, collab and remaining feature stores) 2026-12-26 (ceiling 3); batch ten (the last three) 2026-12-26 (ceiling 0, every eraser declaration named); derivation open; the derivation 2026-12-26: the manifest is held equal to the catalog-named erasers plus 12 listed residuals with reasons — **implemented** |
| P5 | Row `schema` on the declaration, checked on write (warn by default, enforce under the test runner), reads log; Data Health `collection-schemas`; schemaless ratchet 607; `workflow:ownership` and `workflow:revision` declared (D6, plan DOC-7) | `feat/data-w3-collection-schemas-warn` — implemented |

> **CORRECTED 2026-12-03 (stale-text audit):** rows P2+ and P3: both are done. The ceiling
> went 603 → 0 (`backend/typescript/test/adr1169-data-catalog.test.ts:41`), and the P3
> page and route are built (`frontend/react/src/settings/DataCatalogPage.tsx`,
> `frontend/react/src/chrome/features.tsx:366`,
> `backend/typescript/src/features/data-health/routes.ts:37`).
