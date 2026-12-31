# ADR 1388 — Finished runs are kept 180 days and the security log 1 year

Status: Proposed (2026-12-28). Design only: nothing in this ADR is built.
Direction: user decision on question 59, changed the same day: the log's end date depends on a copy outside the database (D8). **A lawyer still has to confirm both periods** and the reason for keeping the
log after an erasure (see "For the lawyer").
Relates to: ADR 0301 (audit chain), 0371 and 1172 (run retention), 0464 §4 (what an erasure leaves), 1165 (the flat log's tenant).
Host-only: no wire change, no RFC.

After a person is erased, their internal id stays in finished runs and in the security log. Both are exempt from
erasure on purpose (ADR 0464 §4): rewriting a finished run breaks forks of it, and rewriting a log entry breaks its
tamper check. The id is a code, but a code that can be linked back to somebody is still personal data. So it may stay
for a stated time, not forever, and the erase screen has to say so.

## What exists today

Read at `11c86cd1d1`.

| Store | Today |
|---|---|
| Finished runs | Deleted whole, with everything under them, `OPENWOP_RUN_RETENTION_DAYS` after they end. Not set: 180 days on an install created on 0.24.0 or later, forever on an older one (ADR 1172). DEPLOY.md documents the live site at 30 days. |
| Hash-chained log (`cdp:audit-chain`) | Permanent. `verifyChain` walks from entry 0, so removing any entry reads as tampering. |
| Flat log (`audit_log`) | Permanent. No tamper check. |
| Erase screen (`eraseConfirmBody`) | Does not mention runs or the log. |

## Decision

### D1 — The periods

| What | Period | Setting |
|---|---|---|
| Finished runs | 180 days after the run ended | `OPENWOP_RUN_RETENTION_DAYS` (exists) |
| Security log, both stores | 365 days after the entry was written, only when switched on and D8 is met | `OPENWOP_AUDIT_RETENTION_DAYS` (new) |

### D2 — Nothing gets shorter without an explicit setting

- **Runs:** no change in code. The live site stays at its own value, and an older install without the setting keeps
  runs forever until its operator sets one.
- **Log:** off by default on every install, new ones too. An operator switches it on by setting the period, 365 being the
  recommended value. Set without what D8 asks for, it removes nothing, and Data Health says why.
- `0` is off. A value that is not a number, or is below 180, removes nothing, and Data Health reports it: a typing
  mistake must not delete evidence.
- Data Health shows the effective value of both and where it comes from. For "forever" it says that an erased person's id stays.

### D3 — The tamper check still works after old entries go

Entries are removed only from the old end, never from the middle, and at most once a day for each tenant:

1. **Check the chain** from the checkpoint to the head, the checkpoint's own record included (below), and compare it with
   the outside copies (D8). If anything is
   wrong, delete nothing and report it in Data Health. Otherwise a removal would delete the evidence of a change, and
   the next check would say "ok".
2. **Finish the last removal.** If the entry at the checkpoint's `throughSeq` still exists, a pass stopped half way:
   delete `fromSeq` to `throughSeq` again, then go on.
3. Find the last entry `N` where it and every entry before it are older than the period. Stop if there is none. `N` must
   be a dated point of the outside copies (D8), so the chain can be compared at exactly that place.
4. **Append** an entry `audit.pruned` with `{ throughSeq: N, throughHash, cutoff }`. It is chained like any other entry.
   `throughHash` is the hash that step 1 computed.
5. **Write the checkpoint** `{ tenantId, fromSeq, throughSeq, throughHash, prunedBySeq }` by compare-and-swap against the
   checkpoint read in step 1, in a collection of its own, declared `permanent` and tenant-indexed like the head: it goes
   with the tenant's other data, and the retention-class sweep skips it. It cannot go on the head row, because an append writes that
   row whole and would drop it. `throughSeq` only ever goes up. **A pass that loses this write deletes nothing**; its
   `audit.pruned` entry stays in the chain and has no effect.
6. **Read the checkpoint again, check its record again, and delete** its range, oldest first, in batches one after the
   other. The entry at `throughSeq` goes last, which is what step 2 relies on.

**No entry is ever deleted on the word of the checkpoint alone.** Somebody who only raised its `throughSeq` would otherwise
make the next pass delete real entries.

The check starts after the checkpoint: the first entry kept must follow `throughHash`. The checkpoint's record, the entry at
`prunedBySeq`, must be an `audit.pruned` entry where:

- its own hash is correct, and `throughSeq` and `throughHash` are those of the checkpoint;
- `cutoff` is at least 180 days before its own time `at`;
- `at` is not later than now and not earlier than the entry before it, with a few minutes allowed for clock differences.

Otherwise the chain is broken. Entries are deleted only after the checkpoint moved, so a check that fails reads the
checkpoint again and starts over if it moved. Without that, a check during a removal raises a false alarm.

**What the check finds**

- A changed or missing entry that is still kept, as today.
- Old entries removed without the record: the first entry kept follows nothing.
- A changed checkpoint: the chained entry disagrees.

**What it does not find by itself.** Today, somebody with write access to the store who removes old entries has to rebuild
every later hash, and a head that was saved elsewhere shows it. With a checkpoint they could append one `audit.pruned`
entry with a false `cutoff`, write the checkpoint and delete recent entries. The chain alone cannot show that. The outside
copies do, which is why nothing is removed without them (D8).

A gap between `cutoff` and the first entry kept is not proof: a quiet tenant has one too. The page and the export show both dates.

### D4 — What has to change with it

| Place | Change |
|---|---|
| `ensureGenesis` | It refuses when there is no head and either a checkpoint exists, or the tenant has any entry after entry 0. Today, with entry 0 gone, it would start a new, valid chain; with entry 0 there, it would set the head back to 0 and walk it up again without a record. Appends then fail until an operator repairs the head from the entries kept; P1 builds that repair, and the repair is itself an entry, written before the head: a repair that stops half way leaves the head lost and can be run again. |
| `verifyChain` | Starts at the checkpoint. A missing head with any entry left is broken; today it is "ok". |
| `listChain`, `listChainTail` | Start after the checkpoint, and start over if it moved during the read: they skip missing entries silently. They return the checkpoint they used. |
| `GET …/governance/audit/export`, `GET …/cdp/audit-chain/verify` | Give the checkpoint, so a check outside the app starts at the right place, and say from when entries are kept. The export today reads entries, head and verdict one after the other. Both routes must take all they return from one walk between one checkpoint and one head, and start over if the checkpoint moved. |
| `compensationRecoveryAudit.ts` | An entry points to the obligation's previous one by number and hash. When no previous one is kept and the tenant has a checkpoint, the new entry starts a new slice: no pointer, and `priorRemovedThrough: throughSeq`. `verifyRecoverySlice` accepts as first entry one with no pointer, or one that points at or before the checkpoint that the same read returned. The history shows an applied action whose entry is gone as "removed by age" only when its number is at or before `throughSeq`; after it, the entry is missing and the history says so. |
| Job-search attestations (`attestation/claims.ts`) | See below. |
| `cdp:audit-chain` in the data catalog | Stays `permanent`; only the reason text changes, to name this removal. The retention-class sweep skips only permanent stores, and it deletes single rows without a checkpoint. A period here would also be false on installs that keep the log forever. A test holds that this store is `permanent` and is never declared safe for a plain delete. |

**Job-search attestations** read the chain in three places:

- `buildClaimSet`: the count covers only entries that are kept. It stays true, because the claim gives the start and end of its own window.
- `claimsAreBacked`: a claim whose entry was removed is no longer backed. That is right: nothing proves it any more.
- `findAttestableApplication`: an application older than the period can no longer be attested. The refusal that exists
  stays, and its text says that the record may have been removed by age.

### D5 — The flat log

Rows older than the period are deleted by time, in batches, in the existing hourly sweep. Rows that the app reads as
state are not history and stay: `tenant.migrate`, which `movedVisitor.ts` reads to find the account a visitor became.
P2 starts with a list of every `listAudit` reader, and a test holds that list.

Some rows have no tenant in their column. While any legal hold exists, the tenant is taken from the payload, and a row
whose tenant cannot be found is kept and counted, as the retention-class sweep does.

### D6 — Rules for both

- One loop: this is a step of the existing retention sweep (ADR 0077), gated by its own period. `shouldStartRetentionSweep` must start the loop when that period is set. The dry run reports counts and deletes nothing.
- A tenant under a legal hold is skipped whole. The holds are read again before each batch, and if they cannot be read, nothing is removed. A chain removal that a hold stops half way still passes the check. Entries before the checkpoint that still exist are not in the normal reads, so the export gives them in a part of their own, marked as due for removal. They stay until the hold ends.
- The proof that an erasure happened outlives the log: the request log (ADR 1178) and the block on contacting the person again are separate stores and stay.
- The proof of consent outlives it too: a consent record keeps its own history (ADR 0849 D3).

### D7 — The erase screen says what stays

The confirmation and the receipt get one more paragraph, in four languages, from the values in force on that install and never from fixed text:

> Their internal id, and what they typed into finished workflow runs, stay until those runs are deleted: {180 days after a run ends | this install keeps them until somebody deletes them}. The security log keeps their id for {365 days | as long as this install exists}. A legal hold, a pinned run or a workflow with its own period can keep a run longer.

A period is in force only when the retention loop runs and is not a dry run, and for the log only while D8 is met. Otherwise the text says that it is kept. For the log without a copy: "This install keeps the security log, because no copy of its check value is saved outside the database."

The page gets the two values from the server with the policy it already reads. If they are missing, it says that runs and the log keep the id, without a period.

### D8 — No removal without a copy outside the database

User direction, 2026-12-28. Entries are removed only when the log's newest hash is regularly saved outside the app's
database, and the log agrees with those copies. Otherwise the log is kept, and Data Health and the erase screen say so.
Finished runs do not depend on this.

**Where.** In the file store the install already uses (`host.blobStorage`), and only when it is a remote one: `gcs`, `s3`
or `azure`. A store on the local disk, in memory or in the database does not count. DEPLOY.md documents a bucket on the
live site, so nothing new is needed there: one small file a day. An install without one keeps its log until its operator
decides to add one; the app never creates a service or a cost by itself.

**What.** Once a day, one new file for all tenants, under a reserved root like the boot check's. It has the time of the copy, the
period in force, and per tenant: a salted hash of the tenant id, the head's `seq` and `hash`, and the checkpoint's
`throughSeq` and `throughHash` when it passed the comparison. No names, no ids, no entries. The salt is random, made
with the first copy and carried in every copy; it is not in the database, where changing it would make every tenant look
new. The time of the copy is taken **after** the last head was read. The app never writes over a file. It deletes one when it is older than the period plus 35 days. Copies start when the period is set, not before.

The **first** copy, made when there is none yet, also lists for every earlier day the last entry of each tenant's log: `seq`, `hash`
and the entry's own time `at`. Without it nothing could be removed until a whole period after the setting was switched on.

**A dated point** is a `seq` and `hash` that the log had at a known time: the head in a copy, dated by the time of that
copy, or an entry in a first copy's list, dated by its `at`. When several copies hold the same point, the earliest date kept
counts. An entry's own time is trusted only in such a list. In a later copy it proves
nothing: somebody could write an entry with an old time just before the copy is made. The time of a copy is safe,
because everything up to its head was written before it. A quiet tenant has a point every day with the same head.

**The comparison**

- A point after the checkpoint: the entry with that number must be there with the same hash. If the log ends before it,
  the newest entries are missing.
- **The checkpoint** is judged in this order:
  1. A copy holds the same checkpoint, `throughSeq` and `throughHash`: it is vouched for. The app writes a checkpoint into a copy
     only after this comparison passed, or when it is started again (below), so it no longer matters which points were deleted by age.
  2. A point at `throughSeq` has the same hash and a date before the `cutoff` in the record, and `cutoff` is at least the
     period before the record's own time: it passes. The period is the one in the newest copy saved before the record, not
     only the 180 days that the chain alone can check. Without such a copy it fails.
  3. Every point kept is newer than the checkpoint: nothing can be said, "copy missing".
  4. Anything else fails. That includes a checkpoint between two points or newer than every point, and it holds also when every
     other hash fits: entries that no copy holds could have been removed.

So `N` in D3 is always the latest point that is older than the period. The pass uses the longer of the setting and the period
in the newest copy. A shorter setting therefore counts from the next copy on, and the app's own record never looks false.

Copies go on during a legal hold and while removal is stopped, so a checkpoint stays vouched for.

**Removal needs all of these:**

- a remote store is in use, and the copies can be listed and read;
- the newest copy is less than 48 hours old and holds this tenant;
- every comparison passes.

A pass reads all copies once, and the newest again before each tenant. If one of these fails, nothing is removed for that tenant.
A comparison that fails is reported as a broken chain. A missing or old copy, or a checkpoint older than every
point kept and vouched for by no copy, is reported as "copy missing", because it proves nothing about the log.

**Starting again.** After a long stop in copying, a checkpoint can be left with nothing that vouches for it. A superadmin can then start
again, only for tenants in that state; every other tenant keeps its points. An entry in each of those logs records who did
it, and the next copy takes their checkpoint as it is and has a list of earlier days for them, as in a first copy. It is
refused while a comparison fails.

In any such list, an entry is left out when a kept copy that was made after the entry's `at` shows a lower head: the entry did
not exist yet, so its time is false.

**A log that is gone completely.** The copies hold only a hash of the tenant id, so Data Health shows how many hashes in the
kept copies have no log any more, with the day each was last seen. It cannot tell a deleted workspace, or a visitor whose data
moved to an account, from a log that somebody deleted. It is a number to look into, not an alarm.

**The flat log** has no hash to compare. Its rows are removed only while the chain of the same tenant passes. Rows of a tenant without
a chain, and rows without a tenant, are removed only while every chain passes. So one failing tenant keeps those rows
longer than the period; Data Health says so.

**Limits.**

- Somebody who holds the app's own access to the file store can change both. An operator can close that with a retention
  lock or versions on the bucket; with a lock longer than the period plus 35 days, the app's own clean-up fails and is only logged.
- Entries written after the newest copy are not covered: up to a day, or longer when copying fails.
- A change made before the first copy is not shown, nor, for a tenant that was started again, one made before that and not covered by a kept copy.
- An entry goes up to a day later than its period, or later when a day has no copy.
- A longer period removes nothing until copies are old enough for it.

## Alternatives

- **Print the newest hash to the server log.** Rejected: the log's own filter removes long codes, and those logs have an end date the app does not control.
- **A separate signing or time-stamp service.** Rejected: a new service and cost.

- **Replace the id everywhere.** Rejected: it changes finished runs that can be forked, and a log that can be edited is worth less as evidence.
- **Keep forever and say so.** Rejected by the user's decision: "forever" is hard to defend.
- **Empty old entries but keep their hashes.** The chain stays whole from entry 0. Rejected: an emptied entry cannot be recomputed, so the check would have to believe a mark that says "emptied", and anybody could set that mark on a recent entry.
- **A new chain each year.** Rejected: an append and a check would need to know which chain is current, for the same result.
- **One period for both.** Rejected: runs are large and hold what people typed; the log is small and is evidence.

## Phases

| Phase | What | Condition |
|---|---|---|
| P1 | The readers in D4 understand a checkpoint. Nothing writes one. The erase screen (D7). | Can go first: it deletes nothing |
| P2 | The setting (off by default), the outside copies and the comparison (D8), the removal, the flat log, Data Health | A release after P1, so a rollback lands on code that can read a pruned chain. Lawyer's answer first. |

**If an operator skips P1** and rolls back from P2 to a release before it, new entries are still added, but the check reports the
chain broken at entry 0 until the install is updated again. If the head is lost in that time, a new chain starts. The
release notes of P2 say so and tell operators to install the P1 release first.

**Tests P1 owes:** a lost head, with and without a checkpoint, with and without entry 0, and on a chain of more than 50 entries, does not start a new chain and is reported; the export's
entries, head and verdict agree when the checkpoint moves during the read; a recovery slice whose start was removed is
accepted, and one with a kept entry missing is not.

**Tests P2 owes:**

- The check passes after a removal, after a second one, after one stopped between any two steps, and while one runs.
- It fails for a changed kept entry, a changed checkpoint, a missing `audit.pruned` entry, a `cutoff` that is too recent, and old entries deleted by hand.
- A chain with a changed old entry loses nothing and stays reported as broken.
- A checkpoint whose `throughSeq` was raised, before a pass or between its steps 5 and 6, deletes nothing and is reported. So does a record with a time in the future.
- Two removals at once, with different `N`, leave a chain that passes.
- An append during a removal keeps its place.
- Nothing is removed without a remote file store, with the newest copy missing, unreadable, older than 48 hours or without this tenant, or with a copy that disagrees. Finished runs are still removed.
- A false removal record, with recent entries deleted and the rest of the chain correct, is reported. The case to test: quiet for
  200 days with head 90, entries 91 to 100 in one day, the next copy has head 100, then a record with `throughSeq` 99, the real
  hash of 99 and a `cutoff` 181 days back. Also with `throughSeq` 100, and with an entry 101 that carries an old time and is then copied.
- A record whose `cutoff` keeps to 180 days but not to the period in force is reported.
- A quiet tenant whose old head was copied yesterday still loses its old entries, and still passes after 40 more days of copies.
- The period is shortened, or lengthened, and a pass runs before the next copy: the app's own record passes.
- Quiet with head 90 until yesterday, then an entry 100 with a time 200 days back: a list made after that leaves 100 out. A restart for one tenant changes nothing for another.
- A checkpoint newer than every point is a broken chain. So is one that only a point can back, with no copy older than its record.
- A checkpoint whose point is gone by age still passes through a later copy; without one it is "copy missing" and removes nothing. Starting again is refused while a comparison fails.
- A log that is gone completely is counted.
- A log that ends before the newest copy is reported.
- An install without the setting loses nothing, new or old, and writes no copies. A held tenant loses nothing, also when the hold starts between two batches or cannot be read; the export then gives the entries that are left.
- The retention-class sweep never touches `cdp:audit-chain`.

## For the lawyer

1. Are 180 days for finished runs and 1 year for the security log right? The French regulator recommends 6 to 12 months for access logs, and accepts up to 3 years with a reason.
2. What is the reason to keep the id in the log after an erasure request (GDPR Art. 17(3)(b) or (e))?
3. Must a customer with its own audit rules keep the log longer, and must the app refuse a shorter period than 180 days?
4. A finished run can hold what a person typed. Is 180 days acceptable for that text after an erasure request, or must such a run be deleted sooner?

## Limits

- D8 has its own limits, listed there.
- Database backups, and run files written by `OPENWOP_RUN_RETENTION_EXPORT`, keep the id for as long as the operator keeps them.
- Unfinished runs have no end date. #7455 replaces the id in those that are private to one person.
- Customers who downloaded the log keep their copy.
