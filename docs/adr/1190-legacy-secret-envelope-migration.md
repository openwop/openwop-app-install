# ADR 1190 — Re-wrap legacy flat local secrets into the envelope, removal gated on a marker

Status: Accepted (2026-11-29). Phase 1 (expand + migrate) implemented in the PR
that carries this ADR. Phase 2 (remove) is a later release.
Data A+ plan, Wave 3 / WS15, step SEC-2. Builds on ADR 1183 (SEC-1) and the
ADR 1164 backfill runner. Host-only: no wire change, no RFC.

## Context

The plan line is "Migrate the flat legacy secret path to the envelope path, then
remove it." Before deciding anything, this ADR pins down what that path is,
because the code uses "flat" and "legacy" for two different things.

### What is on disk

| Store | Record shapes found | Key |
|---|---|---|
| `byok_secrets`, `__global__` partition (host-global refs, managed-provider env keys, and `<tenant>::<ref>` rows of tenants that are not `user:`/`ws:`) | **v1** `{ v: 1, iv, ct, tag }` and **v2** `{ v: 2, kid, kcv, iv, ct, tag }` | local AES key (ADR 1183) |
| `connections:oauth-client` host-ext collection (`secret` field) | v1 and v2 | local AES key |
| `byok_secrets` / `byok_tenant_secrets` with a real `tenant_id` (`user:`/`ws:`) | KMS envelope v2 (no AAD) and v3 (AAD) | cloud KMS |

The **legacy flat record** is the v1 local record. It is "flat" in the sense
that it is bare AES-GCM output: no key id and no additional authenticated data.

- With no key id, every read has to **trial-decrypt** it under every configured
  key (ADR 1183 §3), and an operator cannot tell which key a row needs.
- With no AAD, a v1 ciphertext is **not bound to its row**. Copied from tenant
  A's flat key (`A::openai`) onto tenant B's (`B::openai`), or from one host ref
  onto another, it decrypts there as B's secret. ADR 1183 closed this for v2
  (the AAD names the store and the row key) but left v1 rows readable without a
  binding.

The **envelope** is the ADR 1183 v2 record: it names its key (`kid`, `kcv`) and
its AAD binds the key id and the row's storage identity.

### How legacy records are written today

None are. After ADR 1183, `encrypt()` can only return v2, and every local-key
writer goes through it: `setSecret` (flat path), `bootstrapManagedProvider`,
and `sealHostSecret` (OAuth clients). A static check over `src/` finds no code
that builds a `{ v: 1, iv, … }` record. v1 rows on disk are therefore exactly:

1. rows written before ADR 1183, and
2. rows written by an instance of a pre-ADR 1183 revision that is still running
   (a superseded Cloud Run instance outlives its traffic, ADR 0802).

Step 2 of the plan ("stop new legacy writes") is already true in code. This ADR
adds a ratchet test so it stays true.

### What this ADR does not migrate

- **Flat tenant rows → the KMS tenant path.** The other reading of "flat path"
  is the `<tenant>::<ref>` rows in the `__global__` partition, which a full A+
  would move to a per-tenant KMS envelope. That cannot be done on every
  install: the compose, Fly and Render packs run without a KMS, and there the
  flat path is the only persistent one. A removal gate that waited on it would
  never open for those installs. Moving tenants off the `__global__` partition
  belongs with SEC-3 (anonymous-tenant secrets under KMS) and the database tenant-isolation ADR's Q4
  (`__global__` normalisation, #6410). It is recorded there, not done here.
- **KMS envelope v2 → v3.** Those records re-bind on their next write (ADR 0405
  M2). They are KMS-side and outside the local key.

## Decision

### D1 — Phases

| Phase | Release | What |
|---|---|---|
| **1. Expand + migrate** (this ADR's PR) | next | The `secret-envelope` backfill re-wraps every v1 row. The v1 read path stays. Data Health shows the count left. The job writes its done marker. |
| **2. Remove** | a later release, a required upgrade stop after phase 1 | Delete the v1 branch of `decrypt`. Its boot calls `assertLegacySecretsRetired(storage)` first and refuses to start unless the done marker exists **and** a live count finds no v1 row. |

> **UPDATED 2026-12-03 (ADR 1216):** row "2. Remove": phase 2 is removal R1 of ADR 1216,
> in the contract release. `assertLegacySecretsRetired` has no production caller until
> then.

There is no separate "expand" schema step. The v2 format, its reader and its
writer shipped in ADR 1183, so the new shape already exists everywhere.

### D2 — The `secret-envelope` backfill (`byok/secretEnvelopeMigration.ts`)

It runs on the ADR 1164 runner (batched, leased, resumable, pausable), with the
fixed id `secret-envelope`, and walks every local-ciphertext store ADR 1183
registered (`localCiphertextStores()`), in a fixed order.

For each row whose record is v1:

1. Decrypt it (v1 trial decrypt under the configured keys).
2. Encrypt the plaintext as v2 under the **current** key id, with the row's
   **own** binding (`store.binding(key)`: its store and its exact storage key,
   so its own tenant for a `<tenant>::<ref>` row).
3. Open the new record in memory and compare it with the plaintext.
3a. Keep the original record (its stored ciphertext bytes, never a plaintext) in
   a host-global kv row `secret-envelope-quarantine:<store>:<key>` (correction
   below).
4. Compare-and-swap it in against the exact value read
   (`compareAndSwapEncryptedSecret` / the collection's `compareAndSwap`). A lost
   swap re-reads and decides again. A row deleted meanwhile stays deleted.
5. **Read the row back from storage**, open it, and compare with the plaintext.
   - Same bytes and same plaintext: converted.
   - Different bytes that open under a configured key: a newer write replaced
     ours, and it wins.
   - Bytes that open under no key, or the same bytes opening to something else:
     the write came back damaged. The original v1 record is swapped back and the
     batch fails with `secret_envelope_verify_failed` (store and key only).

> **CORRECTED 2026-11-29 (code review on #6419).** Step 5 as written above put
> the original back over *any* read-back that did not open, including a row a
> different writer had replaced after our swap, so a restore could overwrite a
> newer secret. And a read-back that was not a record at all read as "gone". It
> now reads:
>
> - The read-back has three states: **absent**, **malformed** (not JSON, not an
>   object, or not a sealed record, in both stores: the OAuth client store reads
>   the raw row so a non-JSON row is not mistaken for a missing one), and a
>   **record**.
> - **Our exact bytes that open to the same secret:** converted; the quarantine
>   row is deleted.
> - **Bytes that are not ours:** another writer replaced the row. The job never
>   writes over them and returns `superseded`. If they open, the quarantine row is
>   deleted; if they do not, it is kept, so the job cannot report done.
> - **Our exact bytes that do not open, or a malformed row:** damage. The
>   original is compare-and-swapped back against exactly what was read back, so a
>   write in between is never overwritten. A successful restore deletes the
>   quarantine row; a failed one leaves it.
> - **Absent:** our swap never deletes, so the row was deleted after it on
>   purpose. The quarantine row is deleted.
> - A lost swap wrote nothing, so its quarantine row is deleted before re-reading.
>
> A quarantine row that survives holds the only copy of the original secret. It
> counts in `remaining()` and in the removal gate. At the end of each walk the job
> clears quarantine rows whose live row is deleted or opens again, and fails with
> `secret_envelope_quarantined` (store and key only) while any is left. The
> operator re-enters or deletes the secret, or copies the kept record back.
> The namespace is a raw host-global kv prefix, like the runner's
> `backfill-lease:` rows; the repo's collection ratchets cover `DurableCollection`
> namespaces under `src/features/**` and `src/host/**`, so there is no catalog
> entry to add.

> **CORRECTED 2026-11-30 (final grade, ENV-N1 / ENV-N4).** Two statements above
> are no longer the whole story.
>
> - **"no catalog entry to add" is incomplete.** No `DurableCollection` ratchet
>   reads this prefix, but the ADR 1191 teardown compare does: the
>   `byok-secret-envelope-quarantine` tenant purge hook reports its deletions
>   as `purge-hook:byok-secret-envelope-quarantine`, and the compare lists that
>   as UNDECLARED because no catalog namespace has that name. Not fixed here:
>   none of the other tenant purge-hook ids (`analytics:parquet-files`,
>   `media:blob-bytes`, `postgres-sql`, …) is declared either, and the catalog
>   only holds host-extension namespaces, so how raw kv prefixes and purge
>   hooks are catalogued is a decision for ADR 1169/1191, not a one-line entry.
>   *Resolved 2026-12-02 (ENV-N4):* the hook now declares what it deletes
>   (`external:secret-envelope-quarantine`), and the catalog lists it under
>   `purgeHooks`. See ADR 1191 § "Correction — purge hooks declare what they delete".
> - **The quarantine put no longer overwrites.** It is insert-if-absent
>   (`kvCompareAndSwap(key, null, …)`): an attempt that finds a row already
>   there (a peer's attempt in flight, or an original kept after a failed
>   restore) backs off with `quarantine-held` and the walk does not finish.
>   And `keep()` throws `SecretEnvelopeQuarantineLostError` when its settle CAS
>   misses, instead of logging that the original was kept.

> **CORRECTED 2026-11-29 (end-of-wave grade, ENV-2): the quarantine row copied
> personal data and nothing erased it.** Step 3a kept the store's raw row bytes
> (the `token`). For the OAuth client store that is the whole row, including the
> operator's `updatedBy`, and no delete path touched the prefix. Now:
>
> - The row holds `{ attemptId, record, at, settled? }` only: the sealed record,
>   no names, labels or metadata. The store and key are read from the kv key.
>   The restore still uses the raw bytes, held in memory for that one attempt.
> - The row is erased with its secret: `removeSecret` on the local path,
>   `deleteHostOAuthClient`, and tenant teardown, through a
>   `registerTenantPurgeHook('byok-secret-envelope-quarantine', …)` registrant
>   (`purgeTenantSecretQuarantine` in `secretResolver.ts`) that deletes the
>   `secret-envelope-quarantine:byok_secrets:<tenant>::` rows inside
>   `purgeTenantHostExt`, so account delete and the anon retention sweep both run
>   it. The destructive-lane census carries it as `registrant-of`.
> - No subject eraser was added. The flat store never holds a signed-in
>   subject's secret (`user:` and `ws:` secrets are KMS rows that are never
>   quarantined), and the row no longer carries personal data.
>
> The helpers live in `byok/secretEnvelopeQuarantine.ts`, which imports types
> and one constant only, so the resolver, the OAuth store and the job share it
> without a cycle.

> **CORRECTED 2026-11-29 (end-of-wave grade, ENV-3): two runners could delete
> each other's quarantine row.** Every delete was a plain `kvDelete` by key. Now
> each row carries the `attemptId` of the attempt that wrote it, and that attempt
> deletes it only by compare-and-delete on the exact bytes it wrote. An attempt
> that keeps its row on purpose (a failed restore, an unreadable newer write)
> marks it `settled` by compare-and-swap. The end-of-walk sweep deletes by
> compare-and-delete on the bytes it read, and leaves an unsettled row younger
> than the 120 s lease alone: it may be a peer's conversion in flight, so the
> job walks again instead of deleting it or reading it as done. A row written
> before attempt ids reads as settled. Residual: when two attempts on one row
> overlap (a lease overrun), the second `kvSet` replaces the first row; both
> hold the same original, but if the loser of the swap releases its own row and
> the winner's restore then fails, nothing is kept. That needs the lease
> overrun and a failed restore together.

Plaintext exists only in local variables for steps 1 to 5. The comparison is
constant time. Nothing logs, persists, returns or throws a plaintext.

A v2 row is skipped, so the job is idempotent: a second run, a duplicate batch
on a peer instance, or a restart from an old cursor changes no byte.

A v1 row that no configured key opens would be lost in phase 2, so it **blocks**
the job, using the ADR 1183 pattern. It is recorded in the cursor (store, key,
code), the walk continues, and at the end the job fails with
`secret_envelope_blocked` naming every such row. Restoring the key, re-entering
the secret or deleting the row unblocks it.

At the end of a clean walk the job counts v1 rows again across all stores. If
any appeared behind the cursor (a pre-ADR 1183 instance still writing), it walks
again from the top. The done marker is written only after a count of zero.
`strictRemaining: true` tells a strict runner (#6314) the same.

> **CORRECTED 2026-11-29 (review on #6419): done is no longer final.** A v1 row
> written after done (a pre-ADR 1183 revision still running) used to have nothing
> to convert it. The runner now asks a done job's optional `reopen(storage)`; the
> `secret-envelope` job answers true while any legacy row or quarantined original
> exists, and the runner clears the done marker under the lease and walks again.
> The runner asks on every pass that visits the job, so at least once per boot.
>
> > **CORRECTED 2026-11-29 (end-of-wave grade, W3WF-5 / ENV-5): "on every pass"
> > was true only while some job was open.** `startBackfills` cleared its timer
> > once every job was done, so a reopen waited for the next boot. Now, while any
> > registered job declares `reopen`, the runner drops to a slow re-check
> > (`OPENWOP_BACKFILL_REOPEN_INTERVAL_MS`, default one hour) instead of stopping,
> > and returns to the normal cadence as soon as a pass leaves work open. A
> > runner with no such job stops as before. `reopen` itself got cheaper: it
> > counts quarantine rows (`kvCount` where the backend has it) and stops at the
> > first legacy row, and never runs the duplicate scan.

The job converts by **shape**, not by key id, so it also runs when only one key
is configured. That is the difference from the ADR 1183 rotation job, which
registers only during a rotation. The two can run together: both compare-and-swap,
and each skips what the other has converted.

### D3 — Read fallback

The v1 branch of `decrypt` stays unchanged in phase 1, with a comment pointing
at the removal gate. Every reader (`resolveSecret`, the managed-provider key,
`openHostSecret`) keeps reading v1 rows until phase 2.

### D4 — Data Health

`remaining()` returns the number of v1 rows left across all stores, which is
"legacy secrets left", plus the quarantined originals (correction to D2). The
job's `details()` gives the three counts separately (`legacySecrets`,
`quarantined`, `duplicateCopies`), and `reportBackfills` carries them live in
every state, so Data Health shows work that appears after done. `reportBackfills` carries it, and the Data Health page
(the Data Health ADR, #6314) lists it under data conversions. Corrupt rows that are not
records at all are not counted. They are not legacy, and the ADR 1183 boot
census reports them as `unreadable`.

> **CORRECTED 2026-11-29 (end-of-wave grade, ENV-4 and DH3-3): "live" cost two
> full walks per Data Health load.** `details()` runs on every report, and each
> call walked every secret twice; each batch also recomputed the duplicate set (a
> full walk per batch, O(N²/batch) for a run). Now:
>
> - `details()` reads counts at most 60 s old (`SECRET_ENVELOPE_COUNTS_TTL_MS`),
>   cached per storage handle. The cache is dropped by every batch and by every
>   quarantine write or clear, so a conversion shows at once. `remaining()`, the
>   end-of-walk done check and the removal gate stay live.
> - The duplicate set is computed once per walk (the cursor carries a `walk` id)
>   and refreshed when older than 60 s, so a copy written during a long walk is
>   still seen. The end-of-walk check stays live.
> - A failing `details()` logs `secret_envelope_details_failed` before the report
>   drops it.
> - A job that keeps failing (blocked, duplicate or quarantined rows) already
>   backs off inside the runner (exponential sleep, then `errored` for the slice
>   after five tries). Its retry re-runs the last batch and the end checks, not
>   a whole walk.
>
> **The Data Health field (DH3-3, backend half).** Each conversion row is
> `conversions.jobs[]` (a `BackfillReport`); the `secret-envelope` row carries
> `details: { legacySecrets: number; quarantined: number; duplicateCopies: number }`.
> The quarantine count is `conversions.jobs[i].details.quarantined`. The field
> is optional (`details?: Record<string, number>`): jobs without `details()`
> omit it, and so does a report whose `details()` failed.

### D5 — Tenant scope

A row is decrypted and re-encrypted with its own binding, in place. The job
never reads one row on behalf of another, never moves a row and never changes a
row's key. A tenant's `<tenant>::<ref>` row is bound to that exact key, so after
conversion its ciphertext no longer opens on any other tenant's row.

One residual risk is pre-existing and is not made worse: a v1 record that was
**already** copied onto another row before the job ran cannot be told apart from
a genuine one, because v1 carries no binding. The job seals it to the row it
sits in. From then on it cannot move again.

> **CORRECTED 2026-11-29 (review on #6419): a copy that is still present on both
> rows is now caught.** Sealing a copy to the row it sits in turns the wrong row's
> copy into a genuine secret of that row. AES-GCM never reuses an `iv` by design,
> so two v1 rows with the same `iv` and `ct` are one ciphertext copied. Before
> each batch the job groups v1 rows by a hash of `iv` and `ct` (in memory, never
> logged or stored). Every row of a group is left unconverted, the walk goes on,
> and at the end the job fails with `secret_envelope_duplicate_copy`, naming the
> rows by store and key and never the values. `details().duplicateCopies` counts
> them, and the removal gate refuses while any exist. The operator re-enters the
> secret on each row that should have it and deletes the rest. A copy whose
> source row was since changed or deleted still cannot be detected; that part of
> the residual risk stands.
>
> > **CORRECTED 2026-11-29 (second review on #6419): the ADR 1183 rotation job
> > had the same hole, and the note above covered only this job.** Without the
> > hold, the rotation re-wraps v1 rows too, and it sealed a cross-row copy to the
> > row it sat in. It imported nothing from this job, and could not: this job
> > imports the rotation module, so the reverse import is a cycle. The detection
> > now lives in `src/byok/legacyCopyDetect.ts` (types-only imports, nothing from
> > either job), and both jobs call it. Before each batch, unless the hold is set,
> > the rotation finds every duplicate group; every v1 row of a group is blocked
> > with `duplicate_legacy_copy` (store and key, never a value), the walk goes on,
> > and at the end `local_key_rewrap_blocked` names every such row and the job is
> > not done. Blocked rows are re-detected at the end of each pass, so deleting
> > the extra copy lets the next run convert the owner and finish. Under the hold
> > no v1 row is sealed, so the check is skipped. With this, **no job that seals
> > v1 rows skips the check**; the residual risk is only the one above (a copy
> > whose source was changed or deleted first).

### D6 — Rollback

The claim to check was "rollback works because old readers still read envelope
rows". **It is true for some old releases and false for others.**

- **Rolling back to a release that has ADR 1183 but not this ADR: works.** That
  code reads v2 under the configured keyring and still reads v1. This ADR adds
  no format, and phase 1 changes nothing a 1183 reader depends on.
- **Rolling back below ADR 1183: does not work for converted rows.** Pre-1183
  code rejects any record whose `v` is not 1 (`unsupported encryption record
  version: 2`). ADR 1183 accepted that only for secrets **saved** after the
  upgrade, and deliberately left v1 rows as v1 to keep the rollback (ADR 1183
  §4, §5). This job converts all of them, so after it runs, a pre-1183 release
  reads **no** local secret.

The design for that:

1. **Hold switch.** `OPENWOP_BYOK_SECRET_ENVELOPE_MIGRATION=hold` keeps the job
   from registering. Every v1 row stays v1, so a rollback below ADR 1183 still
   reads them. An operator who may still need that rollback sets it before
   upgrading and removes it once the rollback window is closed.

   > **CORRECTED 2026-11-29 (review on #6419).** The hold did not hold during a
   > key rotation: the ADR 1183 rotation job converts v1 rows too. Now
   > `rewrapRow` and `countRowsNotUnderCurrentKey` (`localKeyRewrap.ts`) leave a
   > v1 row v1 while the hold is set. A held row the current key alone opens
   > needs nothing; one that only an older key opens blocks the rotation
   > (`held_legacy_under_older_key`), because retiring that key would lose it.
   >
   > **The hold is per process.** Each revision reads its own environment, so
   > an old revision ignores a hold set only on a new one and keeps converting.
   > Set it on **every** running revision, and remove it from every one to lift
   > it.
2. **Nothing is destroyed by the conversion itself.** The plaintext is
   unchanged, and rolling forward again reads every row. A rollback below ADR
   1183 after the job ran is recoverable by rolling forward, or by restoring a
   backup taken before the conversion.
3. **Release sequencing.** The release that ships this job lists
   `secret-envelope` in its `releases.json` `backfills`. The phase-2 release
   lists it in `requiresBackfills` and is a required stop (ADR 1164 D4), so no
   install skips from before the conversion to the release without the v1
   reader.

Keeping both ciphertexts in one row (v1 for old readers, v2 for new ones) was
considered and rejected: it keeps the unbound v1 ciphertext on disk, which is the
exposure this work removes, and it would need a third record shape.

## Alternatives weighed

- **Do nothing until the next rotation** (the ADR 1183 job converts v1 rows
  then). Rejected: a key may never be rotated, so the v1 path and its missing
  row binding would never be removable.
- **Lazy re-wrap on read.** Rejected as the only mechanism, for the reason ADR
  1183 gives: rows that are never read never convert, so phase 2 could never be
  proven safe.
- **Re-use the ADR 1183 rotation job id.** Rejected: that id embeds the target
  key and its done marker means "nothing under an older key", which is a
  different promise from "no v1 row". The removal gate needs a fixed id.
- **Fold this into ADR 1183 as a section.** Rejected: it reverses an ADR 1183
  decision (v1 rows stay v1 for rollback) and adds a removal phase with its own
  gate, so it gets its own record. ADR 1183 carries a correction note pointing
  here.

## Failure modes

| Situation | What happens |
|---|---|
| A v1 row no configured key opens | `secret_envelope_blocked` naming every such row; all other rows are still converted; not done. |
| A write reads back damaged (our bytes that do not open, or a malformed row) | The original is compare-and-swapped back; `secret_envelope_verify_failed`; the runner retries with backoff. |
| A newer write replaces the row right after our swap | `superseded`: never written over. If it does not open, the original stays quarantined and blocks done. |
| The restore itself fails | The original stays in `secret-envelope-quarantine:<store>:<key>` (the sealed record only, marked settled); `remaining()`, Data Health and the removal gate count it; `secret_envelope_quarantined` until it is resolved. |
| Two runners overlap on one row (lease overrun) | Each deletes only its own quarantine row (compare-and-delete on its own bytes); the sweep skips an unsettled row younger than 120 s and walks again. |
| A secret or a tenant is deleted while its original is quarantined | `removeSecret`, `deleteHostOAuthClient` and tenant teardown erase the quarantine row too. |
| Two v1 rows share `iv` and `ct` (a cross-row copy) | Neither is converted; `secret_envelope_duplicate_copy` names them; not done until the copy is removed. |
| The same, during an ADR 1183 key rotation without the hold | Neither is re-wrapped; `local_key_rewrap_blocked` names them with code `duplicate_legacy_copy`; every other row still rotates; the rotation is not done until the copy is removed. |
| A concurrent `setSecret` during the job | The swap loses; the job re-reads a v2 row and skips it. |
| A pre-1183 instance writes a v1 row during the pass | The end-of-pass count finds it; the job walks again. |
| The same, after the job finished | The runner reopens the job (`reopen`) on its next pass; once every job is done it still re-checks hourly (`OPENWOP_BACKFILL_REOPEN_INTERVAL_MS`), so no reboot is needed, and converts it. Data Health shows it in `details` meanwhile. The phase-2 gate refuses to boot until it is converted, and its error (`secret_envelope_not_retired`) lists the steps: go back a release, stop every pre-ADR 1183 revision, remove the hold from every revision, wait for done with 0 remaining, 0 quarantined and 0 duplicate copies, upgrade again. |
| Rollback below ADR 1183 after conversion | Local secrets read as unresolvable on that release; roll forward, or hold the job beforehand (D6). |
| The job is held | No conversion, by this job or by a key rotation. The job is not registered, so Data Health does not list it; the boot log says `secret_envelope_migration_held`. The v1 path stays. A revision without the hold still converts (it is per process). |

## Why no RFC

The local record format and its migration are host-internal storage details.
No run event, capability, endpoint or wire shape changes, and credential refs
stay opaque on the wire.

## Implementation record

| Phase | What | Where |
|---|---|---|
| 1 | `secret-envelope` backfill, read-back verification, removal gate helper, hold switch | `src/byok/secretEnvelopeMigration.ts`, `src/index.ts` |
| 1 | read-fallback marker comment | `src/byok/encryption.ts` |
| 1 | operator docs | `backend/typescript/.env.example`, this ADR, correction note in ADR 1183 §4/§5 |
| 1 (review) | no restore over a newer write (`superseded`); three-state read-back in both stores; quarantine of originals; hold in the rotation job; reopen after done; duplicate-copy tripwire; phase-2 gate message | `src/byok/secretEnvelopeMigration.ts`, `src/byok/localKeyRewrap.ts`, `src/features/connections/oauthClientStore.ts`, `src/host/backfill/backfillRunner.ts` (`reopen`, `details`), `src/host/hostExtPersistence.ts` (`getRaw`, `compareAndSwapRaw`) |
| 1 (review 2) | cross-row copy check in the ADR 1183 rotation job (`duplicate_legacy_copy`), via a shared detection module both jobs import (no import cycle) | `src/byok/legacyCopyDetect.ts`, `src/byok/localKeyRewrap.ts`, `src/byok/secretEnvelopeMigration.ts`; tests `test/adr1183-local-key-versioning.test.ts` (13c), `test/adr1190-secret-envelope-migration.test.ts` (16b), written, **not run** (heavy slot held) |
| 1 (grade) | quarantine holds the sealed record only and is erased with its secret and its tenant (ENV-2); attempt ids and owned compare-and-delete, in-flight rows left to their owner (ENV-3); 60 s Data Health counts cache, per-walk duplicate set, cheap `reopen` (ENV-4); slow re-check timer instead of stopping (W3WF-5, ENV-5); honest `corruptAfterWrite` fake and any-key-order v1 ratchet (ENV-5) | `src/byok/secretEnvelopeQuarantine.ts` (new), `src/byok/secretEnvelopeMigration.ts`, `src/byok/secretResolver.ts`, `src/features/connections/oauthClientStore.ts`, `src/host/backfill/backfillRunner.ts`; tests `test/adr1190-secret-envelope-migration.test.ts` (7, 7g, 9b, ENV-2a–c, ENV-3a–b, ENV-4, W3WF-5), `test/destructive-lane-census.test.ts` (census row), written, **not run** (heavy slot held) |
| 1 | tests (written, **not run** when the PR opened: the shared heavy slot was held) | `test/adr1190-secret-envelope-migration.test.ts`, `test/adr1190-secret-envelope-pgmem.test.ts`, `test/adr1190-secret-envelope-postgres-live.test.ts`, `test/helpers/adr1190SecretEnvelopeScenario.ts` |
| 2 | remove the v1 branch of `decrypt`, behind `assertLegacySecretsRetired` | later release |

## Open questions

- [ ] Run the tests through the gate and record the sabotage witnesses listed in
      each test header.
- [ ] Add `secret-envelope` to `backfills` in the `releases.json` entry of the
      release that ships it (`/cut-app-release`).

      > **UPDATED 2026-12-03 (ADR 1215 D3):** listed under `backfills` for 0.24.0 by
      > ADR 1215 D3; a parity test fails when a registered conversion is unlisted.

- [ ] Phase 2: the release that removes the v1 reader, as a required stop.

      > **UPDATED 2026-12-03 (ADR 1216):** phase 2 is removal R1 of ADR 1216, in the
      > contract release. `assertLegacySecretsRetired` has no production caller until
      > then.

- [ ] Moving `<tenant>::<ref>` rows off the `__global__` partition (SEC-3,
      the tenant-isolation ADR's Q4 on #6410).
