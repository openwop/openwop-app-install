/**
 * WF-CONS-2 — the EXPECTED SET of DSAR subject erasers.
 *
 * WHY THIS FILE EXISTS. `eraseSubject` reported `total: erasers.length` — a
 * REGISTRATION-ORDER ARTIFACT — against no expected set, and every caller's
 * success test is `failed === 0`. An eraser whose module was never imported
 * contributes to neither number, so a never-registered feature was
 * INDISTINGUISHABLE from a cleanly-erased one: the subject's data stays, and
 * the operator is told the erasure completed. That is the worst shape a
 * compliance report can take, and it had a LIVE instance —
 * `host/applyGrant.ts` registered at module scope, outside the one explicit
 * host boot list that exists to prevent exactly this, while the ADR 0464
 * coverage ledger claimed the two stores it owns were covered by it.
 *
 * THREE LAYERS, each closing a hole the others cannot see:
 *
 *  1. THIS manifest is pinned against SOURCE by
 *     `test/subject-eraser-manifest.test.ts`, which re-derives the set from
 *     every `registerSubjectEraser(` call site. Adding an eraser without
 *     adding it here fails the build — the manifest cannot drift from source.
 *  2. The same suite boots a REAL `createApp()` and asserts the LIVE registry
 *     equals this manifest. That is the layer source-scanning cannot provide:
 *     an eraser present in source but never IMPORTED fails here. No test
 *     asserted this before.
 *  3. `eraseSubject` returns `missing` at RUNTIME and COUNTS it in `failed`,
 *     so a gap that somehow reaches production is a typed failure on the DSAR
 *     itself rather than a silent success.
 *
 * RE-DERIVE, never hand-edit blind. The command lives in
 * `test/subject-eraser-manifest.test.ts`, which RUNS the same derivation as an
 * assertion (a command in prose is a command nobody runs; the source-pin test
 * is the executable form of it).
 * MEASURED 2026-08-19: 76 distinct ids at first derivation, over 77 call sites —
 * the count of SITES is not the count of IDS, and this keys on ids.
 *
 * THE LEDGER. Every change to the set below is one EDGE with its own reason.
 * A bare count bump is not a justification, and neither is "the gate went red".
 *
 *  76 -> 78 (2026-08-19, on rebase onto `origin/main` 6f938ab63):
 *    + `eraseNotificationSubject` — arrived with the Comments batch (#3383),
 *      installed from `features/notifications/feature.ts` via
 *      `installNotificationSubjectEraser()`. NOT a store this batch touched;
 *      the manifest gate is what surfaced it, which is the gate doing its job
 *      on a peer's merge rather than on my own diff.
 *    + `eraseCdpCollectedEvents` — added by CONS-6 in this batch. The raw
 *      first-party ingest store that self-declares its PII at ingest and had
 *      no eraser at all.
 *
 *  78 -> 79 (2026-08-19, CONS-16):
 *    + `eraseIntentLedgerSubject` — the intent-ledger store carried a written
 *      exemption saying its rows "carry no subject key". True of the KEY, false
 *      of the ROW: `approvedBy` is a `User.userId`. The eraser redacts that
 *      attribution; the `goal` free-text residual is stated in source rather
 *      than closed, with the ordering hazard that blocks the obvious cascade.
 *
 *  79 -> 80 (2026-08-24, ADR 0605 R2 / `KSC-21`):
 *    + `eraseKnowledgeSyncSubject` — ADR 0605 Tier 3 added `SyncSource.createdBy`
 *      as the confused-deputy guard, which made `knowledge-sync:source` an
 *      ACTOR-ATTRIBUTED store the ADR 0464 feature ratchet could see for the first
 *      time, with nothing erasing it. This edge is a store getting COVERED, not a
 *      ledger growing: the alternative on the table was an `ACTOR_ATTRIBUTED_DEBT`
 *      line, and `ACTOR_DEBT_CEILING` correctly refused it — a batch may not raise
 *      the ceiling to pay for a field it introduced in the same batch. The eraser
 *      DISABLES (pause + tombstone `createdBy`) rather than deleting, because this
 *      feature deletes KB documents and because deleting the field would re-open
 *      the very deputy hole it guards; argued in full at the registration site.
 *
 *  85 -> 86 (2026-08-27, SCC-1 / ordinal 207 scheduled-agent-chats):
 *    + `eraseScheduledChatsSubject` — `schedchat:config` carries a `createdBy`
 *      actor and was a tracked `ACTOR_ATTRIBUTED_DEBT` line; the feature never
 *      registered an eraser, so a subject's scheduled chats were orphaned on
 *      erasure. This edge COVERS the store (debt shrinks 22 -> 21), it does not
 *      grow the ledger. The eraser DISABLES (pause the schedule + its
 *      `schedchat-*` job) and tombstones `createdBy` rather than deleting, per the
 *      recorded "erasure disables, it runs on the person's behalf" decision. The
 *      agent-tool `followup:`/`recurring:` jobs carry `ownerSubject:{user}` and
 *      are already covered by the host `eraseSubjectSchedules`; this owns only the
 *      config-created job. (The intervening 80 -> 85 edges predate this change and
 *      were not recorded in this ledger; 86 is the measured live count.)
 *
 *  86 -> 87 (2026-08-29, PROPC-ERASURE-DSAR):
 *    + `eraseSubjectProposals` — the reviewable-learning proposals store
 *      (`features/proposals`) keyed `owner.principal` to the accepting
 *      `user.userId` (the ambient-work-graph `accept` route,
 *      `ambient-work-graph/routes.ts:82`) with NO subject eraser at all.
 *      PROPC-ERASURE-TEARDOWN (the `tenantOf` 4th arg) already covered
 *      whole-tenant deletion, but a single member's DSAR left their
 *      `owner.principal` on every proposal they had accepted. The eraser REDACTS
 *      `owner.principal` -> `erased:subject` and KEEPS the row (a proposal is org
 *      work-content an `apply` can install, the `assistant:commitment`
 *      redact-owner-keep-row precedent); the keyFn uses `owner.tenant`+`id`, not
 *      `principal`, so the row never moves.
 *
 * The same rebase also REPLACED this batch's own fix at
 * `features/sales-commissions/feature.ts`: I had made the eraser an inline
 * named function expression, which `registerSubjectEraser`'s
 * reference-dedupe cannot deduplicate (a new object per `registerRoutes`
 * call, so repeat boots register duplicates). The upstream version — a
 * MODULE-LEVEL named reference — is correct and was kept over mine.
 *
 * An id is `fn.name` — the same string `eraseSubject` already reports in
 * `failedFeatures`, so the operator-facing label and the manifest key are ONE
 * name that cannot disagree. `registerSubjectEraser` throws on an anonymous
 * function for that reason.
 *
 *  87 -> 88 (2026-09-01, RFC 0159 / ADR 0613):
 *    + `eraseSubjectLinkDeny` — the SCIM⟷SAML subject-link deny store
 *      (`auth:subjectLinkDeny`, `host/auth/subjectLinkService.ts`) is keyed on the
 *      opaque `externalId` (== persistent SAML NameID). Its row IS a subject
 *      identifier, so the new store landed with a registered eraser rather than a
 *      debt entry — the row is DELETED (fail-safe: it only ever denied).
 *
 *  88 -> 89 (2026-09-02, ADR 0622 D6 / `ORGINV-8`):
 *    + `eraseOrgInvitationsSubject` — `orgs:invite` held the recipient EMAIL in
 *      plaintext with no eraser (a `RECORDED_DEBT` line since the CRM-2 email
 *      widening). The eraser handles BOTH keys the row carries: the recipient
 *      (email key → row deleted, index first) and the inviter (`createdBy` key →
 *      `createdByName` scrubbed, `createdBy` tombstoned; the invite stays live —
 *      it is the org's pending door, not the inviter's data). Reachability is
 *      the other half of the edge: the users feature now registers a
 *      userId → email `SubjectKeyResolver`, so the users erase route (a userId
 *      key) reaches this email-keyed store too. Reach, stated precisely (review
 *      S3): `resolveSubjectKeys` (`subjectErasure.ts`) is SINGLE-HOP — each
 *      resolver expands the ORIGINAL key only, and the expanded keys are not
 *      fed back through the resolvers. So a by-userId erase now additionally
 *      reaches the erasers that key DIRECTLY on the email: pending invitations
 *      to that address (this eraser) and analytics events keyed by the email.
 *      It does NOT reach CRM contacts — `crm/erasure.ts` keys on `contactId`
 *      (the CRM identity-link resolver maps email → contactId, but that hop
 *      would need the email fed back in, a 2-hop fixpoint this host does not
 *      run and ADR 0622 D6 deliberately does not add). Recorded in ADR 0622 D6.
 *
 *  89 -> 90 (2026-09-11, ADR 0657 D1 / `CNWF-1`, `CNWF-2`):
 *    + `consentSubjectEraser` — the consent feature registered NO eraser: the DSAR
 *      orchestrator tombstoned + deleted the REQUESTED key only, so every
 *      ADR 0381-resolved key's `consent:record` (the raw key, `marketing:true`)
 *      survived untombstoned, and the users erase door (`DELETE /users/:id` →
 *      `eraseSubject` directly) never touched consent at all. The eraser lands the
 *      same pair on every key the fan-out visits; `rowsTouched` counts records
 *      only. The ADR 0464 `REVIEWED_EXEMPT['consent:record']` row (whose
 *      "cannot also be an eraser without recursing" claim was false) moved to
 *      `EXPECTED_COVERED`. The 2-hop closure the entry above says this host does
 *      not run now runs (ADR 0657 D12 / CONS-11, bounded to two hops).
 *
 *  +1 (2026-09-29, ADR 0780 D4 / `CONNWF-4`):
 *    + `eraseSubjectConnections` — `connections:connection` sat in RECORDED_DEBT as
 *      "needs a decision" (delete vs re-attribute, for fear of breaking a shared
 *      integration). That fear applies to org/workspace rows, which carry no
 *      `userId`; a USER-scoped row is only ever selected for its owner, so the
 *      eraser revokes those (and the subject's in-flight grants) in the tenant
 *      the DSAR names. Rows in OTHER shared workspaces are not reached (`CONNWF-16`).
 *
 *  +1 (2026-11-01, ADR 1014 D8):
 *    + `eraseSubjectUserAgentRevisions` — `user-agent-revisions` sat in
 *      REVIEWED_EXEMPT as "no author field". The user ruled that text a person
 *      types into an agent gets an erasure path, so each revision now records
 *      `authoredBy`, and the eraser deletes the subject's revisions unless the
 *      agent is serving them (head or deployment-pinned: attribution redacted,
 *      text kept). Rows written before D8 carry no author and are not reached.
 */
/*
 *  +1 (2026-10-06, ADR 0834 D6):
 *    + `eraseConversationToolApprovalsSubject` — `conversation-tools:approval` names
 *      the approver (`resolvedBy`) and now stores a held call's arguments while it is
 *      pending. The approver is redacted; arguments are cleared on decision and the
 *      rows go with a deleted conversation (a conversation id is not a subject key —
 *      the intent ledger's stated residual applies to a still-pending row).
 */
/*
 *  +1 (2026-10-12, ADR 0879 D6 / S6):
 *    + `eraseSubjectChatPosts` — `chat_messages.author_subject` + `content`. The
 *      conversation eraser anonymized metas only, so an erased member's channel and
 *      DM posts (their words AND their id) survived. The rows are kept (other
 *      people's thread order and counts) as ADR 0195 tombstones with the author
 *      redacted, in one tenant-scoped storage write.
 */
/*
 *  +1 (2026-10-13, ADR 0882 D4):
 *    + `eraseCrmTaskAssignees` — `crm:task.assignee`. CSM plays now write member
 *      subjects there, and no eraser reached the field (the contact-centric CRM
 *      eraser never looked at tasks). The task is kept; the assignee is cleared.
 */
/*
 *  +1 (2026-10-14, ADR 0891 D8):
 *    + `eraseBrandSubject` — `brand:brand` sat on the ADR 0464 actor-attribution
 *      ledger ("re-attribution needs the brand owner"). Brands are org config and
 *      are kept; `createdBy` and the audit `actor` are tombstoned, the person leaves
 *      `allowedEditors` (row and audit diffs), and a font's `attestedBy` is
 *      tombstoned. A `user:` key also reaches the `host:site` app-brand audit.
 */
/*
 *  +1 (2026-10-15, ADR 0893 M5, feature loop row 47):
 *    + `eraseSubjectVoiceSessions` — `voice:session` walkie rows now name their
 *      opener (`subject`) so every walkie route answers only that caller. A session
 *      that is never ended keeps its row, so the eraser deletes the subject's rows
 *      outright (they hold no conversation content, only the binding).
 */
/*
 *  +1 (2026-10-15, ADR 0894 D9, feature loop row 48):
 *    + `eraseComputerUseSubject` — `computer-use:session` was recorded debt in
 *      `subject-erasure-feature-stores`. Rows are kept as the audit of what a
 *      browser agent did; the opener and the apply subject are tombstoned and
 *      every free-text field (task, summaries, descriptions, errors) is dropped.
 */
/*
 *  +1 (2026-10-18, ADR 0930 D5/A1, feature loop row 52):
 *    + `eraseAmbientWorkGraphSubject` — `ambient-work-graph:suggestions` holds a
 *      person's behavioural profile (their repeated tool sequences, goal text and run
 *      ids) and had no eraser. The rows are deleted, not redacted (the profile is the
 *      person's, not org content), and an `erased` suppression row is written FIRST:
 *      run records are exempt from erasure, so without it the next sweep would mine
 *      the same runs back into the same rows.
 */
/*
 *  +1 (2026-10-18, ADR 0921/0922 P0):
 *    + `eraseCampaignOpsSubject` — `campaign-ops:client` and `campaign-ops:asset`
 *      record `createdBy`. The rows are the agency's per-client configuration and
 *      are kept; `createdBy` is tombstoned.
 */
/*
 *  +1 (2026-10-20, ADR 0953 P0):
 *    + `eraseSocialPublishingSubject` — `social:post` records `createdBy` and
 *      `approval.decidedBy`. A post is the client's content and is kept; both
 *      people are tombstoned.

 *  +1 (2026-10-20, ADR 0942 P0):
 *    + `eraseAutonomyPolicySubject` — `autonomy:policy` (`createdBy`) and
 *      `autonomy:binding` (`updatedBy`). The rows are the org's campaign
 *      autonomy configuration and are kept; the actor is tombstoned.
 *  +1 (2026-10-20, ADR 0949 P4):
 *    + `eraseExperimentFirstExposures` — `experiments:first-exposure` rows are
 *      keyed by a hash of the experiment salt and a unit key, and a unit key is a
 *      subject key (session key, contact id). The row is recomputed and deleted.

 *  +1 (2026-10-20, ADR 0952 D2 / P1):
 *    + `eraseCampaignIntelSubject` — `campaign-intel:spend-cap` records `createdBy`.
 *      A cap is the client's spend configuration and is kept; `createdBy` is
 *      tombstoned.
 *  Expanded (ADR 0956 P0/P1):
 *    + `eraseCampaignIntelSubject` — `campaign-intel:utm-policy.updatedBy` and
 *      `campaign-intel:utm-alias.createdBy`. The rows are a client org's UTM
 *      configuration and are kept; the editor is tombstoned.
 *    ADR 0956 P1 widens the same eraser to `campaign-intel:attribution-settings.updatedBy`.
 *    ADR 1305 P2 widens it to `campaign-intel:prediction.createdBy` (tombstoned; the
 *    saved plan or forecast is the client's and is kept).
 *    Touch paths add NO eraser: they are computed from analytics events at read
 *    time, so `eraseSubjectAnalytics` (already listed) is their eraser.
 *  +1 (2026-10-20, ADR 0959 P0):
 *    + `eraseCampaignPlaybooksSubject` — playbook drafts (`updatedBy`), versions
 *      (`publishedBy`) and installations (`installedBy`, history `by`). The rows are the
 *      agency's method and per-client configuration and are kept; the person is tombstoned.
 *  +1 (2026-10-20, ADR 0946 P0):
 *    + `eraseCampaignVariantSetSubject` — `campaign-orchestration:variantset`
 *      version rows record `createdBy`. The rows are the org's creative record
 *      (reviews and experiments bind to their hash) and are kept; `createdBy`
 *      is tombstoned, which does not move the hash. The same eraser tombstones
 *      `campaign-orchestration:campaign.createdBy`, which leaves the ADR 0464
 *      actor-attribution debt ledger (the campaign is kept).
 *  +1 (2026-10-20, ADR 0951 P0):
 *    + `eraseSubjectReplays` — `analytics:replay` index rows name a visitor's
 *      consented subject and session key, and each row points at masked blob
 *      chunks of their visit. Both are deleted (blobs first). The same eraser runs
 *      when the visitor withdraws `analytics.replay`.
 *  +1 (2026-10-20, ADR 0958 P0):
 *    + `eraseExternalCollaboratorSubject` — `extcollab:c` holds a collaborator's
 *      email and name, bound to a canonical userId at accept. A person erased in
 *      their HOME tenant loses every binding in every agency (read through the
 *      cross-agency `extcollab:bound` index): the collaborator row is deleted and
 *      its grants revoked. ADR 0958 P5 (2026-10-27) widens the SAME eraser (no
 *      new id): the agency's own records for an email are erased too, and both
 *      paths run the registered collaborator erase hooks first (campaign-ops:
 *      intake rows redacted or deleted, invite link purged).
 *  +1 (2026-10-26, ADR 0986 D6):
 *    + `eraseArenaRaterSubject` — `evals:arena-match.raterSubject` names the
 *      member who cast a verdict, and had no eraser. It is tombstoned to
 *      `erased`; the verdict (workspace data about two models) is kept.
 *  +1 (2026-10-26, ADR 0464 correction DSAR-DBL):
 *    + `eraseManualTestRunsSubject` — `manual-tests:run` holds a tester's verdicts
 *      and free-text notes under their subjectRef and had no eraser; the row is
 *      deleted.
 *  +1 (2026-10-31, ADR 1016, code grade MR66CD-8):
 *    + `eraseRouterConfigSubject` — `modelrouter:config.updatedBy` names the person
 *      who last saved the workspace's routing rules, and had no eraser. The config
 *      is the workspace's and is kept; `updatedBy` is tombstoned.
 *  +2 (2026-11-02, ADR 1024 D5.3/D5.4, feature loop row 73):
 *    + `eraseSegmentSnapshotSubject` — `cdp:segment-snapshot.memberIds` lists who was
 *      in each watched segment at the last pass; the id is removed, the snapshot kept.
 *    + `eraseJourneyEnrollmentSubject` — `campaign-journeys:enrollment` rows record that
 *      a person went through a journey; deleted (every key shape). Was RECORDED_DEBT.
 *  +1 (2026-11-03, ADR 1051 D8, feature loop row 83):
 *    + `eraseCreativeVideoSubject` — `creative-video:job` named its requester,
 *      submitter and likeness attester with no eraser (it sat in the actor-debt
 *      ledger). The job is the org's spend and consent record, so it is kept and
 *      those fields are tombstoned, with the prompt snippet redacted; the new
 *      `creative-video:likeness-consent` records are deleted.
 */
/*
 *  +2 (2026-11-03, ADR 1042 D8):
 *    + `eraseChannelIngressSubject` — the channel core's approved senders, pending
 *      senders, threads (with the main-chat conversation each created) and owed
 *      replies; matched on the OWNER's key forms or EXACTLY on an external
 *      person's `senderId`/`chatId`. All deleted.
 *    + `eraseRelayOwnerSubject` — `messaging:relay-owner`, a device's owner. Deleted.
 *  +1 (2026-11-03, ADR 1039 D7, feature loop row 82):
 *    + `eraseCreativeBriefsSubject` — `creative-briefs:brief` (`createdBy`,
 *      `updatedBy`), `:version` (`capturedBy`), `:render` (`createdBy`) and
 *      `:grounding-settings` (`updatedBy`) named their authors and had no eraser;
 *      two of them sat on the actor-attribution debt ledger. The rows are the org's
 *      creative record and are kept; each actor field is tombstoned by CAS, never
 *      through the content writer (no version bump, no approval demotion).
 */
import { featureSubjectErasers } from './featureContributions.js';
import { BUILD_EXCLUDED_SUBJECT_ERASERS } from './subjectEraserExclusions.js';

/*
 *  +1 (2026-11-04, ADR 1043 RELAY-LOG-RETENTION-1):
 *    + `eraseRelayDeliveryLogSubject` — the SQL table `messaging_delivery_log`,
 *      whose `conversation_id` is the chat id of the person a relay or connector
 *      talked to. Rows whose `conversation_id` EQUALS the key are deleted, in the
 *      tenant. The device owner's rows go through `eraseRelayOwnerSubject`.
 *  Widened, no new id (2026-11-04, same item): `eraseRelayOwnerSubject` now also
 *    deletes `messaging:inbound-claim` rows: the owner's devices' claims and the
 *    claims whose conversation id EQUALS the key. It is that store's one eraser.
 */
/*
 *  +1 (2026-11-11, ADR 1102 D8, feature loop row 91):
 *    + `eraseInsightsSuiteSubject` — `insights:config` sat in RECORDED_DEBT ("delete
 *      vs re-point is the insights-suite owner's call"). Decided: delete. The suite
 *      runs AS its principal (ADR 1102 D4), so the eraser removes the tenant's weekly
 *      job(s), deletes the anniversary subscription(s) (whose id carries the raw
 *      principal) with their delivery rows, and deletes the config row.
 */
/*
 *  +1 (2026-11-14, ADR 0464 §9 CHAN-F19 #2):
 *    + `eraseSuggesterQueueSubject` — `team-ledger:suggester-queue` holds a person's
 *      chat text until the decision classifier reads it, and had no eraser. A DSAR
 *      deletes the subject's queued rows (matched on `authorUserId`), so the text
 *      never reaches the model afterwards. Author-less legacy rows age out (7 days).
 */
/*
 *  +1 (2026-11-14, ADR 0464 §9 CHAN-F19 #4):
 *    + `eraseSettingsSubject` — `settings:user-prefs` sat in RECORDED_DEBT ("simply has
 *      no eraser yet") and `settings:byok-usage` in the signal-free baseline. Every row
 *      of both is keyed to one person, so a DSAR deletes the subject's prefs row and
 *      day counters; nothing shared or tenant-level lives in either store.
 */
/*
 *  +1 (2026-11-18, ADR 0464 §9 CHAN-F19 #6):
 *    + `erasePortabilitySubject` — `portability:import-claims` keeps a permanent
 *      dedup claim per imported item, and a PRIVATE prompt's claim key carries the
 *      importer's `User.userId` and the prompt's name. A DSAR deletes the subject's
 *      private-prompt claims; roster, schedule and org-visible claims name no person.
 */
/*
 *  +1 (2026-11-18, ADR 0464 §9 CHAN-F19 #8):
 *    + `eraseNotebookSourceStateSubject` — `notebook-source-summary` holds model text
 *      derived from a KB source. kb's eraser deletes the subject's documents and the
 *      best-effort KB lifecycle seam drops their summaries; this strict leg runs after
 *      kb's and deletes every summary and level whose source no longer exists, so a
 *      swallowed seam failure cannot leave one behind.
 */
/*
 *  +1 (2026-11-19, ADR 0464 §9 CHAN-F19 #12, user decision):
 *    + `eraseFeatureToggleSubject` — the HOST `feature-toggle` store's `betaCohort`
 *      holds principal ids (a SAML subject can be an email) and `updatedBy` the
 *      saving operator. It was ledgered "no-subject". A DSAR removes the subject's
 *      ids (key forms + home-tenant principal) from every cohort, host-global, and
 *      redacts their `updatedBy`; an emptied cohort keeps a sentinel so a closed
 *      beta stays closed.
 *  +1 (same change):
 *    + `eraseReplayToggleWriteSubject` — `analytics:replay-toggle-writes` copies whole
 *      toggle rows for the settle window and the next sweep, so the same ids sit in
 *      the copies. The same strip rule, by CAS per pending write.
 */
/*
 *  +1 (2026-12-17, core-shrink S10, ADR 1241 P5 Wave 2):
 *    + `erasePackEnablementSubject` — NOT a newly covered store: the half of
 *      `eraseMarketplaceSubject` that anonymized `marketplace:pack-disable`
 *      `disabledBy`, moved with the deny store to `host/packEnablementStore.ts`
 *      and registered from the host boot list. The marketplace left core, and a
 *      build without it would otherwise have kept the rows (read by the host
 *      pack-visibility seam) with no eraser. `eraseMarketplaceSubject` now covers
 *      `marketplace:review` only.
 *  +11 (2026-11-28, ADR 1169/1170 CAT-11): catalog batch 11 found org records that
 *  name a member and that no eraser reached. Each eraser RE-ATTRIBUTES the actor
 *  fields to `ERASED_USER_REF` (host/subjectActorReattribution.ts) and keeps the row,
 *  except notification preferences, which are the person's own and are deleted:
 *    + `eraseAdvisoryBoardSubject` — `advisory:board` createdBy / livingPersonaAckBy
 *    + `eraseAgentDeploymentPolicySubject` — `agent-deployment-policies` updatedBy
 *    + `eraseCadMeshSubject` — `cad:mesh` createdBy
 *    + `eraseCapabilityFirewallSubject` — `capability-firewall:rules` updatedBy
 *    + `eraseDiscoverySubject` — `discovery:collection`, `discovery:merch-rule` createdBy
 *    + `eraseFunnelsSubject` — `funnels:funnel` createdBy
 *    + `erasePublishingSeoSubject` — `publishing:seo` updatedBy
 *    + `eraseRecommendationsSubject` — `reco:placement` createdBy
 *    + `eraseFormDefinitionsSubject` — `forms:def` createdBy (FORM-1's deferral)
 *    + `eraseProductionSubject` — `production:vendor` createdBy + a matching contact
 *      email; `production:plan` updatedBy
 *    + `eraseNotificationPreferencesSubject` — `notifications:prefs` (deleted)
 *  +3 (2026-11-28, ADR 1169/1170 CAT-9/CAT-10):
 *    + `eraseOperatorAttributionSubject` — ten host stores that were exempted as
 *      "operator audit attribution, purged on tenant teardown" (agent tool allowlist
 *      overrides, governance policy, custom domains, host-event bindings, headless AI
 *      default, A2A tasks, pack revocations, pack tombstones, site config) keep their
 *      rows with the actor field `[erased]`; `workspaces:active-pref` (the row IS the
 *      subject's) is deleted. Teardown never reached a person erased from a LIVE tenant.
 *    + `eraseExperimentCreatorSubject` — `experiments:experiment.createdBy`, reached
 *      before only through the cms eraser, so a host without cms never erased it.
 *    + `eraseServiceDeskIntakeConfigSubject` — `service-desk:config.updatedBy`.
 *  +0 (2026-12-23, ADR 0755): `eraseOperatorAttributionSubject` also covers the SQL
 *    column `webhooks.created_by` (`[erased]`; the webhook keeps delivering).
 */
/*
 *  +1 (2026-12-17, core-shrink S10, ADR 1241 P5 Wave 2, the action queue):
 *    + `eraseActionQueueSubject` — NOT a newly covered store: the leg of
 *      `eraseAssistantSubject` that redacted and cancelled `assistant:pending-action`
 *      rows, moved with the queue to `host/actionQueue/erasure.ts` and registered
 *      from the host boot list. The service desk's replies ride that queue, so a
 *      build without the assistant would otherwise keep executable drafts with no
 *      eraser. `eraseAssistantSubject` still runs the leg (through the host helper)
 *      before it redacts the commitments that link an action to the subject.
 *  Merge chain T16 (2026-12-17): this and `erasePackEnablementSubject` (the w2b2
 *  note above) are the two core-shrink S10 splits in the train; with
 *  `eraseEntitiesSubject` moving to the host boot list in W2c, the host
 *  registered 44 erasers; with `eraseIntentLedgerSubject` moving there in core-shrink
 *  Wave 4 (ADR 1241 U13) it registers 45 (`test/adr0464-host-subject-erasure.test.ts`).
 */
export const EXPECTED_SUBJECT_ERASERS: ReadonlySet<string> = new Set([
  // ADR 1169/1170 CAT-11
  'eraseAdvisoryBoardSubject',
  'eraseAgentDeploymentPolicySubject',
  'eraseCadMeshSubject',
  'eraseCapabilityFirewallSubject',
  'eraseDiscoverySubject',
  'eraseFunnelsSubject',
  'erasePublishingSeoSubject',
  'eraseRecommendationsSubject',
  'eraseFormDefinitionsSubject',
  'eraseProductionSubject',
  'eraseNotificationPreferencesSubject',
  // ADR 1169/1170 CAT-9/CAT-10
  'eraseOperatorAttributionSubject',
  'eraseExperimentCreatorSubject',
  'eraseServiceDeskIntakeConfigSubject',
  'eraseChannelIngressSubject', // ADR 1042 D8
  'eraseRelayOwnerSubject', // ADR 1042 D8
  'eraseRelayDeliveryLogSubject', // ADR 1043 RELAY-LOG-RETENTION-1
  'eraseAnalyticsOutboxSubject', // ADR 1186 D7 / ANA-7a (analytics_event_outbox)
  'eraseAnalyticsFilesSubject', // ADR 1192 D8 / ANA-7b (the exported Parquet files)
  'eraseExperimentFirstExposures',
  'commentsEraser',
  'consentSubjectEraser',
  'emailEraser',
  'eraseAgentDraftStashForSubject',
  'eraseAmbientWorkGraphSubject',
  'eraseApprovalDelegations',
  'eraseApprovalHandoffSubject',
  'eraseApprovals',
  'eraseAutonomyPolicySubject',
  'eraseAssistantSubject',
  'eraseActionQueueSubject', // core-shrink S10 (ADR 1241) — split from eraseAssistantSubject
  'eraseBuilderPairSubject',
  'eraseBrandSubject',
  'eraseCampaignBriefSubject', // Data A+ — campaign-brief authors re-attributed
  'eraseCampaignOpsSubject',
  'eraseSocialPublishingSubject', // ADR 0953 P0

  'eraseCampaignIntelSubject', // ADR 0952 D2
  'eraseCampaignPlaybooksSubject',
  'eraseCdpCollectedEvents',
  'eraseCampaignVariantSetSubject',
  'eraseCreativeBriefsSubject', // ADR 1039 D7
  'eraseClaudeCodeSubjectKey',
  'eraseDeveloperKeysForSubject',
  'eraseExternalCollaboratorSubject',
  'eraseCmsSubject',
  'eraseCommerce',
  'eraseCommerceConnectSubject',
  'eraseCompensation',
  'eraseCampaignConversions', // ADR 0907 D8 (placed here, out of order, to stay clear of a neighbour's line)
  'eraseComputerUseSubject',
  'eraseConversationToolApprovalsSubject',
  'eraseCrmSubject',
  'eraseLeadIntelSubject', // ADR0954 P4: frozen qualification text and visitor submissions on closed CRM primaries
  'eraseCrmTaskAssignees',
  'eraseCsmSubject',
  'eraseDashboard',
  'eraseDocumentSubject',
  'eraseEntitiesSubject',
  'eraseEnvironmentsSubject',
  'eraseExtractionGrants',
  'eraseFormsSubject',
  // ADR 0908 D7 — a person's standing goals.
  'eraseGoalsForSubject',
  'eraseIntentLedgerSubject',
  'eraseKbSubject',
  'eraseKnowledgeSyncSubject',
  'eraseMediaSubject',
  'eraseMarketplaceSubject',
  'erasePackEnablementSubject', // core-shrink S10 (ADR 1241) — split from eraseMarketplaceSubject
  'eraseNavigationSettingsSubject',
  'eraseNotificationSubject',
  'eraseOrgInvitationsSubject',
  'eraseProfileKnowledge',
  'erasePromotions',
  'eraseReviewDecisions',
  'eraseSalesCommissionsSubject',
  'eraseTopicOptOuts', // ADR 0905 D7 — consent topic opt-outs
  'eraseClientChannelGrants', // ADR 0955 Q7 — per-client SMS consent grants
  'eraseClientThreadSubject', // ADR 1099 D7 — a member's replies in project client threads
  'eraseScheduledChatsSubject',
  'eraseRouterConfigSubject', // ADR 1016 (MR66CD-8)
  'eraseSharingSubject',
  'eraseSharingRecipientSubject', // ADR 1141 D4 — a recipient-bound share link's recipient
  'eraseSubjectAccessControl',
  'eraseSubjectDsarRequests', // ADR 1178 — DSAR request log (subject key dropped, row kept as proof)
  'eraseSubjectExportLinks', // ADR 1170 P3 — stored subject access exports (objects deleted)
  // ADR 0910 — `workspace-operator-activation` (host/operatorAccess.ts).
  'eraseSubjectOperatorActivations',
  'eraseSubjectAgentTwinLinks',
  'eraseSubjectAnalytics',
  'eraseSubjectReplays', // ADR 0951 D4 — session recordings (blob chunks + index rows)
  'eraseSubjectAnswers',
  'eraseSubjectApplyGrants',
  'eraseSubjectAttestations',
  'eraseSubjectBiMetrics', // ADR 1052 D13 — bi:metric createdBy re-attributed
  'eraseSubjectConnections',
  'eraseSubjectCampaignDays',
  'eraseSubjectCanvas',
  'eraseSubjectChatPosts',
  'eraseSubjectConversations',
  'eraseSubjectDealers',
  'eraseSubjectDebugPins',
  'eraseSubjectDrafts',
  'eraseSubjectEmailPrefs',
  'eraseSubjectEvalRows',
  'eraseSubjectEvalSuites',      // ADR 0889 — agent eval suites (createdBy)
  'eraseSubjectToolBoundary',    // ADR 0889 D9 — captured tool-boundary rows
  'eraseSubjectActorTrail',      // ADR 1381 — where a copy, run start or answer came from
  'eraseSubjectFeedback',
  'eraseSubjectFollowUps',
  'eraseSubjectKanban',
  'eraseSubjectKnowledge',
  'eraseSubjectLinkDeny',
  // ADR 0693 §4 — the per-subject managed free-tier buckets. Registered the
  // moment metering became per-subject: before that these rows keyed a TENANT
  // and were operator accounting, not personal data.
  'eraseSubjectManagedUsage',
  'eraseSubjectMemory',
  'eraseSubjectParked',
  'eraseSubjectPendingPushes',
  'eraseSubjectPriorityMatrix',
  'eraseSubjectProjects',
  'eraseSubjectPromptEntries',   // ADR 0993 D6 — prompt library (private entries deleted, attribution anonymized)
  'eraseSubjectProposalPolicies',
  'eraseSubjectProposals',
  'eraseSubjectReactions',
  'eraseSubjectReadState',
  'eraseSubjectRunnerDispatches',
  'eraseSubjectSchedules',
  'eraseSubjectSiteBrand',
  'eraseSubjectSteering',
  'eraseSubjectApplications', // ADR 1036 D6 — job-search application deals
  'eraseSubjectCampaignQueue', // ADR 1036 D1 — job-search campaign queue rows
  'eraseSubjectStrategy',
  'eraseSubjectTerritories',
  'eraseSubjectTickets',
  'eraseSubjectToolSummaries',  // ADR 1040 D7 F3 — chat tool display summaries (deleted)
  'eraseSubjectTwinGrants',
  'eraseSubjectUcpPurchases',
  'eraseSubjectWorkflowBudgets',
  // ADR 0684 §7 — the auto-join ledger (workspaceJoinLedger). Subject-keyed, so a
  // DSAR must reach it; see subject-erasure-coverage.test.ts for why erasure wins
  // over §7's durability and why that does not weaken the ban control.
  'eraseSubjectWorkspaceJoins',
  'eraseSubjectWorkflowRevisions',
  'eraseSubjectUserAgentRevisions',
  'eraseSuggestionSubject',
  'eraseSuggesterQueueSubject', // CHAN-F19 #2 — the decision suggester's queued chat text
  'eraseSettingsSubject', // CHAN-F19 #4 — personal settings prefs + BYOK day counters
  'erasePortabilitySubject', // CHAN-F19 #6 — private-prompt import claims
  'eraseNotebookSourceStateSubject', // CHAN-F19 #8 — summaries of vanished KB sources
  'eraseFeatureToggleSubject', // CHAN-F19 #12 — the subject leaves every beta cohort
  'eraseReplayToggleWriteSubject', // CHAN-F19 #12 — same, in session replay's pending toggle-row copies
  'eraseSyncBindingSubject',
  'eraseTeamLedgerSubject',
  'eraseTeamsDelivery',
  'eraseTutorialProgressForSubject',
  'eraseWalkthroughProgressForSubject',
  'eraseWhatsAppSubject',
  'eraseWhatsAppAttestationSubject', // census wave E — the member who signed the no-training attestation
  // ADR 0888 D1 — a person's opt-in to one workspace's profile directory.
  'eraseWorkspaceShare',
  'identityLinkEraser',
  'profileEraser',
  'userEraser',
  'eraseSubjectVoiceSessions',
  // ADR 0986 D6 — the arena verdict's rater.
  'eraseArenaRaterSubject',
  // ADR 0464 correction 2026-10-26 (DSAR-DBL) — a manual-test run's verdicts + notes.
  'eraseManualTestRunsSubject',
  // ADR 1024 D5.3/D5.4 — segment snapshot members; journey enrollments.
  'eraseSegmentSnapshotSubject',
  'eraseJourneyEnrollmentSubject',
  // ADR 1051 D8 — video jobs (re-attributed) and likeness-consent records (deleted).
  'eraseCreativeVideoSubject',
  // ADR 1092 D2 — a project-memory proposal's proposer and creator.
  'eraseMemoryProposals',
  // ADR 1102 D8 — the Insights & Drafting suite config and the job and trigger it arms.
  'eraseInsightsSuiteSubject',
  // ADR 1115 D8 — `podcasts:show` left RECORDED_DEBT: the owner decision is "scrub the
  // person, keep the show" (`createdBy` tombstoned; a matching `ownerEmail` and its
  // `ownerName` removed, so the feed omits `<itunes:owner>`). The public feed and the
  // bot prerender cache keep the old contact until they expire (stated in source).
  'erasePodcastsSubject',
  // ADR 0464 census wave F (2026-11-27, user decisions) — campaign-brief's actors
  // (tombstoned, rows kept); a send policy's editor (tombstoned); the CLI sign-ins a
  // subject approved (deleted); a replay viewer's grants (deleted) and an attester
  // (tombstoned).
  'eraseCampaignBriefSubject',
  'eraseJourneySendPolicySubject',
  'eraseCliLoginSubject',
  'eraseReplayMemberSubject',
  // ADR 0464 census wave G (2026-11-28; reconciled 2026-11-30): the member who last
  // saved a row, tombstoned with the row kept. Only the email settings are new here.
  // The other stores wave G first covered are now erased by CAT-9 / CAT-11's erasers
  // listed above. The four host-global operator stores are not erased (a tenant-scoped
  // DSAR must not rewrite host config). env:promotion keeps its actor by design (CAT-9).
  'eraseEmailSettingsSubject',
  // ADR 0464 (2026-12-01, user decision) — the last actor-attributed debt: a chat
  // widget's creator, re-attributed to ERASED_USER_REF with the widget kept serving.
  'eraseChatWidgetConfigSubject',
  // ADR 1257 P1 (#7109, LIF-02) — scheduled email sends: `scheduledBy` and `sendAs`
  // on `email:schedule` become the erased-user tombstone (the row is the org's and
  // stays); the member's `email:test-send` records are deleted. Registered in
  // features/email/scheduledSends.ts; #7109 landed without this entry, which
  // reddened this file's LAYER 1 and LAYER 2 on main 0f9b92f7a.
  'eraseScheduleSubject',
  // ADR 1326 D2 (Campaign Studio FUN-03) — a consented visitor's kept place in a
  // funnel, keyed by consent subject and holding the visitor key: deleted.
  // Registered in features/funnels/funnelVisits.ts.
  'eraseFunnelVisitSubject',
]);

/**
 * ADR 1182 P4b (the derivation) — the manifest erasers that NO catalog declaration
 * names, each with the reason. `test/subject-eraser-manifest.test.ts` holds
 * `EXPECTED_SUBJECT_ERASERS` equal to (the erasers catalog declarations name) ∪ (these),
 * so the hand list above can no longer drift from the catalog in either direction:
 * an eraser a declaration names must be listed, and a listed eraser no declaration
 * names must be here with its reason.
 *
 * Why the runtime list stays literal and is not computed from the catalog: a
 * declaration is registered by the same module that registers its eraser. A module
 * that was never imported would drop both, and a computed list would then expect
 * nothing it could miss, which is the WF-CONS-2 defect (LAYERS 2 and 3 above) this
 * file exists to prevent. So the catalog CHECKS the list; it does not replace it.
 *
 * Nine erase stores that are not catalog collections (SQL tables, object storage,
 * entity-kernel records); three are second erasers over declared stores whose
 * declarations name another eraser or none. When a store here gains a declaration that
 * names its eraser, the test reds until the entry is removed. The test does NOT stop a
 * new residual being added together with a new manifest entry: review each addition.
 * Read 2026-12-26 on `origin/main`.
 */
export const RESIDUAL_SUBJECT_ERASERS: ReadonlyMap<string, string> = new Map([
  ['eraseAnalyticsFilesSubject', 'rewrites exported analytics Parquet files in object storage (analyticsExporter.ts), which are files, not a catalog collection'],
  ['eraseAnalyticsOutboxSubject', 'deletes rows of the SQL table analytics_event_outbox, which is not a KV collection and has no catalog declaration'],
  ['eraseCliLoginSubject', 'deletes approved CLI sign-ins early from devkey:cli-login (declared tenant-only) and devkey:cli-login-usercode (not-subject-keyed): 24-hour scratch stores whose declarations do not name an eraser'],
  ['eraseLeadIntelSubject', 'a second eraser over crm:lead-profile, crm:lead-profile-of and crm:lead-grade, whose declarations name the CRM erasers; it covers a lead subject that is no CRM contact of the tenant'],
  ['eraseNotificationSubject', 'deletes rows of the SQL table notifications, which is not a KV collection and has no catalog declaration'],
  ['eraseProfileKnowledge', 'deletes a Team Portfolio document in kb:document, whose declaration names eraseKbSubject'],
  ['eraseRelayDeliveryLogSubject', 'deletes rows of the SQL table messaging_delivery_log, which is not a KV collection and has no catalog declaration'],
  ['eraseSubjectApplications', 'deletes the subject\'s job-search deals as entity-kernel crm.deal records, which have no catalog declaration (the legacy crm:deal store is tenant-only)'],
  ['eraseSubjectChatPosts', 'redacts the author of rows in the SQL table chat_messages, which is not a KV collection and has no catalog declaration'],
  ['eraseSubjectExportLinks', 'deletes stored subject-export blobs under subject-export/ in object storage, which is not a catalog collection'],
  ['eraseSubjectManagedUsage', 'deletes the per-subject buckets in the SQL tables managed_provider_usage and media_provider_usage, which have no catalog declaration'],
  ['eraseSubjectTickets', 'rewrites entity-kernel ticket records, which have no catalog declaration (the only declared ticket namespace, service-desk:legacy-none, is always empty)'],
]);

/** ADR 1031 P2 — the host manifest plus every composed feature's declared
 *  `hostContributions.subjectErasers` (KickTodo's three). This is the WHOLE
 *  manifest, for every distribution; what one build expects is
 *  `classifySubjectErasers` below. */
export function expectedSubjectErasers(): Set<string> {
  return new Set([...EXPECTED_SUBJECT_ERASERS, ...featureSubjectErasers()]);
}

/**
 * ADR 0586 D6 correction (2026-12-10, ADR 0366) — split the unregistered
 * manifest entries into the two cases an operator must be able to tell apart:
 *
 *  - `excluded`: the build measured that it holds NO module of the eraser's
 *    feature directory (`buildExcluded`, see `subjectEraserExclusions.ts`). No
 *    store of that feature exists in this build. Reported, never counted as
 *    failed.
 *  - `missing`: everything else — host erasers, and any feature with even one
 *    module in the bundle (composed or not, toggled on or off). Its data may
 *    exist and nothing erased it. A typed failure (WF-CONS-2, unchanged).
 *
 * Feature composition and runtime toggles never decide `excluded`: a feature the
 * build does not compose can still have its store pulled in by host code (a
 * seeder, a migration), and a feature an admin switched off still holds the rows
 * it wrote while it was on. Pure, so tests can drive it with any build's list.
 */
export function classifySubjectErasers(input: {
  expected: Iterable<string>;
  buildExcluded: ReadonlySet<string>;
  live: ReadonlySet<string>;
}): { missing: string[]; excluded: string[] } {
  const missing: string[] = [];
  const excluded: string[] = [];
  for (const id of new Set(input.expected)) {
    if (input.live.has(id)) continue;
    if (input.buildExcluded.has(id)) excluded.push(id);
    else missing.push(id);
  }
  return { missing: missing.sort(), excluded: excluded.sort() };
}

/** The classification for THIS build: the whole manifest against the build's
 *  measured exclusion list and the given live eraser ids. */
export function classifySubjectErasersForBuild(
  live: ReadonlySet<string>,
  buildExcluded: ReadonlySet<string> = new Set(BUILD_EXCLUDED_SUBJECT_ERASERS),
): { missing: string[]; excluded: string[] } {
  return classifySubjectErasers({ expected: expectedSubjectErasers(), buildExcluded, live });
}
