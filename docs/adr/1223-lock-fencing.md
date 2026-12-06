# ADR 1223 — A real fence for the tenant operation lock: the write and the generation check in one transaction

Status: Proposed
Date: 2026-12-03
Plan tasks: CON-1 (inventory, recorded here), CON-2, CON-3 (Data A+ plan, WS6)

A lock holder that opts in gets a real fence. Each of its feature-store writes
runs in one database transaction that first reads the lock's generation row
`FOR SHARE` and refuses the write when the generation is no longer the
holder's. The CRM merge opts in. The demo seed does not. A two-OS-process test
on real Postgres pauses a holder with `SIGSTOP` past its TTL and shows its
write is refused; without the fence the same test goes red. Host-only: no wire
change, no RFC. Completes ADR 1173 P4.

## Context

### What exists (measured from code)

- `host/tenantOpLock.ts` `withTenantOpLock(storage, key, ttlMs, fn)` (`:159`):
  a token `<ms>:<uuid>` held by `kvCompareAndSwap` (`:61-80`), renewed every
  `ttlMs / 3` (`:201-210`), released by CAS to a `released` sentinel
  (`:145-152`).
- Every acquisition advances `<key>:generation` by a CAS loop
  (`nextGeneration`, `:90-99`) **before** `fn` runs (`:172`). The file says
  what that number is: "THIS IS NOT A FENCING TOKEN" (`:37-43`). Nothing
  compares it at a write.
- `lease.assertHeld(step)` re-reads the lock row and throws
  `TenantOpLockLostError` (`:192-197`). It is a point-in-time check.
- ADR 1173's second correction (2026-11-28) states the residual race: a holder
  that passes the check and then pauses past the TTL before its write still
  writes. `test/adr1173-lock-fencing.test.ts` case 5 pins it and says it "must
  flip" when a fence lands. ADR 1173 P4 is open.
- `Storage` has single-key CAS only (`kvCompareAndSwap`,
  `storage/storage.ts:2103`). On Postgres it is one guarded `UPDATE` on
  `host_ext_kv` (`storage/postgres/index.ts:4704-4739`); on SQLite one
  synchronous transaction (`storage/sqlite/index.ts:4195-4211`). The lock row,
  the generation row and every `DurableCollection` row live in that one table.

### CON-1 — the inventory

`withTenantOpLock` has **two** callers in `src/`:

| Caller | Key, TTL | Entry points | Class | Writes it protects |
|---|---|---|---|---|
| `features/crm/crmMergeService.ts:352` `underMergeLock` | `crm-merge:<tenant>`, 5 min | `mergeContacts`, `unmergeContacts`, `mergeCompanies`, `unmergeCompanies` (`:368-385`) | ownership / integrity | survivor fill, relinks, key-claim repoint, tombstone, identifier reindex, merge-event row, the cross-feature merge handlers |
| `host/seedLock.ts:45` `withSeedLock` | `demo-seed-lock:<tenant>`, 1 h | `routes/agentOps.ts:207, 239, 267` | other (demo data) | demo seed rows |

No caller is a money path.

### Is a fence worth it? Read from the two callers

**The merge: yes.** The lock exists because single-row CAS could not stop two
merges forming a cycle (`crmMergeService.ts:335-343`). A stale holder
re-creates exactly that:

1. X merges B into S. It passes `assertTenantOpLeaseHeld('crm-merge.contact.tombstone')`
   (`:173`) and its process is paused past 5 minutes.
2. Y takes the lock and merges S into B. S is now a tombstone pointing at B.
3. X resumes and calls `tombstoneContact(B, …, S)`. That function re-reads B,
   sees it live and not a tombstone, and CAS-writes `mergedInto: S`
   (`contactsService.ts:848-860`). The CAS passes: it guards B's row, and the
   fact that makes the write wrong is in S's row.
4. B → S and S → B. Both contacts leave the rolodex.

The merge is re-runnable after a crash ("relink-before-tombstone",
`crmMergeService.ts:8-13`), but it is **not** safe against a second merge
interleaved with it. The same holds for the blind `store.put(sNext)` in
`unmergeRestore` (`contactsService.ts:802`). The cross-feature handlers move
consent records and the email send-log dedupe ledger
(`consent/consentService.ts:795`, `email/emailService.ts:1634`), which the
merge's own comment calls compliance-grade (`crmMergeService.ts:187-194`).

**The seed: no.** A stale seed holder running beside a new one can duplicate
demo rows (`seedLock.ts:4-13`). The TTL is one hour with a heartbeat, a
platform-killed request is dead rather than paused, and the damage is extra
demo data in a workspace the user asked to fill with demo data. Fencing it
would turn each of a seed's thousands of writes into a four-round-trip
transaction on a 4-connection pool. ADR 1173 already recorded that the seed
takes the lease and no checks.

### Boundaries audit

| Concept | Single owner today | This ADR |
|---|---|---|
| The lock, lease, heartbeat, generation | `host/tenantOpLock.ts` | extended in place; no second lock |
| The current lease in async context | `currentTenantOpLease()` (`tenantOpLock.ts:134`) | reused to find the fence; nothing threaded through signatures |
| The fence value | the `<key>:generation` row | reused; no new row, no new counter |
| Feature-store writes | `DurableCollection` in `host/hostExtPersistence.ts` (38 `kv*` write call sites) | one private write helper; the fence is applied there |
| Tenant-stamped transactions | `beginTenantTx` (ADR 1189) | the fenced write opens its transaction through it |
| Two-process Postgres tests | `test/support/appProcess.ts`; `adr0987-…-two-process-postgres-live.test.ts` | same lane (ADR 1200), same shape |
| Lost-lock error and its 409 | `TenantOpLockLostError`; `merge_lock_lost` (`crmMergeService.ts:356-358`) | reused unchanged |

## Decision

### D1 — The fence is the generation row, compared in the write's own transaction

A fenced write is one database transaction:

1. `SELECT v FROM host_ext_kv WHERE k = '<lockKey>:generation' FOR SHARE`
2. if `v` is not the holder's generation: roll back and report `fenced`
3. otherwise run the write (set, delete, compare-and-swap or
   compare-and-delete), then commit.

Why this is a fence and `assertHeld` is not: a new holder cannot start work
until `nextGeneration` has committed its `UPDATE` of that row
(`tenantOpLock.ts:172`). That `UPDATE` and the `FOR SHARE` read conflict. So
either the old holder's transaction commits first, and its write is ordered
before everything the new holder reads; or it reads the new generation and
writes nothing. There is no third order. No clock is involved.

### D2 — One new storage method

`Storage.kvFenced(fence, op)`, optional on the interface, implemented by both
adapters and placed on the port that owns `kvCompareAndSwap`
(`storage/ports.ts:159`):

```ts
kvFenced?(
  fence: { key: string; expected: string },
  op:
    | { kind: 'set'; key: string; value: string; meta?: KvWriteMeta }
    | { kind: 'delete'; key: string }
    | { kind: 'cas'; key: string; expected: string | null; next: string; meta?: KvWriteMeta; expectedVersion?: number }
    | { kind: 'cad'; key: string; expected: string; expectedVersion?: number },
): Promise<{ fenced: true } | { fenced: false; result: boolean | { swapped: boolean; actual: string | null } }>;
```

- **Postgres:** `pool.connect()`, `beginTenantTx(client, 'kvFenced')`, the
  `FOR SHARE` read, then the same SQL text the unfenced method runs. Four
  round trips where an unfenced write is one. Only writes made under a fenced
  lock pay it.
- **SQLite:** one `db.transaction` that reads the generation row and runs the
  write. Same contract, so the storage contract suite (ADR 1200 SEC-7) covers
  both adapters with one set of cases.
- A backend without `kvFenced` (an operator's own adapter) makes a fenced lock
  fall back to today's re-check and log `tenant_op_lock_fence_unsupported`
  once per process. It never fails the operation.

### D3 — Fencing is opt-in per lock, and applied at the feature-store choke

`withTenantOpLock(storage, key, ttlMs, fn, { fenced: true, tenantId })`.

- The lease gains `fenced: boolean` and `open: boolean`.
- `DurableCollection`'s writes go through one private helper in
  `hostExtPersistence.ts`. When `currentTenantOpLease()` returns a lease that
  is `fenced` and `open`, the helper calls `kvFenced` with
  `{ key: lease.key + ':generation', expected: String(lease.generation) }`.
  Otherwise it calls the plain method, exactly as today. A ratchet test
  refuses a direct `requireStorage().kv{Set,Delete,CompareAndSwap,CompareAndDelete}`
  in that file outside the helper.
- So every feature-store write made anywhere under the merge lock is fenced,
  including the cross-feature handlers, with no handler changed. This answers
  ADR 1173's objection that a fence on the survivor row "would cover one of
  the merge's ~20 stores": the fence is on the write path all of them share.
- `underMergeLock` passes `{ fenced: true, tenantId }`. `withSeedLock` does
  not (Context).
- **The lease closes at release.** `open` is set false in the `finally`
  (`tenantOpLock.ts:214`). `AsyncLocalStorage` also reaches work the locked
  function started and did not await (an event subscriber, a detached
  promise). Such a write after release is not part of the operation and is not
  fenced. Without this rule, background work started under one merge would be
  refused as soon as the next merge advanced the generation.

Not fenced, stated: writes that do not go through `DurableCollection` (typed
table writes, SQL-table methods on `Storage`, blob writes, `crmMutated`'s
event emission). The merge makes none of the first three today; no typed-table
domain exists yet (ADR 1203). When a domain written under a fenced lock moves
to a typed table, its write takes the same `FOR SHARE` read inside the
transaction it already opens, and that PR adds the case to the two-process
test.

### D4 — What a stale holder's write does

The helper throws `TenantOpLockLostError(key, 'write:<namespace>', generation)`.
Nothing is written. For the merge that is the existing typed 409
`merge_lock_lost`. The operation stops where it is: the merge was already
designed to be left half-done and re-run. It logs `tenant_op_lock_fenced`
(key, namespace, generation; no row id) and counts
`openwop.tenant_op_lock.fenced` through `observability/metrics.ts` `addCount`,
labelled by lock family (`crm-merge`), never by tenant. Data Health shows the
per-process count in a `lock-fence` check: `none` (ok) or `refused` (info: a
refusal is the fence working).

`assertTenantOpLeaseHeld` stays. It stops a holder before it does more reads
and gives the refusal a named step. It is no longer the safety property.

### D5 — The lock and generation rows carry their tenant

With `tenantId` given, the lock row and the generation row are written with
`ns: 'tenant-op-lock'` and `tenant_id` (the ADR 1180 columns). Two reasons:

- Under ADR 1185's row-level security a NULL-tenant `host_ext_kv` row is
  host-only. The fenced transaction runs in the request's tenant scope and
  would not see an unstamped generation row. A missing row reads as `fenced`
  (fail closed), so every merge would be refused.
- Rows stamped with a tenant are in reach of tenant teardown.

Existing rows are stamped on their next acquisition (the `COALESCE` rule of
`kvCompareAndSwap`'s meta). No migration, nothing deleted.

### D6 — Profiles and existing installs

- **Production profile (Postgres, more than one instance):** the fence is the
  property. On by default for new and existing installs: it is code behaviour,
  it changes no stored shape, and it can only refuse a write that today
  corrupts a merge.
- **Evaluation profile (SQLite, one process):** the race needs a thief running
  while the holder is paused. In one process a paused holder means a paused
  process. The fence is implemented for parity and costs one in-process read.
- **Rollback:** `OPENWOP_TENANT_OP_FENCE=off` for one release restores the
  re-check-only behaviour. Read once per process.
- The three recovery tiers do not apply: nothing here depends on backups or HA.

### D7 — The two-process test (CON-3)

`backend/typescript/test/adr1223-lock-fence-two-process-postgres-live.test.ts`,
in the opt-in lane (`npm run ci:pg-live`, ADR 1200), where a skip fails.

Two OS processes share one scratch database. Each runs a small script
(`test/support/lockFenceProcess.ts`) that opens the real Postgres adapter and
a real `DurableCollection`, and talks to the test over IPC.

1. A takes `f:<uuid>` fenced with a 500 ms TTL, passes `assertHeld`, reports
   `checked`, and waits for `go`.
2. The test sends A `SIGSTOP`. Its heartbeat stops with it. This is a real
   paused holder, not a simulated one.
3. After 1.5 s, B takes the lock (a steal, generation + 1), writes row
   `R = 'B'` and reports. B keeps holding.
4. The test sends A `SIGCONT`, then `go`. A writes `R = 'A'`.
5. Assert: A's write threw `TenantOpLockLostError`; `R` is `'B'`; A did not
   release B's lock; the fenced counter in A is 1.

Second case, same file: A is stopped *inside* the window between B's token
steal and B's generation bump (B pauses on an IPC hook between the two). A's
write lands, B then reads `R = 'A'` before it writes. This pins the "ordered
before" half of D1.

Sabotages that must turn case 1 red: `OPENWOP_TENANT_OP_FENCE=off` in A
(`R` becomes `'A'`); dropping `FOR SHARE` from the adapter's read (the race
re-opens under a tight loop variant, 200 rounds).

A third, in-process case on the same lane drives the real `mergeContacts`: a
storage wrapper advances the generation right after the tombstone re-check
returns. The tombstone is refused, the source stays live, the route answers
409 `merge_lock_lost`, and re-running the merge completes. A fourth runs the
cycle from Context and asserts no contact points at a tombstone that points
back.

## Alternatives weighed

- **Keep the re-check, add no fence; declare the merge idempotent.** Rejected
  from the code: the tombstone CAS guards the wrong row (Context, step 3). The
  residual window is a pause of a full TTL, which is rare, and the result is
  two customers' records and consent state merged into a cycle.
- **A fence column on each protected row** (`mergeGeneration`, compared in the
  row's CAS). Rejected, as ADR 1173 did: it guards rows that carry the column,
  and the wrong-making fact is in another row. It also needs every one of
  about 20 stores to add the field.
- **Postgres advisory lock held for the whole merge.** Rejected (ADR 1173):
  session-bound, lost when a pooled connection is recycled, absent on SQLite
  and pg-mem, and it pins one of four pool connections for up to five minutes.
- **One database transaction around the whole merge.** Rejected: the merge
  fans out to handlers in other features over minutes; `Storage` has no
  caller-held transaction, and a transaction that long holds a pool connection
  and row locks across feature code.
- **Fence every lock, seed included.** Rejected: four round trips per seed
  write for no integrity gain (Context).

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Rollback |
|---|---|---|---|
| P1 | `Storage.kvFenced` on both adapters and the memory store; contract cases | storage contract suite: matching generation writes, stale generation writes nothing, missing generation row is `fenced`. Sabotage: skip the comparison → the stale case writes | revert; nothing calls it yet |
| P2 | The write helper in `hostExtPersistence.ts`, the ratchet, `fenced`/`open` on the lease, D5 stamping, metric and log | `adr1173-lock-fencing.test.ts` case 5 **flipped**: the paused holder's collection write is refused. New: a write after release is not fenced; an unfenced lock writes as before. Sabotage: helper ignores the lease → case 5 red | `OPENWOP_TENANT_OP_FENCE=off` |
| P3 | `underMergeLock` opts in; merge-level cases (D7, third and fourth) | the cycle case. Sabotage: drop `{ fenced: true }` → the cycle forms | the flag |
| P4 | The two-process Postgres test (D7) | as D7. **Needs the opt-in lane**: it is not in `npm run ci` until Postgres is on every gate machine (ADR 1200) | — |
| P5 | Data Health `lock-fence` check, four locales | page test for both codes | revert |

No phase is blocked on production data, time or spend.

## A+ exit test

From the plan, corrected:

- CON-3 passes for the one ownership caller (the CRM merge). There are no
  money callers (CON-1). The plan's "every money and ownership caller" is one
  caller.
- The two-process test is red with `OPENWOP_TENANT_OP_FENCE=off`, shown once
  and recorded in the test header.
- `adr1173-lock-fencing.test.ts` case 5 asserts refusal.
- Fencing refusals are counted (`openwop.tenant_op_lock.fenced`).
- The seed lock is listed as deliberately unfenced, with its reason, in
  `tenantOpLock.ts`'s file doc.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | Host infrastructure: `host/tenantOpLock.ts`, `host/hostExtPersistence.ts`, both storage adapters. One consumer: `features/crm` |
| Toggle or flag | No feature toggle. `OPENWOP_TENANT_OP_FENCE=off` (one release) |
| Workflow / node pack / agent pack / chat | None — host infrastructure. The merge is reachable from chat through its existing tools; their behaviour changes only by a 409 that already exists |
| Public surface | None new. `merge_lock_lost` (409) is existing |
| RBAC + tenant isolation | No new route. The fence row is tenant-stamped (D5) so the fenced read works under ADR 1185 policies; a missing row fails closed |
| Replay / fork safety | Not run state. No event, no run row |
| Frontend | Data Health `lock-fence` check through the existing page and `ui/` primitives. No chat UI |

## RFC verdict

Host-extension only. `kvFenced` is a storage-adapter method, not a protocol
surface. No RFC.

## Plan-vs-architecture corrections

- **"Each write under the lock checks that the token is still current"
  (CON-2).** A check before a write is what ADR 1173 already has, and ADR 1173
  itself records that it is not a fence. The decision is a comparison inside
  the write's transaction.
- **"CON-3 passes for every money and ownership caller."** The inventory is
  two callers, none money, one ownership-class.
- **ADR 1173 said a fence "needs a store-side comparison or a multi-key
  transaction" and that `Storage` cannot make a write conditional on the lock
  key.** True of the interface as it was. The lock rows and the feature-store
  rows are in one table, so a two-statement transaction in the adapter is
  enough. No general multi-key transaction API is added.

## Amendments this ADR makes

- **ADR 1173, § "What P1 does not do yet", the P4 bullet.** Add:

  > **CORRECTED 2026-12-03 (ADR 1223):** P4 is decided in ADR 1223. The fence
  > is not a per-store "last generation": it is a `FOR SHARE` read of the
  > `<key>:generation` row inside the same transaction as each feature-store
  > write (`Storage.kvFenced`), applied in `hostExtPersistence.ts` for a lease
  > that opted in. The CRM merge opts in; the demo seed does not.

- **ADR 1173, the 2026-11-28 correction, "The residual race, stated".** Add:

  > **CORRECTED 2026-12-03 (ADR 1223):** closed for writes made through
  > `DurableCollection` under a fenced lock once ADR 1223 P3 lands. Test case 5
  > flips in ADR 1223 P2. Writes outside `DurableCollection` stay unfenced and
  > are listed in ADR 1223 D3.

## Open questions

- [ ] Does pg-mem accept `SELECT … FOR SHARE`? The Postgres adapter already
      has 13 `FOR UPDATE` / `FOR SHARE` sites, so it is assumed yes. Not run
      (no tests during the gate). If not, the pg-mem path omits the clause: it
      is one process, so the row lock does nothing there.
- [ ] Are `crm-merge:<tenant>` and `demo-seed-lock:<tenant>` rows removed by
      tenant teardown today? I found no reference to them outside the lock
      code, so I assume they are left behind. D5's stamp puts new ones in
      teardown's reach; the ADR 1191 catalog walk should confirm.
- [ ] The number of feature-store writes in one merge is **unknown — not
      measured**. Each costs three extra round trips when fenced. P3 records
      the count for a merge with 100 relinked rows.
- Assumption: every write the merge and its handlers make goes through
  `DurableCollection`. I read the merge service and the handler registrations
  (`consent`, `campaign-journeys`, `email`), not each handler body.
