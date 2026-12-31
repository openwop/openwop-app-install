# ADR 1219 — Media bytes follow-ups: measurement, expiry, ranged reads, a bytes table, Azure

Status: Accepted (P1, P3 implemented; P6a implemented 2026-12-23 (the indexed sweep); P6b implemented 2026-12-29 (the list sweep deleted, see "P6b, as built"); P4 implemented 2026-12-25 (the table and its reader; writes unchanged); P5 implemented 2026-12-29 (writes to the table under `auto` and `table`; the default flipped to `auto` with the user's approval on 2026-12-29, see "Default flip"); P2 recorded (rows only); P7–P9 open)
Date: 2026-12-03
Plan tasks: BLOB-1, BLOB-3 (rejected), BLOB-6, BLOB-7, BLOB-8 (recorded), BLOB-9, BLOB-10, BLOB-11

ADR 1168 moved media bytes behind a pointer and left six plan tasks as one
deferred line (its phase P3) with no decision. This record decides each one.
Host-only: no wire change, no RFC. Data A+ plan Wave 1, WS3 (`DG-ARCH-1`).

## Context

### What exists (read from code, 2026-12-03)

| Fact | Where |
|---|---|
| One store, `media:bytes`, holds a row per token: metadata, and the bytes inline or `bytesAt: 'blob'` | `host/inMemorySurfaces.ts:2010-2031`, `:2051` |
| New bytes go to the blob backend only when `OPENWOP_MEDIA_BYTES` is `auto` or `blob`. The shipped default is still `inline` | `:2087`, `:2120-2126` |
| A failed or refused blob write stores the bytes inline | `:2212-2225` |
| Expiry sweep: `_mediaAssets.list()` over the whole namespace, at most once per 10 minutes per process, started from `storeMediaAsset` | `:2162-2181` |
| Expired-on-read delete, explicit delete and the sweep share `removeMediaEntry` (object, then both row locations) | `:2144-2148` |
| Image-header read: `readHead` resolves the WHOLE asset, then decodes a prefix | `features/media/mediaStorage.ts:51-55`, caller `mediaService.ts:815` |
| Blob adapters: `gcs` and `s3` only | `host/blob/{gcsBlob,s3Blob}.ts`, registered at `index.ts:426,429` |
| `BlobSurface` has `put`, `get`, `delete`, `list`, `presign`. No ranged read | `host/inMemorySurfaces.ts:162-170` |
| The value cap: 256 KiB (262,144 bytes), `warn` outside the test runner, 20 exempt namespaces, two of them media's (`media:bytes`, `media:asset`) | `host/hostExtPersistence.ts:83-106`, `:110-114` |
| Conversion `media-bytes-to-object-storage`, registered only when the target is `blob` | `host/backfill/mediaBytesBackfill.ts:35-39`, `index.ts:1254` |
| Data Health already counts inline rows and bytes (`media-bytes`) and reports the object store (`object-storage`) | `features/data-health/service.ts:169-170`, `:209-223` |

### BLOB-8, which the audit left "unknown"

- **Tenant teardown deletes the objects.** `purgeTenantMediaBlobs` lists
  `media/<encoded tenant>/` and deletes each object. It is registered as the
  tenant purge hook `media:blob-bytes` (`host/inMemorySurfaces.ts:2404-2421`).
  ADR 1168 test case 10 covers it on the in-process blob surface.
- **Subject erasure does not delete bytes, on purpose.** `eraseMediaSubject`
  rewrites `uploadedBy` / `createdBy` to `erased:subject` and scrubs the
  subject's own prompt (`features/media/erasure.ts:33-55`). Its header says an
  asset is organisation content and the attribution is the personal data
  (`:8-14`). A `media:bytes` row has no subject field at all (`:2010-2031`), and
  its declaration says `erasure: 'tenant-only'` (`:2052-2060`).
- **Not exercised against a real bucket.** ADR 1168 P2 (MinIO and GCS) is open.

So BLOB-8 is done for teardown, and is a deliberate "anonymise, do not delete"
for subject erasure. D7 records that and closes one hole found on the way.

### Boundaries audit

| Concept | Single owner today | This ADR |
|---|---|---|
| Where media bytes go | `mediaBytesTarget()` in `host/inMemorySurfaces.ts` | extends it; no second switch |
| Object I/O | the `blob` surface and its adapters (`host/blob/`) | adds one adapter and one host-internal method |
| Delete of a media asset | `removeMediaEntry` | reused by every expiry path |
| Row expiry by index | `host_ext_kv.expires_at` (ADR 1180 D1), written per ADR 1220 | media is a writer, not an owner |
| The sweep that deletes expired rows | ADR 1221 | media registers a delete handler |
| The 256 KiB cap and its exempt list | `host/hostExtPersistence.ts`, enforcement decided in ADR 1220 | media removes its two entries |
| Conversions | the ADR 1164 runner | one more job |
| Operator view | the Data Health `media-bytes` check | new codes on the same check |

Nothing new is built where an owner exists.

## Decision

### D1 — BLOB-1: the measurement is a recorded reading, not new code

The instrument exists twice: `countInlineMediaBytes` (the `media-bytes` check)
and the store-shape deep pass (`GET /host/openwop-app/data-health?deep=true`,
the `hostext:media:bytes:` group: rows, bytes, largest value). BLOB-1 is closed
by reading both on the reference install and writing the numbers here, before
and after the conversion. Production figure today: **unknown — not measured**.

> **RECORDED 2026-12-10 (P2) — rows only; bytes are NOT measured.** The one
> production fact in hand comes from Cloud Run logs, not from a database read
> (this session may not read production databases, and did not):
>
> - On 2026-12-10 at 03:11Z, `app.openwop.dev` was switched to
>   `OPENWOP_MEDIA_BYTES=auto`, with the user's approval.
> - The `media-bytes-to-object-storage` backfill then logged `backfill_done`
>   with `processed: 78`, in 4 batches, in about 12 s.
>
> What D1 asked for and this does not give: **byte totals, before or after, are
> not measured**, and neither the `media-bytes` check nor the deep pass's
> `hostext:media:bytes:` group was read. `processed: 78` is the job's own count of
> rows it handled; it is not a reading of how many inline rows existed before,
> nor of how many remain. D1 stays open for the byte figures. Closing it takes
> one superadmin read of `GET /host/openwop-app/data-health?deep=true` on the
> reference install, by someone allowed to make it.

### D2 — BLOB-3: no signed-URL redirect (rejected, as ADR 1168 decided)

The SPA's content security policy allows images from `'self'`, `data:`, `blob:`
and three fixed hosts (`firebase.json:350`). A storage host is not one of them,
it differs per install and per backend, and canvas features would hit
cross-origin tainting. The token route keeps streaming through the backend.
The plan's "backend out of the read path" goal is dropped, not deferred.

### D3 — BLOB-10: a dedicated `media_bytes` table for installs with no object store

`aws/main.tf:374-386` and `azure/main.bicep:233-245` set no
`OPENWOP_SURFACE_BLOB`, and `gcp/README.md:54` calls the bucket optional. So an
install from those packs, as shipped, has no durable blob backend and keeps
bytes in `host_ext_kv` for good. That is the common case, not the edge case.

- **Table** (next free migration pair, Postgres and SQLite in lockstep):
  `media_bytes(token TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, content BYTEA
  NOT NULL, size_bytes BIGINT NOT NULL, created_at TEXT NOT NULL)`, index on
  `tenant_id`. SQLite uses `BLOB`. Bytes are raw, not base64. Postgres sets
  `content` to `STORAGE EXTERNAL`: media is already compressed, and an external
  column lets `substring` read only the chunks it needs (D5).
- **Storage methods**, optional, both adapters: `mediaBytesPut`, `mediaBytesGet`,
  `mediaBytesGetRange`, `mediaBytesDelete`, `mediaBytesStats`. Not a typed table
  (ADR 1203): its column vocabulary has no bytes type and `tableQuery` returns
  whole rows.
- **Pointer:** `bytesAt` gains `'table'`. The row in `media:bytes` keeps the
  metadata; `contentBase64` is `''`, as for `'blob'`.
- **Teardown and fold need no code.** Both adapters treat every table with a
  `tenant_id` column as tenant-keyed (ADR 1180 D1), so teardown deletes and the
  fold re-stamps `media_bytes` rows by introspection.
- **`OPENWOP_MEDIA_BYTES` gains `table`.** `auto` resolves to `blob` with a
  durable backend, else `table`. `inline` stays for rollback.
- **Expand, then contract, as ADR 1168 D2 did.** Release N ships the table and
  the reader for `bytesAt: 'table'`; writes are unchanged. Release N+1 lets
  `auto` choose `table`. A binary from before N reads `''` for a moved row, so
  N+1's notes say "do not roll back past N".
- **The blob-failure fallback (ADR 1168 D3) writes to the table**, never inline,
  once the reader release is past. An inline write then exists only under
  `OPENWOP_MEDIA_BYTES=inline`.
- **Conversion `media-bytes-to-table`** (ADR 1164 runner), registered only when
  the target is `table`: write the table row, read it back and compare, then
  compare-and-swap the pointer. Same shape as ADR 1168 D6. The existing
  `media-bytes-to-object-storage` job also moves `'table'` rows when an operator
  adds object storage later, and deletes the table row after the swap.
- **Data Health:** the `media-bytes` check gains `in-table` (`info`: "N files,
  M MB, in the database's media table; configure object storage to move them
  out") and `moving-to-table`. `in-database` (`attention`) stays for inline rows.
  The profile row for "Media" in the plan's table is met by `in-table`.

The bytes still sit in the database backup. The table removes them from every
scan, list and JSONB copy of the feature store, which is the measured harm.

> **P5, as built (2026-12-29, branch `feat/adr1219-p5-media-bytes-table`).**
> Release N was 0.28.0 (27 Dec), the first release carrying the `'table'`
> reader; this ships in the release after it.
>
> - **`auto` now resolves to `blob` with a durable backend, else `table`;**
>   `table` is a new explicit value.
> - **The default stays `inline` (decision taken without the user, recorded
>   here).** ADR 1168's review H1 deferred the flip to `auto` "to the next
>   release", and nothing did it. D6 needs it: with `inline` as the default,
>   "no media write stores bytes in a row unless the operator set `inline`" is
>   false on every install that set nothing. But the flip is a production data
>   move: a 2026 data assessment found `OPENWOP_MEDIA_BYTES` unset on five
>   production white-label backends (openwop-dev was switched to `auto` by hand,
>   with the user's approval, on 2026-12-10). On their next deploy the flip
>   would start moving their media to object storage or the table. Production
>   data writes need the user's yes, so the flip is a one-line follow-up,
>   parked for that decision, and D6 stays open until it lands.
> - **`table` and `auto` fall back to inline when the storage has no
>   `mediaBytesPut`/`mediaBytesGet`** (a custom adapter), rather than lose a
>   write. Both shipped adapters have them.
> - **Write order:** object, else table, then the row that points at it. A
>   failed or refused object write goes to the table (the D3 fallback), and a
>   failed table write goes inline with `media_table_put_failed` logged.
> - **`media-bytes-to-table`** (registered on every host, applies only while the
>   target is `table`): write the table row, read it back and compare bytes,
>   then compare-and-swap the pointer. A row that lost the swap and no longer
>   points at the table has the table row just written deleted, so a raced
>   delete leaves nothing behind. Listed in `releases.next.json`.
> - **`media-bytes-to-object-storage` moves `'table'` rows too,** reading the
>   bytes from the table, and deletes the table row after the swap. Its
>   `remaining` counts inline and table rows.
> - **Data Health:** `media-bytes` gains `moving-to-table` (deep) and
>   `target-table` (shallow), both `info`, in four locales.
> - **Release notes:** `releases.next.json` carries the operator line: set
>   `auto` or `table` only on an install that will not roll back past 0.28.0.
> - **Tests:** `adr1168-media-bytes-in-blob.test.ts` cases 6 (the default stays
>   inline; `auto` with no object store means the table), 13 (a table row moves to object storage and its table row is
>   deleted), 14 (a failed object write goes to the table) and 15 (the table
>   conversion: a read-back mismatch keeps the inline copy; a raced row keeps
>   its bytes and leaves no table row; expired rows go; idempotent). Sabotage:
>   skip the read-back comparison, and case 15 goes red.

> **CORRECTED 2026-12-29 — Default flip: `OPENWOP_MEDIA_BYTES` now defaults to
> `auto` (branch `feat/adr1219-media-default-auto`).** The user approved the
> flip the bullet above parked, knowing the five production white-labels that
> never set the variable will start moving their media on their next deploy.
> - **What changes:** an unset variable behaves as `auto`: object storage where
>   a durable backend is selected, else the `media_bytes` table, and the two
>   conversions move older rows there. `inline` is still honoured when set.
> - **Rollback floor:** an install that upgrades past this change must not roll
>   back past 0.28.0 (the first release that reads `'table'` rows). The operator
>   line in `releases.next.json` says so, and says how to keep the old
>   behaviour (`OPENWOP_MEDIA_BYTES=inline` before upgrading).
> - **D6 closes:** no media write stores bytes in a row unless the operator set
>   `inline`.
> - **Test:** `adr1168-media-bytes-in-blob.test.ts` case 6 now pins the default
>   to `auto` and an unset variable to the `auto` target. Sabotage: set the
>   default back to `inline`, and case 6 goes red.

### D4 — BLOB-6: indexed row expiry replaces the list-every-row sweep; bucket lifecycle rules are a backstop only

Bucket lifecycle rules cannot be the expiry mechanism:

- Expiry is per row and changes after upload: `extendMediaAssetExpiry`,
  `capMediaAssetExpiry` and `promoteToDurable` move it between one hour, seven
  days and the 100-year backstop (`host/inMemorySurfaces.ts:2276-2301`,
  `mediaStorage.ts:75-77`). A rule keyed on object age deletes a promoted
  library file.
- The row is what names the object. A bucket that deletes on its own leaves
  rows pointing at nothing.
- S3, GCS and Azure express per-object expiry differently, and the app cannot
  set a bucket policy on a bucket the operator owns.

Decision:

1. `media:bytes` writes `expires_at` on every put, from `expiresAtMs`, through
   the `expiresOf` writer ADR 1220 D4 defines. A later put replaces it, which is
   what extend, cap and promote need.
2. The sweep reads expired rows by index (ADR 1221 D1) and deletes each through
   `removeMediaEntry`, registered as the namespace's expiry handler. Media's
   expiry is existing default-on behaviour, so it is not behind ADR 1221's
   operator confirmation (ADR 1221 D2 lists it as row-declared expiry).
3. `sweepExpiredMediaAssets` and its `list()` are deleted once (1) has
   backfilled (`kv-expiry-stamp`, ADR 1220 D4) and the indexed sweep has run for
   one release. Expired-on-read delete stays.
4. **Optional backstop, documented, not required:** a lifecycle rule that
   deletes objects under `__openwop_media_bytes__/` only when **noncurrent** or
   after an aborted multipart upload. It never deletes a current object.

> **P6b, as built (2026-12-29, branch `feat/adr1219-p6b-drop-list-sweep`).**
> `sweepExpiredMediaAssets`, its 10-minute throttle and the call in
> `storeMediaAsset` are deleted. P6a shipped in 0.27.0 and ran through 0.28.0,
> which is D4 step 3's "one release".
>
> - **No `requiresBackfills` gate, by decision.** Gating on `kv-expiry-stamp`
>   would need a required stop at or after 0.27.0, and neither 0.27.0 nor
>   0.28.0 is one. It is not needed for safety: a row the stamp has not reached
>   yet leaves when the stamp reaches it (an expired stamp is swept within the
>   hour) or when it is read after expiry. The cost of an unfinished stamp is
>   delay, never a lost or wrongly kept file.
> - **Behaviour change, in `releases.next.json`:** with
>   `OPENWOP_ROW_EXPIRY_SWEEP=off` or `report`, media now expires only on read.
>   Before, the list sweep removed it regardless.
> - **Hold:** the list sweep ignored legal holds (its census row was `exempt`).
>   The indexed handler keeps a held tenant's rows, so removing the list sweep
>   also removes the one media delete path that did not check a hold.
> - **Ratchets:** `adr1180-durable-list-ratchet` loses one `list()` site
>   (`inMemorySurfaces.ts` 4 → 3, ceiling 330 → 329), and the lane's row leaves
>   `destructive-lane-census`. Coverage of the remaining path is
>   `adr1219-media-fold.test.ts` 8–9.

### D5 — BLOB-7: a host-internal ranged read

- Adapters gain an optional `getRange({ key, start, length })`: an HTTP `Range`
  request on S3 and GCS, `Buffer.subarray` on the memory surface,
  `mediaBytesGetRange` (`substring` / `substr`) on the table.
- It is **not** added to `BlobSurface`. That type is the `storage.blob`
  capability a node sees; a new operation there is a wire change and would need
  an RFC. `getRange` is reached only through a host-internal accessor beside
  `mediaBlob()`.
- `readHead` uses it when the row is `'blob'` or `'table'`, falls back to
  `get` + slice when the adapter has no `getRange`, and keeps the inline path.
  A `206` shorter than asked, or a `200` with the whole body, is accepted and
  sliced; the result is the same bytes either way.

> **DECIDED 2026-12-10 (P3), where D5 was silent:**
>
> - **`getRange` must also be kept OUT of a run's bundle, not only off the
>   type.** `guardBlobWrites` used to spread the adapter (`...surface`), and the
>   run-lane wrappers copy every key (`mapVerbs`), so an adapter method named
>   `getRange` would have reached `ctx.storage.blob` at runtime whatever the
>   type said. The guard now names the five `storage.blob` verbs. Test case 9
>   pins the run bundle's keys.
> - **The host's view is a type, `HostBlobSurface`** (`BlobSurface` plus an
>   optional `getRange`), in `host/inMemorySurfaces.ts` beside `BlobSurface`.
>   The memory, S3 and GCS factories return it; `mediaBlob()` is the only
>   reader. The shared HTTP handling is `host/blob/blobRange.ts`.
> - **A `200` is read only up to the range's end, then the body is
>   cancelled,** so a server that ignores `Range` cannot make the host buffer
>   the whole object. A `416` (range at or past the end) reads as empty bytes,
>   not an error. A zero-length range makes no request.
> - **The tenant is checked before any object read** (`readMediaAssetHead`).
>   The old `readHead` downloaded the object and then checked. Test case 7.
> - **`'table'` rows are not read here yet.** D5 names them; the table is P4.
>   P4 adds that branch to `readMediaAssetHead`.
> - **The fallback is byte-for-byte the old path,** including the up-to-two
>   extra bytes that decoding whole base64 quanta returns. The ranged path
>   returns exactly `min(maxBytes, size)` bytes. `imageDimensions` reads a
>   prefix and is indifferent to either.
> - **S3's `Range` header rides a SigV4 query-presigned URL unsigned** (the
>   signature covers `host` only), which S3 permits. Witnessed against a fake
>   store only; a real bucket is P9.

### D6 — BLOB-9: media leaves the cap's exempt list; enforcement is ADR 1220's

BLOB-9 and plan DOC-10 are one mechanism: `checkValueSize` at the write seam.
ADR 1220 D2 owns the mode and the exempt list's rules. This ADR owns what media
does to stay under the cap:

- After D3's release N+1, no media write stores bytes in a `media:bytes` row
  unless the operator set `inline`. The entries `media:bytes` and `media:asset`
  are then removed from `HOSTEXT_VALUE_CAP_EXEMPT` (`media:asset` once the
  `media-legacy-asset-rows` conversion is retired).
- With `inline` set and the cap in `enforce`, a large upload is refused with
  the existing 413 `hostext_value_over_cap`. That is correct: the operator chose
  a mode this release no longer supports for large files.
- A row metadata-only is about 300 bytes. No media-specific cap is added.
- The other byte-carrying exempt namespaces (`brand:asset-slot`, `brand:font`,
  `cad:mesh`, `campaign-ops:intake-bytes`, the `roster` avatar data URI) are not
  media's.
  Their route off the list is `mediaStorage.put`, which D3 makes safe on every
  install. ADR 1220 tracks them.

### D7 — BLOB-8: recorded as built, plus the pointer no longer derives from the tenant

- Teardown: built (Context). Subject erasure: anonymise, do not delete; no
  change. Scratch rows carry no subject and expire in an hour or seven days.
- **A hole read from code, not yet witnessed by a test.** The object key is
  computed from the row's `tenantId` on every read
  (`mediaBlobKey(e.tenantId, e.token)`, `:2259`). The tenant fold rewrites
  `tenantId` inside `host_ext_kv` values (`storage/postgres/index.ts:2942-2948`).
  After a fold, the row names `media/<new>/<token>` and the object is still at
  `media/<old>/<token>`: the asset resolves `null` and logs
  `media_blob_missing`. The ADR 1168 test file has no fold case. It is latent
  only because the default is still `inline`.
- **Fix:** the row stores `blobKey` at write time. Reads use
  `e.blobKey ?? mediaBlobKey(e.tenantId, e.token)`. Teardown deletes the objects
  the tenant's rows name first, then the tenant prefix. The D3 table has no such
  problem (its `tenant_id` is re-stamped by the fold).
- **This fix gates the ADR 1168 default flip to `auto`.**

> **IMPLEMENTED 2026-12-05 (P1).** Witnessed first: `adr1219-media-fold.test.ts`
> went red on the unchanged code (a folded asset resolved `null`, its delete
> and the new tenant's teardown left the object). Three details the decision
> did not spell out:
>
> - **The fold leaves `blobKey` alone, by construction.** It rewrites every
>   top-level string of a row that holds the old tenant as a colon-bounded
>   segment (`rekeyTenantSegment`), so a stored key COULD have been rewritten.
>   It is not: the tenant sits URI-encoded behind `media/` (`anon:x` is
>   `anon%3Ax`, preceded by `/`). Case 1 runs the real SQLite fold on an
>   `anon:` tenant and asserts the key is unchanged.
> - **The conversion stamps the key too.** `moveInlineMediaBytesPage` writes
>   bytes to the blob backend, so it is a write-time writer (case 4).
> - **Teardown reads rows narrowed by the tenant's text**
>   (`listContainingText`), deletes only keys outside the tenant's own prefix,
>   then walks the prefix as before.
>
> **Not covered, recorded rather than guessed:** a `'blob'` row written BEFORE
> this change has no `blobKey`, and if it is folded (before or after this
> change) its derived key names the new tenant and it still resolves `null`.
> Such rows exist only where an operator set `OPENWOP_MEDIA_BYTES=auto|blob` by
> hand: the default is `inline`, and no deploy pack or `deploy.env.example`
> sets it (searched 2026-12-05; production's live env not read). Closing it
> needs a stamp of `blobKey` on existing `'blob'` rows before any fold (a
> conversion this ADR does not yet decide), or a search of the bucket by token.
> Neither is in P1.

### D8 — BLOB-11: an Azure Blob adapter, tested on an emulator

- `host/blob/azureBlob.ts`, backend id `azure`, registered beside the other two.
  `put` / `get` / `getRange` / `delete` / `list` / `presign` over the REST API,
  signed with SharedKey (HMAC-SHA256) and service SAS for `presign`. No SDK: the
  same dependency rule that produced `s3SigV4.ts`.
- Config: `OPENWOP_BLOB_AZURE_ACCOUNT`, `_CONTAINER`, `_KEY` (through the boot
  secret path, never logged), optional `_ENDPOINT` for the emulator.
- `blobBootRoundTrip` runs for it at boot, as for the others.
- `deploy/azure/main.bicep` gains a storage account and a private container,
  **off by default** (`enableBlobStorage = false`): turning it on is spend.
- The same `enable` switch and docs line are added for the S3 bucket in
  `deploy/aws/main.tf`. Neither pack provisions one today.

> **IMPLEMENTED 2026-12-23 (P8, first half; branch `feat/adr1219-p8-azure-blob`).**
> - **The adapter:** `host/blob/azureBlob.ts` (`OPENWOP_SURFACE_BLOB=azure`), with no SDK. `getRange` sends a signed `x-ms-range`. `list` reads the XML enumeration and pages by `NextMarker`. Delete is idempotent; Azure answers 202, and a 404 counts as absent. `presign` is a read-only service SAS (`sp=r`, `sr=b`) for one blob, pinned to https on an https endpoint.
> - **Registration:** at boot beside `s3` and `gcs`, with `blobBootRoundTrip`. It counts as `presignSupported`, and replay settling treats it as abort-honouring.
> - **Config:** `OPENWOP_BLOB_AZURE_ACCOUNT`, `_CONTAINER`, `_KEY` (base64), and optional `_ENDPOINT` (Azurite: `http://127.0.0.1:10000/devstoreaccount1`), `_PREFIX` and `_PRESIGN_TTL_SECONDS`.
> - **Tests:** `s3-blob.test.ts` runs against a fake Blob service that recomputes every SharedKey and SAS signature from Microsoft's documented layout, written in the test. `adr0858-storage-family-backends.test.ts` pins the backend id and the presign facet.
> - **Not yet:**
>   - The **pack switches** (Bicep storage account and container, Terraform S3 bucket, both off by default) are the second half, held back because no Terraform, az or Bicep CLI was available to validate them and #7422 edits the same template lines.
>
> > **IMPLEMENTED 2026-12-25 (P8, second half; branch `feat/adr1219-p8-pack-switches`).** #7422 has merged, and the templates were validated with Terraform 1.9.8 (`terraform validate`) and Bicep 0.30.23 (`bicep build`, no warnings), downloaded for the run.
> > - **AWS:** `deploy/aws/blob.tf`, `enable_blob_storage = false` by default. When on: a private bucket (public access blocked, owner-enforced, SSE-S3), an IAM user limited to get, put, delete and list in it, its access key, and the secret key in Secrets Manager. The task gets `OPENWOP_SURFACE_BLOB=s3`, the bucket, region and key id, and the secret key as a task secret.
> > - **Decision taken without asking:** an IAM user with a static key, not the ECS task role, because `s3Blob.ts` signs only with `OPENWOP_BLOB_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` and does not read container credentials. Reading the task role is a change to the adapter (its own phase). The key is in the Terraform state, like the database password.
> > - **Azure:** `param enableBlobStorage bool = false`. When on: a `StorageV2` account (public blob access off, HTTPS only, TLS 1.2+) and a private `media` container. The container app gets `OPENWOP_SURFACE_BLOB=azure`, the account, the container, and the account key as a container app secret.
> > - **Not set by either template:** versioning and a lifecycle rule (ADR 1218 D3). They keep deleted personal data for as long as the rule says, so each install decides; both READMEs say so.
> > - **Test:** `adr1201-deploy-pack-tiers` case 2d (both switches default off, every AWS blob resource counted by the switch, the three Azure resources conditional, the surface set only inside the switch). `pack-requirements.json` now names the switch for both packs.
> > - **Still not run:** Azurite (Docker) and a real Azure or AWS apply (spend).
>   - **Done 2026-12-23 (branch `fix/pack-preflight-azure-blob`):** `scripts/pack-preflight.mjs` counts `OPENWOP_SURFACE_BLOB=azure` as durable when `OPENWOP_BLOB_AZURE_ACCOUNT`, `_CONTAINER` and `_KEY` are set, and names the missing ones without printing a value. The Azure pack's `blob` line in `deploy/pack-requirements.json` no longer says there is no adapter: it says to create the account and container by hand until the template does. Test: case 7 of `adr1201-deploy-pack-tiers.test.ts`.
>   - The **Azurite** run, which needs Docker.
>   - A **real Azure** run, which needs an install with budget, as P8 says.

## Alternatives weighed

- **A database-backed blob adapter (`OPENWOP_SURFACE_BLOB=database`) instead of
  a media table.** One mechanism, and replays and exports would gain durability
  too. Rejected: it makes the database a general object store, the opposite of
  WS3's goal; `mediaBytesTarget`'s "durable backend" test and the
  `object-storage` check would both report a database as object storage; and
  the fold and teardown would need key-prefix handling the table gets free.
- **Keep bytes inline on installs without object storage** (ADR 1168's
  position). Rejected now that the packs are read: that is three of six packs.
- **Bucket lifecycle rules as the expiry** (the plan's BLOB-6). Rejected in D4.
- **Add `getRange` to `BlobSurface`.** Rejected: wire surface, RFC needed, and
  no node asked for it.
- **Fix the fold by copying objects to the new tenant prefix.** Rejected: an
  object copy per asset inside an account adoption, with partial failure to
  handle. A stored key costs one field.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Rollback |
|---|---|---|---|
| P1 | D7: `blobKey` on the row, teardown walks rows then prefix | `adr1219-media-fold.test.ts`: fold a tenant with a `'blob'` asset, resolve it, tear the new tenant down, list the bucket empty. Sabotage: read the key from `tenantId` again | revert; rows with `blobKey` still read by the fallback |
| P2 | D1: record the production reading in this ADR | none (a reading). **Blocked on production access** | n/a |
| P3 | D5: `getRange` on memory, S3, GCS; `readHead` uses it | unit test counts bytes fetched for a 4 MB asset (≤ the prefix); sabotage: `readHead` calls `get` | revert; fallback path is the old one |
| P4 | D3 release N: migration, storage methods, `'table'` reader, Data Health codes | shared spec on SQLite and pg-mem, plus `-postgres-live`: put, get, range, fold, teardown. Sabotage: drop `tenant_id` from the table and teardown leaves rows | revert before N+1; no row points at the table yet |
| P5 | D3 release N+1: `auto` → `table`, fallback to table, `media-bytes-to-table` (**implemented 2026-12-29**) | conversion test (read-back, raced row, resume); sabotage: skip the read-back | `OPENWOP_MEDIA_BYTES=inline`; moved rows stay readable |
| P6 | D4: `expiresOf` on `media:bytes`, expiry handler, then delete the list sweep. **Needs ADR 1220 D4 and ADR 1221 D1** | expired asset removed with its object by the indexed sweep; sabotage: handler deletes the row only, object remains | re-enable `sweepExpiredMediaAssets` |
| P7 | D6: remove `media:bytes`, then `media:asset`, from the exempt list | `adr1180-value-cap.test.ts` shrink-only pin; a 1 MB inline put under `enforce` is a 413 | re-add the entry |
| P8 | D8: Azure adapter and pack switches | unit tests on signing vectors; opt-in live test against Azurite (Docker). **Real Azure run deferred to an install with budget** | unregister the adapter |
| P9 | ADR 1168 P2: live run on MinIO (local, zero spend) and GCS. **GCS needs a bucket: deferred to an install with budget, or the reference install's existing bucket if one is configured (not verified)** | upload, serve, expiry, teardown, fold | n/a |

P1 comes first because it blocks ADR 1168's own default flip.

### Implementation record

| Phase | Change | Test |
|---|---|---|
| P1 | `blobKey` stored on `'blob'` rows by `storeMediaAsset` and `moveInlineMediaBytesPage`; reads and deletes use `blobKey ?? mediaBlobKey(tenantId, token)`; `purgeTenantMediaBlobs` deletes the keys the tenant's rows name, then its prefix (branch `fix/media-blob-key-survives-fold`) | `backend/typescript/test/adr1219-media-fold.test.ts` (red on the old code, green after) |
| P2 | Recorded under D1 (2026-12-10): the switch to `auto` at 03:11Z and the backfill's `backfill_done` `processed: 78` (4 batches, ~12 s), from Cloud Run logs. **Byte totals not measured** | none (a reading) |
| P3 | `getRange` on the memory, S3 and GCS blob adapters (`HostBlobSurface`, `host/blob/blobRange.ts`); `readHead` → `readMediaAssetHead`, which makes one ranged read for a `'blob'` row and falls back to `get` + slice for an adapter without `getRange`; `guardBlobWrites` names the five run verbs so `getRange` never reaches a run (branch `feat/adr1219-ranged-reads`) | `backend/typescript/test/adr1219-ranged-head.test.ts`: a 4 MB asset's head costs ≤ the 512 KiB prefix on S3 and GCS fakes that count bytes sent. Sabotage (`readHead` back to `resolveMediaAsset`, i.e. `get`): red |
| P6a | D4 steps 1–2. `registerExpiresOf('media:bytes')` stamps `expires_at` from `expiresAtMs` on every put (extend, cap and promote are puts), and the `kv-expiry-stamp` conversion (ADR 1220 P4, #7531) reaches older rows. The expiry handler is a new seam beside `registerExpiresOf`: `registerRowExpiryHandler(ns, handler)` in `hostExtPersistence.ts`; media's re-reads the row and calls `removeMediaEntry` only if its CURRENT `expiresAtMs` has passed. `runRowExpirySweepOnce` (`retentionClassSweep.ts`) runs in the hourly retention tick beside the class sweep: holds read once (a failed read deletes nothing; held tenants excluded in SQL; media rows have no tenant column, so the handler gets the held set and keeps a row whose own `tenantId` is held. A first draft kept every no-tenant row while any hold existed, which would have stopped all media expiry whenever one tenant was on hold; case 8 caught it), `OPENWOP_ROW_EXPIRY_SWEEP=auto\|report\|off`, the dry-run flag forces `report`, at most `OPENWOP_ROW_EXPIRY_MAX_PER_TICK` (5,000) rows a tick. No hour lease, by decision: the handler is idempotent. Not behind ADR 1221's confirmation (D4: existing default-on behaviour). **P6b (D4 step 3), one release later:** delete `sweepExpiredMediaAssets` and its `list()`. Branch `feat/adr1219-p6-media-expiry`. | `adr1219-media-fold.test.ts` 8–9: an expired blob asset leaves with its object, while unexpired, extended and held ones stay; `report` and dry-run count and remove nothing. Sabotage: the handler deletes the row only, so the object remains and 8 goes red. |
| P4 | `media_bytes` (Postgres mig 65, SQLite mig 67): `(tenant_id, token)` primary key, raw bytes (`BYTEA` / `BLOB`), `size_bytes`, `created_at`; Postgres sets `content` to `STORAGE EXTERNAL` (pg-mem cannot parse it and is the only place that skips it, with a warning). Optional storage methods on both adapters: `mediaBytesPut`, `mediaBytesGet`, `mediaBytesGetRange`, `mediaBytesDelete`, each naming the tenant (`tenantArg` in the scope map; listed as not yet replayed under RLS, which blocks only `media_bytes`, a group 3 table). `bytesAt: 'table'` is read on every path: resolve, head, ranged open, delete (with the row), the count, and the move-to-object-storage job skips it. Data Health `media-bytes/in-table` (info) in 4 locales. No write path targets the table yet (expand first). Decisions taken without asking: the primary key is `(tenant_id, token)`, not `token` plus a tenant index, so every read names the tenant and a fold re-stamps the key in place; `mediaBytesStats` is not added: the counts come from the pointer rows, which carry each file's size, so Data Health needs no cross-tenant read of the bytes. | `storageContractCases` mediaBytes (put, whole and ranged read, short range at the end, replace, delete, a foreign tenant reads, ranges and deletes nothing) on SQLite and real Postgres (`storage-contract-postgres-live`); pg-mem skips it (no byte-exact bytea round trip). `adr1168-media-bytes-in-blob` cases 11–12 (resolve, head, range, count, delete with the asset, the move job leaves it, a missing row resolves null and keeps its pointer). Sabotage: SQLite get without the tenant ⇒ red |

## A+ exit test

From the plan, corrected:

1. Zero inline byte rows remain on the reference install, by query
   (`media-bytes` reads `all-external` or `in-table`, `rows: 0`).
2. Upload, serve, ranged head read, expiry, teardown **and tenant fold** pass
   against real S3-compatible storage (MinIO) and real GCS. Azure passes on the
   emulator and is labelled so.
3. The size ratchet goes red when a test collection stores a large value, and
   `media:bytes` is not on the exempt list.
4. Data Health shows `host_ext_kv` size before and after, and the
   `hostext:media:bytes:` group shrank to metadata. (The plan's "dashboard shows
   bucket size" is dropped: the app cannot read a bucket's size without a list
   of every object. The `media_bytes` table size is shown where D3 applies.)

## Evaluation matrix

| Question | Answer |
|---|---|
| Owner | Host infrastructure: `host/inMemorySurfaces.ts`, `host/blob/`, storage adapters. Media feature unchanged except `readHead` |
| Toggle or flag | No feature toggle. `OPENWOP_MEDIA_BYTES` (`inline` / `auto` / `blob` / `table`), `OPENWOP_SURFACE_BLOB=azure`, `OPENWOP_BLOB_AZURE_*` |
| Workflow, node pack, agent pack, chat | None — host infrastructure |
| Public surface | None new. The token route is unchanged |
| RBAC and tenant isolation | Objects under a root tenant no run scope can carry (ADR 1168 D5). `media_bytes.tenant_id NOT NULL`; reads check the row's tenant as today. Data Health is superadmin-only |
| Replay and fork | Unchanged from ADR 1168 D5: media reaches the blob surface raw; a replayed node mints a new token |
| Frontend | New codes on the existing `media-bytes` check, four locales. No new page, no chat UI |

## RFC verdict

Host-extension only. No RFC. D5 keeps `getRange` off `BlobSurface` precisely so
the `storage.blob` capability does not change.

## Plan-vs-architecture corrections

- **BLOB-3** is rejected (ADR 1168; CSP).
- **BLOB-6** asked for bucket lifecycle rules. Expiry is per row and mutable, so
  the index on `expires_at` replaces the sweep and lifecycle rules are only a
  backstop for noncurrent objects.
- **The plan's pack table** says aws and gcp have object storage. Neither pack
  provisions or selects one (`aws/main.tf`, `gcp/README.md:54`), and azure has
  none. ADR 1168's "hosts with a durable blob backend (the aws, azure and gcp
  packs…)" is wrong for the packs as shipped.
- **ADR 1168 says the CSP allows images "only from `'self'`, `data:` and
  `blob:`".** It also allows three fixed https hosts. The conclusion stands.
- **Exit test line 4** (bucket size on a dashboard) is dropped, see above.

## Amendments this ADR makes

- **ADR 1168, "What was deliberately not done"** — add:
  > **DECIDED 2026-12-03 (ADR 1219).** Each item here now has a decision:
  > signed-URL redirects stay rejected (D2); the bytes table is D3; the Azure
  > adapter D8; ranged reads D5; indexed row expiry replaces the sweep and
  > bucket lifecycle rules are a backstop only (D4); the size ratchet is D6 with
  > ADR 1220 D2.
- **ADR 1168, D1** — add:
  > **CORRECTED 2026-12-03 (ADR 1219 D7).** The object key is derived from the
  > row's `tenantId`, and the tenant fold rewrites that field. A folded tenant's
  > externalised assets then resolve `null`. Read from code, not yet witnessed.
  > ADR 1219 P1 stores the key on the row. Do not make `auto` the default before
  > it lands.
- **ADR 1168, "White-label and existing installs", first bullet** — add:
  > **CORRECTED 2026-12-03 (ADR 1219).** The aws, azure and gcp packs do not
  > select a blob backend as shipped. Those installs are in the second bullet
  > until the operator configures one.
- **ADR 1168, Phases, row P3** — replace "Wave 1 follow-ups" with "ADR 1219".

## Open questions

- [ ] Production reading for D1. Assumed non-zero and small; nothing here depends
      on the number except the order of P5 and P9.
      > **2026-12-10:** rows recorded (P2, under D1); bytes not measured, so this
      > stays open.
- [ ] Does the reference install have a GCS bucket configured? Not verified. If
      not, P9's GCS half waits for an install with budget.
- [ ] `STORAGE EXTERNAL` and partial `substring` fetch are documented Postgres
      behaviour; the P4 live test must witness that a head read of a 4 MB row
      does not read 4 MB (`EXPLAIN (ANALYZE, BUFFERS)`).
- [ ] The 64 MB adapter read cap (`s3Blob.ts:82-85`) is above the 32 MiB upload
      default (`features/media/routes.ts:68-70`). An operator who raises the
      upload limit past 64 MB must raise the read cap too. Assumed unchanged here.
- [ ] Whether ADR 1227 (privacy proof) accepts "anonymise, do not delete" for
      library bytes. ADR 1227 D2 does not list them as allowed residue. Its
      rule is that a kept row passes the scan only if no raw marker (user id,
      email, run tag) remains, and blob stores join the scan in its P2. This
      ADR assumes anonymised rows meet that rule, per `erasure.ts:8-14`.
