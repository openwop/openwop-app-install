# ADR 1168 — Media bytes live in the blob backend, not in `host_ext_kv`

> **Renumbered 2026-11-27 from 1166.** A parallel session merged ADR 1166
> (nightly release window) to `main` first. Commits on this branch before the
> renumber cite `ADR 1166`; they mean this record.

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR.
A live run against a real object store (P2) is still open.

A stored media asset keeps its metadata in the `media:bytes` row and its bytes
in the blob backend, when a durable one is selected. Reads, expiry changes and
deletes work as before. Rows written before the upgrade are moved by a
background conversion. Hosts with no object storage keep bytes inline, as today.
Host-only: no wire change, no RFC. Data A+ plan WS3 (`DG-ARCH-1`).

## Context

Measured 2026-11-26: `features/media/mediaStorage.ts` → `storeMediaAsset`
(`host/inMemorySurfaces.ts`) wrote each upload and each generated image as a
base64 string inside a `DurableCollection('media:bytes')` row. That is
`host_ext_kv`, the one Postgres table every feature shares. It did so even on a
host that selects `OPENWOP_SURFACE_BLOB=gcs`. Session replay and run exports
already used the blob backend; media did not.

Consequences: base64 inflates every file by a third; the bytes sit in every
database backup and every prefix scan of the hot table; and the expiry sweep
lists every row, bytes included.

## Decision

### D1 — The row points, the object holds

`MediaAssetEntry` gains `bytesAt?: 'blob'`. When set, the stored row's
`contentBase64` is `''` and the bytes are the object at
`media/<encoded tenant>/<token>` under a dedicated root tenant
(`__openwop_media_bytes__`). `resolveMediaAsset` fetches the object and returns
the entry with `contentBase64` filled, so its 31 callers do not change.

> **CORRECTED 2026-12-03 (ADR 1219 D7):** the object key is derived from the row's
> `tenantId`, and the tenant fold rewrites that field. A folded tenant's externalised
> assets then resolve `null`. Read from code, not yet witnessed. ADR 1219 P1 stores the
> key on the row. Do not make `auto` the default before it lands.

### D2 — Where new bytes go: `OPENWOP_MEDIA_BYTES`

| Value | Behaviour |
|---|---|
| `inline` (**default in the release that ships this**) | Always the row, as before. |
| `auto` (default from the following release) | The blob backend when a **durable** one is selected, else inline. The process-local `memory` blob never counts. |
| `blob` | Always the blob backend, even `memory`. For tests and single-node evaluation. |

> **CORRECTED 2026-11-27 (end-of-wave code review, H1) — `auto` was the default,
> and that was unsafe.** A binary from before this ADR reads a moved row's
> `contentBase64`, which is `''`, and serves an empty file. That hits any old
> instance still running during a rolling deploy, and the whole install after a
> rollback. Expand-then-contract fixes it: this release ships the **reader**
> (every read path understands `bytesAt`) with writes left inline; the next
> release flips the default to `auto`. An operator who will not roll back may
> set `auto` now. The conversion is registered only when the target is `blob`,
> so it too waits for that flip.

### D3 — Write order and failure

Bytes are written to the object **first**, then the row that points at them. A
crash between the two leaves an orphan object, never a row with no bytes.

If the blob write fails or is refused, the bytes are stored **inline** and the
failure is logged. An object-store outage must not fail an upload or a model's
generated image. The conversion (D6) moves such rows later.

A row whose object is missing resolves to `null` and is logged. The row is
**not** deleted on that path, so a transient read failure cannot destroy the
pointer.

> **UPDATED 2026-12-03 (ADR 1216 D1):** the inline path is permanent. The contract release
> removes only the legacy byte-row handle on `media:asset` (R2).

### D4 — The stored row is never rehydrated

`extendMediaAssetExpiry` and `capMediaAssetExpiry` used to write back the entry
`resolveMediaAsset` returned. That entry now carries the bytes fetched from the
object, so writing it back would copy them into the row again. Both re-read the
stored row before writing.

### D5 — The blob surface is reached raw, on purpose

Media uses `resolveSurface('blob', …)` directly: without `guardBlobWrites` and
without the host-lane name check.

`guardBlobWrites` refuses a blob write during a **replay**, because a node's
`storage.blob.put` is an external effect a replay must not repeat. Media bytes
are not that. They are the host's own bookkeeping for a token it minted, exactly
as the KV row was, and the KV put was never guarded. A replayed node that stores
media mints a new token and new bytes, as it always has. Routing media through
the guard would turn every such replay into a `ReplayEffectError`.

Nothing a node can name reaches these keys: they sit under a root tenant no run
scope can carry.

### D6 — Conversion for existing rows (ADR 1164)

`media-bytes-to-object-storage` walks `media:bytes` by token. For each inline
row it writes the object, **reads it back and compares**, then swaps the row to
its pointer form by compare-and-swap from the exact row it read. A row that
changed underneath loses the swap and keeps its inline bytes for the next pass.
Expired rows are removed, not moved.

It is registered **only** where new bytes go to the blob backend. On a host with
no object storage a registered job would finish at once and record a
done-marker, and nothing would move when the operator later adds storage.

### D7 — Deletes and teardown

One internal `removeMediaEntry` deletes the object and the row from both
locations. The explicit delete, the expiry sweep and the expired-on-read path
all use it. A failed object delete is logged and does not stop the row delete.

Tenant teardown removes rows through the collection registry, and the rows are
what name the objects. A tenant purge hook (`media:blob-bytes`) deletes every
object under `media/<encoded tenant>/` first. Encoding the tenant means `tA`
cannot match `tA2`.

## What was deliberately not done

- **Signed-URL redirects.** The SPA's content security policy allows images only
  from `'self'`, `data:` and `blob:`, and canvas features would hit cross-origin
  tainting. The backend keeps streaming on the existing token route. This
  removes bytes from the database, which is the goal; it does not yet take the
  backend out of the read path.
- **A dedicated bytes table for hosts with no object storage** (plan BLOB-10).
  Those hosts are unchanged by this ADR.
- **An Azure Blob adapter** (BLOB-11), **ranged reads** (BLOB-7), **bucket
  lifecycle rules replacing the sweep** (BLOB-6), and **the 256 KB field-size
  ratchet** (BLOB-9). The sweep still lists rows, but the rows are now small.

> **UPDATED 2026-12-03 (ADR 1219):** each item here now has a decision: signed-URL
> redirects stay rejected (D2); the bytes table is D3; the Azure adapter D8; ranged reads
> D5; indexed row expiry replaces the sweep and bucket lifecycle rules are a backstop only
> (D4); the size ratchet is D6 with ADR 1220 D2.

## Consequences

- Reads of external media cost one object fetch through the backend.
- An inline row can still appear after the upgrade (blob outage, or
  `OPENWOP_MEDIA_BYTES=inline`). `countInlineMediaBytes` reports how many.
- Bytes for one asset now live outside the database backup. `deploy/RESTORE.md`
  already lists object storage as a separate recovery item; its media note must
  be updated when this ships.

## White-label and existing installs

- **Hosts with a durable blob backend** (the aws, azure and gcp packs, or compose
  with MinIO): from the release AFTER this one (or now, with
  `OPENWOP_MEDIA_BYTES=auto`), new media goes to object storage and existing
  media moves in the background. No operator action.

  > **CORRECTED 2026-12-03 (ADR 1219):** the aws, azure and gcp packs do not select a blob
  > backend as shipped. Those installs are in the second bullet until the operator
  > configures one.

- **Hosts without one**: nothing changes. Adding object storage later starts the
  conversion on the next boot.
- **Rollout**: the release that ships this writes nothing new to object storage
  by default (see the correction under D2), so it is rolling-safe and a rollback
  to the previous image is safe. The FOLLOWING release flips the default to
  `auto`; from then on, rolling back past the release that shipped the reader is
  not safe once rows have moved, and that release's notes must say so.
- **Opting in early** (`OPENWOP_MEDIA_BYTES=auto`): do not roll back past this
  release afterwards. `OPENWOP_MEDIA_BYTES=inline` stops new moves; moved bytes
  stay readable.
- Release notes must list `media-bytes-to-object-storage` under `backfills`.

  > **UPDATED 2026-12-03 (ADR 1215 D3):** listed under `backfills` for 0.24.0 by ADR 1215
  > D3; a parity test fails when a registered conversion is unlisted.

## Tests

`adr1168-media-bytes-in-blob.test.ts` — 11 cases on the real SQLite adapter and
the real in-process blob surface: placement and hydration (1, 2), no rehydrating
write (3), delete and expiry remove the object (4, 5), the default and the
switch (6), a missing object (7), the conversion including the read-back and a
raced row (8, 9), teardown by tenant prefix (10), and replay with a control that
a node's own blob put is still refused (11).

**Run 2026-11-27: 11 of 11 pass**, and the existing media suites still pass
(`media-asset`, `media-byte-gc`, `media-bytes-migration`,
`adr0818-media-serve-hardening`, `adr0818-media-access-probes`: 38 tests across
the six files).

| Sabotage (witnessed 2026-11-27) | Reddens |
|---|---|
| The mover skips its read-back, and the object holds the wrong bytes | 8, 9 |
| `extendMediaAssetExpiry` writes back the hydrated entry | 3 |
| Media goes through the replay-guarded blob surface | 11 |

First run found one test defect, not a code defect: the in-process blob store is
shared across cases, so case 10 counted earlier cases' objects. It now uses
tenants of its own.

**Not yet exercised:** a real S3-compatible or GCS backend. That is P2.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | D1–D7 and the in-gate tests | this PR |
| P2 | Live run against MinIO and GCS | open |
| P3 | Dedicated bytes table, Azure adapter, lifecycle rules, size ratchet | Wave 1 follow-ups |

> **UPDATED 2026-12-03 (ADR 1219):** row P3: "Wave 1 follow-ups" is now ADR 1219.
