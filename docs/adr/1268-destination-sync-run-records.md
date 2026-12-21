# ADR 1268 — Destination-sync run records and an enabled/disabled sync state

**Status:** Accepted (2026-12-19, user). P1–P3 built behind the default-off sub-flag `destination-sync.run-records`; P4 (the admin UI reads the route) follows in its own PR.

> **DECIDED 2026-12-19 (user, release manager session 2b):** option **C** (a small run row at each write point, linked to the workflow run where there is one) **plus the enabled flag**, both behind a **default-off sub-flag** of the `destination-sync` toggle. Build it. The original Proposed text is kept below as the reasoning trail; the decision record, with the answers to the open questions and what the build changed, is in § "Decision record (2026-12-20)" at the end.
**Date:** 2026-12-19
**Depends on:** ADR 0266 (CDP-D destination-sync hub; this is its §5, planned and never built), ADR 0292 (governed warehouse load), ADR 0289 (openwop-host onward sync), ADR 1024 (destination-sync access predicate, erasure reach), ADR 1169 P2 (`declareCollection` data catalog), ADR 1185 (ISO-10 cross-tenant route census)
**RFC gate:** none. Host-extension routes under `/host/openwop-app/*` and host storage only; no wire change.

## Why this exists

ADR 0266 §5 said: "Persist per-sync-run records → a runs table with per-record failure drill-down + a replay/retry action." It was never built. The admin UI in PR #7121 (`/destination-sync`) shows a "run history isn't recorded yet" card because there is nothing to read.

Measured on `origin/main` (`6fd507557c`):

- **A sync runs from four places, and none of them records a run against the sync:**
  1. the chat run tool `openwop:destination-sync.run` (`agentTools.ts` `runRunTool`);
  2. the governed `warehouseLoad` verb (`warehouseLoadService.ts`), reached from the chat tool and from the `feature.destination-sync.nodes` warehouse-load node. It leaves a log line `destination_sync_warehouse_load` (chat path only, `agentTools.ts:216`), plus an approval row when gated (`cdp:warehouse-load-approval`);
  3. the onward-sync workflow `openwop-app.cdp.sync-to-openwop-host` (`onwardSyncWorkflow.ts`). The sync id sits in the run's `inputs`. The chat path also stamps `metadata.destinationSync`, but a run started directly (`POST /runs`) does not. The brief records that run inputs are hidden from non-admins; this ADR did not re-verify that;
  4. `POST …/syncs/:id/advance` (`routes.ts:147`), which moves the cursor after an operator's own send.
- **Webhook, CRM and ESP syncs** egress through operators' own workflows (`prepare` → their own http/connector nodes). Those runs carry no link back to a sync.
- **`updatedAt` is not last-run state.** `updateDestinationSync` and `advanceCursor` both set it (`destinationSyncService.ts:416, :430`), so a config edit looks like a run.
- **There is no enabled flag.** `DestinationSync` (`destinationSyncService.ts:27`) has none; the only off switches are the tenant toggle and, for the warehouse, `actionPolicyOf('warehouse.load') = disabled`.

Constraints any option must meet:

- **ISO-10:** the uncovered-route allowlist is at 1440 against a shrink-only ceiling of 1441 (`test/adr1185-iso10-cross-tenant-routes.test.ts:1082`). A new by-id read route must be covered by a two-tenant isolation case, not allowlisted.
- **Test-file cap:** `check-test-admission` reports `Cap 5260 (0 free)`. New assertions go into existing test files as cases.
- **Data classification:** a run record can carry tenant data (record counts, per-record errors, possibly subject keys). Its collection must be declared with an owner, `pii`, `erasure` and `retention` in the data catalog, and included in tenant export.

## Options

### A. A dedicated run-record store

A new `cdp:destination-sync-run` collection (`DurableCollection`, tenant-indexed), one row per run:
`{ runRecordId, tenantId, syncId, source: 'chat' | 'warehouse-load' | 'onward-workflow' | 'advance', status, startedAt, finishedAt?, counts: { prepared, loaded, failed, dropped }, workflowRunId?, approvalId?, error?: { code } }`.

- **Pros:** covers all four sources, including the warehouse load and `advance`, which have no workflow run. One cheap tenant + sync read. Last-run state comes from the newest row, not from `updatedAt`.
- **Cons:** a second record of runs that also live in the run store; writes at four sites; a new collection to classify, retain, erase and export.

### B. Derive runs from the run store through a sync-id run tag

Stamp `metadata.destinationSync = { syncId, destinationKind }` on every workflow run that serves a sync (the chat path already does), then list runs by that tag. Precedent: the campaign run tag (`host/campaignRefs.ts` `CAMPAIGN_RUN_TAG_KEY`).

- **Pros:** no new store. Run status, replay and fork come from the executor, as ADR 0266 §5 wanted.
- **Cons:** covers only sources that are workflow runs. A warehouse load from chat, and `advance`, are not runs. This ADR found no run-store query by metadata key, so a list would need one per storage adapter (or a scan). Operators' own webhook/CRM/ESP workflows stay untagged unless they opt in.

### C. Both (A as the index, B for drill-down)

Store A's small row at each write point. When a workflow run exists, the row carries `workflowRunId` and the UI links to that run for per-node detail and replay. No metadata query is needed, since the row holds the run id.

## Recommendation

**Option C.** A alone duplicates detail the run already has; B alone cannot see two of the four sources and needs a new storage query. C keeps the record small (counts and codes, no record bodies), links to the run for detail, and needs no adapter change.

## Design under the recommendation

**Write points.** One helper, `recordSyncRun(tenantId, syncId, entry)`, called at:

1. `runRunTool`: openwop-host branch after `startWorkflowRun` (status `started`, `workflowRunId`); warehouse branch with the `warehouseLoad` result.
2. `warehouseLoad` itself, so the node path records too. Then the chat tool must not record a second time.
3. `advance`: status `advanced`, the new cursor (a cursor value is a watermark, not subject data).
4. The onward workflow's final state: a terminal-run hook keyed on `metadata.destinationSync`, or a closing step in the chain pack. Open question 3.

A recorder failure is logged and never fails the sync. That is the existing `moveSlotTo` posture.

**Read route.** `GET /host/openwop-app/destination-sync/syncs/:id/runs?limit=` behind the existing `requireRead` (toggle + ADR 0419 entitlement + `workspace:read`). If a chat read tool is added, it runs the same predicate through `toolGate(scope, 'workspace:read')` and fails empty. The route gets a two-tenant case in the ISO-10 suite (an added case, not a new file), and is not allowlisted.

**Retention.** Proposed: keep the newest N per sync (default 100) and drop rows older than 90 days, whichever is fewer. Deleting a sync deletes its run rows.

**Erasure and export.** Rows hold counts, codes and ids, never record bodies or subject keys (`pii: []`). Per-record error drill-down that names subjects is out of scope here; adding it would make the collection subject-keyed and erasure-reachable (ADR 1024). Declared as `erasure: 'not-subject-keyed'` with the retention above; included in tenant export and tenant deletion like `cdp:destination-sync`.

### Enabled/disabled state (independent of A/B/C)

Add an optional `enabled?: boolean` to `DestinationSync`. Absent means enabled, so existing rows keep running. When `enabled === false`:

- `prepare` and `advance` refuse with a typed `sync_disabled` (409);
- `warehouseLoad` returns `{ status: 'disabled' }` before the gate, the same shape as the policy refusal;
- the `prepare-onward` node (`buildOnwardEnvelopes`) refuses, so the onward workflow cannot run a disabled sync;
- the chat run tool returns `sync_disabled`; `list` shows the flag.

A disabled sync can still be edited, dry-run and read. Toggling `enabled` is a PATCH under `requireWrite`, and does not change `updatedAt` semantics further than today's edits do.

### Default-off for production

Both parts ship behind a sub-flag of the `destination-sync` toggle, default **off** on production. While off, writes are skipped and the read route returns 404 like the toggle-off path. The `enabled` field is honoured only when the flag is on, so a stored `false` never surprises a tenant before it can see the switch.

## Phased plan

1. **P0:** user decision on the open questions below; status → Accepted.
2. **P1:** `enabled` flag + refusals at prepare, advance, warehouse load, `prepare-onward` and the chat tool; cases in the existing destination-sync test files.
3. **P2:** run-record collection + catalog declaration + `recordSyncRun` at the chat, warehouse and advance sites; retention sweep.
4. **P3:** read route + ISO-10 two-tenant case; onward-workflow terminal write.
5. **P4:** PR #7121's card reads the route; enable on production by the user's decision.

## Open questions (recommendation first)

- [x] **1. Store shape:** A, B or **C (recommended)**.
- [x] **2. Enabled flag:** ship it (**recommended**, small, and the UI needs a pause switch) or leave the toggle + warehouse policy as the only off switches.
- [x] **3. Onward-workflow terminal write:** a host terminal-run hook keyed on `metadata.destinationSync` (**recommended**; needs the direct `POST /runs` path to stamp the tag too) or a closing step in the chain pack.
- [x] **4. Retention:** newest 100 per sync, 90 days (**recommended**), or another bound.
- [x] **5. Per-record failure drill-down:** defer (**recommended**). It would hold subject keys and needs erasure reach.
- [x] **6. Operators' own webhook/CRM/ESP workflows:** record only through `advance` (**recommended**), or add an opt-in tag they set in their workflow.
- [x] **7. Production default:** off behind a sub-flag (**recommended**) until the user turns it on.

## Consequences

If accepted as recommended, the admin UI gets real last-run state and a history that covers every source the host owns. Operator-owned egress stays visible only through `advance`. The cost is one small classified collection, one route with an isolation case, and four write calls.

## Decision record (2026-12-20)

**DECIDED 2026-12-19 (user):** option C + the enabled flag, both behind a default-off sub-flag. Every open question took its recommended answer:

| Q | Answer | As built |
| --- | --- | --- |
| 1 | C | `cdp:destination-sync-run` (`syncRunRecords.ts`), one row per run, `workflowRunId` when a workflow run exists. |
| 2 | ship it | `DestinationSync.enabled?: boolean`; absent = enabled. |
| 3 | terminal-run hook | `onAnyRunTerminal('destination-sync-run-records', …)`. See correction (a). |
| 4 | newest 100 per sync, 90 days | Both enforced on every write; a kv age-out (`cdp:destination-sync-run`, 90 days on `startedAt`) covers a sync that stops running. |
| 5 | defer | No record bodies, no subject keys: `pii: []`, `erasure: 'not-subject-keyed'`. |
| 6 | record through `advance` only | `advance` (route and workflow verb) writes an `advanced` row with the new cursor. |
| 7 | off behind a sub-flag | `destination-sync.run-records`, `status: 'off'`, bucket `tenant`, AND-ed with `destination-sync` in code (ADR 0941 D5). Nothing is on in production until the user turns it on. **DECIDED 2026-12-20 (user): the sub-flag stays OFF in production for now.** |

**Corrections the build made to the design above** (conservative choices where the ADR was silent; none is a product call):

- **(a) Q3 without a run tag.** The ADR said the hook "needs the direct `POST /runs` path to stamp the tag too". The hook instead reads the run's own `inputs.syncId` under the run's own tenant: the onward workflow always carries `syncId` in its inputs, so a run started directly needs no change to the generic runs route. It writes into a row that already exists for the run (the chat tool or `prepareOnward` wrote it), or creates one only for the stock onward workflow id, and only when the sync is the run tenant's own.
- **(b) No `dropped` count on a row.** The read route is `workspace:read`, and ADR 1024 / grade-code L2 keep that count from readers (it tells them which subjects were erased; the surface `prepare` drops it for the same reason). Rows carry `prepared`, `loaded` and `failed` only.
- **(c) Codes, never provider text.** A warehouse insert error can be a BigQuery message; the row keeps a short code (`errorCode`, anything that is not a plain identifier collapses to `provider_error`).
- **(d) `prepareOnward` writes too.** The onward run's row is keyed by the run id (`wf:<runId>`) and shared by the chat tool (`started`), `prepareOnward` (`prepared`, with the count) and the terminal hook (`completed` / `failed` / `cancelled`). A status never walks back, whatever order the writers land in.
- **(e) The workflow verbs refuse too.** Besides the five points the ADR names, the surface `prepare` and `advance` verbs (the node and workflow forms of the two routes) refuse a paused sync.
- **(f) `PATCH enabled` while the sub-flag is off is 404**, the same shape as the sub-flag's read route, so a stored `false` cannot be set before the tenant can see the switch. A non-boolean `enabled` is 400.
- **(g) The warehouse refusal says why.** `{ status: 'disabled', reason: 'sync_disabled' }` (additive); the node maps it to `sync_disabled`, not `policy_disabled`. A paused sync is refused before the gate, so no approval is minted for it.
- **(h) Legal hold.** The per-write prune skips a tenant under a retention hold; the kv age-out honours the hold already. Deleting a sync deletes its rows whatever the hold (the user deleted the sync).
- **(i) Export classification.** `destination-sync` stays in the export census's NO_BUSINESS_ROWS set (operational state); its reason now names the run records. Tenant teardown reaches the rows through their top-level `tenantId`.
- **(j) Branch forks and redrives re-check the sync (review finding on #7151, 2026-12-20).** The onward workflow is `prepare-onward → egress`. A BRANCH fork taken after `prepare-onward` re-runs `egress` with the body the parent recorded, so neither the pause check nor the ADR 1024 D2.4 erasure drop runs again (both live in `prepare-onward`), and the fork's new run id changes the Idempotency-Key, so the peer does not dedupe the resend. A replay fork and the warehouse path were already safe: the warehouse load re-selects at load time.
  - A new host seam, `registerRunStartGuard` (`host/runInsert.ts`), lets a feature refuse a branch fork or a redrive before its row is written and before the plan is charged. Unlike a run-start contributor it is not fail-soft: a throw is the refusal. Replay forks, fresh runs and sub-workflow children are never guarded.
  - The destination-sync guard (`runStartGuard.ts`) reads the run's own `inputs.syncId` and `inputs.records`. For any workflow whose inputs name a sync of the run's tenant, not only the stock onward workflow, it refuses `409 conflict` with `reason: 'sync_disabled'` when the sync is paused now, and with `reason: 'subject_erased'` when any record's subject is erasure-tombstoned now. The code is the protocol's own `conflict`, as the `:fork` route already uses for `management_run_not_forkable`, so the v2 fork endpoint gains no host-invented code.
  - The pause half follows the sub-flag like every other pause check. The erasure half is not flag-gated: it holds the live ADR 1024 promise.
  - **The erasure half runs first and needs no sync** (review round 2, 2026-12-20). It reads only the run's tenant and `inputs.records`, so it also refuses a branch fork whose sync was deleted since the parent ran. The first version looked the sync up first and returned when it was gone, which let such a fork resend an erased subject's recorded body to the recorded peer URL.
  - **What remains, stated:** the erasure half is conservative. It also refuses a fork whose subject was already erased, and so already dropped, when the parent ran, because the guard cannot see which records the recorded body carried. A fresh sync run re-applies the drop and is the way forward. The **pause** half needs the sync, so a sync deleted since is not checked for a pause. A branch fork past `prepare-onward` of a deleted sync's run, with no erased subject in it, would still resend to the peer URL the parent recorded. That is pre-existing behaviour, not introduced here, and is listed as a follow-up.
  - **CLOSED 2026-12-20 (user decision): a deleted sync refuses too.** A branch fork or redrive of a run whose `inputs.syncId` is a destination-sync id (`dsync:`) that no longer exists in the run's tenant is refused at the same seam: `409 conflict`, `reason: 'sync_deleted'`. Like the erasure half, it is not flag-gated: a deleted sync is not a run-records feature. Only a `dsync:` id counts, so another workflow's unrelated `syncId` input is not caught. Replay forks still run.

**Phases:**

| Phase | What | Where |
| --- | --- | --- |
| P0 | Decision, status → Accepted | this PR |
| P1 | `enabled` + refusals (routes, surface verbs, warehouse load, prepare-onward, chat tool); pack `feature.destination-sync.nodes` 1.2.0 | this PR |
| P2 | Run-record store, catalog declaration, write points, retention | this PR |
| P3 | `GET …/syncs/:id/runs` + the ISO-10 two-tenant case; the terminal hook | this PR |
| P3b | The run-start guard on branch forks and redrives, correction (j) | this PR (review fix) |
| P4 | The `/destination-sync` page's run-history card reads the route; a pause switch | follow-up PR |
