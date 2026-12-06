# ADR 1175 — Tenant fold resolves unique-key collisions instead of rolling back

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR. Data
A+ plan Wave 2, WS6 task CON-8.

When `reassignTenant` (the ADR 0003 adopt-migration that folds an anonymous
session into an account) meets a source row whose unique key already exists at
the destination, it no longer aborts. Usage counters are added together, and any
other row keeps the destination's copy. Both are counted in a new
`foldCollisions` field. SQLite and Postgres in lockstep. Host-only: no wire
change, no RFC.

## Context

The fold re-keys every table with a `tenant_id` column in one transaction:

```sql
UPDATE <table> SET tenant_id = $to WHERE tenant_id = $from
```

Eight tables have a unique key that includes `tenant_id`:

| Table | Unique key |
|---|---|
| `workflows` | `(tenant_id, workflow_id)` |
| `byok_secrets` (Postgres) / `byok_tenant_secrets` (SQLite) | `(tenant_id, credential_ref)` |
| `managed_provider_usage` | `(tenant_id, date, provider_id)` |
| `media_provider_usage` | `(tenant_id, date)` |
| `byok_chat_usage` | `(tenant_id, provider_id, date_utc)` |
| `user_agents` | `(tenant_id, agent_id)` |
| idempotency | `(tenant_id, endpoint_id, idempotency_key)` |
| `workspace_files` | `(tenant_id, workspace_id, path)` |

If the source and destination both held a row with the same key, the `UPDATE`
raised a unique violation and the whole fold rolled back. Three realistic cases:

- a person who added an `openai` key while anonymous and also has one on their
  account;
- both sides used the managed provider on the same day;
- a workspace file at the same path.

The adoption then failed on every sign-in, and the anonymous work was stranded.
The host-ext KV half of the fold already handled collisions (destination wins,
`hostExtKeysDeduped`); the SQL half did not.

**Reproduced** on real Postgres by the new test before the fix:
`duplicate key value violates unique constraint "byok_secrets_pkey"`.

## Decision

### D1 — Find the keys from the schema

The adapters read each table's unique keys from the live schema, so no table
list is hand-kept and a new table is covered by construction. This matches how
the fold already finds its tables.

- **Postgres:** `pg_index`, skipping expression and partial indexes.
- **SQLite:** `pragma_index_list` / `pragma_index_info`.

On a catalog that cannot answer (pg-mem), the map is empty and the old behaviour
remains.

### D2 — Resolve before re-keying

For each such key, before the `UPDATE`:

| Table kind | What happens |
|---|---|
| Counter (`TENANT_FOLD_SUM_COLUMNS`: managed, media and chat usage) | the source's counts are added to the destination's row |
| Any other | the source row whose key exists at the destination is deleted, so the destination's copy wins |

Then the `UPDATE` moves everything left. The fold stays one transaction, and a
re-run finds nothing under the source.

### D3 — Destination wins

The destination is the account the person signed into. Its credential, workflow
or file is the one they have been using. Keeping it matches the KV fold's rule
and the GEN-1c run-budget rule. The source row is not silently dropped: it is
counted per table in `foldCollisions` and logged as `tenant_fold_collisions`.

Usage is summed, not dropped, because dropping it would undercount a day's spend
against the daily caps.

### D4 — Postgres arrays as text

The catalog query casts `attname` to `text`. node-pg does not parse `name[]`
and returns the literal `{tenant_id,credential_ref}`, which silently produced
an empty key map: the fix's own first bug, caught by the live test.

## Alternatives weighed

- **Rename the source row** (for example `openai (2)`). Credential refs and
  workflow ids are referenced elsewhere by name, so a rename would break those
  references.
- **Source wins.** It would replace the key the account has been using with one
  typed into an anonymous session.
- **A hand-kept list of colliding tables.** The fold already rejected that
  approach for its table list (ADR 0003 coverage model).

## White-label and existing installs

No migration and no operator action. Folds that used to fail start succeeding
after the upgrade, on the person's next sign-in.

## Tests

`backend/typescript/test/adr1175-tenant-fold-collisions.test.ts`: the same
scenario on SQLite and on real Postgres (`OPENWOP_PG_TEST_DSN`). It checks:

- a colliding credential (destination kept);
- a non-colliding credential (moved);
- colliding usage (summed);
- the collision counts;
- idempotence.
