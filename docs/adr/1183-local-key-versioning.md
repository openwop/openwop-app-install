# ADR 1183 — Versioned local BYOK key, with a re-wrap job for rotation

Status: Accepted (2026-11-28). Implemented in the PR that carries this ADR.
Data A+ plan, Wave 3 / WS15, step SEC-1. Host-only: no wire change, no RFC.

## Context

The host keeps some secrets encrypted with a LOCAL AES-256-GCM key
(`backend/typescript/src/byok/encryption.ts`):

| Store | What it holds | Written by |
|---|---|---|
| `byok_secrets` (the `__global__` partition) | host-global refs (`OPENWOP_BOOT_SECRETS`, the Secrets Vault host scope, the Stripe key), the managed-provider env keys, and flat-path secrets of tenants that are not `user:`/`ws:` | `secretResolver.setSecret`, `managedProvider.bootstrapManagedProvider` |
| `connections:oauth-client` (host-ext collection) | host OAuth client secrets | `sealHostSecret` via `oauthClientStore` |

The KMS envelope (`kmsEncryption.ts`) is a different path. It protects
signed-in tenant secrets, webhook secrets, A2A push credentials and approval
inputs with a per-record DEK wrapped by the cloud KMS key. It never uses the
local key, and KMS keys rotate on the KMS side. An install with KMS configured
still uses the local key for the rows above, which is why `DEPLOY.md` requires
`OPENWOP_BYOK_ENCRYPTION_KEY` even when `OPENWOP_BYOK_KMS_KEY` is set.

Before this ADR the local key had no identity. A record was
`{ v: 1, iv, ct, tag }`, decrypted with whatever key was configured.
`DEPLOY.md` and `deploy/RESTORE.md` therefore said **never rotate it**: a
new key made every stored secret unreadable. A leaked key could not be
replaced without re-entering every secret by hand.

## Decision

### 1. Every new local ciphertext names its key

New writes are v2:

```json
{ "v": 2, "kid": "<key id>", "kcv": "<16 hex>", "iv": "…", "ct": "…", "tag": "…" }
```

- `kid` is the key id. Grammar `^[a-z0-9][a-z0-9-]{0,23}$`, lowercase because
  it is embedded in the re-wrap job id.
- The GCM AAD binds the key id **and the row's storage identity**:
  `JSON ["openwop-byok-local", 2, <kid>, <store>, <key>]`. `kid` cannot be
  edited, and a v2 record copied onto another row (another ref, another
  tenant's flat key `<tenant>::<ref>`, another store) fails authentication as
  `decrypt_failed` instead of decrypting as that row's secret.

  > **Review correction (2026-11-28, PR #6400).** The first draft bound only
  > `kid` (`openwop-byok-local:v2:<kid>`), so a v2 ciphertext moved between
  > `byok_secrets` rows still decrypted. Fixed while v2 was still unreleased,
  > mirroring the KMS v3 `(tenantId, credentialRef)` binding ("M2" in
  > `secretResolver.ts`). The binding (`LocalKeyBinding { store, key }`) is:
  > `byok_secrets` + the exact storage key for `setSecret`/`resolveSecret` and
  > the managed-provider env rows (`byokSecretsBinding`), and
  > `connections:oauth-client` + the provider id for host OAuth client
  > secrets. `encrypt` and `decrypt` take it as a required argument and refuse
  > an empty one; each re-wrap store declares the binding its writer uses, and
  > the job re-seals every row with its own. v1 rows stay AAD-less.
- `kcv` is a key check value: the first 8 bytes of
  `HMAC-SHA256(key, "openwop-byok-local-kcv-v1")`. It lets a read tell "this id
  now names different material" (`key_mismatch`) apart from tampering
  (`decrypt_failed`). It reveals nothing usable about a 256-bit key.

v1 records stay readable. Nothing rewrites them except the re-wrap job.

### 2. Keyring configuration

| Variable | Meaning |
|---|---|
| `OPENWOP_BYOK_ENCRYPTION_KEY` | current key material, 64 hex (unchanged). Dev falls back to `data/.byok-master-key`; production never auto-generates (SEC-3). |
| `OPENWOP_BYOK_ENCRYPTION_KEY_ID` | current key id. Default `1`. |
| `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS` | read-only previous keys: `<id>:<64 hex>[,<id>:<64 hex>…]` |

Keys are deployment secrets. Bind them the same way as the current key
(Cloud Run `--update-secrets`, the pack's secret store). They cannot go through
`OPENWOP_BOOT_SECRETS`, because that mechanism writes into the store the key
protects. Rows never hold key material.

The keyring loads at boot (`configureSecretResolver`). It **refuses to load**,
so the host does not start, when:

- the current id or any previous id is malformed;
- a previous id equals the current id;
- an id appears twice in the previous list;
- the same key material appears under two ids;
- a previous entry is not `<id>:<64 hex>`. The error names the entry's
  position, never its text, because the text may be key material.

A malformed id is never echoed either. A reversed entry (`<64 hex>:2`) or a key
pasted into `OPENWOP_BYOK_ENCRYPTION_KEY_ID` puts the whole key in the id
position, and the error lands in the boot crash log. The message names the
variable (and entry number), the value's length, and whether it looks like hex
key material. It contains none of the value's characters.

> **Review correction (2026-11-28, PR #6400).** The first draft printed the id
> (`… "<id>" is malformed`), which leaked the full key in both cases above.

So no write can ever be made under an ambiguous key.

### 3. Decrypt rule

- **v2:** decrypt with exactly the key `kid` names. No fallback.
  An unconfigured id is `unknown_key_id`. A KCV mismatch is `key_mismatch`.
  A failed tag is `decrypt_failed`.
- **v1:** the only trial-decrypt. Try the current key, then each previous key
  in configured order. GCM authenticates, so a wrong key fails its tag check
  (false accept 2^-128) and never returns garbage. Trial is needed because a v1
  record does not say which key wrote it. It is confined to v1 because once a
  record names its key, trying other keys could only hide a misconfiguration
  and multiply decrypt cost.

Every failure is a typed `LocalKeyDecryptError { code, kid? }`. Its message
names key ids only. `resolveSecret` keeps its contract: a ref it cannot open
reads as unresolvable (`null`), never as an empty string. It logs
`failed to decrypt BYOK secret` with `code` and `keyId`. `openHostSecret`
throws, and `getHostOAuthClient` fails closed to "unconfigured", as before.

### 4. Re-wrap job

`byok/localKeyRewrap.ts` registers an ADR 1164 backfill,
`byok-local-key-rewrap-to-<current id>`.

- It walks every local-ciphertext store in a fixed order. `byok_secrets` is
  built in. Other stores register through `registerLocalCiphertextStore`;
  `oauthClientStore` does so explicitly at boot in `index.ts`, so import order
  can never drop it.
- For each row that is v1 or under another id: decrypt, re-encrypt under the
  current key, and **compare-and-swap against the exact bytes read**
  (`Storage.compareAndSwapEncryptedSecret`, new; the host-ext collection's
  existing `compareAndSwap`). A concurrent `setSecret` already writes under the
  current key, so it wins and the job re-reads and finds nothing to do. A row
  deleted meanwhile stays deleted: the swap never inserts.
- Plaintext is preserved by construction. Report-only mode is not needed.
- A row no configured key can open **blocks** the job, but does not stop the
  walk. The row is recorded in the cursor (`store`, key, code, key id, never
  material), skipped, and logged as `local_key_rewrap_row_blocked`. Every later
  row is still converted, so one pass finds every unreadable row. At the end of
  the walk the recorded rows are re-checked. If any is still unreadable, the
  batch throws `local_key_rewrap_blocked` naming all of them (first five in
  the message, plus a count). The runner keeps the previous cursor, records
  `lastError`, and never writes the done marker, and every retry or later slice
  re-checks the recorded rows. So "done" always means no row still needs an
  older key. Restoring the key, re-entering the secret or deleting the row
  unblocks it. At most 200 blocked rows ride in the cursor; beyond that they
  are counted, and once the tracked ones clear the job walks again from the
  top instead of assuming the counted ones were fixed.

  > **Review correction (2026-11-28, PR #6400).** The first draft threw from
  > the batch that met the blocked row, without advancing the cursor. Retries
  > re-walked the same window, so rows after it were never reached, converted
  > or counted in `lastError`.
- `remaining()` counts rows not under the current id, unreadable rows included.
  Data Health and `reportBackfills` show it.
- The id includes the target key because a backfill done marker is permanent.
  Each rotation gets a fresh job.
- The job is registered **only while a previous key is configured**, that is,
  during a rotation. With one key there is nothing to retire. Legacy v1 rows
  stay v1 until the first rotation's job converts them (step 2 below), which
  keeps them readable by a rollback to a release older than this ADR.

  > **Correction (2026-11-29, ADR 1190 / SEC-2).** Legacy v1 rows no longer wait
  > for a rotation. ADR 1190's `secret-envelope` backfill converts every v1 row to
  > v2 under the current key whether or not a previous key is configured, so a
  > rollback below this ADR stops reading them once it has run. An operator who
  > needs that rollback sets `OPENWOP_BYOK_SECRET_ENVELOPE_MIGRATION=hold` (ADR
  > 1190 §D6). The rotation job above is unchanged.
  >
  > > **Corrected again (2026-11-29, ADR 1190 review on #6419): "unchanged" was
  > > wrong under the hold.** The rotation job converted v1 rows too, so a hold
  > > set for the rollback did not hold during a rotation. While the hold is set,
  > > the rotation job now leaves v1 rows v1; a held row that only an older key
  > > opens blocks the rotation (`held_legacy_under_older_key`) instead of being
  > > converted, because retiring that key would lose it. The hold is read per
  > > process, so it must be set on every running revision.

### 5. Rollback

Code older than this ADR rejects v2 records (`unsupported encryption record
version: 2`). After upgrading, a secret SAVED by the new release is unreadable
to an older release if the operator rolls back. Nothing is lost: the
ciphertext is unchanged, and rolling forward again reads it. Rows written
before the upgrade stay v1 until a rotation, so a rollback before any
rotation affects only secrets saved since the upgrade. Do not roll back
below this release after starting a rotation.

> **Correction (2026-11-29, ADR 1190).** "Rows written before the upgrade stay
> v1 until a rotation" is no longer true once ADR 1190's `secret-envelope` job
> has run: it converts them. Do not roll back below this release after that job
> has run either, unless it was held (ADR 1190 §D6).

## Operator rotation procedure

1. Generate the new key: `openssl rand -hex 32`. Choose a new id that has never
   been used, such as `2` or `2026-11`. **Never reuse an id for new material.**
2. Deploy with the new key as current and the old key as previous:
   ```
   OPENWOP_BYOK_ENCRYPTION_KEY=<new hex>
   OPENWOP_BYOK_ENCRYPTION_KEY_ID=2
   OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS=1:<old hex>
   ```
   (On an install that never set an id, the old key's id is `1`.) Every
   instance must restart with this config. All new writes now use key `2`, and
   every existing secret still reads.
3. **Retire every older revision**, so that no instance of a pre-rotation
   revision is still running. A superseded Cloud Run revision keeps its
   instance alive as long as a request holds it open, and keeps running every
   daemon (ADR 0802, WHD-28). **Deleting the revision does not stop that
   instance.** Such an instance only knows key `1`, so any secret it saves is
   written under key `1`, including **after** the job has reported done. Check
   that no old revision has a live instance (the Cloud Run instance-count
   metric per revision) before step 5. When in doubt, wait for the old
   instance to drain, or force new instances on every routable revision.
4. Wait until `byok-local-key-rewrap-to-2` shows `done` with `remaining: 0` in
   Data Health or `reportBackfills`. If it shows `local_key_rewrap_blocked`,
   fix the named rows first.
5. Re-check step 3 (no pre-rotation instance still running), then remove the
   old key: drop `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS` (or the `1:` entry) and
   redeploy. Never remove the previous key while a pre-rotation instance may
   still be writing: "done" only covers rows that existed when the job looked. **Archive the old key material offline. Do not
   destroy it yet.** A backup restored from before the rotation still needs it.

> **UPDATED 2026-12-03 (ADR 1218 D5):** this procedure is rehearsed end to end by ADR 1218
> D5, including a restore of a pre-rotation backup with and without the old key.
> Corrections the drill finds are added here.

## Failure modes

| Situation | What happens |
|---|---|
| Malformed or colliding id, malformed previous entry, same material twice | Boot fails with `LocalKeyConfigError`. Nothing is written. |
| Old key removed too early | Affected reads fail with `unknown_key_id` (logged with the id). The secret reads as unresolvable, never as empty. Restoring the key restores the reads, because ciphertexts are never deleted or rewritten by a read. |
| Key material changed but id kept | `key_mismatch` on every row under that id, instead of an opaque tag failure. |
| Concurrent secret write during re-wrap | The CAS loses. The job re-reads and the new value survives. |
| Row tampered or corrupt | `decrypt_failed` / `malformed_record`. The job stays blocked on it until it is re-entered or deleted. |
| v2 record copied onto another row | `decrypt_failed`: the AAD binds the row identity. The copy reads as unresolvable; the original still reads. |
| Several unreadable rows | One pass reports every one of them (`local_key_rewrap_blocked: N row(s)`), converts everything else, and stays not done. |
| Key pasted into an id variable, or a reversed previous entry | Boot fails naming the variable and length only. The key never reaches the log. |
| Old revision writes under the old key after the job finished | Residual risk, covered by step 3. If it happens anyway, removing the old key makes that row fail closed (`unknown_key_id`), and the next rotation's job reports it as blocked. Restoring the key recovers it. |
| Rollback below this release | Older code rejects v2 rows, so secrets saved since the upgrade read as unresolvable on the old release. They read again after rolling forward (§5). |
| Keyring changes while a job runs | The job refuses the batch (`local key changed … restart required`) and does not mark the wrong target done. |

## Alternatives considered

- **Trial-decrypt every record against every key.** Rejected. It hides
  misconfiguration, costs N decrypts, and gives no way to know when an old key
  is unused.
- **A one-byte header instead of a JSON field.** Rejected. The record is
  already JSON text, and a field keeps v1/v2 discrimination trivial.
- **A key registry row in `__app_meta` (id → fingerprint) checked at boot.**
  Deferred. The per-record KCV catches the same reuse at read time and needs no
  boot-time database round trip.
- **Re-wrap at read time (lazy).** Rejected as the only mechanism. Rows that
  are never read would never convert, so an operator could never safely retire
  the old key.

## Why no RFC

The local key, its record format and its rotation are host-internal storage
details. No run event, capability, endpoint or wire shape changes, and
credential refs stay opaque on the wire. This is host work under the
`CLAUDE.md` RFC gate.

## Implementation record

| Phase | What | Where |
|---|---|---|
| 1 | v2 record, keyring, typed errors, decrypt rule | `src/byok/encryption.ts`, `src/byok/secretResolver.ts`, `src/providers/managedProvider.ts` |
| 2 | `compareAndSwapEncryptedSecret` (SQLite + Postgres) | `src/storage/{storage,sqlite/index,postgres/index}.ts` |
| 3 | re-wrap backfill + OAuth client store adapter, boot wiring | `src/byok/localKeyRewrap.ts`, `src/features/connections/oauthClientStore.ts`, `src/index.ts` |
| 4 | tests | `test/adr1183-local-key-versioning.test.ts` |
| review | no echo of a malformed id; row identity in the v2 AAD; the re-wrap walks past blocked rows and reports all of them; procedure says retire old revisions before removing the previous key | same files, tests 11–13; `DEPLOY.md`, `deploy/RESTORE.md` |

## Open questions

- [ ] Surface `countRowsNotUnderCurrentKey` on the operator Data Health page
      once it lists backfills. No route consumes `reportBackfills` yet.

      > **CORRECTED 2026-12-03 (stale-text audit):** "No route consumes `reportBackfills`"
      > is stale. Data Health does: `buildDataHealthReport` calls it
      > (`backend/typescript/src/features/data-health/service.ts:191`) and the report is
      > served by the Data Health route. `countRowsNotUnderCurrentKey` reaches the deep
      > report as the re-wrap job's `remaining`
      > (`backend/typescript/src/byok/localKeyRewrap.ts:559-561`, read with
      > `withRemaining` when `deep`). There is no separate check for it.

- [x] `DEPLOY.md` and `deploy/RESTORE.md` said "never rotate". Both now say
      "never change it in place" and point at the procedure above.
- [ ] `deploy/compose`, `deploy/fly` and `deploy/render` READMEs tell operators
      to generate the key with `openssl rand -base64 32`, which the 64-hex check
      rejects at boot. That predates this ADR and is left for a separate fix.
