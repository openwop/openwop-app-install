# ADR 0107 — Knowledge sync sources (scheduled diff-sync of external drives → KB)

**Status:** implemented (2026-06-22) — **all phases complete; one-way Google Drive + OneDrive + SharePoint + Dropbox + Box folder→KB sync, scheduled.** Phase 1 `listFolder` (Drive #649 + OneDrive #655), Phase 2 feature-package CRUD (#650), Phase 3 pure diff (#651) + `knowledgeSyncRunner` orchestration + 'Sync now' (#652), Phase 3b the cadence daemon (`knowledgeSyncDaemon.ts` — #656: polls active sources, runs `syncNow` when due, per-source `claimIdempotency` lease for multi-instance safety), Phase 4 built-in `google` provider + `microsoft-graph` Files.Read (#654/#655), Phase 5 the KB-collection 'Add sync' UI (#653), Phase 6 OneDrive via Graph (#655). **Architectural correction (Phase 3b):** the ADR proposed riding ADR-0025's scheduler, but that fires *workflows* (a feature-service node = a signed node pack, the podcasts/insights precedent — disproportionate); Phase 3b is instead a focused cadence daemon in the feature package (the `heartbeat`/`refreshDaemon` class — NOT a parallel job system). Known limits (follow-ons): 'Sync now' runs inline at the 1000-file cap (a prod host enqueues a run); Google Drive binary sync ingests all extractor-supported types (PDF/Office/ODF via the bytes path → extractTextFromBytes, 2026-06-23); OneDrive/SharePoint binary ingests too (2026-06-23) via @microsoft.graph.downloadUrl fetched un-credentialed through the existing webhookEgressGuard SSRF guard — private-IP block + the pinned dispatcher re-validates each redirect hop, ~~https-only~~ **(hop 1 only — see the correction note below; struck 2026-08-24 at the feature-31 closeout, `KSC-8`)**, 32MB cap; the UI accepts a pasted Google Drive folder URL (server normalizes via `extractDriveFolderId` → bare id, reject-on-unparseable; OneDrive keeps the raw item id) — implemented 2026-06-22; a richer folder *browser* picker remains a follow-on. · **Addition 2026-12-22: accepted, phases open** (notion source)
**Date:** 2026-06-22
**Toggle:** `knowledge-sync` · default **OFF** · `bucketUnit: tenant` (a B2B data-pipeline surface). The sync *plumbing* is feature-gated; an individual sync still requires a live Connection + write access to the target collection.
**Surface:** host-extension `/v1/host/openwop-app/knowledge-sync/*` (non-normative) — a `SyncSource` config entity + ~~a scheduled diff-sync **executor run**~~ **a scheduled diff-sync procedure that is NOT a run**; the **"Add sync" UI** lives in the KB / project **Sources** surface. No new wire contract.

> **CORRECTION 2026-08-24 (ADR 0605 Tier 7, `KSWF-1`/`KSWF-7`) — this ADR contradicted itself, in the two lines a reader trusts most.** Phase 3b (three lines above, in the status block) explicitly **declined** the workflow lane and chose a focused in-feature cadence daemon; this Surface line, written before that correction and never revisited, still sold the thing Phase 3b declined. The result is an ADR whose header advertises "a scheduled diff-sync **executor run**" for a feature that produces **no run at all** — no `WorkflowDefinition`, no chain pack, no node pack, no `registerWorkflow*` call anywhere in the package, nothing in the tenant ownership index, nothing to replay or fork. Every downstream site that inherited the phrase inherited the error: the boundaries table below ("each tick **enqueues a `knowledge-sync.run` executor run**"), § Net new, § "The sync run", Phase 3, `features/knowledge-sync/{feature,knowledgeSyncService,routes}.ts`, and the user-visible toggle description — **eight sites for one sentence, which is the cost of a wrong header line.** ~~All are corrected as of this date~~ **— CLOSEOUT CORRECTION 2026-08-24: they were not.** Four sites INSIDE THIS FILE still carried the phrase, un-struck and un-annotated, on the merged tree `e3b50b6e8` (#3454): the boundaries table's *Run state* row and its *Binary → text* row (`:37`, `:38` — the row immediately above them WAS corrected, which is how they hid), **§ Decision (`:48`) — the ADR's single most load-bearing sentence, *"a scheduled executor run … the run is the state machine"*** — and Phase 2 (`:91`), which still ended with the *"not yet wired"* sentence ADR 0605 row 2 reports as corrected in `routes.ts`. All four are struck at this closeout. **The lesson is the one this batch keeps re-learning: the sweep was verified by re-reading the claim, not by re-grepping the phrase** — `grep -n 'executor run' docs/adr/0107-*.md` would have returned all four in one line, and the count "eight" was carried forward rather than re-derived; the decision itself is recorded, unchanged, in **ADR 0605 § "The doctrine deviation"** and the residual is filed OPEN as `KSWF-1` (blocked on `WF-KB-10`). Nothing about the runtime changed — only the record.
>
> **Same date, same tier — the *"https-only"* egress claim in the status line ABOVE is imprecise and flatters the code.** It holds for **redirect hop 1 only**. `fetchGuardedBytes` (`host/knowledgeSourceFetch.ts`) checks the scheme once on the URL it is handed, then calls `undiciFetch` with `redirect` unset — the fetch default `'follow'`, up to 20 hops. The pinned dispatcher's **per-hop** revalidation covers the resolved **address** (the private-range guard) and nothing else: not the scheme, not the host denylist. So a `302` to `http://` is followed and the (un-credentialed) body arrives over cleartext on its way into the customer's KB. The status line's other egress claims — private-IP block, no credential on the download, 32 MB cap — are accurate. **Not fixed**: a per-hop scheme check changes what this accepts from a live provider, which is a behaviour change owing a witness, so it is filed OPEN as `KSC-8` rather than slipped into a records tier.
>
> **CLOSEOUT CORRECTION 2026-08-24 (feature-31 closeout) — the strike this note depends on did not exist until now.** ADR 0605 § *Record corrections (Tier 7)* row 4 and `CODEBASE-ASSESSMENT.md` `KSC-8` both state that Tier 7 **struck** the *"https-only"* wording *"at ADR 0107's status line and both `knowledgeSourceFetch.ts` docblocks"*. Measured on the merged tree `e3b50b6e8`: the two code docblocks were corrected (`knowledgeSourceFetch.ts:247` carries `~~https-only~~`; `:298` quotes the superseded text verbatim), and **the ADR 0107 status line was not touched at all** — `git show e3b50b6e8 -- docs/adr/0107-*.md` shows line 3 as unchanged context. The claim `https-only` therefore stood, un-struck and un-annotated at the site, while two records asserted it had been corrected; this note plus the strike above closes the gap. **The transferable part: a correction note placed NEAR a false claim is not a correction OF it** — the reader who greps `https-only` lands on the status line, not on this blockquote, which is precisely why Tier 7's own preamble requires the strikethrough to sit at the site.
**Depends on / composes (all Accepted/implemented — this is assembly, not new infra):**
- **ADR 0024 (Connections / credential broker)** — OAuth + secret broker (`connectionsService`, `oauthFlow`, `refreshDaemon`); provider packs incl. **microsoft365** (OneDrive). Google needs a connection pack. **No new credential store.**
- **ADR 0038 (`knowledgeSourceFetch`)** — already fetches a **Google Drive** doc → `{title,text}` → `kbService.ingestDocument`. Extended here with **folder listing** + a **OneDrive** fetch path. **No new fetch seam.**
- **ADR 0025 (schedules) / the scheduler daemon** — ~~the heartbeat. A sync is a **scheduled executor run**, NOT a new job queue. **No new job runner.**~~ **CORRECTED 2026-08-24 (ADR 0605, `KSWF-1`): this dependency was never taken.** Phase 3b substituted a private timer; a sync is not a run, and `knowledgeSyncDaemon.ts` IS a new job runner, small and feature-local. ADR 0025 is not a dependency of the shipped feature at all.
- **ADR 0034 / RFC 0099 (external-event trigger ingestion)** — the precedent for "external content → KB", incl. the `trigger-ingestion-ssrf` + content-redaction invariants this reuses.
- **ADR 0027 (connected-content-source trust)** — synced content is **untrusted** (fenced at dispatch), exactly like every external source.
- **KB ingest (ADR 0011) + the file-upload extraction (this same change set)** — `ingestDocument({contentBase64,contentType})` extracts text/PDF/DOCX; sync reuses it verbatim. **Stable `documentId`** makes re-ingest a deterministic delete+re-ingest (the diff primitive, ADR 0100).
- **RFC 0076 (SSRF-guarded egress)** — every provider fetch rides the host-mediated guard.

**RFC verdict:** **host assembly over Accepted RFCs (0046 credentials, 0099 ingestion, 0076 egress) + implemented ADRs — NO new RFC.** Folder-listing + diff are host-internal connector ops; nothing touches the openwop wire. (If a future need wants a *normative* "sync source" capability advertised cross-host, that earns an RFC then — not now.)

> **Origin.** Requested: an **"add sync" list** — bind a Google Drive / OneDrive folder to a knowledge base; a heartbeat/scheduled task diffs the external folder and syncs new/changed files into the KB. The boundaries audit (below) shows this is ~90% existing seams.

---

## Context — boundaries audit first (MANDATORY)

The naive build is "a Drive-sync service with its own poller, OAuth, fetch, and ingest." Every one of those already has a single owner here; re-implementing any is the `no-parallel-architecture` violation.

| Concern | Existing owner (file) | How sync reuses it |
|---|---|---|
| External-account auth | Connections (`features/connections/*`, ADR 0024) — OAuth + refresh daemon | The `SyncSource` references a `connectionId`; the fetch resolves the live credential via `resolveConnectionCredential`. No token handling in the sync code. |
| Fetch a Drive file → text | `host/knowledgeSourceFetch.ts` (ADR 0038) — Google Drive doc → `{title,text}` | Extended with `listFolder(connection, folderId)` + a OneDrive (`microsoft365`) fetch case. |
| The poller / heartbeat | ~~The scheduler daemon (ADR 0025)~~ **a bespoke self-rescheduling `setTimeout` in `knowledgeSyncDaemon.ts`** | ~~A `SyncSource` owns a schedule; each tick **enqueues a `knowledge-sync.run` executor run** for due sources. NOT a new queue.~~ **CORRECTED 2026-08-24 (ADR 0605, `KSWF-1`):** this is the one row of this audit that did NOT hold, and the audit's own thesis ("~90% existing seams") is what made it invisible — the exception hid inside a table whose other six rows are correct. Phase 3b declined the scheduler; the tick is a private timer and enqueues nothing. It IS a parallel poller, and the in-repo twin `crm/gmailSyncService.ts` rides `registerJob` → `startWorkflowRun` on the identical `['15m','hourly','daily']` cadence tuple. |
| Run state / retry / cancel | ~~The executor run model~~ **none — there is no run** | ~~The sync run is a normal run — status, retry, replay all ride it.~~ **CORRECTED 2026-08-24 (feature-31 closeout, `KSWF-1`)**: there is no run, so none of status / retry / replay rides one. Retry is the Tier 5 `consecutiveFailures` + `nextAttemptAt` backoff on the `SyncSource` row; there is nothing to replay or fork. This row was missed by Tier 7's own sweep — see the note under § Surface. |
| Binary → text | `kbService` extraction (text/PDF/DOCX, this change set) | ~~The sync run~~ **`runKnowledgeSyncOnce`** calls `ingestDocument({contentBase64,contentType})` — identical to a manual upload. *(**CORRECTED 2026-08-24 (feature-31 closeout, `KSWF-1`)**)* |
| Diff / idempotent re-ingest | KB stable `documentId` (ADR 0100) | `documentId = \`sync:<sourceId>:<externalFileId>\`` → a changed file re-ingests deterministically (delete+re-ingest); a removed file → delete that doc. |
| Trust marking | ADR 0027 | Synced docs are `contentTrust:'untrusted'` (fenced at dispatch). |

**Net new (small):** one `SyncSource` config entity + per-source diff state, ~~the `knowledge-sync.run` workflow~~ **an in-tree runner procedure + a bespoke cadence daemon (ADR 0605 `KSWF-1`, corrected 2026-08-24)** + its REST routes, `listFolder` + OneDrive fetch in `knowledgeSourceFetch`, and the "Add sync" UI in the Sources surface.

---

## Decision

Ship a **`knowledge-sync` feature-package** that binds an external-drive **folder** (via a Connection) to a **target KB collection** (a project's Sources collection, or any KB collection), and ~~a **scheduled executor run**~~ **a daemon-ticked in-process procedure (`runKnowledgeSyncOnce`)** that diffs the folder against per-source state and syncs changes into the KB through the existing ingest+extraction path. Content is untrusted; egress is SSRF-guarded; ~~the run is the state machine~~ **the `SyncSource` ROW is the state machine** *(**CORRECTED 2026-08-24 (feature-31 closeout, `KSWF-1`)**)*.

### Data model — one config entity + per-file diff state

```
SyncSource                          // org-scoped config
  { id, tenantId, orgId,
    connectionId,                   // → ADR 0024 Connection (provider: google | microsoft365)
    provider,                       // 'google' | 'microsoft365' (OneDrive)
    externalFolderId,               // the Drive/OneDrive folder to watch
    collectionId,                   // target KB collection (a project's Sources collection or any KB col)
    cadence,                        // schedule (ADR 0025) — e.g. every 15m / hourly / daily
    status,                         // active | paused | error
    lastSyncedAt?, lastError?,
    runId? }                        // the most recent sync run

SyncFileState                       // per (sourceId, externalFileId) — the diff cursor
  { sourceId, externalFileId,
    documentId,                     // the KB doc id this file maps to (`sync:<sourceId>:<fileId>`)
    revision }                      // etag / modifiedTime last ingested
```

### The sync run (NOT sync)

> **CORRECTED 2026-08-24 (ADR 0605 Tier 7, `KSWF-1`).** The five numbered steps below are an accurate description of what `knowledgeSyncRunner.runKnowledgeSyncOnce` does. Only the framing is false: it is **not** a run, not an executor run, and `knowledge-sync.run` does not exist as an id, a definition, or a registration. Read the steps as a procedure. Two of them have also since changed — step 4 no longer prunes from a listing that could not be proved complete (ADR 0605 Tier 1), and step 5 now persists a per-pass `lastRun` summary (Tier 6).

~~`knowledge-sync.run`~~ `runKnowledgeSyncOnce` (an in-process procedure, daemon-ticked or manual "Sync now"):
1. **list** — `knowledgeSourceFetch.listFolder(connection, externalFolderId)` → `[{fileId, name, mimeType, revision}]` (paginated, capped).
2. **diff** — vs `SyncFileState`: NEW (no state) / CHANGED (revision differs) / DELETED (state exists, file gone).
3. **fetch + ingest** each NEW/CHANGED file → bytes → `ingestDocument({collectionId, title:name, contentBase64, contentType:mimeType, contentTrust:'untrusted', documentId:\`sync:<sourceId>:<fileId>\`})` (extraction reused). Update `SyncFileState.revision`.
4. **prune** — DELETED files → `deleteDocument(documentId)` + drop the state row.
5. record `lastSyncedAt` + per-file outcomes on the `SyncSource`.

Long-running / paginated → the run handles retry + cancel. Cost/rate-limit caps per OQ-3.

### RBAC & isolation
Org-scoped (ADR 0006): managing a `SyncSource` needs `workspace:write` in the collection's org + USE rights on the Connection (ADR 0024 §use-gate). The scheduled run is tenant-trusted (the strategy precedent), scoped to the source's org/collection. Uniform 404 on insufficient scope.

---

## Phased plan

1. **`knowledgeSourceFetch` — folder listing + OneDrive.** Add `listFolder(connection, folderId)` for Google Drive (Files API) + the OneDrive (`microsoft365`/Graph) fetch+list case. SSRF-guarded; size/page caps. — **Google Drive `listFolder` IMPLEMENTED 2026-06-22** (`host/knowledgeSourceFetch.ts`, paginated, `MAX_LIST_FILES`/`MAX_LIST_PAGES` caps per OQ-3, rides the existing `brokeredFetch` SSRF/credential broker; +`test/knowledge-source-list-folder.test.ts`). OneDrive (`microsoft-graph` Files.Read) IMPLEMENTED 2026-06-22 (Phase 6).
2. **Feature-package + REST.** `features/knowledge-sync/`: `SyncSource` CRUD + diff-state store; routes under `/v1/host/openwop-app/knowledge-sync/*` (create/list/get/delete/pause + "Sync now"). Toggle `knowledge-sync` OFF/tenant. — **IMPLEMENTED 2026-06-22** (`features/knowledge-sync/{knowledgeSyncService,routes,feature}.ts`: `SyncSource`+`SyncFileState` tenant/source-prefixed `DurableCollection`s, create/list/get/delete/pause/resume, org-scoped RBAC + toggle gate + uniform-404 IDOR + connection/collection existence validation; +`test/knowledge-sync.test.ts`. ~~"Sync now" + scheduler binding ride the Phase-3 workflow, not yet wired.~~ **CORRECTED 2026-08-24 (feature-31 closeout, `KSWF-1`)**: this is the exact sentence ADR 0605 § Record corrections row 2 says was corrected at `routes.ts:7` — it was, in the CODE, and it survived untouched HERE. "Sync now" is wired (`routes.ts`, `POST /:id/sync`), the cadence is a private timer, and there is no Phase-3 workflow.)
3. ~~**The `knowledge-sync.run` workflow**~~ **The sync procedure `runKnowledgeSyncOnce`** (list → diff → fetch+ingest → prune) ~~+ the scheduler binding (ADR 0025) so each source ticks on its cadence; "Sync now" enqueues the same run~~ **+ the in-feature cadence daemon; "Sync now" calls the same function inline** *(both clauses corrected 2026-08-24, ADR 0605 `KSWF-1`)*. — **IMPLEMENTED 2026-06-22** — (a) the pure `diffFolder` + `syncDocumentId` (NEW/CHANGED/DELETED/UNCHANGED, stable documentId; +10 `knowledge-sync.test.ts` cases); (b) the run orchestration `knowledgeSyncRunner.ts` (`runKnowledgeSyncOnce`/`syncNow`): list→diff→fetch+ingest(untrusted, delete-then-ingest for clean re-ingest)→prune, per-file failure isolation, status/lastSyncedAt/lastError bookkeeping; (c) the `POST …/knowledge-sync/:id/sync` "Sync now" route (workspace:write, IDOR-404). +4 `knowledge-sync-runner.test.ts` cases. ~~**Remaining:** "Sync now" runs INLINE (fine at the 1000-file cap; a production host would enqueue an executor run) and the **scheduler cadence auto-tick** (ADR 0025 binding) is not yet wired — both Phase 3b.~~ **CORRECTED 2026-08-24 (ADR 0605 Tier 7):** the cadence auto-tick shipped in Phase 3b as a private timer, not an ADR 0025 binding — so this "Remaining" note is stale about the *tick* and permanently true about the *run*. "Sync now" still runs inline in the HTTP request across up to `MAX_LIST_FILES` files (`KSU-5`/`KSU-6`, both OPEN).
4. **Google connection pack** (`core.openwop.connections.google`) for Drive OAuth (read-only scope) — microsoft365 exists. — **ALREADY SATISFIED** (verified 2026-06-22): `google` is a BUILTIN provider (`providerRegistry.ts`) with the `drive.readonly` read-scope + `apiHosts:['googleapis.com']`, so the OAuth PKCE flow mints a working read-only Drive connection that `listFolder`/`fetchKnowledgeSource` use. No new pack needed.
5. **"Add sync" UI** in the KB / project **Sources** surface: connect a drive, pick a folder, set cadence; a list of sync sources with last-sync status + "Sync now" + pause/remove. (ADR 0084 correction surfaced Sources in projects — sync lives there.) — **IMPLEMENTED 2026-06-22** (`features/knowledge-sync/{knowledgeSyncClient,KnowledgeSyncPanel}.tsx` + 4-locale i18n; mounted in the KB collection view `KnowledgeBasePage`, self-hiding on a 404 when the toggle is off; lists the collection's sources w/ status + Sync-now/pause/remove + an add form gated on a connected Google account; +4 component tests; FE build gate green). Follow-on: a folder PICKER (v1 takes a raw folder id) + embedding in the project Sources tab specifically.

   > **CORRECTED 2026-08-24 (ADR 0605 Tier 6, `KSU-2`) — "IMPLEMENTED" was true of the list and false of the STATUS, for fourteen months.** This phase promised *"a list of sync sources with **last-sync status**"*, and the "IMPLEMENTED" note then re-described the promise (*"lists the collection's sources w/ status"*) rather than checking it. What shipped was the `status` **enum** chip (`active`/`paused`/`error`). `lastSyncedAt` was fetched from the route, typed on the client, and written by the backend — and **never rendered**, so *"never run"*, *"synced 30 seconds ago"* and *"last succeeded six weeks ago"* were one identical `Active` chip. The component's own docblock repeated the ADR's promise, which is how a claim survives: the record, the type and the comment all agreed with each other and none of them agreed with the DOM.
   >
   > **DELIVERED 2026-08-24, on this branch — not always-having-been.** ADR 0605 Tier 6 renders the last-run line, and goes past the original promise because the original promise was not enough for a feature that deletes: a scheduled pass now **persists** a `lastRun` summary (ingested / pruned / skipped / failed / listing-incomplete), so a deletion performed by the daemon at 3am is durable and readable, where before the only deletion report in the entire product was a four-second auto-dismissing toast that appeared solely on a MANUAL run (`KSU-1`).
   >
   > The folder PICKER named as a follow-on also shipped (Google/OneDrive/Dropbox/Box drill-in; SharePoint keeps raw-id entry). Embedding in the project Sources tab specifically has NOT shipped and remains open.
6. **Tests + docs.** Diff correctness (new/changed/deleted), idempotent re-ingest (stable documentId), untrusted-marking, org-scope/IDOR, SSRF on the fetch path, large-folder pagination cap.

## Alternatives weighed
1. **A bespoke sync daemon + OAuth + fetch.** Rejected — quadruple `no-parallel-architecture` violation (Connections + scheduler + knowledgeSourceFetch + KB ingest already exist).
2. **Webhook/push (Drive change notifications) instead of polling.** A good *future* optimization (Drive `changes.watch`), but adds a public webhook + channel lifecycle. v1 = scheduled diff (simple, works for both providers); push is OQ-4.
3. **Real-time per-file watch.** Out of scope; the heartbeat cadence is the contract.

## Open questions
1. **OQ-1 — Deletion semantics.** Hard-delete the KB doc when the source file is removed, or soft-archive? Propose hard-delete (the KB mirrors the folder) with a per-source "keep on delete" opt-out.

   > **CORRECTED 2026-08-24 (ADR 0605 Tier 7) — say this plainly, because it is the most consequential falsehood in this record: the hard-delete shipped and its own stated mitigation NEVER DID.** `runKnowledgeSyncOnce` calls `kbService.deleteDocument` per pruned row. There is **no** per-source "keep on delete" opt-out: **zero** code hits repo-wide — no field on `SyncSource`, no route parameter, no `PATCH` key (`PATCH …/knowledge-sync/:id` accepts `includeMedia` only), no UI control, no i18n string, no test. The half of the proposal that made hard-delete acceptable was the half that was never built, and because this line lives in *Open questions* it reads to every subsequent reader as a decision still being weighed rather than one already taken irreversibly in production.
   >
   > **Does this batch change that? NO — and it deliberately does not.** ADR 0605 makes the deletion *honest* (disclosed before you bind a collection, confirmed on the media toggle, persisted and rendered after every pass, and refused outright when the folder listing could not be proved complete). It does **not** make the deletion *optional*. A tenant who wants a Drive folder mirrored into a collection that also holds hand-uploaded documents still has no supported way to get one; the drive is the source of truth and hand-uploaded documents in a bound collection are destroyed on the next pass. Filed **OPEN** as `KSU-22` (`docs/steward/UX-ASSESSMENT.md`) — and the honest framing is that OQ-1 is not open, it is **half-decided and shipped**: re-opening it means either building the opt-out or amending the ADR to withdraw it, not "deciding later".
   >
   > Two related lifecycle holes are also OPEN and are the same wound from the other direction: deleting a sync source **orphans** every document it ingested (`KSC-10`), and deleting the KB collection leaves the source `active`, reporting clean `unchanged` passes into a collection that no longer exists (`KSC-11` / `KSWF-12`).
   >
   > **RESOLVED 2026-08-31 (/architect ruling — OQ-1 is CLOSED, not open; the "keep on delete" opt-out is WITHDRAWN, closing `KSU-22`).** Decision: **hard-delete-on-prune is FINAL.** Rationale: a KB collection bound to a source is a one-way **mirror** by design; a per-source retain flag manufactures orphaned, dual-authored state with no coherent cursor semantics (a retained doc either lingers as a permanent DELETED-flagged no-op prune every pass, or is dropped and re-ingested as NEW if the file returns). The shipped ADR 0605 honest-framing set (up-front disclosure, media-toggle confirm, persisted run summary, refuse-on-incomplete-listing) is sufficient mitigation for the ACTUAL destructive surface, which is narrow, gated, and re-syncable.
   >
   > **This note ALSO corrects an over-statement in the two paragraphs above (and in the `pruneWarning` UI copy), which BOTH claim prune "destroys hand-uploaded documents on the next pass" — it does NOT.** Verified on `origin/main`: `diffFolder` derives `toPrune` SOLELY from the source's own `SyncFileState` rows — `knowledgeSyncService.ts:694-696`, `states.filter((s) => !seen.has(s.externalFileId))`. A hand-uploaded document has **no** `SyncFileState` row (only the sync ingest path writes them), so it can **never** enter `toPrune`. The only docs hard-deleted are ones THIS SOURCE synced whose source file is gone from a *proven-complete* listing — and those are re-syncable by restoring the file (deterministic `documentId = sync:<sourceId>:<fileId>`). The genuinely-unserved case — "seed a collection once and keep those docs after their source file is removed" (import-not-mirror) — is an explicit **non-goal**, revisitable as its own ADR if tenant demand appears.
2. **OQ-2 — Folder recursion + filters.** Recurse subfolders? MIME/type filters (only PDFs)? Propose: top-level by default, optional recursion + an extension allowlist.
3. **OQ-3 — Cost / rate-limit / large folders.** A 10k-file folder × frequent cadence is expensive. Propose: per-source file cap + min cadence + incremental pagination across runs; honor provider rate limits.
4. **OQ-4 — Push vs poll.** Drive/Graph change-notification webhooks (lower latency, less egress) as a follow-on once the polling baseline is proven.
5. **OQ-5 — Conflict (edited in both places).** The external drive is the source of truth (one-way sync, drive→KB). A two-way sync is explicitly out of scope.
6. **OQ-6 — Native format extraction.** Google Docs export as text/markdown (existing path); binary Office files via the DOCX/PDF extractor. Spreadsheets/slides → CSV/text export TBD.

## RFC verdict (Step 5)
**Host assembly over Accepted RFCs + implemented ADRs — NO new RFC.** Connections (RFC 0046 credentials), the scheduler, trigger-ingestion (RFC 0099), and SSRF egress (RFC 0076) are all Accepted; folder-listing + diff + the `SyncSource` config are non-normative host extensions under `/v1/host/openwop-app/*`. A new RFC is warranted only if a normative cross-host "sync source" advertisement is later required.

> **Image OCR via a vision LLM (2026-06-23, opt-in):** `extractTextFromBytes` OCRs images (png/jpeg/webp/bmp/tiff/gif) by asking the host MANAGED provider's VISION model to transcribe them (`ocrImageViaLLM` → `dispatchManagedChat`, the in-service pattern `cms/translate.ts` uses) when `OPENWOP_KB_OCR_ENABLED=true` (default OFF — it bills provider tokens, governed by the managed daily usage cap). No local OCR engine (tesseract.js removed). Off ⇒ images 415; a non-vision managed model or provider error ⇒ 422. Replay-safe: every path that reaches it is a non-recorded service op (KB routes + the sync runner); the recorded-run media path (notebooks audio) stays on `ctx.callAI`. Applies to manual upload + drive sync alike. Follow-on: audio/video transcription (the recorded-run `callAI` path) + a vision-provider fallback.

---

## Addition: Notion (Campaign Studio KNO-14)

### What exists

Google Drive, OneDrive, SharePoint, Dropbox and Box sync on a schedule (`SYNC_PROVIDERS`, `knowledgeSyncService.ts:49`), with one guarded fetch module (`host/knowledgeSourceFetch.ts`), a completeness proof on every listing (`SyncFolderListing`, ADR 0605), and per-file diff state. A Notion connection pack exists (`examples/connection-packs/notion/pack.json`): OAuth endpoints and Notion's hosted MCP server, with **no `apiHosts`**. Without `apiHosts` the brokered fetch has no pinned host, so sync cannot use it as it stands.

### Decision

**N1 — Use Notion's REST API through the existing broker.** The pack gains `apiHosts: ["notion.com"]` (a field `connectionPackLoader.ts` already carries) and a patch version bump. The MCP server stays for agents. Sync does not use MCP: it is for outside tools an agent calls, its results are prose for a model, and it offers no proof that a listing is complete. A read-only sync also must not hold a tool that can write.

**N2 — What is a "folder".** The `externalFolderId` is a Notion page id or data source (database) id. Its children are the pages directly under it or the rows in it, not deeper, as for every drive here. The picker (`browseFolders`) lists the pages and databases the connection was given, by name.

**N3 — Listing (`listNotionFolder`).** Follow the cursor until the API says there is no more. `complete: true` only when it said so and every body had its expected array (`listingArray`). A missing cursor, a row with no id, `MAX_LIST_FILES`, or a page limit gives `partialListing`, and nothing is deleted from the collection. **A Notion integration silently omits pages that are no longer shared with it**, which looks the same as a deletion. So for this provider an absent page is confirmed before it is pruned: `GET` the page; only `archived`/`in_trash` counts as deleted. `object_not_found` keeps the document, counts it as `failed`, and shows the closed code `files_not_shared` with "Share these pages with the connection again, or remove them here".

**N4 — Text (`fetchNotionPage`).** Read blocks recursively (depth 8, 2,000 blocks) and convert headings, paragraphs, lists, to-dos, quotes, callouts, code and tables to Markdown, so the structural chunker keeps headings and tables. Database rows put their properties first as "Name: value" lines. Unsupported blocks become `[not imported: <type>]`, and child pages become their title; neither is dropped silently. Over a limit the page fails with a reason; a half page is never stored as whole. Images and files inside pages are not fetched: their URLs expire. `sourceUrl` is the page's own URL. Content is `untrusted`, like all synced text.

**N5 — Changes and rate.** `last_edited_time` is the diff token. It has minute precision, so a page edited in the same minute as the last pass is read again; `upsertDocument`'s unchanged-text check makes that free. A 429 is respected through the existing backoff (`nextAttemptAt`), and a pass stops at its budget and reports `listing_incomplete`.

**N6 — Everything else is unchanged:** toggle `knowledge-sync` (off by default), cadences, creator-access re-check each pass, revoked-connection pause, retention hold, erasure of the creator, collection access (ADR 1285), and `onKnowledgeDocumentChanged` on a changed page.

RFC: none. No new store, toggle, route or tool. Replay: a sync pass is host work, not a run output.

### Phases

| Phase | Scope | Accept when | Tests to extend, and sabotage |
|---|---|---|---|
| P-N1 | `examples/connection-packs/notion/pack.json`; `host/knowledgeSourceFetch.ts` (list, browse, fetch, block converter in `host/notionBlocks.ts`) | Recorded-shape fixtures convert; an unproved listing is `complete: false`; egress to any other host is refused | `knowledge-source-list-folder.test.ts`, `knowledge-source-fetch.test.ts`. Sabotage: return complete with no end marker ⇒ red |
| P-N2 | `SYNC_PROVIDERS`, the confirm-before-prune step, `KnowledgeSyncPanel.tsx` (its own `SYNC_PROVIDERS` set at `:33`), 4 locales, `FEATURES.md` | An unshared page keeps its document; a trashed page is pruned | `knowledge-sync-destructive-diff.test.ts`, `KnowledgeSyncPanel.test.tsx`. Sabotage: prune on `object_not_found` ⇒ red |

### Outside the build

A live Notion connection needs a Notion OAuth app registered by the operator and its client id and secret set host-side. The same is true of a live proof for the five existing providers. Until then the provider reads "not configured" and the tests use recorded shapes. Pin the `Notion-Version` header in one constant, chosen from Notion's documentation when P-N1 is built; do not take it from this text.

### Open question (default chosen)

Sync nested pages? **No.** Top level only, as for every provider here. The picker lets a person add a child page as its own source.
