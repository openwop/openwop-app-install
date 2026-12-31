/**
 * ADR 0464 — the subject-erasure COVERAGE tripwire (ADR 0448 precedent).
 *
 * A structural cure for a recorded defect CLASS: host-owned durable stores that
 * record a subject identifier OUTSIDE the subject-erasure seam. Two incidents in
 * two days (canvas `capturedBy` snapshots; approval-payload free text) proved the
 * class; this test makes a new subject-bearing HOST store fail the build the day
 * it is written, instead of being found by an adversarial audit after shipping.
 *
 * The denominator is FIXED and derived from source: every `new DurableCollection`
 * namespace declared in `src/host/**`, EXCLUDING the `demo*Seed.ts` seeders (which
 * only RE-OPEN feature-owned namespaces — the owning declaration is under
 * `src/features/`, and the feature owns erasure; ADR 0464 §3 audit verified each).
 * Parametric factories (`obligationLedger.ts`'s `config.ns`, `durableQueue.ts`'s
 * `` `queue:${name}` ``) pass no string literal, so they are not host-literals here;
 * money-truth obligation ledgers are reasoned separately in ADR 0464 §4.
 *
 * Every enumerated namespace MUST land in EXACTLY ONE registry below:
 *  - ERASED        — fully claimed by a registered host `SubjectEraser`/redactor.
 *                    (CORRECTED wave 61: this said "EMPTY today"; it is not, see
 *                    the map.) The integrator MOVES a namespace here once a peer
 *                    lands + REPORTS a store-level eraser (ADR 0464 §6).
 *  - RECORDED_DEBT — shrink-only: audited subject-bearing stores with no eraser yet.
 *                    A new entry is a promise to cover, never a parking spot.
 *  - REVIEWED_EXEMPT — a lawful-retention / technical / no-subject-data justification
 *                    (each carries its reason string). ADR 0464 §2.1: "there is no
 *                    third state" — debt is the acknowledged TRANSITIONAL state.
 *
 * NON-VACUITY: a broken scan would empty `stores`, and "every store is
 * classified" would pass over nothing. That case now carries a measured floor
 * (116 host namespaces at 0151a8bb2), and the "not stale" case is the second
 * guard (with `stores` empty, every registry entry reads stale).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const HOST_ROOT = join(__dirname, '..', 'src', 'host');

// ── The three registries ────────────────────────────────────────────────────

/** Fully covered by a registered host eraser/redactor — every entry cites the
 *  eraser that covers it. CORRECTED (grade-tests wave 61): this said "All 17
 *  registrations"; the map held 37 entries at 0151a8bb2, and the count is not
 *  pinned here, so no number is stated. Host erasers are wired through the ONE
 *  explicit boot list `registerHostSubjectErasers()` (src/host/hostSubjectErasers.ts),
 *  except module-scope registrations the WF-CONS-2 manifest test polices. The
 *  values are prose and are NOT checked against the eraser registry
 *  (TWIN-DEBT-1, recorded gap). */
const ERASED = new Map<string, string>([
  ['experiments:first-exposure', 'eraseExperimentFirstExposures (host/experiments/sticky.ts, ADR 0949 P4) — the row is DELETED. Its key is sha256(experiment salt + unit key), and a unit key is a subject key (a CDP session key or a CRM contact id; erasure expands a subject to both through the key resolvers), so the eraser recomputes the key for each of the tenant\'s Optimize experiments. The row holds only the arm, the epoch and the instant, and ages out after 180 days.'],
  ['experiments:experiment', 'erasePageExperimentSubject (features/cms/pageExperimentsService.ts, called by the cms subject eraser) — `createdBy` ANONYMIZED, the row KEPT (ADR 0949 P1a): the experiment and its results are org data, the creator attribution is the only subject-bearing field. It walks the tenant index of the WHOLE engine store, not only cms.page rows, and erases the `cms:pageexperiment` rollback mirror in the same pass. Pinned by adr0949-p1a-experiment-store.test.ts (sabotage: erasing only the mirror reds it).'],
  ['extcollab:c', 'eraseExternalCollaboratorSubject — the collaborator row (email, name, company, boundUserId) is DELETED for a person erased in their home tenant, found through the cross-agency bound index; its grants are revoked first (ADR 0958 D7). Email-keyed erasure of a never-accepted invite is ADR 0958 P5. An erased AGENCY member\'s id in createdBy is tombstoned to `erased`; the row is kept.'],
  ['extcollab:g', 'eraseExternalCollaboratorSubject — grants carry ids, actions and the agency actor in createdBy/revokedBy; a bound person\'s grants are REVOKED with their collaborator row (ADR 0958 D7). The grant row is kept as the audit of what was shared. An erased AGENCY member\'s id in createdBy/revokedBy is TOMBSTONED to `erased` (a tombstoned granter fails the per-use granter re-check, so the grant goes dark).'],
  ['extcollab:bound', 'eraseExternalCollaboratorSubject — the index row (boundUserId → collaboratorId) is DELETED with the binding it points to.'],
  ['workspace-operator-activation', 'eraseSubjectOperatorActivations — the activation row is DELETED (host/operatorAccess.ts, ADR 0910). It names a person and their written justification; the audit chain keeps the activation history under ADR 0464\'s audit rules, and a deleted row grants nothing (authority is the live row).'],
  ['workspace-join:record', 'eraseSubjectWorkspaceJoins — the record is DELETED (workspaceJoinLedger, ADR 0684 §7). It is subject-keyed and says where a person has been, so a DSAR must reach it. That CONFLICTS with §7, which wants the record durable so a removed participant is never silently re-joined: erasing it lets a removed user be auto-joined again on next sign-in. Erasure still wins, because membership removal is NOT the ban control — `authRoutes.ts` refuses a non-active ACCOUNT with a 403 before auto-join runs, and no data-subject right reaches that. §7 protects the ordinary case (an operator tidying a roster); a genuine ban is enforced one layer up. An operator who bans by removing membership alone has always had a weaker control than they thought, which is worth stating rather than hiding behind an exemption.'],
  ['job-search:apply-grant', 'eraseSubjectApplyGrants — the grant is DELETED, not redacted (ADR 0541): it is standing authority to act on a named person\'s behalf, and a tombstone that still authorises anything is worse than useless. Matches on subjectId AND grantedBy, since the authoriser is also a person who must not be left named on a live authority record.'],
  ['job-search:submission-claim', 'eraseSubjectApplyGrants — DELETED. A claim exists only to stop a duplicate application for a subject; once that subject is erased here it has nothing left to protect.'],
  ['approval', 'store-level eraser walks pending+resolved rows applying the ADR 0464 §2.3 per-kind redactor registry (approvalService.eraseApprovalSubject); feature kinds register their redactors on it'],
  ['compensation:obligation', 'eraseCompensationSubject — the free-text `reason` is REDACTED, the row is KEPT (compensationLedger). Deleting it would erase the audit fact RFC 0151 §E requires, and worse: removing an UNRESOLVED obligation makes compensationStatusForRun report `completed` for a run whose unwind never finished. CORRECTED (ADR 1169/1170 CAT-10): this said `reason` was the only subject-bearing field; `startedBy` (the starter principal) and `compensationInput` (the recorded inverse input) can name the person too. `startedBy` naming the subject is re-attributed to `user:[erased]`, and a SETTLED obligation\'s input strings that mention them become `[erased]`; an open one keeps its input, which the owed inverse still needs.'],
  ['approval:delegation', 'eraseDelegationsForSubject — fromSubject/toSubject/createdBy/reason redacted (approvalDelegations)'],
  ['approval:teams-delivery', 'eraseTeamsDeliveryForSubject — userId/chatId delivery rows deleted (teamsApprovalDelivery)'],
  ['review:decision', 'eraseReviewDecisionsForSubject — reviewerRef/actedBy/reason redacted; tenantId added to rows so the eraser can reach them (reviewDecisionLedger). CORRECTED (ADR 1169/1170 CAT-10): the "frozen keyRef" kept the raw id in the keyRef field and the storage key; it is now an `erased:<sha256(gate, ref)>` digest and the row is re-keyed (one distinct vote per voter, tally unchanged)'],
  // ADR 1169/1170 CAT-10 — moved from REVIEWED_EXEMPT. "Operator audit attribution,
  // purged on tenant teardown" held only for a DELETED workspace; a person erased
  // from a live one stayed named. One eraser (host/operatorAttributionErasure.ts),
  // each leg at its owning module. `host:headlessAiDefault` was listed as
  // "no-subject" although its row carries `updatedBy`.
  ['agent-toolallowlist-override', 'eraseOperatorAttributionSubject — `updatedBy` naming the subject → `[erased]`; the free-text `note` redacted when they wrote it or it mentions them; the override is KEPT'],
  ['governance:policy', 'eraseOperatorAttributionSubject — `updatedByUserId` → `[erased]`; the policy is KEPT'],
  ['auth:workspace-sso', 'eraseOperatorAttributionSubject — `createdBy` → `[erased]` by CAS; the connection (the workspace\'s sign-in) is KEPT (ADR-1345)'],
  ['custom-domains:domain', 'eraseOperatorAttributionSubject — `createdBy` → `[erased]` by CAS; the domain (live routing) is KEPT'],
  ['hostevent:binding', 'eraseOperatorAttributionSubject — `createdBy` → `[erased]`; the binding is KEPT and its fires get the narrowest org scope (fail closed)'],
  ['host:headlessAiDefault', 'eraseOperatorAttributionSubject — `updatedBy` → `[erased]`; the default is KEPT'],
  ['a2a:task', 'eraseOperatorAttributionSubject — `principalId` naming the subject → `[erased]` by CAS; the task (run state) is KEPT'],
  ['pack-revocation', 'eraseOperatorAttributionSubject — `revokedBy` → `[erased]`, host-global; the revocation itself must SURVIVE erasure (ADR 0555: deleting it would re-enable code believed compromised), so only the attribution goes'],
  ['pack-tombstone', 'eraseOperatorAttributionSubject — `tombstonedBy` → `[erased]`, host-global; the tombstone is KEPT'],
  ['site-config', 'eraseOperatorAttributionSubject — `updatedBy` → `[erased]` on the host-global singleton'],
  ['workspaces:active-pref', 'eraseOperatorAttributionSubject — the row IS the subject\'s preference (keyed by their id) and is DELETED for every key form; the next session mints into the personal tenant'],
  // ADR 1169/1170 CAT-9 — the 14-day sweep does NOT suffice here: the
  // `ct:from-artifact:` reopen-dedup rows are exempt from it and live as long as
  // their canvas, and `idemCreate` serves the cached view back.
  ['canvas:idem', 'eraseSubjectCanvas — every cached canvas view of the tenant gets the same redaction as the canvas row (`ownerSubject` user id and `metadata.producedBy` → `[erased]`)'],
  // ADR 0666 D2 — this value said only "subject-authored notes DELETED for the subject", which
  // became incomplete the moment erasure started purging the recall NAMESPACE: dispatch
  // turn-summaries live in the same namespace and are NOT subject-authored notes, and they were
  // previously unreachable (their ids come from no durable row). Updated deliberately — this
  // file's own TWIN-DEBT-1 note records that these values are never asserted against source and
  // that one of them once described the wrong disposal, so leaving it stale would be that exact
  // defect committed knowingly.
  ['subject-memory:forgotten', 'the person\'s "forget" tombstones for learned facts (a sha256 of the normalized fact, keyed by their scope) DELETED with their notes for every key form (subjectMemory eraser, ADR 0982 D6)'],
  ['subject-memory:note', 'subject-authored notes DELETED for the subject, AND the whole vector recall namespace purged for every key form — including dispatch turn-summaries, which carry no durable note row and so were never reachable by id (subjectMemory eraser + purgeNamespaceVectors, ADR 0666 D2)'],
  ['kanban:card', 'createdBy/assigneeId/description/blockerNote redacted via board-scoped walk (kanbanService eraser)'],
  ['kanban:board', 'ownerUserId/ownerSubject redacted (kanbanService eraser)'],
  // Core-shrink S10.4 (ADR 1241) — the declared system index moved from features/entities to
  // host/contentKernel/systemIndex.ts, which put its stores in this host denominator. In
  // subject-erasure-feature-stores.test.ts these two were "reviewed signal-free" with a
  // product-only reason, which was already stale: since ADR 1155 P3b the kanban card index
  // writes markers whose KEY holds the assignee id and whose projection holds assigneeId and
  // facets (kanbanService cardFactsOf / the `assignee` family), and its declareCollection
  // says `pii: ['k', 'p']` / `pii: ['keys']`, `erasure: 'eraser'`. So they are classified by
  // what they hold, not by the old reason. The eraser is the card's own: every card write,
  // the eraser's included, goes through the index hooks (ratchet: adr1155-p3b-card-index),
  // which re-derive the row's markers and delete the ones it no longer wants.
  // Core-shrink W2c (ADR 1241): the entities service moved to host/contentKernel with
  // its stores and its eraser (registered by host/hostSubjectErasers.ts).
  ['entity:type', 'eraseEntitiesSubject (host/contentKernel/erasure.ts) — anonymizes `createdBy` on every entity type of the tenant (system types included); the schema is org infrastructure and is kept. Tenant-indexed, so ADR 0284 teardown reaches it. Witnessed in entities-subject-erasure.test.ts'],
  ['entity:record', 'eraseEntitiesSubject (host/contentKernel/erasure.ts) — anonymizes `createdBy`/`updatedBy` on every entity row of the tenant (cms pages, crm rows, products, tickets and tutorials are rows here too); `values` are the tenant\'s own data model and are left to the owning feature or the tenant. Witnessed in entities-subject-erasure.test.ts and core-shrink-w2-w2c.test.ts (a build without the entities product)'],
  ['entity:sysidx', 'eraseSubjectKanban (host/kanbanService.ts) — the subject\'s cards are rewritten with assigneeId → [erased] and facets dropped through the indexed card store (`cards.compareAndSwap` → afterSystemWrite), which deletes the old `assignee` marker (the id in its key) and rewrites the board markers\' projection. Product, order and media markers carry no subject (name/price/facets, status and time, collection and content hash). Tenant-keyed (`INDEX_SHAPE`), so ADR 0284 teardown deletes the tenant\'s key range. Witnessed in adr1155-p3b-card-index.test.ts'],
  ['entity:sysidx-manifest', 'eraseSubjectKanban (host/kanbanService.ts) — the manifest lists a row\'s marker keys, so a card\'s lists its `assignee` key; the same indexed rewrite replaces the manifest with the new key set. Holds no other subject data (row id, keys, projection hash, counted flag). Tenant-keyed, so ADR 0284 teardown deletes the tenant\'s key range. Witnessed in adr1155-p3b-card-index.test.ts'],
  // Core-shrink w2b2 (ADR 1241 P5, S10): the per-workspace pack deny store moved from
  // features/marketplace to host/packEnablementStore.ts with its eraser (registered by
  // host/hostSubjectErasers.ts), so it entered this host denominator. Namespace name kept.
  ['marketplace:pack-disable', 'erasePackEnablementSubject (host/packEnablementStore.ts) — anonymizes `disabledBy` on the tenant\'s deny rows and keeps each row (the workspace curation is org state). Witnessed in subject-erasure-feature-stores.test.ts and core-shrink-w2-w2b2.test.ts (a build without the marketplace)'],
  ['scheduler:job', 'ownerUserId/ownerSubject anonymized + job disabled (enabled:false) so an ownerless job cannot keep firing (schedulingService eraser)'],
  ['canvas', 'ownerSubject anonymized (canvasSurface eraser)'],
  ['canvas:version', 'capturedBy → [erased] across all snapshots (ADR 0464 §1 incident 1; canvasSurface eraser)'],
  ['chat:conversation', 'ownerUserId/ownerSubject/participants redacted (conversationStore eraser)'],
  ['host:actor-trail', 'rows naming the subject deleted, tenant-wide (actorTrail eraser, ADR 1381)'],
  ['chat:message-feedback', 'subjectRef + reason rows deleted (messageFeedbackStore eraser)'],
  ['chat:read-state', 'subjectRef read markers deleted (conversationReadState eraser)'],
  ['chat:tool-summary', 'per-call tool display summaries DELETED where actingUserId is a form of the subject (chatToolSummaries eraser, ADR 1040 D7 F3)'],
  ['chat:tool-summary-conv', 'the summaries\' conversation index; each row DELETED with the summary it points at (chatToolSummaries eraser, ADR 1040 D7 F3)'],
  ['chat:message-reactions', 'subjectRef reaction rows deleted (messageReactionsStore eraser)'],
  // Core-shrink S10 (ADR 1241, W2b3) — the pending-action queue moved from features/assistant
  // to host/actionQueue, which put it in this host denominator. Its eraser leg predates the
  // move (COS-1); the host boot list now registers it with its ADR 1170 exporter.
  ['assistant:pending-action', 'eraseActionQueueSubject (host/actionQueue/erasure.ts, COS-1 + ADR 0878 D4) — `payload`, `draft` and `recipientDiff` REDACTED and the two `*ByUserId` fields tombstoned by CAS; a still-pending row is CANCELLED (`rejected` + `erasedAt`, which `executeApprovedAction` refuses on); the row is KEPT as the record of what was drafted and how it was decided. Reached by recipient, decider, editor or the subject\'s source commitment (the assistant\'s linker). Registered by registerHostSubjectErasers; exportActionQueueSubject mirrors it'],
  // Core-shrink S10 (ADR 1241) — the tool-approval ledger moved from features/conversation-tools
  // to host/conversationTools, which put it in this host denominator. Its eraser predates the
  // move (ADR 0834 D6); the host boot list now registers it with its ADR 1170 exporter.
  ['conversation-tools:approval', 'eraseConversationToolApprovalsSubject (host/conversationTools/approvalLedger.ts, ADR 0834 D6 + ADR 1156 P2) — `resolvedBy` naming the subject → `[erased]` by CAS and the sealed input of a call they approved is dropped; the row is KEPT (a redacted approval is then dropped and re-asked, ADR 1169 RI-12). A still-pending row names no subject key and goes with its conversation. Registered by registerHostSubjectErasers; exportConversationToolApprovalsSubject mirrors it'],
  // Core-shrink Wave 4 (ADR 1241 U13) — the intent-ledger store moved from
  // features/intent-ledger to host/intentLedger, which put it in this host denominator. Its
  // eraser predates the move (CONS-16); the host boot list now registers it with its ADR 1170
  // exporter.
  ['intent-ledger:ledgers', 'eraseIntentLedgerSubject (host/intentLedger/store.ts, CONS-16 + ADR 0896 D7b + CAT-11) — `approvedBy`/`rejectedBy` naming the subject → `[erased]` and a `goal` that mentions the subject blanked, each by CAS; the row is KEPT (the org\'s governance record, still enforced by the tool gate). Registered by registerHostSubjectErasers; exportIntentLedgerSubject mirrors it'],
  // ADR 0592 §8 — CLASSIFICATION MOVE (disclosed): this row lived in
  // REVIEWED_EXEMPT as "no-subject: locale config; updatedBy is operator
  // attribution" — but operator attribution IS a subject identifier (the
  // CMSL-4 finding), so the exemption reasoning was wrong, not the store
  // shape. The cms feature's eraser now anonymizes `updatedBy`
  // (eraseContentLanguageSettingsSubject, invoked from eraseCmsSubject —
  // feature-registered, not a host eraser; the store is host-DECLARED for the
  // cms/entities parity seam but cms-owned for lifecycle).
  ['cms:langsettings', 'eraseCmsSubject → eraseContentLanguageSettingsSubject — updatedBy anonymized in place; the locale config itself is org data and is kept'],
  ['access-members', 'email/displayName redacted in place; opaque subject key + role retained for org integrity (accessControlService eraser)'],
  ['access-deactivated-members', 'email/displayName redacted in place, as on access-members; opaque subject key + roles retained (accessControlService eraser, ADR 0815 D7)'],
  ['access-orgs', 'createdBy anonymized (accessControlService eraser)'],
  // TWIN-DEBT-1 — this row said "grantedByUserId anonymized"; the eraser
  // DELETES the row (`twinService.eraseSubjectTwinGrants` → `grants.delete`).
  // The map's values are never asserted against source (`:283` checks only key
  // presence), so the string was unpoliced prose in the file an auditor reads to
  // decide whether a store is covered — and it described the wrong disposal.
  ['dsar:request', 'ADR 1178 — the data-subject request log: the subject key is DROPPED (row kept as proof the request was answered, tenant-salted hash only) by eraseSubjectDsarRequests'],
  ['twin-grant', 'grant rows DELETED outright — a twin grant is the subject\'s OWN consent record and carries no one else\'s personal data (twinService eraser); agent-profile twin.userId/linkedBy covered by agentProfileService eraser'],
  ['subject-knowledge', 'subject-scoped binding rows deleted (subjectKnowledge eraser)'],
  ['workflow-proposal-autoapprove', 'createdBy-owned auto-approve policies DELETED on erasure (the pair reverts to manual — fail-safe; workflowProposalPolicy eraser, ADR 0473 store)'],
  ['runner-dispatch-result', 'subject-owned dispatch dedup rows DELETED via subject-scoped walk — the store has no tenant dimension (RFC 0122 wire carries none); deletes only the erased subject\'s own residue (selfHostedRunner eraser)'],
  ['user-agent-revisions', 'eraseSubjectUserAgentRevisions (ADR 1014 D8) — a revision the subject authored (`authoredBy`) is DELETED with its prompt, persona, label and description, unless the agent serves it (the head, or a deployment-pinned revision): those keep their text and `authoredBy` → [erased], since deleting them would break a live agent. The live user-agent row has no author field and is not reached; rows written before D8 carry no author and are not reached either.'],
  ['workflow:revision', 'createdBy → [erased] across the tenant\'s revision rows; the definition content is tenant work-product so redaction, not deletion, preserves history (workflowRevisions eraser, ADR 0474 store)'],
  ['workflow:debug-pin', 'subject-created pins DELETED — the pinned OUTPUT may itself quote the subject, so createdBy-only redaction would under-erase; pins are disposable debug state (workflowDebugPins eraser, ADR 0475 store)'],
  ['workflow:eval-set', 'createdBy → [erased] AND fixture payloads (cases[].pins/inputs — run-output content users paste) deep-scrubbed of subject-key forms (grade-data H3); suite STRUCTURE is tenant work-product (workflowEvalSets eraser, ADR 0477 store)'],
  ['agent:tool-boundary', 'captured tool inputs/results are run content: a row mentioning any subject-key form (≥ 4 chars) is DELETED; the per-run `#cap` counter row holds no content; deleted with its run (deleteRun cascade) and on 30-day age-out (evals/toolBoundary eraser, ADR 0889 D9 + EVD-2/EVD-11)'],
  ['agent:tool-boundary-run', 'per-(agent, run) capture index: ids, a call count and a time, no tool content; re-derived (or deleted) whenever erasure removes a run\'s captured calls, 30-day age-out (evals/toolBoundary eraser, ADR 0889 review M4)'],
  ['agent:eval-capture', 'a per-agent on/off switch; updatedBy → removed (evals/toolBoundary eraser, ADR 0889 D9)'],
  ['agent:eval-suite', 'createdBy → [erased]; since review H4 the subject inside task content (input / expected / fixtures, e.g. a case promoted from a captured run) is redacted in place, even on a locked version, and the row is stamped erasedAt/erasedTasks so a now-missing exact-args fixture says why (evals/suiteStore eraser, ADR 0889 D2 + EVD-10/EVD-12)'],
  ['workflow:eval-result', 'startedBy → [erased] AND assertion details (run-output excerpts) deep-scrubbed of subject-key forms (grade-data H3); result rows are tenant test-history (workflowEvalSets eraser, ADR 0477 store)'],
  ['notify:email-approval-pref', 'rows DELETED — the pref row IS the subject\'s email address (emailApprovalDelivery eraser, ADR 0478 store)'],
  ['autonomy:policy', 'createdBy → [erased]; the policy version is the org\'s campaign autonomy configuration and its replay history (autonomyPolicy eraser, ADR 0942)'],
  ['autonomy:binding', 'updatedBy → [erased]; the binding is the org\'s configuration (autonomyPolicy eraser, ADR 0942)'],
  ['autonomy:digest-item', 'rows DELETED for the subject — a queued daily notice addressed to that person (recipientUserId) is theirs; deleted after delivery anyway (autonomyPolicy eraser, ADR 0942 D7)'],
  ['autonomy:veto', 'vetoedBy → [erased]; the veto decision and its window stay (they decided whether a campaign step ran, ADR 0942 P4b; autonomyPolicy eraser)'],
  ['site:brand', 'eraseSubjectSiteBrand (host/siteBrand.ts, ADR 1030 P2) — updatedBy → [erased]; which brand a workspace\'s site uses is org config and is kept (the workflow:budget precedent)'],
  // CHAN-F19 #12 (2026-11-19, user decision) — moved out of REVIEWED_EXEMPT, whose
  // "no-subject" reason was false: `betaCohort` holds principal ids (a SAML subject can be
  // an email; host/featureToggles/audit.ts records cohorts as a size for that reason).
  ['feature-toggle', 'eraseFeatureToggleSubject (host/featureToggles/erasure.ts, ADR 0464 §9 CHAN-F19 #12) — the subject\'s ids (key forms + home-tenant principal) leave EVERY beta cohort, host-global (a same-string principal from another IdP loses beta too: principal ids are not issuer-qualified); an emptied cohort keeps the `[erased]` sentinel so a closed beta stays closed; `updatedBy` → user:[erased]. Writes go through the toggle write path, so the replay fence sees them.'],
  ['workflow:budget', 'updatedBy → [erased] across the tenant\'s budget rows; the budget itself is tenant config (workflowBudgets eraser, ADR 0482 store — the workflow:revision createdBy precedent)'],
  ['auth:subjectLinkDeny', 'rows DELETED — the deny row IS the subject: its key is the opaque externalId (== persistent SAML NameID, RFC 0159). A lingering row is fail-safe (only ever denies, never grants) but is still a subject identifier, so it is removed. Matched via subjectKeyForms + a saml:/scim: prefix strip so a bare-externalId or principal-scoped DSAR key both reach it (subjectLinkService eraser, ADR 0613 store)'],
]);

/** Shrink-only. Audited subject-bearing host stores awaiting a `SubjectEraser`.
 *  EMPTY as of ADR 0464 Phase 2 — every audited GAP store now has a registered
 *  eraser (see ERASED) or a reviewed exemption. New debt may only be added with
 *  an ADR-recorded justification, and the count can only shrink back to zero. */
const RECORDED_DEBT = new Map<string, string>([]);

type Exemption = { reason: string; tenantTeardownClaim?: true };

/** Reviewed & cleared. A store either records NO subject data, or its subject
 *  attribution is retained under a lawful/technical justification. `tenantTeardownClaim`
 *  marks a coverage story that leans on the ADR 0284 tenant-teardown purge — which the
 *  HONESTY assertion below requires an actual `tenantId` field to back (a purge keyed by
 *  tenantId can never reach a row that has none). */
const REVIEWED_EXEMPT = new Map<string, Exemption>([
  ['site:state', { reason: 'ADR 1370 D1 — the tenant, the org, how often its public site changed, the id of the last release that went live, and when; no subject, actor or content' }],
  ['cms:designpolicy', { reason: 'ADR 1365 D5 — the tenant, the org, two switches and when they changed; no subject, actor or content (who changed them goes to the audit chain)' }],
  // RTE-07 — a client's serve-defaults switch: `{ tenantId, orgId, on, changedAt }`.
  ['experiments:serve-defaults', { reason: 'RTE-07 per-org serve-defaults switch — the tenant, the org, a boolean and when it changed; no subject, actor or content' }],
  ['experiments:split-watch', { reason: 'EXP-09 per-org split-watch choice — the tenant, the org, stop or notify, and when it changed; no subject, actor or contact (who changed it goes to the audit chain)' }],
  // ADR 1123 D2 — the burned-lookup-token ledger: `{ jti, tenantId, expiresAt }`, a
  // random token id and its expiry, kept only until the token could no longer
  // verify (kvAgeOut 1 day). The token names a user; the LEDGER does not, so there
  // is nothing here to erase. Tenant-indexed (tenantOf), so ADR 0284 teardown reaches it.
  ['orgs:person-lookup-used', { reason: 'ADR 1123 D2 single-use ledger for superadmin lookup tokens — a random jti, the tenantId and an expiry; no subject, email or actor (the token carries those, the ledger never does)', tenantTeardownClaim: true }],
  // ADR 1122 D2.2 — public-asset grants: `{ token, tenantId, grantors[] }`, where a
  // grantor is a public surface id (`cms:page:<id>`). No person, actor or content.
  // Tenant-indexed (tenantOf), so ADR 0284 teardown reaches it.
  // ADR 1122 P1 — what each public grantor last made public: `{ grantor, surface, id,
  // tenantId, tokens[] }`; the id is a page or SEO row id, never a person.
  ['asset:grantor', { reason: 'ADR 1122 P1 public-asset grantor record — a surface name, a page/SEO row id, the tenantId and the asset tokens it shows; no subject, actor or content', tenantTeardownClaim: true }],
  ['asset:scope-backfill', { reason: 'ADR 1211 D6 owner-backfill progress — one host-global row: a cursor over media byte keys and pass counts; no subject, actor or content' }],
  ['asset:grant', { reason: 'ADR 1122 D2.2 public-asset grant index — an asset token, its tenantId and the ids of the public surfaces that reference it; no subject, actor or content', tenantTeardownClaim: true }],
  // ADR 0993 D5 — the ONE tenant layer of the RFC 0028 prompt store (moved here
  // from features/proposals, namespace name kept). A row is `{ tenant, template,
  // installedAt }`: an RFC 0028 PromptTemplate the tenant wrote over POST /prompts or
  // installed from a proposal. The host stamps no subject on it, and the prompt
  // library's published bodies (which ARE a subject's own when private) are kept
  // OUT of this layer by design (ADR 0993 D4, `prompts:entry-version`, erased with
  // their entry). Tenant-indexed (tenantOf), so ADR 0284 teardown reaches it.
  ['proposal-installed-prompts', { reason: 'ADR 0993 D5 tenant prompt-template layer — RFC 0028 templates (id, version, kind, text, variables) keyed by tenant; no host-stamped subject or actor; private library bodies live in prompts:entry-version, not here; tenant-indexed for ADR 0284 teardown' }],
  // ADR 1033 D2 — the same layer for packs: a tenant's applied workflow-chain or
  // agent pack, `{ tenantId, name, kind, version, manifest, proposalId, installedAt }`.
  // The manifest is the reviewed artifact verbatim (RFC 0253: nothing host-owned is
  // written into it), so the host stamps no subject or actor; who reviewed and
  // applied it lives on the proposal, which the approval eraser covers.
  ['proposals:installed-packs', { reason: 'ADR 1033 D2 tenant pack layer — the applied pack.json verbatim plus name, kind, version, source proposal id and install time, keyed by tenant; no host-stamped subject or actor (the reviewer lives on the proposal); tenant-indexed for ADR 0284 teardown' }],
  // ADR 0949 P1b — derived experiment rollup: aggregate COUNTS per (experiment,
  // arm, cohort day). No unit key, visitor id or actor is stored; a subject's
  // erasure removes their CDP events and the next rebuild drops them from `n`.
  ['experiments:daily', { reason: 'ADR 0949 P1b derived rollup cells — per (experiment, arm, day) counts n/sum/sumSq only; no visitor key, subject or actor; rebuilt from the CDP events, so an erased subject leaves on the next rebuild' }],
  ['experiments:rollup', { reason: 'ADR 0949 P1b rollup header — experiment id, coverage status, the source retention watermark and a rebuild timestamp; no subject' }],
  // ADR 0945 P1 — the fidelity verdict on one generated creative: tenant/org,
  // asset and product ids, content hashes, check ids with numeric scores and
  // pass/fail, the ruleset version, a timestamp and an opaque runId. From P2 it
  // may also carry the vision judge's closed-schema product-attribute answers
  // with short evidence about the IMAGE. No field names or describes a person
  // (no checkedBy / requester / reviewer — approvals live in the approval store).
  ['creative:fidelity-verdict', { reason: 'ADR 0945 creative fidelity verdicts — ids, content hashes, check scores, ruleset version, timestamp, opaque runId and (P2+) closed-schema product-attribute judge answers about the image; no subject or actor identifier. The collection is tenant-indexed (tenantOf), so ADR 0284 teardown reaches it; no static teardown claim, because the row type is declared in creativeFidelity/types.ts, outside the store file this census reads.' }],
  // ADR 0803 — one row, `{ id: 'all', token: <random uuid>, at }`: "the job set
  // changed". No tenant, no subject, no job content.
  ['scheduler:job-generation', { reason: 'ADR 0803 scheduler job-set change token — a single row holding a random uuid and a timestamp; no tenant, subject or job content' }],
  // ADR 0788 D5 — the workspace's MCP exposure switch: tenantId, a sorted list of
  // `source:workflowId:toolName` keys, updatedAt. WHO changed it is in the audit
  // log, deliberately not on the row.
  ['mcp-exposure', { reason: 'ADR 0788 D5 per-workspace MCP tool switch — tenantId + host-vocabulary entry keys (source:workflowId:toolName) + updatedAt; no subject/actor identifier (the actor is recorded only in the audit log). Purged on ADR 0284 tenant teardown.', tenantTeardownClaim: true }],
  // Named exemptions (ADR 0464 §4 rulings + the lead's audit).
  ['workflow:eval-online', { reason: 'ADR 0480 online-eval daily buckets — aggregate counts + OPAQUE run references (runId + failed assertion KINDS only; no output, no detail strings, no subject identifiers); purged on ADR 0284 tenant teardown', tenantTeardownClaim: true }],
  ['workflow:eval-online-judgecap', { reason: 'ADR 0480 per-tenant-day judge spend counter — a single integer per (tenant, day); no subject data; purged on ADR 0284 tenant teardown', tenantTeardownClaim: true }],
  // ADR 0821 D4 — per-(tenant, UTC day, featureId) managed AI spend: token and
  // unit counts only. Deliberately carries NO subject (the per-subject cap row is
  // the ADR 0693 store, erased by `eraseSubjectManagedUsage`).
  ['managed:feature-spend', { reason: 'ADR 0821 D4 per-(tenant, day, feature) managed AI spend — token/unit counts + featureId only, no subject identifier; purged on ADR 0284 tenant teardown (tenantOf)', tenantTeardownClaim: true }],
  // Core-shrink S10.3 (ADR 1241) — moved from features/usage-analytics to host/usageRollup.ts.
  // Reviewed signal-free as a feature store (subject-erasure-feature-stores.test.ts); the
  // classification carries over with the store.
  ['usage:rollup', { reason: 'per-tenant AI usage totals keyed tenant:provider:model — input/output token counts, a call count and updatedAt; no subject, actor or content (declared erasure: not-subject-keyed)' }],
  // Core-shrink S10.4 (ADR 1241) — the system index bookkeeping moved from features/entities to
  // host/contentKernel (systemIndex.ts, systemIndexSweep.ts). Reviewed signal-free as feature
  // stores (subject-erasure-feature-stores.test.ts); the reasons carry over with the stores,
  // re-checked against each row type here. Keys are `${tenantId}:${type}:${rowId}` or
  // `${tenantId}:${type}:${orgId}`, and a row id is a card, order, product or media id.
  // (entity:sysidx and entity:sysidx-manifest do hold a subject and are in ERASED above.)
  // Core-shrink W2c (ADR 1241): moved with the entities service (reviews carried over
  // from subject-erasure-feature-stores.test.ts, where they were signal-free).
  // ADR 1377 item 19. The caller's address is used for the operator check and dropped; no user agent is kept.
  ['traffic:ai-crawler-daily', { reason: 'no-subject: how often a named AI crawler fetched each public page on one day — CrawlerDay {id, tenantId, orgId, day, counts: {crawler, path, hits, confirmed}, updatedAt}; the path has no query, no address, person or actor; expires after 396 days', tenantTeardownClaim: true }],
  ['entity:count', { reason: 'no-subject: a per-entity-type row count — {typeId, tenantId, count}; integers, no subject', tenantTeardownClaim: true }],
  ['entity:ref-idx', { reason: 'no-subject: a reverse-reference pointer — tenant, target record key and source record key; ids only, no subject or content', tenantTeardownClaim: true }],
  ['entity:relationship', { reason: 'no-subject: an entity-type relationship definition — from, to, cardinality, onDelete; schema, no subject', tenantTeardownClaim: true }],
  ['entity:taxonomy', { reason: 'no-subject: a taxonomy definition — name and display name; schema, no subject', tenantTeardownClaim: true }],
  ['entity:term', { reason: 'no-subject: a taxonomy term — slug, label, order and parent; no subject', tenantTeardownClaim: true }],
  ['entity:term-idx', { reason: 'no-subject: a term-membership pointer — tenant, term id and record key; ids only, no subject', tenantTeardownClaim: true }],
  ['entity:sysidx-pend', { reason: 'no-subject: ADR 1110 unfinished index write — PendRow {k, tenantId, type, id, dirty, lease, until, at, markedAt}: a row id, a random lease token and times; no subject, actor or content; deleted when its index pass completes', tenantTeardownClaim: true }],
  ['entity:sysidx-count', { reason: 'no-subject: ADR 1110 per-org row count — CountRow {k, tenantId, orgId, type, count, sum}; integers per (tenant, type, org), no subject', tenantTeardownClaim: true }],
  ['entity:sysidx-built', { reason: 'no-subject: ADR 1110 when a tenant index was last rebuilt — BuiltRow {k, tenantId, type, builtAt, v}; no subject', tenantTeardownClaim: true }],
  ['entity:sysidx-build', { reason: 'no-subject: ADR 1110 round fix, a tenant waiting for a background index build — BuildRow {k, tenantId, type, at}; no subject', tenantTeardownClaim: true }],
  ['entity:sysidx-hour', { reason: 'no-subject: ADR 1155 P3a host-global UTC-hour lease for the one index upkeep sweep\'s drift check ({k: \'hour\', hour}); no tenant dimension, no subject data' }],
  // ADR 0821 D2 — the per-(tenant, UTC month) plan-allowance draw counter.
  ['managed:plan-allowance-month', { reason: 'ADR 0821 D2 per-(tenant, month) plan AI-credit allowance counter — a single integer per tenant-month, no subject identifier; purged on ADR 0284 tenant teardown (tenantOf)', tenantTeardownClaim: true }],
  // ADR 0821 D6 — the per-(tenant, UTC month) plan run counter.
  ['runs:plan-month-count', { reason: 'ADR 0821 D6 per-(tenant, month) workflow-run counter for the plan limit — a single integer per tenant-month, no subject identifier; purged on ADR 0284 tenant teardown (tenantOf)', tenantTeardownClaim: true }],
  // Strategy §8 — paywall funnel counters, the ADR 0512 nav-counts posture.
  ['user-agent-deleted-retry', { reason: 'no-subject: RI-13 retry ledger for a failed user-agent deleted cascade (ADR 1161/1169) — tenant id, agent id, attempt count and failure times; no user, actor or free text. Deleted when the cascade succeeds or the agent id is re-created; purged on tenant teardown via the tenant index', tenantTeardownClaim: true }],
  ['paywall:funnel-counts', { reason: 'no-subject: strategy §8 paywall funnel counters — (UTC day, tenant, metric, featureId, bundleId, surface) → count; no user/session/URL identifier, nothing finer than a day; reclaimed by the 90-day kvAgeOut TTL, the internal retention purger, and ADR 0284 tenant teardown via the tenantId field', tenantTeardownClaim: true }],
  // ADR 1099 D5 (P2) — the collaborator-turn day caps: `{ cKey, turns, tenantId,
  // updatedAt }`, keyed `grant:<grantId>:<day>` or `tenant:<tenantId>:<day>`. A count,
  // never a message, a person or an email; aged out after 2 days (kvAgeOut).
  // ADR 1099 P3d — a collaborator's conversation with the agent: `{ grantId, tenantId,
  // orgId, collaboratorId, messages[] }`. Its subject is an OUTSIDE collaborator, not a
  // member of the tenant, so a member DSAR cannot reach it by design. It is erased by
  // the collaborator path instead: a CollaboratorEraseHook (eraseExternalCollaboratorSubject,
  // the person's own erasure or the firm's by email) and a CollaboratorPurgeHook (org
  // teardown), plus a 30-day kvAgeOut and the collaborator's own clear. Tenant-indexed.
  ['collab:turn:memory', { reason: 'ADR 1099 P3d collaborator conversation — subject is an outside collaborator, erased via the collaborator erase and purge hooks (eraseExternalCollaboratorSubject), not a member SubjectEraser; also aged out after 30 days and clearable by the collaborator', tenantTeardownClaim: true }],
  ['collab:turn:day', { reason: 'ADR 1099 P2 collaborator-turn day counter — a grant or tenant id, a day and a turn count; no subject, message or actor; kvAgeOut deletes it after 2 days' }],
  ['collab:attachment', { reason: 'ADR 1197 P2 collaborator chat attachment — the subject is an outside collaborator (file name, collaboratorId), erased via the collaborator erase and purge hooks (registerCollabAttachments), not a member SubjectEraser; also aged out 30 days after upload, deleted when the collaborator clears the conversation, and deletable by the collaborator', tenantTeardownClaim: true }],
  ['collab:attachment-bytes', { reason: 'ADR 1197 P2 attachment bytes — keyed by the attachment row and deleted with it by the same collaborator erase and purge hooks; also aged out 30 days after upload', tenantTeardownClaim: true }],
  ['collab:attachment-text', { reason: 'ADR 1197 P3 text read from a collaborator attachment — keyed by the attachment row and deleted with it by the same collaborator erase and purge hooks, the conversation clear and the collaborator delete; also aged out 30 days after upload', tenantTeardownClaim: true }],
  ['collab:attach:day', { reason: 'ADR 1197 P2 attachment day counter — a grant id, a day and a count; no subject, file or actor; kvAgeOut deletes it after 2 days' }],
  ['workflow:spend-day', { reason: 'ADR 0482 per-(tenant, workflow, day) spend counter — counts + alert flags only, no subject content; purged on ADR 0284 tenant teardown', tenantTeardownClaim: true }],
  // ADR 0738 P2 — core Kanban's executable projection stores only tenant-scoped
  // work identity, opaque source/workflow references, state and delivery facts.
  // It has no subject/actor/assignee field; person-authored card fields remain
  // in the existing `kanban:card` owner and are redacted by eraseSubjectKanban.
  // The opaque workflow input never crosses the board-read boundary and is
  // governed by its source/workflow lifecycle rather than a second Kanban copy.
  ['kanban:work-item', { reason: 'ADR 0738 core WorkItem aggregate — tenant-scoped scope/source/workflow references, dependency ids and execution state; no subject/actor/assignee identifier. Person-authored presentation remains on kanban:card (covered by eraseSubjectKanban); opaque workflow input is never projected and follows its source/workflow lifecycle.', tenantTeardownClaim: true }],
  ['kanban:work-item-audit', { reason: 'ADR 0738 content-minimal WorkItem audit — tenant/board/work ids, closed event type, timestamp and bounded operational metadata; no subject identifier. Purged with the WorkItem on board/card deletion and on tenant teardown.', tenantTeardownClaim: true }],
  ['kanban:work-item-outbox', { reason: 'ADR 0738 durable WorkItem delivery intent — tenant/board/work ids, closed queue state, lease and retry timestamps only; no subject identifier. Purged with the WorkItem on board/card deletion and on tenant teardown.', tenantTeardownClaim: true }],
  ['kanban:work-item-run', { reason: 'ADR 0738 point index between a normal workflow run and a tenant WorkItem; run/work ids only, no subject identifier. Purged with the WorkItem and reaches tenant teardown through its denormalized tenantId.', tenantTeardownClaim: true }],
  ['kanban:work-item-dismissal', { reason: 'ADR 1137 D3 record that a person deleted a WorkItem card, so a refresh sync does not re-create it — tenant/board/work/card ids and a timestamp only; no subject identifier. Purged with its board and by purgeTenantKanban.', tenantTeardownClaim: true }],
  ['kanban:operation-receipt', { reason: 'ADR 0738 durable idempotency receipt — tenant/operation plus hashes and a canonical operational result only; no plaintext idempotency key or subject identifier. Purged explicitly by purgeTenantKanban and bounded by 14-day retention.', tenantTeardownClaim: true }],
  // ADR 0485 (#2499) shipped this store without a classification, which failed
  // this gate on main. It is a single host-global row — `{ id: 'seed'; version }`
  // — recording which seed version of the comparison page has been ensured at
  // boot. No subject field, no tenant scope, no user content.
  ['brand:asset-slot', { reason: 'ADR 0511 host-global brand-asset slot map — at most five { slot, token } rows binding each published-app-logo slot to its host:brand storage copy; host identity, no tenant scope, no subject data of any kind' }],
  ['scheduler:daemon', { reason: 'ADR 0787 D7 host-global schedule-daemon fleet heartbeat — one { instanceId, revision, commit, startedAt, lastTickAt } row per server instance (hostname-pid, Cloud Run revision, build commit), pruned after an hour of silence; operational identity of PROCESSES, no tenant scope, no subject data of any kind' }],
  ['comparison-page-seed', { reason: 'ADR 0485 host-global seed-version marker — a single { id, version } row recording which comparison-page seed has been ensured at boot; no subject data of any kind' }],
  // ADR 0486 follow-up (#2549) shipped the About + Roadmap seeder with the same
  // omission the comparison page had, so this gate went red on main again. Same
  // ruling, same shape: `{ id: <page slug>, version }` host-global rows recording
  // which built-in copy has been ensured at boot. The PAGES themselves are CMS
  // rows under the system site and are covered by the cms eraser; this marker
  // holds no subject field, no tenant scope and no user content.
  ['marketing-content-pages-seed', { reason: 'ADR 0486 follow-up host-global seed-version marker — { id: page slug, version } rows recording which built-in About/Roadmap copy has been ensured at boot; no subject data of any kind (the pages themselves are cms rows, covered by the cms eraser)' }],
  ['cdp:audit-chain', { reason: 'lawful tamper-evident retention — the audit trail must survive the erasure (SEC-4); ADR 0464 §4' }],
  ['runartifact', { reason: 'run-retention lifecycle (ADR 0371 / size ADR 0380) + deleteRun cascade; erased at run granularity, not field redaction' }],
  // ADR 1211 D8 — the row now also holds an org id and a project id (`ownerSubject`
  // is `kind: 'project'` ONLY, never a user or agent); neither names a person.
  ['media:bytes', { reason: 'TTL media bytes (expiresAtMs) stamped with an owning org id and an optional project id (ADR 1211: project-only owner, never a person); no durable subject identifier' }],
  ['media:asset', { reason: 'ephemeral TTL media bytes (legacy alias); no durable subject identifier' }],
  ['chat:ui-state', { reason: 'id-only (subjectRef) UI state; PII forbidden in value by policy; ADR 0284 tenant-teardown covered', tenantTeardownClaim: true }],
  // ADR 0464 Phase 2 reconciliation — reviewed with the eraser work, not gaps:
  ['access-groups', { reason: 'Group.memberIds are OPAQUE subject keys, not PII; the member rows they point at are redacted in place by the access-members eraser, so group refs stay valid and PII-free' }],
  // ADR 0684 phase 5. The heuristic reports "no obvious subject field" because the
  // subject sits in the KEY (`${workspaceId}::${subject}`), not a named column — so
  // this is an EXEMPTION on the same grounds as access-members, NOT a no-subject one.
  ['access-member-index', { reason: 'ADR 0684 §6a point-read mirror of access-members. It holds the OPAQUE subject key the members eraser deliberately RETAINS ("subject + roles kept, ACL structure must not change"), and nothing else — no name, no email, no free text. Erasing it while the membership survives would make isWorkspaceMember stop answering for a member who still exists: an availability break, not a privacy gain. It is deleted with the membership by deleteMember/rekey, so it never outlives what it mirrors.' }],
  ['collab:snapshot', { reason: 'base64 CRDT state bytes; row carries NO subject-identifier field (canvasId/state/updatedAt only) — subject attribution lives in canvas/canvas:version, which the canvasSurface eraser redacts; rows are canvas-lifecycle-scoped' }],
  ['collab:update', { reason: 'base64 CRDT edit bytes; row carries NO subject-identifier field (updateId/canvasId/update/createdAt) — same ruling as collab:snapshot' }],
  // Operator-attribution config artifacts (same shape as governance:policy — AUDIT extension of the lead's ruling).
  ['approval:sla-policy', { reason: 'operator audit attribution (updatedBy) on a tenant SLA config (ADR 0478); purged on ADR 0284 tenant teardown', tenantTeardownClaim: true }],
  ['approval:sla-ladder', { reason: 'no-subject: per-approval rung-fire bookkeeping (approvalId + firedRungs); no subject identifier (ADR 0478)' }],
  // NO-SUBJECT-DATA — config / agent-identity / pointer-index / hash-only / audit-head / seed rows.
  // UPDATED 2026-08-16 (ADR 0552 P2) — the row grew `tenantId`/`principalId`/
  // `protocolVersion`, so the old reason ("taskId/runId/state") no longer
  // describes it. `principalId` is a REMOTE PEER principal — a cross-host agent
  // identity, not a data subject of this host — and the row is now
  // tenant-bound, which is what makes the teardown claim true.
  ['a2a:msgclaim', { reason: 'no-subject: RFC 0150 §A idempotency claim binding (tenant, remote peer principal, A2A messageId) to the task it opened — no content, no human subject; the peer principal is a cross-host machine identity. `tenantId` is denormalized onto the row precisely so ADR 0284 tenant teardown reaches it (ADR 0552 P2)', tenantTeardownClaim: true }],
  ['access-teams', { reason: 'no-subject: org-structure config (team name/description); no subject identifier' }],
  ['access-org-deleted-retry', { reason: 'no-subject: (tenant, deleted orgId, hook id) + attempt counts and timestamps for an org-deleted hook that failed (ADR 1161 D4); no person, no error text; tenant-indexed, so ADR 0284 tenant teardown reaches it', tenantTeardownClaim: true }],
  ['access-custom-roles', { reason: 'no-subject: role definition (name/description/scopes); no subject identifier' }],
  ['cdp:audit-head', { reason: 'no-subject: audit-chain head pointer (hash-only); part of the tamper-evident log' }],
  ['codeexec:budget', { reason: 'no-subject: per-tenant execution counters' }],
  ['autonomy:approval-waiter', { reason: 'no-subject: (tenant, approvalId, runId) ids only — which campaign run waits on which spend approval; deleted once resumed (ADR 0942 P3)' }],
  ['approval:sla-row', { reason: 'no-subject: (tenant, approvalId) + fired rungs for an approval with its own SLA ladder; the approval row itself carries the subjects and is erased by the approvals eraser (ADR 0942 D7)' }],
  ['autonomy:interrupt-sla', { reason: 'no-subject: (tenant, interruptId) + fired rungs for an autonomy gate with an SLA; deleted once the interrupt resolves (ADR 0942 D7)' }],
  ['collab:lease', { reason: 'no-subject: ephemeral collab lock (instanceId/expiresAt)' }],
  ['ignition', { reason: 'no-subject: 5-minute windowed workflow-ignition dedup claims (tenant-prefixed key, runId/claimedAt only — CFP Phase 1 ignitionGuard); no subject identifier' }],
  ['collab:seedclaim', { reason: 'no-subject: seed-once claim marker (instance-scoped)' }],
  ['compat:endpoint', { reason: 'no-subject: compat endpoint config; credentialRef is a BYOK ref, not subject data' }],
  ['chat:exchange-idem', { reason: 'no-subject: exchange idempotency claims (pointers/status)' }],
  ['chat:turn-model', { reason: 'no-subject: ADR 0986 D1 per-turn attribution — tenant, turn and run ids, provider, model and a time; no actor or content. 180-day kvAgeOut, gone with the tenant' }],
  ['custom-domains:meta', { reason: 'no-subject: singleton meta/version row (__meta)' }],
  ['public-lapse:observed', { reason: 'no-subject: ADR 0820 §7 owner-lapse grace clock — one row per (owner tenant, feature id) holding only the first time a public lane saw the owner refused by their plan; no actor or visitor identifier. Purged on ADR 0284 tenant teardown.', tenantTeardownClaim: true }],
  ['egress-rules', { reason: 'no-subject: network egress policy config' }],
  // EM-4c CORRECTION (2026-08-18) — the old reason read "no-subject: send-dedup
  // ledger (provider/messageId keys); no recipient PII stored", and the second
  // clause was FALSE. It holds only for the HASHED fallback branch
  // (`emailAdapter.ts` derives a sha256 key when no `idempotencyKey` is
  // supplied). The CAMPAIGN branch supplies an explicit contact-bearing key, so
  // the row key literally is `<tenant>:cmp:<campaignId>:g<generation>:<contactId>`
  // — a contactId in plaintext, in the key, for a store nothing erases. An
  // exemption resting on a premise that is false for the feature's main path is
  // how a store stays unclassified while reading green.
  //
  // Still exempt, on the TRUE reason: the ledger is a bounded-lifetime dispatch
  // dedup record swept by `sweepExpiredEmailSent` on the webhook-worker tick
  // (`OPENWOP_EMAIL_LEDGER_TTL_DAYS`, default 30 days), it stores no name, no
  // address and no body — only `(key, tenantId, provider, messageId, createdAt)`
  // — and it is HOST-owned, so `features/email`'s eraser is structurally the
  // wrong place for it. Erasing it early would also un-dedup an in-flight
  // campaign generation and could DOUBLE-SEND to the person requesting erasure.
  // ADR 1266 D3 — the tag index of an UNCONFIRMED email:sent row: it carries that
  // row's key and lives no longer than it (deleted when the send settles, swept
  // with it). Same reasoning as email:sent: erasing it early would un-dedup an
  // in-flight send to the person asking to be erased.
  ['email:unconfirmed-tag', { reason: 'ADR 1266 D3: the tag index of an unconfirmed email:sent row (its key, which can embed a contactId), deleted when the send settles; kept with its email:sent row for the same dedup reason, and goes with the workspace at teardown' }],
  ['email:sent', { reason: 'bounded-lifetime dispatch dedup: TTL-swept within OPENWOP_EMAIL_LEDGER_TTL_DAYS (default 30d) by sweepExpiredEmailSent; stores no name/address/body. The campaign-path KEY does embed a contactId (`<tenant>:cmp:<campaignId>:g<gen>:<contactId>`) — the previous "no recipient PII stored" reason was false for that branch and is corrected here — but early deletion would un-dedup a live send generation and risk double-delivery to the very subject requesting erasure, so the TTL is the right reclaim.' }],
  // ADR 0619 — the SMS/push sibling of email:sent, classified EXEMPT by the SAME
  // reasoning. Key is `<tenant>:<channel>:<idempotencyKey>` where idempotencyKey is
  // a SHA-256 over (runId, nodeId, recipient, content) — the phone/device-token is
  // HASHED in, never persisted plaintext (unlike email's campaign-path contactId,
  // this stores no subject identifier at all). Row = (key, tenantId, channel,
  // provider, providerRef, createdAt). Early deletion would un-dedup a live send and
  // risk double-delivery to the very subject requesting erasure, so the TTL reclaims it.
  ['egress:sent', { reason: 'ADR 0619 — bounded-lifetime SMS/push dispatch dedup (egressSentLedger), the sibling of email:sent: TTL-swept within OPENWOP_EGRESS_LEDGER_TTL_DAYS (default 30d) by sweepExpiredEgressSent; stores no name/address/body — the recipient phone/device-token is HASHED into the caller idempotencyKey, never persisted. ADR 0783 D7 data-source writes record an HTTP status only, never a request or response body. ADR 0865 B4 A2A sends record the opaque task id the peer assigned as providerRef, never a message or a result. Early deletion would un-dedup a live send generation and risk double-delivery to the very subject requesting erasure, so the TTL is the right reclaim.' }],
  ['example:widget', { reason: 'no-subject: host/examples reference surface; demo widget rows' }],
  ['features-page-seed', { reason: 'no-subject: seed version marker' }],
  ['host:chatByokConfig', { reason: 'no-subject: per-tenant active chat binding (provider/model/credentialRef); deliberately carries NO actor field, unlike its headlessAiDefault sibling — the row is workspace config, so there is no subject to erase' }],
  ['migration', { reason: 'no-subject: migration journey config (workforceId/target/manifest)' }],
  ['orgchart', { reason: 'no-subject: grouping of RFC 0086 ROSTER (agent) members into departments; agent identity, not human subject' }],
  ['roster', { reason: 'no-subject: agent roster identity (rosterId/persona/agentRef) — excluded agent identity' }],
  ['roster-version', { reason: 'no-subject: one host-wide row holding a random change token (EVID-5); no tenant, user or content' }],
  ['retention-hold', { reason: 'no-subject: operational retention-hold metadata (reason = why a run is held)' }],
  ['system-site-seed', { reason: 'no-subject: seed version marker' }],
  ['systemsite:docs-seed', { reason: 'no-subject: seed version marker' }],
  ['systemsite:blog-seed', { reason: 'no-subject: seed version marker' }],
  ['triggerbridge:sub', { reason: 'no-subject: webhook subscription config (source/secretFingerprint)' }],
  ['triggerbridge:delivery', { reason: 'no-subject: delivery-attempt records (outcome/runId)' }],
  ['triggerbridge:dedup', { reason: 'no-subject: delivery dedup keys' }],
  ['triggerbridge:deadletter', { reason: 'no-subject: ADR 0805 / RFC 0232 dead-lettered delivery records — ids, an opaque dedup hash, a counter, closed enums and instants; content-free by construction (no body, header, signature or secret); aged out at 7 days' }],
  ['triggerbridge:ingest-secret', { reason: 'no-subject: ADR 0793 — the SEALED inbound-webhook signing secret per subscription (KMS envelope when configured); a credential, not subject data, keyed by subscriptionId' }],
  ['workflow:ownership', { reason: 'no-subject: tenant↔workflow ownership (key `${tenantId}:${workflowId}`); the owner is the TENANT' }],
  ['workforce', { reason: 'no-subject: agent workforce config (agents = agent roster) — agent identity' }],
  ['workforce-status', { reason: 'no-subject: a tenant\'s workforce cutover decision {tenantId, workforceId, status, updatedAt} — no person or agent id; purged with the tenant (ADR 0775 D2)' }],
  ['ads:dispatch', { reason: 'no-subject: ad-platform dispatch records (external campaign/ad ids)' }],
  ['ads:spend-approval', { reason: 'no-subject: spend-approval pointer (spendKey→approvalId)' }],
  ['ads:delivery-request', { reason: 'no-subject: the last delivery status this app asked one client org\'s platform campaign for, the reason kind and when (ADR 0571 D4); no person id' }],
  // ADR 1014 P5 — the revision HEAD of a user-authored agent: a pointer with no
  // author and no text. The revisions themselves moved to ERASED with ADR 1014 D8.
  ['user-agent-revision-heads', { reason: 'no-subject: ADR 1014 P5 pointer {tenantId, agentId, revision, contentKey hash}; no free text; purged with the agent\'s revisions and on ADR 0284 teardown', tenantTeardownClaim: true }],
  ['agent-profile', { reason: 'agent profile/identity config — excluded agent identity; the ONE subject-bearing corner (twin.userId/linkedBy) is redacted by the agentProfileService eraser' }],
  ['approval:by-tenant-status', { reason: 'no-subject: approval index rows (ixId→approvalId pointers)' }],
]);

/**
 * The subject-identifier discriminator (ADR 0464 design input). Fires on a row
 * type that names a subject-bearing field or free-text field, or embeds a `user:`
 * key shape. Agent-identity fields (rosterId/persona/agentId/packId) are NOT listed,
 * so agent-only rows do not trip it. Used ONLY to add a SEVERITY HINT to an
 * UNCLASSIFIED namespace (assertion 2) — classified rows are governed by their
 * registry, so a config row whose free-text `description` trips this is not an error.
 */
const SUBJECT_FIELD =
  /\b(subject|subjectRef|ownerSubject|ownerUserId|\w*UserId|capturedBy|submittedBy|completedBy|decidedBy|reviewerRef|actedBy|fromSubject|toSubject|payeeSubject|coachSubject|assigneeId|grantee|createdBy|note|reason|content|proposal|description)\b|user:/;

// ── Source enumeration ──────────────────────────────────────────────────────

/** A demo seeder RE-OPENS feature-owned namespaces (owner is under src/features/). */
const isSeeder = (file: string) => /(^|[\\/])demo.*Seed\.ts$/.test(file);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.includes('__tests__')) out.push(p);
  }
  return out;
}

/** `new DurableCollection<RowType>('namespace'` → { ns, typeName }. Matches a
 *  QUOTED literal only (backtick template namespaces + `config.ns` variables are
 *  parametric and deliberately not enumerated). `>\s*\(` anchors past nested
 *  generics; `\s*` before the literal covers multi-line declarations. The
 *  generic is OPTIONAL so an untyped `new DurableCollection('ns', …)` cannot
 *  silently escape enumeration (grade hardening — the tripwire is the ADR's
 *  structural cure, so its denominator must be regex-gap-free). */
const STORE_RE = /new DurableCollection(?:<([\s\S]*?)>)?\s*\(\s*['"]([^'"]+)['"]/g;
/** ADR 1169 — a store built with `defineCollection<RowType>({ name: 'namespace', … })`. */
const DEFINE_RE = /defineCollection(?:<([\s\S]*?)>)?\s*\(\s*\{\s*name:\s*['"]([^'"]+)['"]/g;

type Decl = { file: string; typeName: string };

function enumerateHostStores(): Map<string, Decl> {
  const found = new Map<string, Decl>();
  for (const file of walk(HOST_ROOT)) {
    if (isSeeder(file)) continue;
    const src = readFileSync(file, 'utf8');
    const rel = file.slice(HOST_ROOT.length + 1).split('\\').join('/');
    for (const m of [...src.matchAll(STORE_RE), ...src.matchAll(DEFINE_RE)]) {
      const typeName = (m[1] ?? '').trim();
      const ns = m[2]!;
      if (!found.has(ns)) found.set(ns, { file: rel, typeName });
    }
  }
  return found;
}

/** Best-effort: the `{...}` body of `interface Name {` / `type Name = {` in a file
 *  (balanced-brace scan from the first `{`). '' when the type is imported/not found. */
function rowTypeBody(fileRel: string, typeName: string): string {
  const bare = typeName.replace(/<.*$/, '').trim(); // strip generics like Foo<Bar>
  if (!/^[A-Za-z_]\w*$/.test(bare)) return ''; // inline/anonymous type
  const src = readFileSync(join(HOST_ROOT, fileRel), 'utf8');
  const decl = new RegExp(`\\b(?:interface|type)\\s+${bare}\\b`).exec(src);
  if (!decl) return '';
  const open = src.indexOf('{', decl.index);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1);
  }
  return '';
}

// ── The tripwire ────────────────────────────────────────────────────────────

describe('subject-erasure coverage (ADR 0464)', () => {
  const stores = enumerateHostStores();

  it('the three registries are pairwise disjoint', () => {
    const overlaps: string[] = [];
    for (const ns of ERASED.keys()) {
      if (RECORDED_DEBT.has(ns)) overlaps.push(`${ns} (ERASED ∩ DEBT)`);
      if (REVIEWED_EXEMPT.has(ns)) overlaps.push(`${ns} (ERASED ∩ EXEMPT)`);
    }
    for (const ns of RECORDED_DEBT.keys()) {
      if (REVIEWED_EXEMPT.has(ns)) overlaps.push(`${ns} (DEBT ∩ EXEMPT)`);
    }
    expect(overlaps, 'A namespace must live in EXACTLY ONE registry').toEqual([]);
  });

  it('every host-owned durable store is classified — a new subject-bearing store fails here', () => {
    // Measured floor (116, wave 61), so a scan that lost files cannot pass here.
    expect(stores.size).toBeGreaterThanOrEqual(116);
    const unclassified: string[] = [];
    for (const [ns, decl] of stores) {
      if (ERASED.has(ns) || RECORDED_DEBT.has(ns) || REVIEWED_EXEMPT.has(ns)) continue;
      // Assertion 2 — severity hint: does the row type look subject-bearing?
      const body = rowTypeBody(decl.file, decl.typeName);
      const hint = SUBJECT_FIELD.test(body)
        ? 'LIKELY SUBJECT-BEARING — register a SubjectEraser (ADR 0464 §2.1), do NOT just exempt'
        : 'no obvious subject field — classify as REVIEWED_EXEMPT with a no-subject reason, or add a SubjectEraser';
      unclassified.push(`${ns} (${decl.file} : ${decl.typeName}) — ${hint}`);
    }
    expect(
      unclassified,
      'Unclassified host durable store(s). Every subject-bearing store needs a registered SubjectEraser or a documented exemption (ADR 0464 §2.1).',
    ).toEqual([]);
  });

  it('registry entries are not stale — every classified namespace still exists in source', () => {
    const stale: string[] = [];
    for (const ns of [...ERASED.keys(), ...RECORDED_DEBT.keys(), ...REVIEWED_EXEMPT.keys()]) {
      if (!stores.has(ns)) stale.push(ns);
    }
    expect(
      stale,
      'Registry entries whose namespace no longer exists in src/host/** are stale — remove them so the list stays honest (shrink-only).',
    ).toEqual([]);
  });

  it('HONESTY: a tenant-teardown coverage claim requires a tenantId field to back it', () => {
    // A coverage story that leans on the ADR 0284 tenant purge is a LIE for a row
    // with no tenantId (the purge keys by tenantId and can never reach it). This is
    // why review:decision is DEBT with 'unreachable — no tenantId', NOT a teardown
    // claim: it would FAIL this assertion today. Peers add the field; this is the signal.
    const dishonest: string[] = [];
    for (const [ns, ex] of REVIEWED_EXEMPT) {
      if (!ex.tenantTeardownClaim) continue;
      const decl = stores.get(ns);
      if (!decl) continue; // caught by the stale-entry test
      const body = rowTypeBody(decl.file, decl.typeName);
      if (!/\btenantId\b/.test(body)) dishonest.push(`${ns} (${decl.file} : ${decl.typeName})`);
    }
    expect(
      dishonest,
      'Entry claims ADR 0284 tenant-teardown coverage but its row type has no tenantId — the purge cannot reach it. Add tenantId or drop the claim.',
    ).toEqual([]);
  });
});
