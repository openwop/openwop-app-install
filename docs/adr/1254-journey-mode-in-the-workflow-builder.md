# ADR 1254 — journey mode in the workflow builder

Status: Accepted (P0, P1 in progress)
Date: 2026-12-18

**Depends on:** ADR 0222 (journeys are workflow chains), ADR 0267 §4 (the journey canvas on the
existing `BuilderCanvas`), ADR 0955 D1/P5 (one owner, no third lane; the `journey` palette group),
ADR 0262 (the CDP graduation bar), ADR 0474 (revision history and publish = pin), ADR 0476/0482 (the
builder's failure and cost heatmap modes), ADR 1121/1133 (who may read a run).

## Context

Journeys already run on the one engine: a journey is an RFC 0013 chain with an `enroll` guard,
eligibility checks, waits and sends (ADR 0222, 0243, 0955). What was missing is the editor. ADR 0267
§4 said "point the journey builder at the existing `BuilderCanvas` — no second canvas", and parked it
behind the CDP-E graduation trigger (ADR 0262). ADR 0955 P5 added a `journey` palette group and kept
the canvas parked.

**User decision, 2026-12-18:** build P0–P1 now, behind the existing `campaign-journeys` toggle (which
stays OFF by default), with no sub-toggle. Graduation still gates turning journeys on for tenants; it
no longer gates building the editor.

The design work is in three reviews (kept with the release manager's notes): the canvas options
review, the Braze Canvas lessons, and the in-flight-version UX review.

## Decision

**Option (d): one builder, with a journey mode, and later a read-only embed.** A workflow is in
journey mode when it holds a `feature.campaign-journeys.nodes.enroll` node AND the
`campaign-journeys` feature resolves enabled for the user. The mode is derived, never stored: no
metadata flag, no sub-toggle. Remove the enroll node and the builder is the plain builder again.

### D1 — Node summaries and the traffic overlay are builder-wide

A summary line on the card and a "here now" count help every workflow, not only journeys. The failure
and cost heatmaps are already builder-wide modes of one slice (`builderStore.failureHeat` /
`failureHeatMode`); a journey-only fourth vocabulary would be a parallel one.

- **Ungated, builder-wide:** the `x-summary` renderer, edge condition labels, the `population`
  overlay mode and its route.
- **Gated by `campaign-journeys` (journey mode only):** the overlay on by default, the Entry panel,
  the version strip and its chip, journey-first palette order, the longest-path footer, and the
  in-flight line before a publish.

### D2 — Waits longer than a day: a feature-pack node, no change upstream

`feature.campaign-journeys.nodes.wait` (≤ 365 days). It suspends through the existing
`ctx.suspend({kind:'duration'|'until'})`, which `mapSuspendKind` turns into a `timer` interrupt;
`executor/timerResume.ts` resumes it from its frozen `createdAt + seconds`, so a fork inherits the
deadline. A FIXED resume key (`journey-wait`) means a re-entry returns the persisted resolution and
never recomputes a deadline (the J955WF-8 lesson). Suspended time does not count against the run
ceiling. `next-send-window` and `send-time` already wait this way.

Rejected: raising `core.flow.wait`'s 86,400 s cap. It sits in the spec-owned `core.openwop.flow` pack;
raising it means an `../openwop` pack release and a re-sync for one host's marketing feature.

### D3 — Wait-for-event-or-timeout (Action Paths): P2b, no RFC expected

The host already resolves its own `timer` interrupts (the sweep). A host event resolving the same
interrupt with a different resume value is the same host behaviour and emits the existing
`interrupt.resolved` shape. It needs an index over open interrupts by `(tenant, eventType,
contactId)` and a refusal on every public resolve lane (the ADR 0942 P4b veto-window precedent,
`routes/interrupts.ts` `sweepTimerResume`). **To confirm in P2b:** that the v2 interrupt doc allows a
host to resolve a `timer` with a non-elapsed value; if it does not, use `external-event` plus a host
deadline. Still no RFC. Its goal-exit use supersedes "early exit".

### D4 — "Test as contact": P2c, after P2b `[SEND]`

The guarantee is structural, not per node: a host-reserved run stamp `metadata.simulation =
{contactId}` settable by one new route only (the `metadata.debug` precedent,
`routes/workflowDebug.ts`); one egress choke `assertNotSimulatedRun(ctx)` in every outbound seam
(email send, `smsSend`, `brokeredFetch`, notification push, CRM writes, enrollment); a ratchet over
the send seams that fails on a new unguarded one (the `adr0877-charge-gate-ratchet` pattern), with a
sabotage witness; and timers that fast-forward through a simulated-clock flag on the interrupt. Its
own section of this ADR when built; not in P0–P1.

### D5 — Entry caps in P3; re-entry windows after graduation

A per-hour or per-day entry cap only removes sends: a safety rail, landing with the P3 publish gate.
A re-entry window adds sends, so it waits for frequency and purpose enforcement to be proven on live
data, which is ADR 0262's graduation bar.

### D6 — Shared sticky notes: in the definition, outside both hashes (builder track B1)

`metadata.customProperties['openwop-app.builder'].notes`, stripped in `host/definitionHash.ts`
`withoutLayout` as ADR 0770 D4 does for `position`: a note edit mints no revision, does not flip
`publishedBehindHead`, and does not trip the ADR 0473 approval pin. Notes never execute; a model
reads them inside the `<UNTRUSTED>` fence. Rejected: a separate store (a second owner of workflow
content). Not in P0–P1.

## In-flight version policy

- **Default: pinned, drain.** A run keeps the revision it started on (ADR 0474) until it finishes.
- **P1 is informational:** counts by version, a version strip, and "142 stay on v3" before a publish.
- **P3:** Stop vN through a shared `stopJourneyRun` (which also closes ADR 0299's deferred box) and a
  version-stop job.
- **P4:** Move to vN+1.
- **Mid-graph redirect is rejected:** it breaks replay (a run's history would no longer match its
  pinned definition), it needs a production start-at-node the engine does not have, and the debug
  run's full-head pin (`routes/workflowDebug.ts`) shows how narrowly that seam is allowed today.
- **The prune gap (P0, §3.0 below):** a pinned revision could be pruned under a waiting contact, who
  then resumed on the HEAD draft. Fixed first, as its own PR.

## Per-step counts

"Here now" in P1, from live runs (non-terminal runs per `current_node_id`). The P1b rollup
(`campaign-journeys:step-daily`) is an **ADR 0082 exception**: a counts-only, no-subject,
day-bucketed store derived from run events, recomputed and overwritten, sealed after D-3, with a stated
age-out (400 days proposed). Precedent: `host/paywallFunnel.ts`. Production run retention is 30 days,
so a 90-day window cannot come from runs.

## Phases

| Phase | Ships | Gate |
|---|---|---|
| **P0** | Prune fix (own PR). `x-summary` (builder-wide) + edge condition labels. Journey `wait` node. Journey mode detection + journey-first palette. Entry panel (triggers, pause or resume entry, effective caps read-only). Longest-path footer. | this ADR |
| **P1** | Population read (pg, sqlite/memory) + route. `population` overlay mode (builder-wide). `publishedAt` + version numbers. Version strip + "N on older versions" chip. The in-flight line before a publish. | this ADR |
| P1b | Daily step rollup (recompute and overwrite, sealed after D-3). Windows 7/30/90/since. Exit reasons. ADR 0082 exception. | own PR |
| P2 | `goal-check` node at step boundaries + Exit panel. | |
| P2b | `wait-for-event` (D3). | |
| P2c | Test as contact (D4). | [SEND] |
| P3 | `journey.publish` approval bound to the revision hash. Breaking-change lint. Publish dialog Let finish / Stop. `stopJourneyRun` + version-stop job. ADR 0299 displacement stop. "Stop journey". Entry caps (D5). Audience-size threshold. | [SEND] |
| P4 | Message metrics, n-way split + winner, read-only embed in Campaign Studio, drill-down, agent read tool, Move to vN+1. | |
| after graduation | Re-entry windows (D5). | ADR 0262 |
| B1 / B2 (builder) | History: author, open read-only, diff. Shared notes (D6). Required-field badges. Tidy-up. "+" on every edge. | independent |

### P0 / P1 — what was built

**§3.0 The prune fix.** Each revision row carries a write-once `publishedAt`
(`markRevisionPublished`: CAS, if absent, never moved). `pruneRevisions` skips every row with it.
Stamped by the promote verb, the environments workflow-pins restore, and a shared-workflow fork that
carries a pin. ADR 0474 §5 carries the correction.

> **Correction (implementation, 2026-12-18): the rollback route stamps nothing.** The build spec named
> "the promote verb and the rollback route". Rollback (ADR 0474) restores content as the new HEAD and
> never moves the publish pin, so stamping there would mark a revision "published" that never was. The
> lanes that DO move the pin (`setPublishedRevision` in the pins domain, the fork's carried pin) were
> missing from the spec and are stamped instead.

**§3.1 `x-summary`.** A node entry's `x-summary` (RFC 0138 `x-` hatch, non-normative) is a template of
at most 120 characters. `nodeCatalogBuilder` serves it as `summary` and resolves
`x-localizations.<tag>.summary` per locale; an invalid template is dropped, never thrown.
`builder/canvas/nodes/nodeSummary.ts` renders it on the card, and returns `null` (no line) when any
placeholder is unresolved, has the wrong shape for its filter, or is itself an unrendered binding
(`{{params.x}}`). Filters: `duration`, `list`, `percent`.

> **Correction (implementation): placeholders are `{{config.k}}` OR `{{inputs.k}}`.** The spec had
> `config.` only and said "read each node's `configSchemaRef`". The journey nodes have no config
> schemas: they read node `inputs` (the shipped chains put `journeyId`, `channel`, `maxSends` there).
> The repo-wide manifest test (`pack-x-summary.test.ts`) checks a `config.` key against the config
> schema and an `inputs.` key against the input schema, or, for a node with none, the `Inputs: { … }`
> list its description documents. Spec-owned `core.openwop.*` packs are not edited here; an
> `../openwop` follow-up should add `x-summary` to the core wait, approval and email nodes.

**§3.2 Edge condition labels.** `truthy x` → "x", `falsy x` → "not x", `eq x v` → "x = v"; any other
condition has no label. An authored edge label wins, and the Pair suggestion's numbered label wins
over both.

**§3.3 The journey `wait` node** (D2). `mode: duration` (60 s to 365 days) or `until`
(`config.timestamp`, or `inputs.until` from an edge for a personalised delay). A past `until` succeeds
at once with `{ waited: false, reason: 'in_past' }`; because a re-entry after a real wait also sees a
past deadline, the node asks the suspend seam (a re-entry returns the persisted resolution; a first
entry's park signal is declined). Pack `feature.campaign-journeys.nodes` 1.11.0.

> **Deferred:** replacing the welcome series' one-day `core.flow.wait` with a three-day journey `wait`.
> It changes the series' timing and its copy ("a follow-up in a day"), so it is a product change, not
> a P0 mechanic. Left for P1b.

**§3.4 Journey mode (FE).** `builder/journey/`: `isJourneyDefinition` and `useJourneyMode` are tiny
and static; `JourneySlots.tsx` is the only door, and its slots render (and `React.lazy`-import) the
Entry panel and the footer only in journey mode, so with the toggle off no journey chunk loads and
nothing fetches. The palette takes an optional `categoryOrder`.

> **Correction (implementation): the Entry panel shows the event type, not a segment name.** A host
> event binding carries only `eventType` and `workflowId`; a `crm.segment.entered` binding names no
> segment, so there is no segment name to show without a binding filter that does not exist.

**§4 P1.** `Storage.countActiveRunsByNode({ tenantId, workflowId, readKeys, cap? })` →
`{ groups, truncated }` — one `GROUP BY` in Postgres (tenant-scoped, through the ADR 1185 scope map);
the same semantics grouped in process for SQLite. Each group carries `readMeta`, the projection of
exactly `RUN_READ_METADATA_KEYS` (`host/runClientAccess.ts`): the keys the run-read decision reads.
`GET /host/openwop-app/workflows/:workflowId/population` applies the SAME decision
(`runClientReader`) to each group's projection, so a client-A member never counts client B's runs.
`version` is the 1-based order of `publishedAt` among the workflow's revisions.

> **Correction (implementation):** the storage method takes `readKeys` (the storage layer does not
> import the host access module) and returns `{ groups, truncated }` rather than a bare array, so the
> cap is reported.

**Index decision.** `idx_runs_workflow (workflow_id)` already serves `WHERE workflow_id = $2`; the
`tenant_id` and `status` predicates filter its rows. No new index until `EXPLAIN` on `ci:pg-live` shows
a sequential scan on a real-sized table; to be recorded here when measured.

### Phase → commit / test ledger

| Phase | PR / commit | Tests |
|---|---|---|
| P0 §3.0 prune fix | (PR A) | `adr1254-keep-published-revisions.test.ts` (B1–B3), `workflow-revisions-routes.test.ts` |
| P0 §3.1–3.4 | (PR B) | `adr1254-node-catalog-x-summary.test.ts` (B4), `pack-x-summary.test.ts` (B5), `adr1254-journey-wait-node.test.ts` (B6); FE `nodeSummary`, `edgeConditionLabel`, `journeyMode`, `JourneyEntryPanel`, `journeyWaits` (F1–F5) |
| P1 | (PR C) | `storageContractCases` (B7), `adr1254-run-read-metadata-keys.test.ts` (B8), `adr1254-population-route.test.ts` (B9); FE F6–F8 |

## No RFC

Nothing here touches the wire:
- an `x-` manifest key is non-normative (RFC 0138);
- the `timer` suspend already exists (ADR 0267);
- `run.cancelled` with a reason already exists (for P3);
- the population route is a host extension under `/host/openwop-app/*`.

## Risks

- **Population read scale.** One `GROUP BY` over a workflow's non-terminal runs, capped at 5,000
  groups; `truncated` is disclosed to the UI.
- **Client leakage.** The per-group decision is only as good as the projection. A key the decision
  reads but `RUN_READ_METADATA_KEYS` lacks would leak counts; the pin test records what the decision
  reads and fails on a missing key, and the route test has a two-clients-one-tenant case with a
  sabotage witness.
- **Bundle.** Journey modules stay out of the entry chunk and the builder chunk (`JourneySlots`
  lazy-imports them); `check-bundle-budget` is the gate. No per-chunk budget override.
- **`x-summary` drift.** A renamed key would make a summary vanish silently; the repo-wide manifest
  test fails instead.
- **The publish gate stays unconsumed until P3.** Journey mode informs; it does not yet require an
  approval to publish a journey, and a displaced journey's run keeps sending until `stopJourneyRun`.

## Open decisions

None for P0–P1. Defaults the user can override:
- P1b retention of the daily rollup: **400 days**.
- P3's stop approval threshold: **100 contacts**.
