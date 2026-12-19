# ADR 1173 — Tenant operation lock: leases, heartbeat and fence; NOTIFY as a pointer

Status: Accepted (2026-11-27). Phase P1 implemented in the PR that carries this
ADR. Data A+ plan Wave 2, WS6.

The per-tenant operation lock (ADR 0837) gives its holder a lease. A heartbeat
renews the lease while the work runs. Each acquisition gets a strictly
increasing fence number. The holder checks it still holds the lock immediately
before each irreversible write. Separately, a host event that is already in the
durable log is announced over Postgres NOTIFY by its sequence number only, never
by its body. Host-only: no wire change, no RFC.

## Context

### The lock

`withTenantOpLock` serializes CRM merges and demo seeds per tenant. Its TTL
handles a holder that was killed. It does not handle a holder that **paused**
past the TTL: a GC pause, a throttled CPU, or a slow network. In that case:

1. the next caller steals the lock;
2. the paused holder wakes up and keeps writing (a merge tombstoning a contact
   the new holder is also merging);
3. the only signal is `tenant_op_lock_lost`, logged at release, after the damage.

The merge lock's TTL is 5 minutes. A merge relinks references across about 20
feature stores, so a slow instance can come close to it.

### NOTIFY

ADR 0973 publishes host events over the storage pub/sub (Postgres
LISTEN/NOTIFY) with the body when it fits under 8,000 bytes, and a log pointer
when it does not. That gives two delivery paths whose ordering differs (a body is
delivered at once, a pointer after a log read), chosen by payload size. It also
means tenant data rides the database notification channel.

## Decision

### D1 — A lease, renewed by a heartbeat

`withTenantOpLock(storage, key, ttlMs, fn)` now calls `fn(lease)`. Existing
callers that take no argument are unchanged.

While `fn` runs, the token is renewed every `ttlMs / 3` by a CAS from the
holder's token to a fresh timestamp with the same holder id. A live holder is
therefore never stolen from, however long it runs. A renew that finds the lock
gone stops renewing.

### D2 — A fence

Each acquisition advances a counter beside the lock (`<key>:fence`) by CAS. The
lease carries the new value, which is strictly greater than every earlier
holder's on every instance. Nothing consumes it yet. It is there for a store
that needs to refuse a stale writer by comparing fences, and it appears in the
`lost` log lines.

### D3 — Check before the write, not after

`lease.assertHeld(step)` re-reads the lock and throws `TenantOpLockLostError`
when the token is no longer this holder's. `assertTenantOpLeaseHeld(step)` does
the same for whatever lease the current async context holds
(AsyncLocalStorage). Deep code can call it without the lease being threaded
through signatures, and it does nothing outside a lock.

`stillHeld` waits for an in-flight renew first. Mid-renew, the stored token is
already the new one while the holder's copy is still the old, which would
otherwise read as lost.

The CRM merge calls it before these steps:

- the survivor fill (its first write);
- the contact tombstone;
- the company tombstone;
- both unmerge restores.

A lost lock becomes a typed 409 (`merge_lock_lost`, with the step).

A holder whose lock was taken never releases the new holder's lock. The release
is still a CAS from its own token (ADR 0837 A2).

### D4 — NOTIFY carries a pointer once the event is logged

When `publishHostEventToStream` has a log sequence (the RFC 0250 log is on and
the append succeeded), it publishes `{tenantId, seq, eventId}` and nothing else,
whatever the body's size. Receivers already read pointer-only messages from the
log, in sequence order. Delivery order no longer depends on payload size, and no
tenant data rides NOTIFY for logged events.

Events without a sequence (ephemeral events, or the log off) keep the old
behaviour.

**Cost:** one indexed log read per logged event per instance, which is the path
oversized events already took.

> **CORRECTED 2026-11-27 (end-of-wave code review, same PR).**
>
> - **The cost, stated:** with N instances, every logged event now costs N
>   indexed log reads, publisher included. Before, a small event was delivered
>   from the notification with no read. On this deploy (one or two instances, a
>   4-connection pool per instance) that is acceptable, and it buys ordering that
>   does not depend on payload size. A busy multi-instance install should watch
>   its pool.
> - **A failed read no longer drops the event silently:** the read is retried
>   once after 200 ms, and a second failure logs
>   `host_event_stream_pointer_unresolved`.
> - **The fence is diagnostic only** until a store compares it (P4). `assertHeld`
>   is a check-then-write, so a holder can pass the check and pause before
>   writing. The heartbeat makes that window short, not zero.

> **CORRECTED 2026-11-28 (grade-workflows P3 + grade-code STO-3, same PR).**
>
> - **D2 is not a fence, so it is no longer called one.** A fencing token is a
>   number the *resource* compares at the write and refuses when it is stale.
>   Nothing here does that: no CRM write compares it, and `Storage` offers only
>   single-key CAS, so a write to a contact, company or relinked row cannot be
>   made conditional on the lock key. Making one store compare it (the survivor
>   row's CAS could carry it) would cover one of the merge's ~20 stores and still
>   leave the tombstone, the relinks and the cross-feature handlers unfenced, so a
>   partial fence was rejected as a misleading half-measure. The counter is now
>   `generation` (`lease.generation`, `TenantOpLockLostError.generation`, the
>   `<key>:generation` row), diagnostic only, and D3 is named for what it is: a
>   **lost-lock re-check**.
> - **The residual race, stated:** a holder that passes `assertHeld` and then
>   pauses past the TTL *before* its write still writes after a new holder took
>   the lock. The re-check stops a holder that lost the lock *before* the check,
>   and the heartbeat keeps a live holder from being stolen from; together they
>   shrink the window to a pause of a whole TTL (5 minutes for the merge lock)
>   landing between one `await` and the next. They do not close it. Closing it
>   needs a store-side comparison (P4) or a multi-key transaction. Pinned by test
>   case 5, which must flip when either lands.
>
>   > **CORRECTED 2026-12-03 (ADR 1223):** closed for writes made through
>   > `DurableCollection` under a fenced lock once ADR 1223 P3 lands. Test case 5 flips in
>   > ADR 1223 P2. Writes outside `DurableCollection` stay unfenced and are listed in
>   > ADR 1223 D3.
>   >
>   > **UPDATED 2026-12-10 (ADR 1223 P2–P4 implemented):** closed. The CRM merge's
>   > lock is fenced, case 5 asserts the refusal, and a two-process test on real
>   > Postgres shows a SIGSTOPped holder's write refused.
>
> - **STO-3 — `stillHeld` reported a false "lost".** It compared the full token,
>   which a renew rotates, and awaited an in-flight renew only if one had
>   *started* before the check. A renew starting after that, whose CAS landed
>   while the check's `kvGet` was in flight, made the stored token the renewed one
>   while the holder's copy was still the old, and a CRM merge aborted partway
>   with `merge_lock_lost`. `stillHeld` now compares the holder id (the token's
>   uuid half, which a renew keeps and every new acquisition mints afresh), as
>   `renew` already did. Test cases 6 and 6b.

## What P1 does not do yet

- Shared rate limits across instances for IP, API key, MCP and channel budgets,
  with a stricter in-process fast path (P2).
- A marker row and its data row written in one transaction in
  `hostExtPersistence.put` (P3).

  > **UPDATED 2026-12-03 (ADR 1220 D5):** not built; superseded by ADR 1180 D3.

- Fence checks inside stores that accept writes from locked operations (P4,
  where a store has a natural place to keep the last generation). Until then
  there is no fencing, only the re-check (see the correction above).

  > **CORRECTED 2026-12-03 (ADR 1223):** P4 is decided in ADR 1223. The fence is not a
  > per-store "last generation": it is a `FOR SHARE` read of the `<key>:generation` row
  > inside the same transaction as each feature-store write (`Storage.kvFenced`), applied
  > in `hostExtPersistence.ts` for a lease that opted in. The CRM merge opts in; the demo
  > seed does not.
  >
  > **UPDATED 2026-12-10:** implemented (ADR 1223 P1–P4).

- The demo seed takes the lease and heartbeat but no pre-write checks. It
  rewrites its own seed rows idempotently, so a second writer is harmless.

## Alternatives weighed

- **Longer TTLs.** Moves the problem instead of solving it, and makes a crashed
  holder block the tenant for longer.
- **Postgres advisory locks.** Session-bound, unavailable on SQLite and pg-mem,
  and they do not survive a pooled connection being recycled.
- **Pass the lease to every function.** The AsyncLocalStorage lookup reaches
  deep code without changing about 20 signatures, and is a no-op outside a lock.

## White-label and existing installs

No migration and no operator action. The `<key>:fence` counter rows are created
on first use.

## Tests

`backend/typescript/test/adr1173-lock-fencing.test.ts` (7 cases):

| Case | What it pins |
|---|---|
| 1 | increasing generations; AsyncLocalStorage visibility |
| 2 | a holder running three TTLs is renewed, not stolen |
| 3 | a lost holder stops before the write and leaves the new lock alone |
| 4 | the NOTIFY payload with and without a sequence |
| 5 | the stated limit: a pause after a passed re-check still writes |
| 6 | STO-3: a renew landing during `stillHeld`'s read still reads as held |
| 6b | a different holder id still reads as lost |

The ADR 0837 lock tests still pass.
