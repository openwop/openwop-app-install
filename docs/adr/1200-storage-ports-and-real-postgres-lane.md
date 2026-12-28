# ADR 1200 — Storage ports, one contract suite, a real-Postgres lane, and the adapter slots (WS15 SEC-5..8)

Status: Accepted (2026-11-30). SEC-6 (the opt-in lane) is implemented in the
PR that carries this ADR (P1 of the Wave 3 remaining-work ruling). SEC-5 P0
(the port type map) is implemented (P8), and SEC-8 is implemented (P12).
SEC-5 P1/P2 and SEC-7 are later PRs that add their decisions here; the ADR
moves to
`implemented` when the last of them lands. Host-only test and gate
tooling: no wire change, no RFC. Data A+ plan WS15.

> **Correction (2026-12-01, P11):** SEC-7 is implemented too (the contract
> suite and its coverage ratchet, § SEC-7 below). SEC-5 P1/P2 and SEC-8 remain.

This ADR was reserved by the first PR that needed it (the lane), so it holds
one decision today. The ports (SEC-5 P0, a type map with no runtime change),
the method-complete contract suite (SEC-7) and the generated slot table
(SEC-8) land as their own sections, each with a correction note if they change
anything below.

## Context

- There are **25** backend test files named `*-postgres-live.test.ts`. Each
  runs against `OPENWOP_PG_TEST_DSN` when it is set, and otherwise either
  falls back to a `postgres:15-alpine` testcontainer or skips.
- The gate (`scripts/ci.sh`) runs the backend suite with
  `OPENWOP_SKIP_TESTCONTAINERS=1` and no `OPENWOP_PG_TEST_DSN`, so **every one
  of the 25 reports skipped in every gate**. A skip reads as a pass. This is
  the H59 class that `ci.sh` already documents for the storage-parity file.
- The opt-in `OPENWOP_CI_LIVE=1` block names five specific files (pgvector,
  pg-sql, opensearch, storage parity, retention lease). None of the 25 is
  among them.
- ADRs 1183, 1185, 1189 and 1190 each record live tests as "written, not
  run". ADR 1185's row-level-security work cannot be tested at all without a
  real Postgres, because pg-mem has no row-level security (ADR 1185 § Phases).
  So this lane is the first dependency of ISO-6, not a late WS15 item (Wave 3
  ruling, finding 7).

## Decision

### SEC-6 — an opt-in real-Postgres lane

`scripts/pg-live-lane.sh` (`npm run ci:pg-live`) runs **every**
`backend/typescript/test/*-postgres-live.test.ts`, found by glob, so a new
file joins the lane without a list to update.

- **One file at a time, each in its own scratch database.** The lane creates
  `<db>_live_<pid>_<n>` beside the database named in `OPENWOP_PG_TEST_DSN`,
  points the file at it, and drops it afterwards. Files that create tables,
  count every row of a table or install triggers cannot see each other's
  state. The named database's data is never touched.
- **The DSN must be able to create databases.** A superuser on a local or
  scratch instance. `adr1185-rls-cost` also needs superuser to create its
  roles.
- **A skip fails the lane.** A file fails when any test fails, when it
  reports zero tests, or when any test is skipped or todo. There is no
  allowlist: a file that cannot run here is fixed or moved out of the glob.
  The lane reads vitest's JSON report for the counts, not its exit code,
  because a fully skipped file exits 0.
- **Each file is told its scratch database's name**
  (`OPENWOP_PG_LIVE_SCRATCH_DB`). `adr1185-rls-cost` refuses any database
  whose name does not start with `openwop_rls`, because it creates and drops
  a schema and roles. It now also accepts the one database the lane made for
  it, and only when the DSN names exactly that database.
- **Opt-in.** `npm run ci` runs it only under `OPENWOP_CI_PG_LIVE=1`, and
  then requires `OPENWOP_PG_TEST_DSN` (it exits rather than skipping).
- `OPENWOP_PG_LIVE_KEEP_DB=1` keeps each scratch database for debugging a red.
  `OPENWOP_PG_LIVE_NICE` sets the nice level (default 10).

**Not decided here: making it required.** That is blocked on Postgres being
provisioned on every gate machine (ADR 1166 D8's build machine). A required
lane that silently skipped for lack of a database would be the H59 defect
again, so the flip comes with the provisioning, and with Tracegate budgeting
the lane's time (plan SEC-6).

> **UPDATED 2026-12-03 (ADR 1225 D3/P6):** the lane's glob (`*-postgres-live`) misses
> `pgvector-live`, `pgvector-hnsw-live`, `pgvector-embedder-identity-live` and
> `kb-pg-lexical-live`, which read their own DSN variables. ADR 1225 P6 adds them to the
> lane's file list and makes them accept `OPENWOP_PG_TEST_DSN`, and adds
> `kb-eval-postgres-live`.

### SEC-5 P0 — the storage port type map

`Storage` has 235 members (`src/storage/storage.ts`) and is imported by
about 250 files. ADR 1185 D7 needs one place per domain where a
tenant-scoped call opens its transaction, so `Storage` is split into
**ports**. P0 names the split and changes nothing else.

- `src/storage/ports.ts` declares `STORAGE_PORT_METHODS`, a map from 20 port
  names to the `Storage` member names each one owns, and one
  `Pick<Storage, …>` type per port (`RunsPort`, `KvPort`, `SecretsPort`,
  `MessagingPort`, `MetersPort`, and the rest). The five ADR 1185 names are
  kept.
- **Every member is in exactly one port.** `ports.ts` does not type-check
  when a `Storage` member is unmapped (`UnmappedStorageMethod` must be
  `never`), and `satisfies` refuses a name that is not a member.
  `test/storage-ports.test.ts` reads the interface's declaration and fails on
  a member mapped twice or a mapped name that is not a member.
- **No runtime change.** Nothing imports `ports.ts`; `Storage`, both adapters
  and every caller are untouched. So it cannot conflict with the open
  adapter work.
- **Partition rule:** a method goes to the port whose tables it reads or
  writes. Methods that do tenant-wide work across many tables (engine
  retention, tenant hard delete and reassignment, the ADR 1165 backfills,
  per-surface row statistics) go to `maintenance`; app metadata, the
  migration lock, the isolation-posture probe and `close` go to `host`.

| Port | Members | Port | Members |
|---|---:|---|---:|
| runs | 15 | secrets | 10 |
| dispatch | 11 | meters | 12 |
| events | 8 | chat | 16 |
| analyticsOutbox | 9 | notifications | 17 |
| interrupts | 9 | agents | 10 |
| webhooks | 13 | messaging | 44 |
| idempotency | 9 | kv | 20 |
| invocations | 9 | pubsub | 2 |
| workspace | 4 | maintenance | 9 |
| audit | 3 | host | 5 |

What the later phases do with it (Wave 3 ruling § 3):

- **P1** (ISO-5a, after the Wave 3 train is on `main`): the Postgres adapter
  gives each port one `scoped`/`host` executor (ADR 1185 D7), one port per
  PR, runs first. A ratchet on `pool.query(` in `storage/postgres/` may only
  shrink.
- **P2** (opportunistic): callers take the port they use instead of
  `Storage`, under a shrink-only ratchet on `Storage` type imports.
- **SEC-7** keys its coverage ratchet on `STORAGE_PORT_METHODS`.

Alternative rejected: splitting the adapter or narrowing callers now. The
Postgres adapter had 57 commits in flight on the train, so any runtime split
would have forced a rebase cascade for no isolation gain until P1.

### First run (2026-11-30, train tip `01f388106`)

PostgreSQL 15.20 (Postgres.app, local, superuser), one file at a time under
`nice -n 19`:

| File | Tests | Result |
|---|---:|---|
| adr0775-p3d-eviction | 1 | pass |
| adr0775-p4-user-agent-cas | 2 | pass |
| adr0868-kv-page | 3 | pass |
| adr0871-storage-growth | 2 | pass |
| adr0987-admission-two-process | 3 | pass |
| adr0987-p4-holding-count | 2 | pass |
| adr0987-q3-admitted-insert | 4 | pass |
| adr0988-host-event-two-process | 6 | pass |
| adr0997-chat-search | 3 | pass |
| adr1163-migration-lock | 3 | pass |
| adr1165-tenant-keys | 10 | pass |
| adr1170-usage-bucket | 2 | pass |
| adr1180-kv-backfill | 8 | pass |
| adr1180-kv-columns | 11 | pass |
| adr1180-kv-json-copy | 17 | pass |
| adr1180-kv-version-cas | 18 | pass |
| adr1180-store-shape | 2 | pass |
| adr1185-rls-cost | 3 | **red on the first run** (2 skipped: the scratch-name guard); pass after the fix above |
| adr1188-delete-engine | 2 | pass |
| adr1189-tenant-tx-context | 7 | pass |
| adr1190-secret-envelope | 1 | pass |
| cc-search-1b-jsonb-writes | 3 | pass |
| fold-bounded-read | 2 | pass |
| issue6133-pubsub-listener | 4 | pass |
| media-index | 5 | pass |

No source bug was found. The one red was a test that could not run inside a
lane, which the skip rule exists to catch: it was reported as a failure, not as
a pass.

### SEC-7 — one method-complete contract suite (with DOC-12's suite half)

Added 2026-12-01 (P11, stacked on P8). One case list, organised by the SEC-5
ports, run on every backend:

- `backend/typescript/test/support/storageContractCases.ts` holds the cases,
  keyed by port (`STORAGE_CONTRACT_CASES`). Each asserts behaviour, not "no
  throw": a round trip read back, tenant isolation where the method is
  tenant-keyed, not-found as null/false/0, and the conditional writes' refusals.
  Every id is unique per case, so the list runs on a shared database, in any
  order, and again on a re-run.

  > **CORRECTED 2026-12-25 (assessment C-4): "a shared database" is overstated.**
  > It holds for re-runs and for any order on a database the list has used
  > before. It does not hold beside a concurrent writer: some cases read or
  > drain host-wide. `countPrunableEngineRows` asserts a before/after delta,
  > and the expired-secret and terminal-run cases drain every tenant's expired
  > or old rows. The SEC-6 lane gives each file its own scratch database for
  > that reason. Run the live file alone against any database you share.
- `test/storage-adapter-parity.test.ts` registers it on SQLite and on pg-mem.
  A case pg-mem cannot run is named in `CONTRACT_PG_MEM_INCOMPAT` with the
  reason, and reports SKIPPED for pg-mem, never passed.
- `test/storage-contract-postgres-live.test.ts` registers the same list on a
  real Postgres (`OPENWOP_PG_TEST_DSN`). The SEC-6 lane globs it in; outside the
  lane it skips with a notice. Nothing is skipped per case there.
- The coverage ratchet (in the parity file) reads the method list from
  `STORAGE_PORT_METHODS` and the calls on the storage under test from the case
  module's AST. Every method is called by a case or listed in the shrink-only
  `STORAGE_CONTRACT_NOT_YET_COVERED` with a reason; the ratchet fails on a
  method that is neither, and on a listed method a case already calls. Only the
  case module counts, so every covered method also runs on real Postgres. The
  older parity cases above it stay where they are (sabotage probes key on their
  titles) and are not counted.

Landed: 77 cases, **236 of 237** `Storage` methods covered. The one listed
method is `close` (each registering file closes its shared storage in
`afterAll`). Results: SQLite 77/77, real Postgres 15.20 77/77 (by hand and
through `scripts/pg-live-lane.sh`), pg-mem 35 run and 42 skipped with reasons.
Witness: deleting the envelope-correlation case reds the ratchet
(`getEnvelopeCorrelation, putEnvelopeCorrelation`), and listing a covered
method (`kvGet`) reds the shrink-only check.

No SQLite/Postgres divergence was found: every case gives the same result on
both. Two contract findings the suite records, in both adapters:

- `kvCompareAndSwap` returns `actual` = the value now stored on a successful
  swap, where its doc comment says "the value observed at the call". The case
  pins the behaviour both adapters share; the doc is what is wrong.
- `MessagingRoutingRuleRecord.workflowId` is optional and `POST
  …/messaging/routing` accepts an agent-only rule, but `workflow_id` is
  `NOT NULL` in both schemas, so an agent-only rule fails to insert on both
  backends. Fixing it needs a migration on each (SQLite rebuilds the table), so
  it is left to its own PR. The case writes a `workflowId`.

  > **Corrected 2026-12-02:** fixed by #6516 (postgres mig 59, sqlite mig 61
  > rebuilds the table); `workflow_id` is now nullable on both backends.

### SEC-8 — the host adapter slot table is generated from the factory

Implemented in P12 of the Wave 3 ruling.

The ARCHITECTURE.md slot table was hand-kept and drifted from
`createHostAdapterSuite` (`src/host/index.ts`) in six rows before a
correction note caught it. It is now generated.

- `backend/typescript/scripts/gen-host-slot-table.mjs` reads the
  `HostAdapterSuite` interface (slot set and group comment), the factory's
  returned object (`throwOnUse('host.x')`, a `createX()` call, or an inline
  object) and, from the TypeScript AST, how many `src/` files read each slot.
  Only a one-line description per slot is hand-written (`SLOT_NOTES`).
- **A slot with no reader must say why it is kept**, and a slot that gains a
  reader must drop that reason; the generator fails otherwise.
  `test/host-slot-table.test.ts` runs it in the backend suite and fails when
  the block in ARCHITECTURE.md differs from the output.
- **Unused slots are labelled, not deleted**, with one exception: the sample
  `secretResolver` slot is deleted. It parsed `OPENWOP_BOOT_SECRETS` into a
  second map that nothing read; the real resolver is `byok/secretResolver.ts`.
  `enterprisePolicyResolver` and `environmentResolver` stay as the
  `peerDependencies` refusal contract (their capabilities are absent from
  `HOST_SATISFIED_CAPS`, so a dependent pack is refused at register time).
  The suite's `connectorInvoker` slot is unread because nodes reach the same
  factory through `host/connectorsAdapter.ts`; it is labelled, not removed.
- Result at P12: 14 slots, 8 with no reader, each with its reason.

The KMS rotation runbook (plan SEC-4, doc half) landed in the same PR, in
DEPLOY.md under step 12. It is not part of this ADR's scope.

## Alternatives considered

- **Add the 25 files to the `OPENWOP_CI_LIVE` block by name.** That block
  needs Docker and network, and a hand-kept list drifts (it already named five
  files and missed 25). Rejected for a glob.
- **One shared scratch database for the whole lane.** Faster, but several
  files count every row of `host_ext_kv` or install a trigger, so the result
  of one file would depend on which files ran before it. Rejected.
- **Treat a skipped test as a pass, as vitest does.** That is the defect
  being closed.

## Consequences

- A machine with a local Postgres can run the whole live set in about two
  minutes (first run: 25 files, about 110 s, most of it the two-process files).
- The lane needs a role that may create databases. It is not suitable for a
  shared or production instance, and its header says so.
- Until the lane is required, a red here is found only by whoever runs it.

## Open questions

- [ ] Provision Postgres on the gate machine and make the lane required
  (with a Tracegate budget). Blocked on ADR 1166 D8.
- [x] SEC-5 P0 section (P8).
- [x] SEC-7 section: the contract suite and its coverage ratchet (P11).
- [x] SEC-8 section (P12).
- [ ] SEC-5 P1/P2 sections (later PRs).
- [x] Agent-only messaging routing rules: `messaging_routing_rules.workflow_id`
  is nullable in both schemas (#6516: postgres mig 59, sqlite mig 61), with an
  agent-only case.
- [x] MSG-2 (2026-12-26): the database now refuses a rule with neither a workflow
  nor an agent. Postgres mig 66 adds `messaging_routing_rules_target` as
  `CHECK (workflow_id IS NOT NULL OR agent_id IS NOT NULL) NOT VALID`; sqlite mig 68
  adds two triggers with the same effect. Existing rows are not checked, and a
  rebuild with a CHECK would abort the boot on any bad row. A contract case covers
  insert and update on SQLite and real Postgres; pg-mem cannot parse `NOT VALID`.
- [x] MSG-2 `VALIDATE CONSTRAINT` (2026-12-26): Postgres mig 67 (`migration-kind: expand`)
  validates the check, but only when no row breaks it. One install's PROBE-28 cannot vouch for
  every install, and a failed VALIDATE would stop the boot. Otherwise the check stays NOT VALID
  and the boot warns. SQLite mig 69 is a no-op (the mig 68 triggers have no validated state),
  kept so the ladders stay in step. Both outcomes are witnessed on real Postgres
  (`storage-contract-postgres-live.test.ts`). PROBE-28 on openwop-dev read 0.
