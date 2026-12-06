# ADR 1202 — Anonymous BYOK secrets persisted with an expiry (SEC-3)

Status: implemented (behind `OPENWOP_BYOK_ANON_PERSIST`, default off; production enablement is an open question)

Plan item: Data A+ plan, WS15 **SEC-3** (Wave 3, PR P14). The Wave 3 ruling
called this "ADR 1201"; that number went to recovery tiers, so this ADR took
the next free one from `check-adr-refs.mjs --reserve`.

## Context

`src/byok/secretResolver.ts` has three lanes:

| Tenant | Posture | Where the secret lives |
|---|---|---|
| `user:` / `ws:` | always | `byok_secrets` (PG) / `byok_tenant_secrets` (SQLite), KMS envelope v3, AAD = (tenant, ref) |
| anything else, `OPENWOP_BYOK_EPHEMERAL=true` | the public demo | a per-process `Map<tenant, Map<ref, plaintext>>` |
| anything else, ephemeral off | self-host | the flat `byok_secrets` `__global__` partition, key `<tenant>::<ref>`, ADR 1183 local key v2 |

On the demo posture an anonymous visitor's key lives only in the memory of the
instance that took the write. A deploy, a cold start, or a request routed to a
second instance loses it, and the visitor re-enters it. The Map has no expiry of
its own; it is cleared by the admin cleanup endpoint (in-process `lastSeen`) or
by a restart.

SEC-3 asks for anonymous secrets kept under the same at-rest protection as other
secrets, with a short expiry.

## Decision

### D1 — A host option, default off

`OPENWOP_BYOK_ANON_PERSIST=on` turns the lane on. Anything else (unset,
`off`, a typo) is off. When off, nothing in this ADR changes a read or a write:
the Map lane is untouched, no row carries an expiry, and the only new code that
runs is the expired-row purge, which finds nothing.

The option takes effect only where anonymous secrets are in memory today, i.e.
when `OPENWOP_BYOK_EPHEMERAL=true`, and only for `anon:` tenants. Without
ephemeral mode anonymous secrets already persist on the flat local-key path; the
option then does nothing and boot logs a warning saying so. `demo` and
conformance tenants stay on the Map.

`OPENWOP_BYOK_ANON_SECRET_TTL_HOURS` sets the expiry: default 24 (the anonymous
cookie's TTL), clamped to 1..168. The expiry is fixed at write time; setting the
same ref again restarts it. A read does not extend it.

### D2 — Storage: the tenant-row table gains `expires_at`

Anonymous rows are written as **tenant rows** (PG `byok_secrets` with
`tenant_id = 'anon:…'`; SQLite `byok_tenant_secrets`), never in the `__global__`
partition. That keeps them out of ADR 1190's `__global__` question and inside
the `tenant_id` introspection that teardown and the fold already walk.

- Migration (PG 57, SQLite 59): `expires_at` nullable, no default, plus a
  plain index on it (not a partial one: pg-mem drops NULL rows from an
  `IS NULL OR …` read through a partial index, measured while building this).
  Expand-only, catalog-only `ADD COLUMN`.
  Existing rows read NULL = never expires.
- `upsertTenantSecret` takes an optional `expiresAt` (existing callers pass
  none, so signed-in rows stay NULL; an upsert writes the column, so a signed-in
  rewrite of a ref can never inherit an expiry).
- Every tenant-row read (`getTenantSecret`, `listTenantSecretRefs`, the new
  `getTenantSecretWithExpiry`) filters `expires_at IS NULL OR expires_at > now`.
  For NULL rows the filter is a no-op.
- `purgeExpiredTenantSecrets(nowIso, limit)` deletes expired rows in a bounded
  batch.

### D3 — Encryption at rest: the same envelopes, chosen by configuration

- KMS configured: the KMS envelope **v3**, AAD = (anon tenant, ref), exactly as
  for `user:` rows. A v2 (unbound) KMS record is refused on this lane.
- No KMS: the ADR 1183 local keyring, v2 record, bound to
  `{store: 'byok_secrets.anon', key: '<tenant>::<ref>'}`. The store name differs
  from the flat path's, so a flat-path ciphertext copied into an anonymous row
  (or back) fails authentication.

The reader uses the envelope the current configuration writes. A row written
under the other posture (KMS added or removed since) reads as absent, logged
with a code. Plaintext is never stored, never logged; logs carry tenant id, ref
name, tier and an error code only.

Key rotation: the local-key re-wrap job (ADR 1183) walks the flat partition, not
these rows. They expire within the TTL (≤ 7 days), so the rule for an operator
is: keep a retired local key in the keyring for at least the TTL after
rotating. Recorded in DEPLOY.md's rotation note.

### D4 — Expiry hides immediately, the sweep purges

- The read filter (D2) hides an expired row on the next read.
- The plaintext cache entry for an anonymous row expires at
  `min(now + 5 min, expiresAt)`, so the cache cannot outlive the row.
- The retention sweep tick purges expired rows (bounded batches), as a
  default-on hygiene leg beside WHROT-1: it deletes only rows nobody can read.
  It runs whether or not the option is on, so turning the option off still
  cleans up. The sweep loop also starts when the option is on, even if every
  other retention half is off.

### D5 — The fold carries or drops; it never re-keys

`reassignTenant` re-keys every `tenant_id` table, `byok_secrets` included. A
re-keyed anonymous row would carry the anonymous tenant in its AAD or binding,
so it would never decrypt for the user, and it would keep its expiry. So the
migrate route runs `foldAnonPersistedSecrets(anon, user)` **before**
`reassignTenant`:

1. if KMS is configured, each live anonymous row whose ref the user does **not**
   already hold is decrypted and written to the user tenant through `setSecret`
   (KMS v3, no expiry: the user's own secret now). A ref the user already holds
   is **not** carried: the destination wins, as in every other fold collision
   (ADR 1175). Review finding H1: carrying over an existing ref lets a planted
   anonymous cookie replace a signed-in user's key with an attacker's;
2. then every anonymous secret row is deleted: carried, skipped, failed or
   expired.

A failed carry is dropped, not retried: the anonymous cookie is promoted at
sign-in, so no retry would come, and leaving the row would let the fold move it
undecryptable. The count goes into the existing `secretsFailed` audit field.
Without KMS the user tenant cannot hold secrets at all, so everything is
dropped. The step runs whether or not the option is on (rows may outlive a flip
to off).

### D5a — Write caps on the lane

An anonymous tenant is minted without sign-in, so a durable lane must be
bounded (review finding H2; the BYOK route caps neither count nor size). On this
lane `setSecret` refuses, with `validation_error` (400):

- a value over 16 KiB (a service-account JSON is about 2.5 KiB);
- a new ref when the tenant already holds 32 live refs (re-setting an existing
  ref is always allowed).

### D6 — Erasure

The anonymous reaper (ADR 0372) and account deletion reach these rows through
`deleteAllTenantData`'s `tenant_id` introspection, and then clear the plaintext
cache (`clearTenantSecretCache`). No new teardown step is needed. A test pins
that the reaper's SQL step removes an anonymous secret row.

The admin cleanup endpoint (`routes/admin.ts`, in-process `lastSeen`) still
clears only the Map lane. Persisted rows are bounded by their expiry and the
sweep instead (review finding M5).

### D7 — Tenant isolation

Rows are keyed `(tenant_id, credential_ref)`. Every read is parameterised by the
caller's own tenant; there is no listing across tenants. Under both envelopes a
row handed to another tenant fails GCM authentication (D3). A test pins that a
second anonymous tenant can neither read nor list the first's ref.

### D8 — Enabling order (deploy skew)

A revision from before this ADR has no `expires_at` filter and an upsert that
does not write the column. If such a revision served a sign-in while anonymous
rows existed, its fold would re-key them into the user tenant (undecryptable,
still expiring), and a later rewrite of that ref on the old revision would keep
the expiry. So: **turn the option on only after every pre-1202 revision has
stopped serving** (ADR 0802: check for live instances on old revisions). The
migration alone is safe under skew: with the option off no anonymous row is
written. Recorded in DEPLOY.md beside the option (review finding M3).

## Alternatives weighed

- **Keep the Map, add a TTL.** Fixes nothing the plan asks for: still lost on
  restart and across instances.
- **Write anonymous rows on the flat path with an expiry.** Puts more tenant
  data in the `__global__` partition, which ADR 1190 and ADR 1185 Q4 are trying
  to retire; and the flat path has no tenant column to tear down by.
- **Let the fold re-key the rows.** Cryptographically wrong (D5).
- **Always KMS, refuse without it.** The compose, Fly and Render packs run
  without KMS; the local key is the same at-rest bar the flat path already
  meets there.

## Implementation plan

| Phase | What | Where |
|---|---|---|
| P1 | Migration, adapter methods, expiry filter | `storage/{postgres,sqlite}/`, `storage.ts` |
| P2 | Resolver lane, cache cap, fold helper | `byok/secretResolver.ts`, `routes/migrate.ts` |
| P3 | Sweep leg, boot warning, daemon start condition | `host/retentionSweepDaemon.ts`, `index.ts` |
| P4 | Tests (off = unchanged; restart-equivalent; expiry hides then purges; fold; isolation) | `test/adr1202-*.test.ts` |

## Implementation record

| Phase | What landed | Tests |
|---|---|---|
| P1 | PG mig 57 (`byok_secrets.expires_at` + index), SQLite mig 59 (`byok_tenant_secrets.expires_at` + index); `upsertTenantSecret(…, expiresAt?)` always writes the column; `getTenantSecret` / `listTenantSecretRefs` / new `getTenantSecretWithExpiry` hide expired rows; new `purgeExpiredTenantSecrets` (tenant rows only, never `__global__`). | `test/adr1202-anon-secrets-expiry.test.ts`, storage block on SQLite and pg-mem |
| P2 | `secretResolver.ts`: `anonPersistLane()`, seal/open by configured envelope (KMS v3 only, or local v2 bound to `byok_secrets.anon`), cache capped at row expiry, D5a caps, `foldAnonPersistedSecrets`; `routes/migrate.ts` runs it before `reassignTenant` and audits `secretsSkipped` / `secretsDropped`. | resolver block |
| P3 | Retention sweep purge leg (default on, before the dry-run return); the loop also starts when the option is on; boot posture log; `.env.example` + DEPLOY.md row. | — |

Two pg-mem limits were found and designed around rather than tested around:
a partial `WHERE expires_at IS NOT NULL` index made pg-mem drop NULL rows from
`IS NULL OR …` reads, and `IS NOT NULL AND expires_at <= $1` read as empty
through the index. The index is a plain one, and the purge relies on `<=`
excluding NULL, which is the same SQL on real Postgres.

Witnessed red (each fix reverted alone, the file re-run, then restored): the
SQLite expiry filter (3 tests), the cache cap (1), destination wins (1), the
value cap (1), the lane predicate (8), v3-only on the KMS lane (1), the fold's
delete (2), the PG purge (1), and the PG upsert clearing `expires_at` (1).

Ceiling: the fold's ORDER in `routes/migrate.ts` (before `reassignTenant`) is
not route-tested (the route needs OIDC plus an anonymous cookie). The resolver
test runs helper → `reassignTenant` in the route's order and checks the result.
No real-Postgres run: this file is pg-mem and SQLite only.

## Architecture review (/architect, Track A, 2026-11-30)

Reviewed on the draft, before any code. No CRITICAL finding: the draft already
kept the fold from re-keying secrets.

| # | Sev | Finding | Resolution |
|---|---|---|---|
| H1 | HIGH | The fold carry upserted, so an anonymous row overwrote the user's own ref. With persistence, cookie fixation could replace a signed-in user's key with an attacker's, routing the victim's prompts to the attacker's provider account. | D5: destination wins; carried only when the user lacks the ref; test. |
| H2 | HIGH | The BYOK route caps neither value size nor ref count. A durable lane for tenants minted without sign-in is a storage-growth vector. | D5a: 16 KiB value cap, 32 live refs per anonymous tenant; tests. |
| M3 | MED | Deploy skew: an old revision's fold re-keys anonymous rows, and its upsert leaves `expires_at`. | D8 operating rule plus the new upsert always writing the column. |
| M4 | MED | `kmsDecrypt` still opens unbound v2 KMS records. | D3: the lane refuses anything except v3; test. |
| M5 | MED | The admin cleanup endpoint clears only the Map. | D6 states it; expiry and the sweep bound persisted rows. |
| L6 | LOW | Another instance's plaintext cache outlives a fold or reap by up to 5 min. | Existing behaviour for all lanes; capped at the row's expiry (D4). Accepted. |
| L7 | LOW | KMS cost per anonymous write and cache-miss read. | Bounded by D5a and the cache. Accepted. |
| L8 | LOW | The migrate route needs OIDC plus a cookie, so a route test is heavy. | Tested at helper level, plus a storage-level helper → `reassignTenant` sequence. Stated ceiling. |
| L9 | LOW | Lane selection must be one predicate. | `anonPersistLane()` used by every resolver entry point. |

## Open questions

- [ ] Production enablement on the demo needs its KMS posture (operator config).
- [ ] The Map lane's fold (`migrateEphemeralSecretsToTenant`) still
      overwrites an existing user ref (H1's hazard, pre-existing, default
      posture). Not changed here to keep this PR zero-change when off; it
      deserves its own fix.
- [ ] Whether the flat-path anonymous rows (ephemeral off) should move to this
      lane too: left to ADR 1185 Q4 / ADR 1190's `__global__` item.
