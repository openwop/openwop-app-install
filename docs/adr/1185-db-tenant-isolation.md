# ADR 1185 — Database-enforced tenant isolation (Postgres row-level security)

Status: Accepted (2026-11-30), with the Wave 3 corrections below. It moves to
`implemented` only after ISO-8 (enforce); ISO-6 alone does not implement it.
**Corrected 2026-12-03 (user direction): the four-week log-only entry bar is
replaced by evidence an install produces in hours, and enforcement is built
for table group 1 (D6, "CORRECTED 2026-12-03"). The status stays Accepted:
groups 2 to 4 are not enforceable yet.**
Proposed (2026-11-28). This PR records the model (ISO-4) and its
measured cost (ISO-11). It adds no policy and changes no production query path.
Enforcement needs the plan's D4 staged rollout (log-only first) and is opt-in
per install. Host-only: no wire change, no RFC. Data A+ plan WS10b; closes
`INFRA-4`.

Revised the same day after review (PR #6410): migrations get their own owner
role (D2, D4), host-global secrets are host-only (D3), request-time
cross-tenant reads are enumerated (D2a), a missing scope throws under enforce
(D7), the shadow check has a shared-shape variant (D5), and boot alters RLS
state only on change (D6). Each is an inline correction note at the decision
it changes; the original text stays above it.

> **CORRECTED 2026-11-30 (Wave 3 pre-implementation ruling, accepted with
> this note).** A static review of the train tree (`01f388106`) before any
> ISO-6 code found that the model holds but the shadow's mechanics and the
> dependency order do not. Each is an inline note at the decision it changes:
> the database shadow alone would flood on every autocommit read, so the shadow
> is two layers (D5); a permissive policy can cost index use on `LIKE` scans
> (D5, Measured cost item 5); `FORCE` breaks `pg_dump` for the owner (D4, Q6);
> shadow needs no ISO-5b roles (D2, Phases); the table inventory missed
> tables and mis-filed `idempotency` (D3, ISO-9); `byok_secrets` is not a
> shared-read table (Measured cost item 4); and ISO-5's first step is
> implemented by ADR 1189 (Phases). The model (D1, the three roles, FORCE,
> opt-in enforce) is unchanged, which is why this ADR is accepted now and the
> code is reviewed against it.

The two decisions this one builds on are still open PRs: tenant keys on the
audit log and the run's child tables (#6312) and the feature-store shape
(#6391). They are cited by PR here so this ADR's references resolve whichever
merges first.

## Context

Measured on `origin/main` at `178e447e3` (2026-11-28):

- **Tenant isolation is app-layer only.** Nothing in Postgres stops a query
  from reading another tenant's rows. Every read is correct only because its
  author remembered a `WHERE tenant_id = …`, or checked ownership in the route
  after the read. `INFRA-4` (`docs/steward/DATA-ASSESSMENT.md`) asked for that
  stance to be written down as a decision. This ADR writes it down and plans
  what replaces it.
- **The Postgres adapter is one 3,921-line file** (`storage/postgres/index.ts`)
  with **228 `pool.query` call sites and 13 `pool.connect` sites** (12 in
  storage methods plus the migration client). Every `pool.query` is an
  autocommit statement on whichever pooled connection is free.
- **Most storage methods do not know their tenant.** The `Storage` interface
  (`storage/storage.ts`) has 212 method signatures. 43 of them carry a tenant
  in their signature. `getRun(runId)`, `listEvents(runId)` and
  `getInterrupt(interruptId)` do not, and their callers check ownership after
  the read. The tenant lives on `req.tenantId` (`middleware/auth.ts`), not in
  an ambient context the storage layer can see. The executor runs outside any
  request.
- **Production runs `OPENWOP_PG_POOL_MAX=4`** per instance (CLAUDE.md
  "Postgres connection budget"; `storage/postgres/index.ts:10-20`). Any change
  that holds a connection longer, or needs more round trips per read, is paid
  out of four connections.
- **The tenant key is not on every row yet.** `runs` has `tenant_id NOT NULL`.
  `events`, `interrupts`, `invocation_log`, `invocation_claim` and `audit_log`
  gain a nullable `tenant_id` in the tenant-keys decision (open PR #6312), with NULL for
  pre-upgrade rows until a background conversion fills them, and NULL for
  host-level audit rows by design. `host_ext_kv` (the feature store) gains a
  nullable `tenant_id` in the feature-store shape decision, phase P2 (open PR
  #6391), NULL for host-global
  keys. `idempotency` and `run_budget` have no tenant column (ISO-9).
  `byok_secrets` uses a `'__global__'` sentinel instead of NULL.
- **No storage ports exist yet.** WS15 SEC-5 splits `Storage` into ports
  (runs, key-value, secrets, messaging, meters). Until then there is no one
  place a tenant-scoped call passes through.

## Decision

### D1 — The model: a per-transaction tenant setting, read by policies

Every tenant-scoped database call runs inside a transaction that first sets
the tenant:

```sql
BEGIN;
SELECT set_config('app.tenant_id', $1, true);   -- is_local: ends with the transaction
<the query, unchanged>;
COMMIT;
```

Each covered table gets a policy that reads that setting:

```sql
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_rows ON runs TO openwop_app
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));
```

- `set_config(..., true)` is `SET LOCAL` with a bind parameter. It cannot
  outlive its transaction, so a pooled connection never carries one request's
  tenant into the next (measured, § Measured cost, "model checks").
- `NULLIF(…, '')` because once a `SET LOCAL` has ended, `current_setting(…,
  true)` returns `''`, not NULL, for the rest of that session (measured). Both
  match no tenant. NULLIF makes "no tenant set" one value.
- **No tenant set means no rows**, for reads and writes alike. That is the
  property that turns a forgotten filter into an empty result instead of a
  leak.
- *(The `TO openwop_app` above became `TO PUBLIC` in D2's correction, so the
  policy binds whatever the DSN's login role is called.)*
- App queries **keep** their own `tenant_id = $n` filters. The policy is a
  second, independent check, not a replacement, and the measured plans show
  the two together still use the tenant index.

**Rejected: a session-level setting** (`set_config(..., false)` on checkout,
two round trips instead of four). It is measurably cheaper (§ Measured cost,
`sess`), but the setting survives `release()` (measured:
`sessionSettingLeaksAcrossCheckouts: true`). Any path that takes a connection
without setting the tenant then runs as whichever tenant used it last. That
turns a missing call into a cross-tenant read, the exact fault this ADR exists
to remove.

### D2 — The host scope is a role, not an attribute

Host jobs (retention, the webhook delivery worker, the outbox, the daemons'
scans, migrations, tenant teardown, the tenant fold) legitimately read across
tenants. They leave tenant scope explicitly:

```sql
BEGIN;
SET LOCAL ROLE openwop_host;      -- ends with the transaction
<the cross-tenant query>;
COMMIT;
```

- `openwop_host` is a `NOLOGIN` role whose access comes from a policy written
  to it (`CREATE POLICY host_all … TO openwop_host USING (true) WITH CHECK
  (true)`), **not** from the `BYPASSRLS` attribute. Managed Postgres
  restricts who may grant `BYPASSRLS`. A policy-granted host role needs no
  special attribute, so it is portable. Whether Cloud SQL lets
  `cloudsqlsuperuser` grant `BYPASSRLS` is unverified (open question Q2) and
  this design does not depend on the answer.
- **The app role MUST be `NOINHERIT`** (or, on Postgres 16+, granted the host
  role `WITH INHERIT FALSE`). A policy written `TO` a role applies to every role
  that inherits its privileges. The first run of this benchmark granted the host
  role to an inheriting app role. The host policy's `USING (true)` then
  applied to every app query, and RLS admitted everything: seven of the model
  checks went red at once. The live test keeps that as its sabotage witness.
  ISO-5's role-provisioning step asserts `rolinherit = false` and refuses to
  enable enforcement otherwise.
- The host scope is one code entry point (`withHostScope(reason, fn)`), never a
  raw `SET ROLE` in a call site. Every use names a reason, and a ratchet test
  pins the set of call sites, so a new cross-tenant read is a reviewed change.
- **Threat model.** Postgres enforces that one session cannot read another
  tenant's rows without saying so. It does not defend against arbitrary SQL
  execution: a session that can run SQL can also `SET ROLE openwop_host`.
  RLS here turns an app bug (a missing filter, a wrong id) into an empty result.
  It does not replace parameterised queries.

> **CORRECTED 2026-11-28 (review of #6410, H1) — two host-side roles, not one,
> and the login role owns nothing.** The list above put migrations in host
> scope. That cannot work: `SET LOCAL ROLE openwop_host` makes the session a
> role that does not own the tables, so `ALTER TABLE`, `CREATE INDEX` and
> `CREATE POLICY` fail with "must be owner". Running them as the owner instead,
> with FORCE on (D4), is worse: the owner is then subject to the tenant
> policies, and with no tenant set it sees zero rows. A data backfill
> (`UPDATE … SET tenant_id = …`) then updates zero rows and reports success.
> The bench's `noTenantSeesZero` check is exactly that case: it is run by the
> owning role, with FORCE, and it counts zero.
>
> So there are three roles:
>
> | | `openwop_app` (the DSN's login role) | `openwop_host` (NOLOGIN) | `openwop_owner` (NOLOGIN) |
> |---|---|---|---|
> | Owns tables, sequences, policies, functions | no | no | **yes**, every object in the table→shape map (D3) |
> | Table privileges | `SELECT, INSERT, UPDATE, DELETE` on covered tables, `USAGE, SELECT` on sequences (granted by the owner) | the same, granted by the owner | owner rights, including DDL |
> | Policies that apply | the tenant policies, written `TO PUBLIC` so they bind whatever the DSN's login is called | `host_all … TO openwop_host USING (true) WITH CHECK (true)` (plus the tenant policies, OR'd, which change nothing) | `owner_all … TO openwop_owner USING (true) WITH CHECK (true)` |
> | Membership | member of `openwop_host` and `openwop_owner`, **NOINHERIT** (PG 16+: `WITH INHERIT FALSE`), so it reaches either only by `SET ROLE` | member of nothing | member of nothing |
> | Entered by | request handlers and the executor, through `scoped(tenant, fn)` | `withHostScope(reason, fn)` (D2a) | the migration runner only, `SET LOCAL ROLE openwop_owner` after it takes `APP_MIGRATION_LOCK_ID` |
>
> - `openwop_owner` needs `CREATE` on the app schema. `ALTER DEFAULT
>   PRIVILEGES FOR ROLE openwop_owner` grants table and sequence privileges to
>   the login role and `openwop_host`, so a table a later migration creates is
>   usable by both without a hand-written grant. A test asserts that every
>   table in the map has `relowner = openwop_owner` after migrating.
> - Tenant policies are `TO PUBLIC`, not `TO openwop_app`, because an
>   existing install's login role has whatever name its operator chose.
>   Permissive policies OR together, so the host and owner policies still
>   admit everything for those roles and the tenant policy narrows nobody but
>   the login role. A superuser still bypasses all of it (D4).
> - **Existing installs move ownership once, in ISO-5b, under the migration
>   lock.** Today the login role owns every table because it ran the
>   migrations. One migration, holding `APP_MIGRATION_LOCK_ID`, in one
>   transaction with `SET LOCAL lock_timeout = '5s'`: create the two roles if
>   absent (needs `CREATEROLE`; otherwise it stops and prints the SQL for the
>   operator, Q2), `GRANT openwop_owner, openwop_host TO <login>` without
>   inherit, `GRANT CREATE ON SCHEMA … TO openwop_owner`, then for each object
>   in the map `ALTER TABLE|SEQUENCE|FUNCTION … OWNER TO openwop_owner`, then
>   the grants back to the login role and `openwop_host`. The grants are in
>   the same transaction as the ownership change, so an older revision still
>   serving during a rolling deploy never sees a table it cannot read. Each
>   `OWNER TO` takes ACCESS EXCLUSIVE briefly. On `lock_timeout` the whole
>   transaction rolls back, nothing has changed, and the next boot retries.
>   `REASSIGN OWNED BY` is not used: it would also move objects outside the
>   map. The current user must be able to `SET ROLE openwop_owner` for `OWNER
>   TO` to succeed, which the membership grant just gave it.
> - The boot check (ISO-5b) refuses to enable `shadow` or `enforce` while the
>   login role owns any mapped table, while it inherits either host-side role,
>   or while it is a superuser. That state is reported as "isolation not
>   enforceable", the same as D4.
> - Threat model, unchanged in kind: a session that can run arbitrary SQL can
>   `SET ROLE openwop_owner` as easily as `openwop_host`. An install that wants
>   migrations to need a different credential can run them from a separate
>   login that is the only member of `openwop_owner`. That is an operator
>   option, not this ADR's default (one DSN today).

> **CORRECTED 2026-11-30 (Wave 3 ruling, finding 4) — the roles are a
> dependency of enforce, not of shadow.** The phase table made ISO-6 wait for
> ISO-5b's roles. Shadow policies return true for every row, so a migration or
> backfill under `FORCE` still sees every row: the "owner under FORCE
> backfills zero rows" hazard above applies only to an enforcing policy. Host
> jobs are told apart from tenant work in shadow by ADR 1189's
> transaction-local `app.tenant_bypass` marker
> (`docs/adr/1189-tenant-on-database-transactions.md`, D2), which ADR 1189
> says the shadow functions may read. Before ISO-5b the shadow reconciler
> runs as the login role, which owns the tables today; after ISO-5b it runs
> `SET LOCAL ROLE openwop_owner`. The marker can be forged by anyone who can
> run SQL. That is acceptable for a log-only signal and is **not** acceptable
> for enforce, which is why ISO-8 still needs ISO-5b's roles.

### D2a — Request-time reads that cross tenants (review of #6410, M1)

D2 listed background jobs. Several request paths also read across tenants,
because the tenant is not known until a row is read. Each one is a named host
scope, and most use a **resolve-then-rescope** helper rather than a whole
handler in host scope:

```ts
resolveThenScope(reason, lookup /* host scope: returns { tenantId, id } only */, fn /* scoped(tenantId) */)
```

The lookup runs in `withHostScope(reason, …)`, reads by an exact key (a token
hash, a path id, an external account id), and returns only the tenant id and
the row id. Everything after it runs `scoped(tenantId)`. The ratchet that pins
`withHostScope` call sites pins these reasons too.

| Request path | Lookup in host scope | Then |
|---|---|---|
| Auth middleware: session, API key, SCIM bearer, the anon cookie | session or key hash → tenant | `scoped(tenant)` for the rest of the request (this is where the ambient tenant of D7 comes from) |
| Public share links, published pages, storefront pages (anon viewer) | share-token hash / site slug / storefront id → owning tenant | `scoped(owner tenant)`, read-only, for the shared resource. The viewer's own `anon:` tenant is never the scope for the owner's rows |
| Inbound webhooks and channel ingress | path id or signing-secret id → tenant | `scoped(tenant)` |
| Stripe webhook (`…/billing/webhook`) | signature secrets via `byok-global-resolve` (D3); then, in CLAUDE.md's routing order, `event.account` → Connect account row → tenant, `metadata.ccOrderId` → order row → tenant, else billing's customer/subscription → tenant | `scoped(tenant)` for the CAS and fulfilment. An event that resolves to no tenant stays in host scope only to record it as unroutable |
| OAuth callbacks (connections broker, SSO OIDC/SAML ACS) | `state` / relay-state → pending row → tenant; IdP entity id → tenant | `scoped(tenant)` |
| Invite acceptance | invite-token hash → inviting tenant / org | `scoped(inviting tenant)` for the membership write; the accepter's own tenant is a second, separate scope |
| Sign-in tenant fold (`anon:` → signed-in) | none: it names both tenants | host scope `tenant-fold`, as in D2 |
| Superadmin routes | none: cross-tenant by design | `withHostScope('superadmin:<route>', …)` after the superadmin check, one reason per route family, each audited |
| Email unsubscribe / tracking links | token hash → tenant | `scoped(tenant)` |

This list is the first reading, like D3's. ISO-5a starts a counter for every
request that reaches a port with no ambient tenant (D7), and ISO-10's route
suite walks the route registry, so a path missing from this table shows up
as a count, not a silent outage.

### D3 — Policies per table, and what tenant_id NULL means

A table's policy shape is one of three, declared next to its schema:

| Shape | Who reads a NULL-tenant row | Who writes one | Tables |
|---|---|---|---|
| **tenant-private** | host scope only | host scope only | `runs`, `events`, `interrupts`, `invocation_log`, `invocation_claim`, `audit_log` (NULL = host-level event), `notifications`, `chat_*`, `messaging_*`, `workspace_files`, `user_agents`, `webhooks`, `webhook_deliveries`, `annotations`, `agent_run_activity`, `dispatch_outbox` (drained in host scope), `idempotency`, `run_budget` (after ISO-9) |
| **tenant-or-shared-read** | every tenant (read only) | host scope only | `host_ext_kv` host-global keys (PR #6391), `byok_secrets` host-global refs (after `'__global__'` is normalised to NULL, or the policy names the sentinel) — **both CORRECTED below** |
| **host-only** | n/a, no tenant policy, host scope only | host scope only | `__app_meta`, `__schema_version`, `effect_escape_ledger` (no tenant column; revisit in ISO-9) |

- The shared-read shape is two policies: `FOR SELECT USING (tenant_id = <t>
  OR tenant_id IS NULL)` and `FOR ALL USING / WITH CHECK (tenant_id = <t>)`.
  Measured: a tenant reads its own rows plus the host-global rows and cannot
  update a host-global row.
> **CORRECTED 2026-11-28 (review of #6410, H2) — platform secrets are never
> shared-read, and `host_ext_kv` is shared-read only per named namespace.**
> The table above made `byok_secrets` host-global rows readable by every
> tenant session. Those rows are the platform's own secrets:
> `billing:stripe-key`, `billing:webhook-secret`,
> `billing:connect-webhook-secret` and the managed provider keys (CLAUDE.md,
> "Stripe surface"). Shared-read would let any tenant-scoped query, including
> a buggy or injected one, select them. That is a worse exposure than the
> app-layer stance it replaces.
>
> - **`byok_secrets` is tenant-private.** Its global rows (`'__global__'` or
>   NULL, Q4) match no tenant, so a tenant session sees none. They are read
>   only through one named host scope, `withHostScope('byok-global-resolve',
>   …)`, inside the BYOK resolver, by exact ref (never a list). A tenant that
>   falls back to a managed provider key gets the value from the resolver in
>   process, as it does today, but its database session cannot read the row.
>   A test pins that `byok-global-resolve` has one call site. Q4 still
>   decides NULL versus the sentinel, and either way tenant ids must never be
>   allowed to equal `'__global__'` (the tenant-id validator rejects it; ISO-6
>   adds the assertion).
> - **`host_ext_kv` NULL-tenant rows default to host-only.** In the feature-store shape decision (PR #6391) a
>   NULL `tenant_id` means "not stamped" (a collection with no `tenantOf`, or a
>   row the backfill could not attribute), not "meant for everyone". So
>   NULL is not evidence a row is safe to share. Shared-read is granted per
>   namespace: the policy is `FOR SELECT USING (tenant_id = <t> OR (tenant_id
>   IS NULL AND ns = ANY('{…}')))`, and the array is emitted from the
>   table→shape map, where each namespace entry carries a one-line reason and
>   a reviewer. A row with NULL `ns` (unmatched prefix) is never shared.
> - **Which namespaces need it is ISO-6's census, not this ADR's guess.** There
>   are about 680 `DurableCollection` constructions. Candidates whose names
>   suggest platform-wide config read at request time, to be verified one by
>   one: `feature-toggle`, `site-config`, `capability-firewall:platform-rules`,
>   `commerce-connect:fee-config`, `modelrouter:config`, `env:settings`,
>   `system-site-seed`. For each, the census records whether the request path
>   reads it by exact key (prefer a `withHostScope('kv-global-config', …)`
>   exact-key read and keep the namespace host-only) or by list (shared-read,
>   EXPLAIN'd per § Measured cost item 4). A namespace that holds anything a
>   tenant should not see (secrets, other tenants' data under a global key,
>   fee or billing internals) is host-only, whatever its read pattern.

- **A child table is enforced only once it has no NULL tenant left from before
  the upgrade.** The #6312 conversions fill `events` and its siblings in the
  background. Until they finish, a tenant-private policy would hide those
  rows from their own tenant. ISO-6 checks `count(*) WHERE tenant_id IS NULL`
  (excluding `audit_log`, where NULL is meaningful) before it enables a table.
  When the count reaches zero, a `NOT NULL` constraint is added (`NOT VALID`
  then `VALIDATE`).
- The table lists above are this ADR's first reading, not a census. ISO-6
  emits the policy shapes from one table→shape map, which is also the
  per-table off switch (D6). A test asserts every table in `schema.ts` appears
  in the map, so a new table cannot silently ship without a policy decision.

> **CORRECTED 2026-11-30 (Wave 3 ruling, finding 5; grade ISO-A) — the
> table lists above missed tables, and filed one wrongly.** Read against
> `storage/postgres/schema.ts` and `storage/sqlite/schema.ts` at
> `01f388106` (42 Postgres tables, plus one SQLite-only table):
>
> - **`idempotency` is host-only, not tenant-private.** ADR 0549 moved HTTP
>   idempotency to `idempotent_response`, which has `tenant_id NOT NULL`
>   (`schema.ts:832`). Every live caller of `claimOnce`, `putOnce` and
>   `pruneOnceByPrefix` is a daemon lease (`host/retentionSweepDaemon.ts`,
>   `scheduleDaemon.ts`, `heartbeatService.ts`, `customDomainSweep.ts`,
>   `features/cdp/segmentEntryDaemon.ts`, …). It needs no tenant column.
> - **Three tables have no tenant column at all**, and the lists above did
>   not name them: `chat_messages` (`schema.ts:236`, chat content, scoped only
>   through its `chat_sessions` foreign key), `relay_outbound` (`:335`, scoped
>   through `relay_id`) and `effect_escape_ledger` (`:937`, a run child). With
>   `run_budget` (`:598`) they are ISO-9's scope: a nullable `tenant_id`,
>   stamped at write, backfilled by an ADR 1164 conversion.
> - **`envelope_correlations` (`:198`) is retired, not tenant-keyed.** The AI
>   envelope was deleted by ADR 1007 and nothing outside the adapter calls
>   `putEnvelopeCorrelation`. It gets no policy and is dropped in a later
>   contract step.
> - **Tenant-keyed tables the lists did not name:** `workflows`,
>   `managed_provider_usage`, `push_subscriptions`, `relay_devices`,
>   `media_provider_usage`, `byok_chat_usage`, `idempotent_response` and
>   `analytics_event_outbox` (all `tenant_id NOT NULL`). All are
>   tenant-private. SQLite also has `byok_tenant_secrets` (tenant-private,
>   resolver-only like `byok_secrets`), which Postgres does not.
> - **The census moves into code** with the ISO-6 map PR:
>   `storage/postgres/rlsShapeMap.ts`, the map this ADR asked for, landed
>   read-only before any policy, with a test that every `CREATE TABLE` in
>   either schema is mapped. Once it lands, where this note and the map
>   disagree, the map is right and this note is stale. The map also
>   carries each table's rollout group: group 1 is the five tables that are
>   `tenant_id NOT NULL` and written inside an ADR 1189 tenant-stamped
>   transaction (`runs`, `dispatch_outbox`, `idempotent_response`,
>   `workspace_files`, `chat_sessions`), so the database shadow has a signal
>   from its first day.

### D4 — FORCE, because the operator's user owns the tables

Without `FORCE ROW LEVEL SECURITY`, a table's owner bypasses its own
policies. Measured: `ownerWithoutForceBypasses: true`. On a white-label
install, the DSN's user is almost always the owner, because it ran the
migrations. So every covered table is `ENABLE` + `FORCE` (ISO-12). A
superuser still bypasses all RLS. An install whose DSN is a superuser is
reported as "isolation not enforceable" on the Data Health page and in boot
logs, not enforced silently.

Migrations run as the owner, and FORCE applies to them too, so they run inside
`withHostScope('migration', …)`.

> **CORRECTED 2026-11-28 (review of #6410, H1).** The paragraph above does not
> work (D2's correction says why: the host role cannot run DDL, and the owner
> under FORCE backfills zero rows). The owner is now `openwop_owner`, a NOLOGIN
> role the DSN's login is not, with its own `owner_all` policy. Migrations run
> `SET LOCAL ROLE openwop_owner` under the migration lock. FORCE stays on every
> covered table, for two reasons: it is what makes `owner_all` the only way
> the owner sees rows (a visible, listed policy rather than an implicit
> bypass), and it keeps the tenant policies binding on an install whose
> ownership move (D2, ISO-5b) has not run yet. The superuser-DSN warning is
> unchanged.

> **CORRECTED 2026-11-30 (Wave 3 ruling, finding 3) — `FORCE` breaks
> `pg_dump` for the table owner, in shadow mode too.** `pg_dump` sets
> `row_security = off` and errors on any table whose policies apply to the
> dumping role, and `FORCE` makes them apply to the owner. So the first
> shadowed table would fail `scripts/restore-drill.sh` (which runs `pg_dump
> --format=custom --no-owner --no-privileges`) and every operator's own
> logical backup. Whether `gcloud sql export` is affected is unverified
> (Q6). The ISO-6 policy PR therefore:
>
> - adds `--enable-row-security` to the drill and to the operator docs, and
>   makes the drill assert row counts;
> - pins both halves in a live test: `pg_dump --enable-row-security` of a
>   shadowed table returns every row, and a plain `pg_dump` fails.
>
> Under shadow every row is visible, so the dump is whole. Under enforce, a
> dump must run as a role whose `owner_all` or `host_all` policy admits every
> row, or it is silently partial. That is an ISO-8 precondition.

### D5 — Log-only first, through a shadow policy

Postgres has no audit mode for RLS. The shadow phase (ISO-6, ISO-7) is
therefore a policy whose predicate is always true and logs every row that the
enforcing policy would refuse:

```sql
CREATE FUNCTION openwop_rls_shadow(row_tenant TEXT, tbl TEXT) RETURNS BOOLEAN
  LANGUAGE plpgsql STABLE AS $$
  DECLARE cur TEXT := NULLIF(current_setting('app.tenant_id', true), '');
  BEGIN
    IF cur IS NULL OR row_tenant IS DISTINCT FROM cur THEN
      RAISE LOG 'rls_shadow_violation table=% row_tenant=% ctx_tenant=%', tbl, row_tenant, cur;
    END IF;
    RETURN true;
  END $$;
CREATE POLICY shadow ON runs TO openwop_app USING (openwop_rls_shadow(tenant_id, 'runs'));
```

- It sees **every** path, including the bare `pool.query` sites not yet moved
  behind the choke point. An app-side check would see only the paths already
  wrapped, which are exactly the ones least likely to be wrong.
- `RAISE LOG` lands in the server log (Cloud SQL → Cloud Logging). A
  log-based metric counts `rls_shadow_violation` per table and alerts at one
  (the plan's exit test). The rows carry tenant ids only, never content.
- Measured: it admits every row, stays silent for the set tenant's rows, and
  logs every unscoped or cross-tenant row. Its cost is in § Measured cost
  (`shadow`).
- A host-scope query does not call the shadow function at all. The app's
  policies apply only to the app role, and the host role does not inherit
  them.
- The shadow function cost is per row, and a full scan logs one line per row.
  So D5 shadows one table at a time, starting with the smallest. Each
  table's violations reach zero before the next table is added. The daemons'
  30 s full scans (EVID-4) must be in host scope before `runs` is shadowed, or
  they flood the log.

> **CORRECTED 2026-11-28 (review of #6410, M3) — the function above cannot
> reach zero on a shared table.** `row_tenant IS DISTINCT FROM cur` is true
> for every NULL row, so on `host_ext_kv` every legitimate tenant read of a
> shared namespace would log, and "violations reach zero" could never pass. A
> tenant-private table keeps the function as written: there a NULL row read
> by a tenant session is a real violation (enforcement would hide it). A
> shared-shape table gets a variant that matches its enforcing policy row for
> row, so it logs exactly what enforcement would refuse:
>
> ```sql
> CREATE FUNCTION openwop_rls_shadow_shared(row_tenant TEXT, row_ns TEXT, tbl TEXT, is_read BOOLEAN)
>   RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
>   DECLARE cur TEXT := NULLIF(current_setting('app.tenant_id', true), '');
>   BEGIN
>     IF cur IS NOT NULL AND row_tenant = cur THEN RETURN true; END IF;
>     IF is_read AND row_tenant IS NULL AND row_ns = ANY(openwop_rls_shared_ns(tbl)) THEN RETURN true; END IF;
>     RAISE LOG 'rls_shadow_violation table=% row_tenant=% ctx_tenant=% read=%', tbl, row_tenant, cur, is_read;
>     RETURN true;
>   END $$;
> CREATE POLICY shadow_read  ON host_ext_kv FOR SELECT TO PUBLIC USING (openwop_rls_shadow_shared(tenant_id, ns, 'host_ext_kv', true));
> CREATE POLICY shadow_ins   ON host_ext_kv FOR INSERT TO PUBLIC WITH CHECK (openwop_rls_shadow_shared(tenant_id, ns, 'host_ext_kv', false));
> CREATE POLICY shadow_upd   ON host_ext_kv FOR UPDATE TO PUBLIC USING (openwop_rls_shadow_shared(tenant_id, ns, 'host_ext_kv', false))
>                                                    WITH CHECK (openwop_rls_shadow_shared(tenant_id, ns, 'host_ext_kv', false));
> CREATE POLICY shadow_del   ON host_ext_kv FOR DELETE TO PUBLIC USING (openwop_rls_shadow_shared(tenant_id, ns, 'host_ext_kv', false));
> ```
>
> - The policies are per command, not `FOR ALL`, because a `FOR ALL` policy
>   is also applied to SELECT and would log the NULL rows the read policy
>   admits. `openwop_rls_shared_ns(tbl)` returns the namespace allowlist from
>   D3's correction, emitted from the same map, so the shadow and enforcing
>   policies cannot drift. A NULL `ns` never matches `= ANY(…)`, so an
>   unattributed NULL row logs on read, exactly as enforcement would hide it.
>   After the D3 correction `host_ext_kv` is the only shared-shape table.
> - `UPDATE` evaluates the SELECT policies too, so an update of a shared
>   global row logs through `shadow_upd` (a write), and its read half is
>   silent. That matches enforcement, which admits the read and refuses the
>   write.
> - Not yet measured: the bench's `shadow` mode covers the tenant-private
>   function only. ISO-6 adds a `shadow-shared` mode and the two model checks
>   (silent for a shared NULL read, logs a shared NULL write) before the first
>   shared table is shadowed.

> **CORRECTED 2026-11-30 (Wave 3 ruling, finding 1) — the database shadow
> alone would log every autocommit read, so the shadow is two layers.** ADR
> 1189 sets `app.tenant_id` only inside the adapter's ten transactions and
> `kvScanContaining`. The ~228 autocommit `pool.query` sites carry no setting
> and are only counted (ADR 1189 D4). So until ISO-5c moves a port behind the
> scoped executor, every autocommit read reaches the policy with no tenant
> set, and the function above (`cur IS NULL OR …`) logs **every row of every
> autocommit read**. That is a flood, and on the daemons' 30 s full scans a
> CPU cost. "It sees every path" above is true, but every one of those paths
> is unscoped by construction, so the signal cannot tell a bug from the
> normal state. ISO-6 is therefore two layers, and each sees what the other
> cannot:
>
> - **6a, app-side result-row shadow (no DDL, every backend).** A hook on the
>   adapter's `pool.query` pass-through and on the transaction client
>   inspects the **returned rows** when the scope has a tenant and no host
>   job. A row whose non-null `tenant_id` differs from the scope tenant counts
>   as `cross_tenant_row` by call site; `'__global__'` counts separately as
>   `global_read` (the census for `byok-global-resolve`). It sees autocommit
>   reads that return `tenant_id`. It cannot see writes without `RETURNING`,
>   filters, counts, or select lists that omit `tenant_id`. On SQLite it wraps
>   `db.prepare` once at open, so the evaluation profile gets the same
>   signal. Cost: one property compare per returned row, in process.
> - **6b, database shadow policies (real `CREATE POLICY`, permissive).**
>   Emitted from the table→shape map:
>
>   ```sql
>   CREATE POLICY openwop_shadow ON runs AS PERMISSIVE FOR ALL TO PUBLIC
>     USING      (openwop_rls_shadow_ok(tenant_id) OR openwop_rls_shadow_report('runs', tenant_id, 'r'))
>     WITH CHECK (openwop_rls_shadow_ok(tenant_id) OR openwop_rls_shadow_report('runs', tenant_id, 'w'));
>   ```
>
>   `openwop_rls_shadow_ok(t)` is `LANGUAGE sql STABLE` (inlinable) and true
>   when the host marker is on, when **no tenant is set** (the statement is
>   unscoped), or when `t` equals the setting. **Unscoped statements are
>   therefore silent in the database**; 6a and ADR 1189's per-site counters
>   count them. `openwop_rls_shadow_report` is `plpgsql VOLATILE`, runs only
>   on a mismatch (OR stops at the first true arm), classifies the row as
>   `cross_tenant` or `null_row`, raises at most 10 warnings per transaction,
>   and returns true.
>
>   > **CORRECTED 2026-11-30 (ISO-6b implementation, measured on PG 15.20) —
>   > the policy is not written `ok(t) OR report(…)`.** The planner estimated
>   > that OR at about a third of the rows (a boolean function call with no
>   > support function is 0.333), and on the seeded `runs` table that alone
>   > moved `listRuns` from the early-terminating index walk to a bitmap scan
>   > plus a full sort (the 2026-07-14 incident's shape) and moved the
>   > admission count off its index-only path. The shipped policy is
>   >
>   > ```sql
>   > USING      ((CASE WHEN openwop_rls_shadow_ok(tenant_id) THEN 1
>   >                   ELSE openwop_rls_shadow_report('runs', tenant_id, 'r') END) <> 0)
>   > WITH CHECK ((CASE WHEN openwop_rls_shadow_ok(tenant_id) THEN 1
>   >                   ELSE openwop_rls_shadow_report('runs', tenant_id, 'w') END) <> 0)
>   > ```
>   >
>   > with `report` returning the integer 1. `x <> 0` on an expression with no
>   > statistics is estimated at 0.995, so row estimates and plans stay as they
>   > were (the live plan-equality test pins it), and CASE runs `report` only
>   > on a mismatch by its semantics, not by OR evaluation order. `ok` is still
>   > inlined (EXPLAIN shows its three settings tests in the filter). `report`
>   > is `PARALLEL RESTRICTED` (it calls `set_config` for the cap), so a
>   > shadowed table is never scanned in a parallel worker. The WARNING
>   > carries `left(md5(tenant), 8)` for both tenants, never the ids, and both
>   > functions are granted `EXECUTE` to `PUBLIC` in the transaction that
>   > creates them.
> - **`RAISE WARNING`, not `RAISE LOG`.** A WARNING reaches the client (the
>   default `client_min_messages` is NOTICE) as well as the server log. An
>   operator without database log access still sees violations, because the
>   adapter listens for notices on each client and attributes them to the
>   site `beginTenantTx(site)` stamped on that client. (Not
>   `AsyncLocalStorage`: notice events fire outside the query's async
>   context.)
> - The D5 function as first written (one plpgsql call on every row) is kept
>   above as the record of what was measured; the bench's `shadow` row is an
>   upper bound on 6b's cost. ISO-11's re-run adds a `shadow-inline` mode for
>   the policy above.
>
> **CORRECTED 2026-11-30 (Wave 3 ruling, finding 2) — a permissive policy can
> still cost an index.** Under `FORCE`, the planner will not move a
> non-leakproof user predicate into an index condition ahead of the policy's
> qual. `LIKE` (`textlike`) is not leakproof, and the feature store's list
> paths are `k LIKE $1 …` prefix scans (`storage/postgres/index.ts`). So a
> shadow policy on `host_ext_kv` would likely turn those into sequential
> scans. The bench measured only `=` predicates, which are leakproof, so it
> could not see this. Consequences:
>
> - `host_ext_kv` is shadowed only after ADR 1180 P8 moves `list()` to
>   `WHERE ns = $1` (equality is leakproof). It is the last table group.
> - Every table group's policy PR carries a live **plan-equality** test: for
>   each statement shape the adapter issues on that group's tables, `EXPLAIN`
>   with the policy on equals `EXPLAIN` with it off, by node type and index
>   name. Sabotage witness: a policy over a non-leakproof predicate turns it
>   red.
> - Rollout order: group 1 (`runs`, `dispatch_outbox`,
>   `idempotent_response`, `workspace_files`, `chat_sessions`); group 2
>   (`events`, `interrupts`, `invocation_log`, `invocation_claim`, `webhooks`,
>   `webhook_deliveries`, `audit_log`), once the ADR 1165 conversions read zero
>   NULLs on the install (checked by the reconciler, not assumed); group 3, the
>   remaining tenant-keyed tables, each once its port is behind the scoped
>   executor (ISO-5c), because before that its database signal is empty;
>   group 4, `host_ext_kv`. Never: `byok_secrets` and `byok_tenant_secrets`
>   (resolver-only host scope), `idempotency`, `__app_meta`,
>   `__schema_version` (host-only), and `envelope_correlations` (retired).

### D6 — Enforcement is opt-in per install, with an escape hatch

- `OPENWOP_PG_RLS=off|shadow|enforce` (default `off`) selects the phase for
  the whole install. `OPENWOP_PG_RLS_TABLES=<comma list>` limits it to named
  tables. Disabling a table is `ALTER TABLE … DISABLE ROW LEVEL SECURITY`,
  applied at boot from the env, with no deploy (the plan's rollback test).
- `enforce` is offered once `shadow` has run with zero violations on that
  install, for four weeks in production (D4 rollout). The boot log and the Data
  Health page show the phase and the last violation's age.
- `OPENWOP_PG_RLS_ESCAPE=1` turns `enforce` back into `shadow` without a
  config change elsewhere. It stays for one release after enforcement
  ships, then is removed (ISO-8).
- SQLite and the in-memory store have no RLS. On those backends isolation
  stays app-layer, and the Data Health page says so.

> **CORRECTED 2026-11-28 (review of #6410, M4) — boot changes RLS state only
> when it differs.** "Applied at boot from the env" read as an `ALTER TABLE …
> ENABLE|DISABLE ROW LEVEL SECURITY` on every boot. Those statements, and
> `CREATE|DROP POLICY`, take ACCESS EXCLUSIVE on the table. Every deploy would
> then queue behind, and block, every read of `runs` and `events` for as long
> as the longest open transaction on them. Instead:
>
> - Boot reads the current state first: `pg_class.relrowsecurity`,
>   `relforcerowsecurity`, and the policy names on each mapped table
>   (`pg_policies`). It computes the target state from `OPENWOP_PG_RLS`,
>   `OPENWOP_PG_RLS_TABLES` and `OPENWOP_PG_RLS_ESCAPE`, and does nothing for a
>   table already there. An ordinary deploy, with the env unchanged, issues
>   no DDL.
> - A table that must change is altered in its own short transaction, as
>   `openwop_owner`, under the migration lock (so two booting instances do
>   not both try), with `SET LOCAL lock_timeout = '2s'`. The policy swap for a
>   phase change (drop the shadow policy, create the enforcing one, or the
>   reverse) is in the same transaction as the flag change, so a table is
>   never briefly without a policy.
> - On `lock_timeout` the table keeps its current state, boot continues, the
>   boot log and Data Health name the table as "pending", and a background
>   retry tries again every few minutes with the same timeout. Boot never
>   waits on it. The rollback test (the plan's) measures the time from the env
>   change to every listed table reporting the target state.

> **CORRECTED 2026-12-03 (user direction) — the four-week entry bar is
> replaced.** The user's direction: row-level security must not wait four
> weeks in log-only mode before it can be enforced; replace the bar with
> evidence that can be produced in hours, the way ADR 1188's fourteen-day bar
> was replaced the same day. The second bullet above ("`enforce` is offered
> once `shadow` has run with zero violations … for four weeks") and the ISO-7
> row no longer hold. What the four weeks were for is unchanged: find every
> query that runs with no tenant, or that crosses tenants, before enforcement
> turns it into an error or an empty result.
>
> **Four weeks of the shadow as built could not answer that question.** Read
> against the code on `665d67b76`:
>
> - Only the adapter's transactions carried a tenant (ADR 1189). Every
>   autocommit statement reached the shadow policy with none, and the policy is
>   silent for an unscoped statement (D5, finding 1). That was 123
>   `pool.query` sites in `storage/postgres/index.ts`, most reads among them.
>   The phase table already said a table's clock "starts only once its port is
>   behind the scoped executor (ISO-5c)", and no port was.
> - The counters were per instance and in memory, so "zero for 28 days" had no
>   reader ("Enforce-readiness … is **not built**", ISO-6b limits).
> - A path nobody takes in four weeks is not found by waiting four weeks.
>
> **What was built before this note, and what was not.** Built: the shape map,
> the posture probe, the app-side row shadow (6a), the database shadow policies
> on group 1 with FORCE (6b), tenant settings on the adapter's transactions
> (ADR 1189), ISO-9's columns and ISO-10 part 1. Not built: any enforcing
> policy, ISO-5a (scoped executors, `TenantScopeMissingError`), ISO-5b (roles),
> ISO-5c (ports), persisted readiness, and `enforce`, which was refused at boot.
>
> **The bar now.** A table may be enforced when all of these hold. The first two
> are properties of the BUILD and read the same on every install; the third is
> the install's own.
>
> 1. **Every statement site on the table has a declared scope
>    (`storage/storageScopeMap.ts`).** Each storage method whose SQL names the
>    table is `AMBIENT` (keyed by an id; runs as its caller), `tenantArg` (it
>    names its tenant) or `host(reason)` (cross-tenant by design, always under
>    the host marker, with the reason as its job name).
>    `test/adr1185-storage-scope-map.test.ts` reads the adapter's SQL and fails
>    when a method on a tenant table has no entry and is not on the shrink-only
>    `RLS_UNCLASSIFIED_METHODS` list, when an entry's tables differ from the
>    SQL, when a host reason or its method set changes, or when SQL on a
>    group-1 table appears outside the adapter. A table with an unclassified
>    method reads `unclassified-methods`.
> 2. **Every classified method has run under enforcement on a real Postgres in
>    CI**, in one of two ways, and the build's `RLS_REPLAY_UNCOVERED_METHODS`
>    is test-pinned to the classified methods that ran in neither
>    (`test/helpers/rlsReplayCoverage.ts`). A running install cannot measure
>    this, so the build carries it: a table with a method on that list reads
>    `replay-uncovered` everywhere.
>    - **Route-replayed** (`test/adr1185-enforce-replay-postgres-live.test.ts`):
>      the real app, booted against a database whose group-1 tables already
>      carry the enforcing policy (ENABLE + FORCE, the login a non-superuser
>      owner), driven by two tenants through the ISO-10 route suite. Each
>      covered route runs as its owner (must succeed) and as the other tenant
>      with the owner's ids (must be refused, with none of the owner's data).
>      Afterwards nothing may have been refused for a missing scope or a wrong
>      tenant, and the methods reached must equal `RLS_ROUTE_REPLAYED`. This
>      shows the method's CALLERS carry a scope.
>    - **Directly verified** (`test/adr1185-enforce-postgres-live.test.ts`): the
>      method called on the real adapter under its declared scope, with an
>      isolation assertion where the method has one (tenant B's id finds
>      nothing, a mismatched tenant argument is refused, a host method called
>      from inside tenant A's request still sees every tenant). This shows the
>      method's SQL works under the policy; it does not show its callers carry
>      a scope. What that leaves is a caller with no scope, which enforcement
>      turns into a refused call, never another tenant's rows, and which (3)
>      counts on each install before it may enforce.
>    The same file covers what routes do not: the policy itself, the gate, the
>    host jobs (dispatch drain, retention, teardown, the fold, the conversions'
>    counts), a boot against an enforced database, plans, `pg_dump`, and the
>    rollback.
> 3. **The install has rehearsed the table (`OPENWOP_PG_RLS=rehearse`).**
>    Rehearsal is enforcement without the consequences: the adapter sends every
>    statement of a bound method with its scope (below), the shadow policy still
>    admits every row, and each call enforcement would refuse is counted by
>    table and method: no scope, after its response, an unbindable tenant id, a
>    tenant argument that is not the request's tenant, and the database
>    shadow's own cross-tenant and null-row warnings. Each instance merges its
>    record into one `__app_meta` row (`rls-enforce-census:v1`) every five
>    minutes; the merge is a union of sets and a max of timestamps, so it is
>    idempotent and a lost race is repaired by the next flush. Ready needs, per
>    table (`rlsEnforceReadiness`):
>    - no would-be refusal for `OPENWOP_PG_RLS_CENSUS_MIN_HOURS` (default 4,
>      floor 1), counted from the later of the window's start and the last
>      refusal, so a refusal that gets fixed restarts the clock by itself;
>    - real traffic: at least one scoped call, and at least
>      `OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT` (default 25) of the table's
>      classified methods seen in the window. A zero from a probe that never
>      fired is `census-no-traffic`, not a pass;
>    - still reporting: the last flush is under 48 hours old (`census-stale`),
>      and a gap of more than an hour between flushes starts a new window;
>    - the login is one the policies apply to (not a superuser, no `BYPASSRLS`),
>      and the tenant setting is not latched off.
>
> **Why hours are enough where weeks were not.** The old signal sampled
> whatever production happened to do, on the fraction of statements that
> carried a tenant. The new one enumerates the statement sites (1), runs each
> under the real policy (2), and then watches production with every statement
> bound (3). The window in (3) no longer has to be long enough to stumble on a
> rare path, because (1) and (2) cover the paths; it has to be long enough to
> show that this install's own callers (its traffic mix, its packs, its
> scheduled jobs) reach those sites with a scope. The four-hour default is a
> judgement, not a derivation: it spans the hourly jobs several times over and
> is a knob. It does not span a nightly job, and it does not need to: every
> interval worker enters `runUnderWorkerContract(fn, { job })`
> (`adr1189-worker-job-names`), and under a job no classified method can be
> refused (`adr1185-rls-enforce`, "a worker job is never refused").
>
> **The switch.** `OPENWOP_PG_RLS=off|shadow|rehearse|enforce`, per install,
> default `off`: an install that sets nothing keeps today's behaviour.
> `enforce` is applied per table and only past the gate; a table that does not
> pass stays rehearsed and is reported `blocked` (boot log
> `pg_rls_enforce_blocked`, Data Health `rls-enforce`). An unreadable or
> throwing gate is a blocker. A table already enforced is not asked again (its
> census cannot be produced under enforcement). `OPENWOP_PG_RLS_ENFORCE_TABLES`
> stages it table by table. `OPENWOP_PG_RLS_ESCAPE=1` turns `enforce` back into
> `rehearse`: a policy swap in one transaction per table, the adapter unchanged.
> The old path is kept: `shadow` and `off` behave exactly as before, and the
> rehearsal census keeps running as the monitor after the switch for every
> table not yet enforced. For an enforced table the monitor is the refusal
> itself: `tenant_scope_refused` in the log, one line per refused call.
>
> **Where the code did not fit ADR 1185 as written, and what was decided.**
> Each is a choice this note makes; the safer option was taken where one was
> clear, and the cost is stated where it was not.
>
> - **The choke point is the storage METHOD, not a port (D7).** D7 waited for
>   WS15's ports so that each could get a scoped executor. `scopeStorageMethods`
>   wraps the adapter's `Storage` object once: a wrapped method resolves its
>   scope, enters a small async context, and the adapter's existing
>   `pool.query` pass-through sends each statement of that call as `BEGIN`
>   (the host marker rides it), the tenant setting, the statement, `COMMIT`.
>   Transactions the method opens itself inherit the same declaration. That is
>   D1's cost exactly as measured (three more round trips with a tenant, two
>   with a host job), paid only under `rehearse` / `enforce` and only by methods
>   on the bound tables. With nothing bound the wrapper is one `Set.size` read.
>   ADR 1189 said "no second `AsyncLocalStorage`"; this one does not hold the
>   ambient tenant (that is still the seat context), only what the running
>   method declared. ISO-5c's port-by-port move is no longer a dependency of
>   enforce. Q1 (production round-trip time) is still open and now matters for
>   rehearsal too: measure it on the first install that rehearses.
> - **The host scope is the `app.tenant_bypass` marker, not the `openwop_host`
>   role (D2). This overturns the 2026-11-30 sentence "not acceptable for
>   enforce".** The enforcing policy admits a row when the transaction carries
>   its tenant or the marker. Why: D2's own threat model already says a session
>   that can run SQL can `SET ROLE openwop_host`; the same session can
>   `set_config('app.tenant_bypass', 'on', true)`. Against the faults this ADR
>   is for (a missing filter, another tenant's id), the two are equal. What the
>   roles still add, and this tier does not have: the login no longer owns the
>   tables, a migration credential can be separated from the app's, and host
>   access shows up in `pg_policies` as a role grant. They also need
>   `CREATEROLE` and an ownership move (Q2, unverified on Cloud SQL). ISO-5b
>   stays open as hardening on top of enforcement, not as a precondition. If
>   that is not acceptable, enforcement stays where it was: unbuildable until
>   ISO-5b.
> - **A tenant argument that is not the request's tenant is refused (D7), and
>   D2a's lookups are the declared way round it.** `withHostScope(reason, fn)`
>   and `withTenantScope(tenantId, fn)` (`storage/eventEraAdapter.ts`) keep the
>   request's contract and change only the database scope. A worker's host job
>   and the executor's run tenant are unchanged.
> - **The refusal's body is the generic 500.** D7 asked for `code:
>   'tenant_scope_missing'` in the response. The error-code set is wire
>   surface, so the body stays `internal_error` and the log line
>   `tenant_scope_refused` carries the code, the storage method and the tables.
> - **Migrations.** With a table enforced, FORCE hides its rows from the owner,
>   so a later migration that backfills it would update nothing and report
>   success (D2's H1). The migration client now carries the host marker for its
>   session when, and only when, a table is enforced at boot, and is destroyed
>   instead of pooled if the marker cannot be cleared. `schema.ts` is untouched.
> - **A boot against an enforced database.** The adapter reads which tables
>   carry the enforcing policy before it serves anything and binds them,
>   whatever its env says, so a rollback to `off` does not read empty tables
>   in the moment before its reconcile drops the policy. A deferred ADR 1189
>   probe no longer unbinds a bound table; a database that REFUSES the setting
>   makes every call on an enforced table fail loudly (`setting-refused`).
> - **`pg_dump --enable-row-security` under enforcement succeeds and dumps
>   nothing** (measured: 0 of the table's rows, exit 0). That is D4's "silently
>   partial" at its worst. `PGOPTIONS='-c app.tenant_bypass=on'` makes it whole
>   (measured). `scripts/restore-drill.sh` sets it for every session, and its
>   row-count compare would otherwise have read 0 = 0. Q6 (Cloud SQL's managed
>   export) is still unverified and is now an operator step: a restore drill
>   with row counts after enforcing.
> - **Two instances in different modes.** An instance running `off` or
>   `shadow` sends no tenant with its autocommit statements, so against an
>   enforced table it reads nothing. Every instance must be on `rehearse` or
>   later before any enforces (DEPLOY.md). The gate makes a direct jump
>   impossible on an install with no census; it cannot see a superseded
>   revision that is still alive.
> - **The database shadow can count a row the query never returns** (ISO-6b
>   limits), and it counts a request that names another tenant's id and is then
>   refused by its route. Both are `db-cross-tenant` findings, both restart a
>   table's clean window, and neither would change what a user sees under
>   enforcement. `OPENWOP_PG_RLS_CENSUS_ACK_BEFORE=<ISO time>` lets the operator
>   acknowledge the database findings up to a past time after reading them. A
>   call with no scope, or with the wrong tenant argument, can never be
>   acknowledged: under enforcement it is an error.
> - **A cross-tenant read that carries a scope is seen only in rehearsal.** A
>   superadmin list that passes no tenant runs as the request's tenant; under
>   enforcement it silently narrows to that tenant. The CI replay runs enforced,
>   so it sees that only where a route case asserts the content. Rehearsal sees
>   it on every install, as a `db-cross-tenant` finding against the method.
> - **Only group 1 is eligible** (`runs`, `dispatch_outbox`,
>   `idempotent_response`, `workspace_files`, `chat_sessions`): `tenant_id NOT
>   NULL`, a policy and a plan check exist. Groups 2 to 4 read `not-eligible`.
>
> **Alternatives weighed.**
>
> - *Keep four weeks, on a shadow that binds every statement.* It would at
>   least have measured something. Rejected by the direction, and because time
>   is a poor instrument for a path nobody takes: (1) and (2) find those, and
>   waiting does not.
> - *The CI replay alone, no live census.* Fast, and the same on every
>   install. Rejected: it cannot see an install's own callers, such as a pack's
>   chat tool, a white-label's routes, or detached work that outlives its
>   response on a slow day. Those are exactly "legitimate paths with no scope".
> - *The live census alone.* It is what the four weeks were, compressed.
>   Rejected for the reason four weeks was weak: an unobserved site is unknown.
> - *Enforce at once, with the escape lever as the safety.* Rejected:
>   fail-closed for tenant data, but every missed path is an outage found by a
>   user.
> - *Per-statement SQL inspection instead of a method map* (bind a statement
>   when its text names a bound table). No map to maintain. Rejected: the
>   method's tenant argument is not in the SQL text, so a mismatch could not be
>   seen, and a statement issued outside any method would be bound to whatever
>   ambient tenant happened to be there.
> - *Wait for ISO-5b's roles.* See the marker decision above.
>
> **What would change this decision.**
>
> - A would-be refusal on any install AFTER it passed the gate (a
>   `tenant_scope_refused` line under enforcement): the bar missed a path. Find
>   why neither the map, the replay nor the census saw it, and close that hole
>   before the next install enforces.
> - Q1 measured at more than about 1 ms per round trip: the three extra round
>   trips then cost real pool capacity (Measured cost, item 3), and the
>   three-round-trip variant or a fold per method is needed first.
> - A statement on an enforced table found outside every storage method (the
>   ratchet's allowlist growing past the migrations).
> - Any evidence that the marker is reachable from a tenant-controlled input
>   (SQL built from request text on the main pool): ISO-5b's roles would not
>   stop that either, but it would move this ADR's threat model.
>
> **Implementation record (2026-12-03), on train tree `665d67b76`.**
>
> | What | Where |
> |---|---|
> | Method scopes, the unclassified list, the uncovered list | `storage/storageScopeMap.ts` (61 methods classified, 13 host reasons; 152 methods on tables outside group 1 unclassified) |
> | Wrapper, refusals, census, readiness, the gate | `storage/rlsEnforce.ts`, `storage/tenantScopeErrors.ts` |
> | Modes, the enforcing policy, per-table targets, the swap | `storage/postgres/rlsShadowPolicies.ts` |
> | Statement binding, boot binding, the migration marker, the census flush | `storage/postgres/index.ts` |
> | A method's declaration reaching its transactions; a bound table keeps the setting on | `storage/tenantTxContext.ts` |
> | `withHostScope`, `withTenantScope` | `storage/eventEraAdapter.ts` (no call site yet; the ratchet pins the set at empty) |
> | Data Health `rls-enforce`, en/es/fr/pt-BR | `features/data-health/service.ts`, `frontend/react/src/settings/DataHealthPage.tsx` |
> | The dump marker | `scripts/restore-drill.sh` |
>
> **Measured (PG 15.20, this Mac, 2026-12-03).**
>
> - The enforced route replay: the ISO-10 suite's 86 tests pass unchanged
>   against enforced tables (each covered route as its owner and as the other
>   tenant, plus the suite's own ratchets), with **zero** calls refused for a
>   missing scope or a wrong tenant, across the app's boot, whatever daemons
>   ticked during the run, real run execution, an approval gate and chat. It
>   reaches 14 of the 61 classified methods. Runs: `test/adr1185-enforce-replay-postgres-live.test.ts`
>   89 of 89; `test/adr1185-enforce-postgres-live.test.ts` 14 of 14; the three
>   unit files 58 of 58; backend and frontend `tsc --noEmit` clean; the
>   Data Health page test 51 of 51; `check-i18n` clean. Each ran alone in the
>   heavy slot. The full suites, `npm run ci` and a frontend build were not run.
> - Direct verification reaches all 61, each under its declared scope.
> - So `RLS_REPLAY_UNCOVERED_METHODS` is empty, and all five group-1 tables
>   are build-ready. No install is census-ready: none has rehearsed.
> - The gate end to end, on real Postgres: an adapter in `rehearse` took scoped
>   calls on two tables, flushed its census at close, and the real gate then
>   refused both (`census-short`). With each stored window's start moved back
>   five hours (the one thing simulated), it enforced the table that was clean
>   and seen (`chat_sessions`, 7 of 17 methods) and kept the other in rehearsal
>   (`workspace_files`: a would-be refusal a minute old, 1 of 9 methods seen).
>   Data Health read the same census and reported the same two states.
> - Existing tests on the code this touches, re-run: ten unit files (217
>   tests) and three live files (`adr1185-rls-shadow`, `adr1189-tenant-tx-context`,
>   `adr1185-isolation-posture`: 30 tests), all green.
> - Six statement shapes keep their plan (node types and index names) under the
>   enforcing policy with `enable_seqscan = off`. That is fewer than ISO-6b's
>   26 shapes and has no planner-defaults pass on 100k rows: the predicate has
>   the same `… <> 0` estimate ISO-6b measured, but the wider comparison was
>   not re-run for this policy.
> - `pg_dump --enable-row-security` of an enforced table: exit 0, **0 rows**.
>   With `PGOPTIONS='-c app.tenant_bypass=on'`: every row.
>
> **Sabotage witnesses (2026-12-03, each mutation applied alone, the named file
> run alone in the heavy slot, the mutation then restored).** Every row went
> red; the count is the number of failing tests.
>
> | File | Mutation | Red |
> |---|---|---|
> | scope-map | a classified method's entry removed | 2 |
> | scope-map | an entry's tables changed | 1 |
> | scope-map | an `AMBIENT` method quietly made `host(…)` | 2 |
> | scope-map | a method dropped from the directly-verified list, uncovered list left empty | 1 |
> | scope-map | the uncovered list naming a method that ran | 1 |
> | scope-map | SQL on a group-1 table added outside the adapter | 1 |
> | scope-map | a new `withHostScope` call site | 1 |
> | unit | no refusal for a missing scope under enforcement | 2 |
> | unit | no mismatch check | 1 |
> | unit | readiness ignores would-be refusals | 2 |
> | unit | zero traffic passes | 1 |
> | unit | the acknowledgement also covers a missing scope | 1 |
> | unit | a reporting gap does not restart the window | 1 |
> | unit | a stale census passes | 1 |
> | unit | a host method takes the request's tenant | 2 |
> | unit | a method's transactions do not inherit its declared scope | 2 |
> | unit | `rehearse` / `enforce` accepted with the tenant setting off | 1 |
> | unit | a table outside group 1 treated as eligible | 1 |
> | unit | an unreadable census reads as a state other than unknown | 1 |
> | live | the policy admits every row | 7 |
> | live | no `FORCE` | 10 |
> | live | a missing gate passes | 2 |
> | live | a throwing gate passes | 2 |
> | live | statements not bound to the method's scope | 7 |
> | live | the shadow policy left beside the enforcing one | 8 |
> | live | no binding from the catalog at boot | 2 |
> | live | the escape lever ignored | 1 |
> | live | an enforced table asks the gate again | 8 |
> | live | the census not flushed when the adapter closes | 1 |
> | live | the gate ignores the length of the clean window | 1 |
> | replay | `getChatSession` binds another tenant | file red (its setup fails; 89 skipped) |
> | replay | `updateRun` runs as a tenant that does not own the run | file red (its setup fails; 89 skipped) |
> | replay | the route-replayed list drifts | 1 |
>
> Two first attempts stayed green and were test faults, both fixed: the
> boot-binding cases reused the test process's own state (they now forget it
> first, as a new process would, and assert the binding before the boot's
> reconcile can have run), and the first "list emptied by hand" mutation removed
> a method the other list also holds.
>
> **No witness, or no test at all.**
>
> - The migration client's host marker: a boot against an enforced database
>   runs the (no-op) migrations with it, but no test has a migration that reads
>   an enforced table.
> - The periodic census flush (the five-minute timer). The flush at close is
>   exercised on real Postgres.
> - `TenantScopeMissingError` with reason `setting-refused`, and the
>   `tenant_scope_refused` log line in the HTTP error handler.
> - The Data Health page test for `rls-enforce` (51 of 51 green, no mutation run).
> - `restore-drill.sh` with the marker: the live test runs `pg_dump` directly,
>   not the drill script, against an enforced table.
>
> **Found while building it.**
>
> - `hasRunForWorkflow` (`storage/postgres/index.ts`) has no tenant filter:
>   `SELECT 1 FROM runs WHERE workflow_id = $1`. Workflow ids are per tenant on
>   Postgres, so tenant A's workflow delete (`host/tenantWorkflowDelete.ts`)
>   is refused when tenant B has a run of a workflow with the same id, and the
>   refusal tells A that such a run exists. Not fixed here (the method takes no
>   tenant). Under enforcement the request path sees only its own tenant's
>   runs (pinned in the live test); the retention sweeper, a host job, still
>   sees all.
> - `listRuns` with no `tenantId` returns every tenant's runs today. Under
>   enforcement it returns the caller's. No caller that relies on the wider
>   read was found in the replayed routes; rehearsal reports one as
>   `db-cross-tenant:stmt:listRuns`.
> - The route replay cannot sign in on a host whose env names a Postgres store
>   (ADR 0833 D8 refuses the test-login seam there, with no escape hatch). The
>   replay keeps the env at `memory://` and hands the Postgres DSN to
>   `createApp` only. The refusal is untouched.
>
> **Not covered, and what each leaves.**
>
> - **Route completeness.** ISO-10's shrink-only list still holds about 1,445
>   by-id routes with no cross-tenant case. For group 1 the gap is narrower
>   than that number: a route can reach these tables only through the 61
>   classified methods, and under enforcement a missed caller is a refused call
>   or an empty result, not another tenant's rows. A route that should cross
>   tenants and carries a scope (a superadmin view) is the case only rehearsal
>   finds.
> - **Daemons.** No test ticks every registered worker against an enforced
>   database. The structural argument stands in for it: every worker enters a
>   named job (`adr1189-worker-job-names`), and under a job no classified
>   method is refused (`adr1185-rls-enforce`). A worker that does tenant work
>   under `{ tenantId }` is covered only where the replay ran it (the executor).
> - **Production.** Nothing here ran against a production database. Q1, Q2 and
>   Q6 are open. The four-hour and 25% defaults have no measurement behind
>   them.
> - **Cost.** Rehearsal and enforcement add up to three round trips to each
>   autocommit statement on the bound tables. Not benchmarked on this build
>   (the ISO-11 numbers are for the same D1 shape).

> **CORRECTED 2026-12-03 (review of the enforce branch; architect ruling,
> accepted with this note) — the marker is ACCEPTED as the host scope for group
> 1, under four conditions and fail-closed migrations.** The note above chose
> `app.tenant_bypass` over D2's `openwop_host` role. A review of the branch
> asked whether that was safe enough to ship. The ruling: yes for group 1, on
> the conditions below, each now built and tested. It does not rewrite the
> note above; it bounds it.
>
> **The threat table the ruling rests on.**
>
> | Threat | Marker (this tier) | Role (`openwop_host`, ISO-5b as first drawn) | Separate host login + pool (ISO-5b reshaped) |
> |---|---|---|---|
> | A missing tenant filter, another tenant's id (the bugs this ADR is for) | covered | covered | covered |
> | SQL injection on the request path | not covered (it can `set_config`) | not covered (it can `SET ROLE`) | covered: the request path never holds the host credential |
> | A compromised request path (arbitrary code in the app) | not covered | not covered | not covered (the process holds both pools) unless the host pool lives in another process |
> | A second database login with grants on covered tables | not covered (it can set the marker) | covered only if that login is not granted the role | covered |
>
> So against the faults the ADR exists for the two are equal, and neither the
> marker nor a role stops SQL injection. Only a host credential the request path
> never holds does.
>
> **The conditions (all must hold; each has a test).**
>
> - **(a) Tenant first.** When `app.tenant_id` is set, the enforcing predicate
>   checks only the tenant and ignores the marker (`ENFORCE_PREDICATE`, policy
>   version `openwop-tenant v2`; a v1 policy is replaced at the next
>   reconcile). A `{ tenantId, hostJob }` transaction (teardown, a worker
>   naming its tenant, a host scope naming one) stays held to its tenant. The
>   teardown and fold live cases (case 6) needed no call-site change:
>   `deleteAllTenantData` declares its own tenant and deletes only that
>   tenant's rows, and `reassignTenant` declares the marker with NO tenant. The
>   database SHADOW function (`openwop_rls_shadow_ok`) was not changed and
>   still treats tenant-plus-marker as silent (its live test pins that); a
>   rehearsal therefore cannot see a `{ tenantId, hostJob }` call that would
>   read another tenant's rows. None is known; it is a follow-up.
> - **(b) No ambient marker.** At boot, on each Data Health read, and in the
>   gate, `SELECT current_setting('app.tenant_bypass', true)` runs on a brand-new
>   autocommit connection. Non-empty is a gate blocker (`marker-ambient`) and
>   `attention` once a table is enforced. It catches a database-, role- or
>   DSN/`PGOPTIONS`-level default.
> - **(c) One login.** A role other than `current_user` and the table's owner
>   holding any privilege on a group-1 table (`aclexplode(relacl)`, `PUBLIC`
>   included) is a gate blocker (`other-login-has-access`) and `attention` once
>   enforced. DEPLOY.md says marker-based enforcement supports exactly one
>   database login.
> - **(d) A ratchet.** `test/adr1185-tenant-bypass-ratchet.test.ts`: the marker
>   may be set only in `storage/tenantTxContext.ts` and
>   `storage/postgres/index.ts`, only transaction-local, except the migration
>   client (one session-level site); outside `src/`, only by the two operator
>   scripts that run as their own process (`restore-drill.sh`,
>   `era2-vendor-type-census.mjs`, via `-c app.tenant_bypass=on`).
> - **Fail-closed migrations (review HIGH-3).** The migration client carries the
>   marker on EVERY boot and is ALWAYS destroyed after it migrates. A catalog
>   that cannot be read fails the boot (only a missing row-level security
>   catalog reads as "nothing enforced"), and a reconcile that cannot read it
>   may only add to what an instance binds and refuses.
>
> **What else the review changed, in the same branch.**
>
> - **One cluster-wide decision (HIGH-1).** A boot that does not ask to
>   enforce a table (any mode, or a table left out of
>   `OPENWOP_PG_RLS_ENFORCE_TABLES`) keeps an enforcing policy, binds the
>   table from the catalog and logs `pg_rls_enforce_kept`. Only
>   `OPENWOP_PG_RLS_ESCAPE=1` rolls back (no second flag was added). Every swap
>   writes `rls-enforce-state:v1` in `__app_meta` in its own transaction: a
>   generation, the enforced set, the desired mode and, per table, `escapedAt`.
> - **Instances learn of it (HIGH-2).** Before its DDL the applying instance
>   publishes `intent` on the pub/sub channel and waits
>   (`OPENWOP_PG_RLS_ANNOUNCE_WAIT_MS`, default 5 s); listeners bind and refuse
>   at once. After, it publishes the new enforced set. Every instance re-reads
>   the catalog at most every 60 s, off the request path; only that re-read may
>   narrow what is enforced, and an announcement is honoured for two minutes
>   over it.
> - **A current window (HIGH-4).** `census-stale` is now one hour
>   (`RLS_CENSUS_GAP_MS`), not 48; the census is flushed once at boot; after a
>   rollback the window restarts at `escapedAt` and the gate reports
>   `census-escaped` until a full minimum window has passed.
> - **The census flush** is one locked read-modify-write (`SELECT … FOR
>   UPDATE`), and a new `<kind>:<method>` would-be refusal is flushed within ten
>   seconds (MEDIUM-5).
> - **Data Health reads the database** (`openwop_tenant` per table, through the
>   posture read) and reports `mixed` when it disagrees with this instance's
>   mode (MEDIUM-7). A table left out of `OPENWOP_PG_RLS_ENFORCE_TABLES` reads
>   `rehearsing`, never `blocked` (LOW-12).
> - **Request-time cross-tenant reads (MEDIUM-6).** The workforce showcase
>   (`routes/workforces.ts`) is rescoped to the showcase tenant with
>   `withTenantScope`; the site is pinned. The wildcard run list
>   (`routes/runs.ts`) is NOT wrapped here: #6611 owns that route and refuses a
>   tenant-less non-wildcard caller there.
> - **`hasRunForWorkflow` is host-wide by design** (#6611): a definition is
>   stored once per id with no tenant (`wfreg:<id>`), so the delete guard and
>   the retention GC must see every tenant's runs of it, or one tenant's delete
>   would remove the definition another tenant's run history depends on. It is
>   now the host reason `workflow-in-use-check`, and the live test pins that
>   enforcement does NOT narrow it (the "Found while building it" note above
>   called it a leak; that reading was wrong).
> - **The scan's blind spots (LOW-11).** Schema-qualified and quoted names,
>   `COPY`, any `${…}` in a table position, and SQL in the imported helper
>   modules (`tenantMigration.ts`, `typedTable.ts`). It found one real miss at
>   once: `pruneTerminalRuns` deletes from eight run-child tables through
>   `DELETE FROM ${child}`, so it now declares `every-tenant-table`.
> - **Scripts (LOW-10).** The "no group-1 SQL outside the adapter" ratchet now
>   walks `scripts/` and `backend/typescript/scripts/`;
>   `era2-vendor-type-census.mjs` sets the marker for its session.
>
> **Measured (PG 15.20, this Mac, 2026-12-03), each file alone in the heavy
> slot.** `adr1185-enforce-postgres-live` 16 of 16;
> `adr1185-enforce-replay-postgres-live` 89 of 89; `adr1185-rls-shadow-postgres-live`
> 15 of 15; `adr1185-isolation-posture-postgres-live` 6 of 6;
> `adr1189-tenant-tx-context-postgres-live` 9 of 9; six unit files 95 of 95;
> the Data Health page test 51 of 51; backend
> and frontend `tsc --noEmit` clean; `check-i18n` clean. Case 12 first went red
> on its own fixture: case 11's rollback now blocks the next gate
> (`census-escaped`), which is the fix working; the test moves the rollback
> record back with the simulated five hours. The full suites, `npm run ci` and
> a frontend build were not run.
>
> **Sabotage witnesses (each mutation alone, the named file run, then
> restored). Every one went red.** Unit: the unreadable-catalog reconcile
> replaces (1), the boot read swallows errors (1), `census-stale` back to 48 h
> (1), the rollback ignored by the window (1), no urgent flush (1), no
> `marker-ambient` blocker (2), no `other-login-has-access` blocker (1), no
> `mixed` (1), Data Health from the reconcile instead of the catalog (3), a
> subset table counted blocked (1). Scope map: no schema/quote match (2), no
> `COPY` (1), no dynamic table position (2), helper modules ignored (1), the
> era2 script without the marker (1), `hasRunForWorkflow` back to `AMBIENT`
> (2), the showcase unwrapped (1). Marker ratchet: a session-level marker in
> `tenantTxContext.ts` (1), a marker set in a route (1). Live: a non-enforce
> boot drops the policy (2), the marker checked before the tenant (1), the
> announcement ignored (1), `hasRunForWorkflow` narrowed to the caller (2), the
> grants not read (1), the ambient marker not read (1), the rollback not
> recorded (1).
>
> **Not witnessed.** The census flush's row lock against a real concurrent
> flush; the 60 s catalog refresh timer (the announcement path is live-tested,
> the timer is not); the migration client's marker against a migration that
> reads an enforced table; the fresh-connection marker probe at boot (the gate
> path is live-tested with a role default).

> **ISO-5b, reshaped.** ISO-5b is no longer "two NOLOGIN roles the app login
> may `SET ROLE` to". It is a SEPARATE host login and its own pool, used only
> by background jobs and migrations, whose credential the request path never
> holds. That is the only option in the table above that also stops SQL
> injection on the request path. Gate 5 (`preflight-deploy.sh`) must then count
> the second pool. It moves ahead of further enforcement work when any of these
> becomes true: an install needs a second login with grants on covered tables;
> group 2 is to be enforced; any request path builds SQL from user input; or a
> customer or compliance requirement asks for it.

### D7 — The choke point it needs: the WS15 storage ports

D1 needs one place where a tenant-scoped call opens its transaction. Today
there are 241 (228 + 13). This ADR does **not** wrap them one by one. The
order is:

1. **WS15 SEC-5 splits `Storage` into ports.** Each Postgres port gets one
   executor, `scoped(tenant, fn)` / `host(reason, fn)`, and its methods run
   their SQL through the client that executor hands them, never through `pool`.
   A ratchet counts `pool.query(` in `storage/postgres/` and may only shrink.
2. **The tenant reaches the port from an ambient request context.** 169 of the
   212 methods do not take a tenant, and changing every signature would touch
   every caller. An `AsyncLocalStorage` scope is entered in `middleware/auth.ts`
   after the tenant resolves, and by the executor around each run it drives
   (tenant from the run record). Methods that already take a tenant use it,
   and a mismatch with the ambient tenant is a typed error, never a silent
   choice. A call with no ambient tenant and no host scope runs in no tenant
   (D1: no rows) and is counted.

   > **CORRECTED 2026-11-28 (review of #6410, M2) — under enforce, no scope
   > throws.** "No rows, counted" turns a path this ADR missed into a silent
   > outage: the route returns not-found or an empty list, which looks like
   > correct behaviour, and the counter is read later if at all. So:
   >
   > - **`enforce`:** a port call with no ambient tenant and no host scope
   >   throws `TenantScopeMissingError` (`code: 'tenant_scope_missing'`, the
   >   port and method in the message) before it takes a connection. Routes
   >   map it to a 500 with that code, so a miss is a visible error, not a
   >   wrong answer. D1's "no tenant ⇒ no rows" stays as the database's
   >   backstop for a path that bypasses the executor.
   > - **`shadow`:** the same check logs `tenant_scope_missing` (port, method,
   >   a trimmed stack, the request route if any) and the call runs as it
   >   does today, unscoped. ISO-7's exit needs this count at zero alongside
   >   the database's `rls_shadow_violation` count, and the count per call
   >   site is the to-do list for D2/D2a. Shadow therefore finds every missed
   >   path before enforce can turn one into an error.
   > - **`off`:** no check, no cost.
   >
   > **Detached work must not inherit the request's tenant.**
   > `AsyncLocalStorage` follows every promise, timer and synchronously
   > emitted event that starts inside the request. The `eventLog` subscribers
   > run in the context of the `append()` that fired them, so a subscriber
   > serving another tenant, or the host (webhook fan-out, notifications,
   > the outbox), would run scoped to the requesting tenant. Under D1 its
   > reads of the right tenant would silently return nothing, and its reads
   > of the request tenant would succeed where they should not have been
   > made. The rule:
   >
   > - Detached work starts with `tenantContext.exit(() => …)`, then enters
   >   `scoped(t)` with the tenant of the record it processes, or
   >   `withHostScope(reason, …)`. The `eventLog` subscription API does the
   >   `exit()` itself around every listener, so no subscriber can forget it.
   >   A `detach(fn)` helper does the same for `setImmediate`/fire-and-forget
   >   work, and the daemons' loops start outside any request so they have no
   >   context to leak.
   > - Under `enforce`, a detached listener that does not rescope therefore
   >   hits `TenantScopeMissingError`, loudly, on its first storage call.
   > - Under `shadow`, before the subscription wrapper lands, ISO-5a logs
   >   `tenant_context_inherited` (listener name, inherited tenant) when a
   >   listener starts with an ambient tenant set. That count is how shadow
   >   finds the subscribers that were relying on the leak.
3. **One transaction per port call, not per request.** A request-long
   transaction would hold one of four connections across the handler's awaits
   (network calls, model calls). The cost measured below is per call.
   Port methods that already use `pool.connect()` for a multi-statement
   transaction put the `set_config` after their own `BEGIN`.

## Measured cost (ISO-11)

**Machine caveats first.** One run of `scripts/bench-rls-cost.mjs` with defaults,
2026-11-28 18:33 local. MacBook Pro (Apple silicon, 8 cores, **8 GB**), local
Postgres **15.20** (Postgres.app) on 127.0.0.1, node v22, client and server on
the same machine. Load average 2.5–3.9 during the run. Swap was low (heavy.sh
waited 300 s for it and ran anyway). These are local numbers. The local round
trip is **0.05 ms** (p50 of `SELECT 1`), at least 10× shorter than Cloud Run →
Cloud SQL, so they **understate** the cost of extra round trips in production
(Q1). Absolute throughput is this Mac's. Read the ratios.

Shape: `runs`-like table, **100,000 rows over 200 tenants** (1% host-global,
`tenant_id` NULL), `(tenant_id, created_at DESC)` index, three identical
copies (plain, private policy, shared-read policy) plus a shadow copy. One
`pg.Pool` of **max 4** (production) per cell, `connectionTimeoutMillis` 10 s
(production), closed-loop callers, 4 s measured after a 0.5 s warm-up.
Latency is measured from the caller, so it **includes the wait for a pool
connection**. *hold* is the time one checkout keeps its connection.

- **point**: `SELECT … WHERE run_id = $1` (the `getRun` shape).
- **list**: `SELECT … WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50`
  (the `listRuns` shape; the app filter stays under RLS).

Modes: **bare** = today's `pool.query`, 1 round trip. **txn** = D1 with no policy
(BEGIN, set_config, query, COMMIT; 4 round trips). **rls** = txn plus the
tenant-private policy, ENABLE + FORCE, queried by the non-superuser owner.
**shared** = txn plus the shared-read policy (`… OR tenant_id IS NULL`).
**shadow** = txn plus the D5 log-only policy. **sess** = the rejected
session-level setting (2 round trips).

| workload | callers | mode | ops/s | p50 ms | p95 ms | p99 ms | hold p50 ms | max waiting | errors |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| point | 4 | bare | 21,915 | 0.172 | 0.269 | 0.376 | — | 0 | 0 |
| point | 4 | txn | 9,895 | 0.387 | 0.532 | 0.680 | 0.382 | 0 | 0 |
| point | 4 | rls | 9,200 | 0.414 | 0.589 | 0.743 | 0.409 | 0 | 0 |
| point | 4 | shared | 8,336 | 0.459 | 0.676 | 0.873 | 0.454 | 0 | 0 |
| point | 4 | shadow | 9,458 | 0.408 | 0.544 | 0.663 | 0.403 | 0 | 0 |
| point | 4 | sess | 11,808 | 0.327 | 0.476 | 0.579 | 0.322 | 0 | 0 |
| point | 16 | bare | 22,670 | 0.707 | 0.868 | 1.091 | — | 12 | 0 |
| point | 16 | txn | 9,294 | 1.548 | 2.411 | 4.706 | 0.386 | 12 | 0 |
| point | 16 | rls | 8,092 | 1.932 | 2.511 | 3.108 | 0.474 | 12 | 0 |
| point | 16 | shared | 7,582 | 2.004 | 2.839 | 3.743 | 0.494 | 12 | 0 |
| point | 16 | shadow | 7,837 | 1.900 | 2.891 | 3.467 | 0.467 | 12 | 0 |
| point | 16 | sess | 11,500 | 1.343 | 1.712 | 1.927 | 0.330 | 12 | 0 |
| point | 64 | bare | 18,694 | 3.536 | 4.083 | 4.454 | — | 60 | 0 |
| point | 64 | txn | 8,164 | 7.656 | 10.098 | 11.611 | 0.463 | 60 | 0 |
| point | 64 | rls | 8,422 | 7.655 | 8.708 | 9.672 | 0.464 | 60 | 0 |
| point | 64 | shared | 7,761 | 7.973 | 9.972 | 14.146 | 0.489 | 60 | 0 |
| point | 64 | shadow | 8,477 | 7.586 | 8.612 | 9.603 | 0.459 | 60 | 0 |
| point | 64 | sess | 11,205 | 5.441 | 6.907 | 8.269 | 0.335 | 60 | 0 |
| list | 4 | bare | 9,337 | 0.402 | 0.561 | 0.703 | — | 0 | 0 |
| list | 4 | txn | 5,058 | 0.768 | 0.990 | 1.126 | 0.763 | 0 | 0 |
| list | 4 | rls | 4,812 | 0.791 | 1.054 | 1.239 | 0.786 | 0 | 0 |
| list | 4 | shared | 2,174 | 1.807 | 2.201 | 2.523 | 1.801 | 0 | 0 |
| list | 4 | shadow | 4,421 | 0.850 | 1.189 | 1.397 | 0.845 | 0 | 0 |
| list | 4 | sess | 6,409 | 0.563 | 0.937 | 1.192 | 0.559 | 0 | 0 |
| list | 16 | bare | 9,365 | 1.645 | 2.010 | 2.169 | — | 12 | 0 |
| list | 16 | txn | 4,827 | 3.103 | 4.193 | 4.516 | 0.780 | 12 | 0 |
| list | 16 | rls | 5,067 | 3.080 | 3.744 | 3.973 | 0.766 | 12 | 0 |
| list | 16 | shared | 2,383 | 6.869 | 7.293 | 7.753 | 1.700 | 12 | 0 |
| list | 16 | shadow | 4,727 | 3.248 | 4.017 | 4.264 | 0.810 | 12 | 0 |
| list | 16 | sess | 6,450 | 2.466 | 2.978 | 3.413 | 0.562 | 12 | 0 |
| list | 64 | bare | 9,460 | 6.593 | 7.740 | 7.968 | — | 60 | 0 |
| list | 64 | txn | 6,030 | 10.320 | 12.679 | 14.827 | 0.641 | 60 | 0 |
| list | 64 | rls | 6,434 | 10.114 | 10.765 | 11.006 | 0.618 | 60 | 0 |
| list | 64 | shared | 2,912 | 22.138 | 23.353 | 23.575 | 1.386 | 60 | 0 |
| list | 64 | shadow | 5,987 | 10.873 | 11.351 | 12.013 | 0.663 | 60 | 0 |
| list | 64 | sess | 8,123 | 7.794 | 8.984 | 9.269 | 0.467 | 60 | 0 |

Plans (EXPLAIN as the app role, tenant set, 100k rows): rls list → `Index Scan
(tenant_recency)`, also with the app filter removed (policy only). rls point →
`Index Scan (pkey)`. shadow list and point → the same index scans. shared list
→ `BitmapOr` of three bitmap index scans + `Sort`, with or without the app
filter.

Model checks (same run; the live test asserts each one): all 18 passed.
No tenant set → 0 rows. Unfiltered query → own tenant only. Cross-tenant
point read → empty. Cross-tenant insert → `42501`. `SET LOCAL` gone after
COMMIT (`''`). Session setting persists across checkouts. Host role sees all
rows, NULL included, and ends with the transaction. Shared policy reads
host-global rows and refuses to update them. Shadow admits everything, is
silent for own rows, and logs unscoped and cross-tenant rows. Owner without
FORCE bypasses.

**What the numbers say:**

1. **The cost is the transaction, not the policy.** Wrapping a point read in
   D1 cuts throughput at 4 callers from 21.9k to 9.9k ops/s (−55%) and
   multiplies p50 by 2.25 (0.17 → 0.39 ms). Adding the policy on top costs
   another −7% (point) and −5% (list) at 4 callers. At 16 and 64 callers the
   difference between txn and rls is within run-to-run noise (rls is ahead at
   64).
2. **The pool does not break, it queues.** Zero errors and zero acquire
   timeouts in every cell, including 64 callers on 4 connections. `maxTotal`
   never exceeded 4, and up to 60 callers waited. Latency grows with the
   queue (point txn p50 7.7 ms at 64 callers vs 3.5 ms bare), because each
   checkout holds its connection about 2.2× longer (hold p50 0.38 ms vs
   0.17 ms bare op).
3. **Extrapolated to production, the hold time is what matters (not
   measured).** A checkout's hold is about `round_trips × RTT + execution`.
   At a 0.5–1 ms Cloud SQL round trip, bare is about 0.6–1.1 ms and D1 is about
   2.2–4.2 ms. So the per-instance ceiling of a 4-connection pool for short
   queries falls by up to ~4×. That is the number Q1 must replace with a
   measurement before ISO-5c widens scoping past the first port.
4. **The shared-read policy is the one expensive shape.** `OR tenant_id IS
   NULL` turns the list into a BitmapOr + Sort. Throughput is −55% against
   rls at 4 callers, and p50 is 22 ms vs 10 ms at 64. Point reads on shared
   tables cost only −9%. D3 keeps the shared shape for point-read tables
   (`host_ext_kv` key lookups, `byok_secrets`). ISO-6 must EXPLAIN every
   list path on a shared table before enabling it, and on any list path that
   regresses, use a host-scope read of the global rows merged in code.
5. **The shadow phase is cheap.** Log-only costs about the same as
   enforcement (point 9.5k vs 9.2k; list 4.4k vs 4.8k at 4 callers, the
   per-row function call on 50 rows). Its index plans are unchanged. ISO-7's
   four weeks in production measure the real thing at no extra risk.
6. **The session-level setting is ~20–30% cheaper than D1 and stays
   rejected** (D1): it leaks across checkouts.

> **CORRECTED 2026-11-30 (grade ISO-B; Wave 3 ruling, finding 2).**
>
> - **Item 4:** "D3 keeps the shared shape for point-read tables (…
>   `byok_secrets`)" contradicts D3's own correction. `byok_secrets` is
>   tenant-private, read across tenants only through the named
>   `byok-global-resolve` host scope, and it gets no shared-read policy. The
>   only shared-shape table is `host_ext_kv`, per named namespace.
> - **Item 5:** "Its index plans are unchanged" holds for the two shapes
>   measured, which use only `=` predicates. It does not carry over to the
>   `LIKE` prefix scans on `host_ext_kv` (D5's second correction). The shadow
>   row is also one run (grade ISO-C): "within run-to-run noise" at 16 and 64
>   callers has no noise estimate behind it, and at 16 callers point reads
>   cost −13% (9,294 → 8,092), not −5% to −7%. The ISO-11 re-run (N ≥ 3, with
>   the spread) replaces both before ISO-5c cites them.

**Reproduce.** Use a superuser DSN on a scratch database. `setup()` refuses,
before it connects, a database whose name does not start with `openwop_rls`
(the CLI's `--i-know-this-is-scratch` overrides it), and refuses PGlite and a
non-superuser. Each run creates a schema and two roles with a random suffix
(`rls_bench_<hex>`, `rls_bench_{app,host}_<hex>`) and drops exactly those when
it finishes. Roles are cluster-wide, and a fixed name let two worktrees on one
shared Postgres drop each other's roles mid-run (review of #6410, L1).

```
node scripts/bench-rls-cost.mjs --dsn postgres://postgres@127.0.0.1:54315/openwop_rls --json out.json
OPENWOP_PG_TEST_DSN=<superuser DSN> node node_modules/vitest/vitest.mjs run test/adr1185-rls-cost-postgres-live.test.ts   # in backend/typescript
```

The gate skips the live part (no DSN there, and a skip is not a pass). The
`OPENWOP_PG_TEST_DSN` variable is shared with the other `*-postgres-live`
files, some of which run against PGlite or an ordinary database, so the live
part also skips, with a warning, on PGlite, a non-superuser or a non-scratch
database rather than going red. The guard is asserted without a server
(`setup()` against a non-scratch name rejects with `not_scratch_database`
before it connects; sabotaged to check after connecting, the test goes red
with `ECONNREFUSED`). Its other sabotage witnesses are recorded in its header.

### What this means for ISO-5's design

- **Scope per port call, never per request.** The measured cost is per
  checkout. A request-long transaction would hold one of four connections
  across the handler's network and model awaits.
- **Cut round trips before widening.** The first port (runs) ships with D1 as
  measured. Before ISO-5c, measure Q1 and the three-round-trip variant
  (`BEGIN` and `set_config` sent as one simple-protocol message with the
  tenant id as a validated, escaped literal, then the query, then `COMMIT`).
  Keep it if it holds up.
- **Leave unscoped what nothing scopes.** Host-scope paths that today make a
  single autocommit read gain nothing from `SET LOCAL ROLE` while RLS is `off`.
  The executors only open a transaction when `OPENWOP_PG_RLS` is not `off`, so
  an install that never opts in pays nothing (D6).
- **The pool size is a knob, not a constant.** `OPENWOP_PG_POOL_MAX=4` was
  sized for a 25-connection `db-f1-micro`. The instance has reported
  `max_connections = 100` since 2026-10-02 (CLAUDE.md correction). Gate 5's
  formula decides any increase, and Q1 decides whether one is needed.

## Phases (ISO-5 … ISO-12) mapped to PRs

| Phase | What lands | PR(s) | Depends on |
|---|---|---|---|
| ISO-4 + ISO-11 | This ADR, the bench (`scripts/bench-rls-cost.mjs`), the live test | this PR | — |
| ISO-5a | `AsyncLocalStorage` tenant context (auth middleware + executor), `scoped`/`host` executors on the first port (runs), `resolveThenScope` (D2a), `TenantScopeMissingError` + the shadow-mode `tenant_scope_missing` / `tenant_context_inherited` logs and the `eventLog` listener `exit()` (D7 correction), no policy | 1 PR | WS15 SEC-5 runs port |
| ISO-5b | Roles: the login role (NOINHERIT) + `openwop_host` + `openwop_owner` (D2 correction), provisioned by migration when the DSN may create roles, else documented for the operator; the one-time ownership move under the migration lock; migrations `SET LOCAL ROLE openwop_owner`; boot check of `rolinherit`, `rolsuper`, ownership | 1 PR | ISO-5a |
| ISO-5c | Remaining ports behind the executors, one port per PR, `pool.query` ratchet shrinking | ~5 PRs | WS15 SEC-5 per port |
| ISO-6 | Table→shape map (with the `host_ext_kv` shared-namespace census, D3 correction), both shadow functions (D5 correction) and the bench's `shadow-shared` mode, compare-first boot apply (D6 correction), `OPENWOP_PG_RLS=shadow` per table, log-based metric + alert | 1 PR + 1 per table group | ISO-5b, the #6312 conversions at zero NULL, #6391 merged |
| ISO-7 | Four weeks of `shadow` in production. Each violation is fixed in its own PR | as found | ISO-6 |
| ISO-8 | `enforce`, `OPENWOP_PG_RLS_ESCAPE` for one release | 1 PR, + 1 to remove the hatch | ISO-7 at zero |
| ISO-9 | `tenant_id` on `idempotency` and `run_budget` | 1 PR (can run any time) | — |
| ISO-10 | Cross-tenant route suite on real Postgres (tenant A with tenant B's ids → not-found), checked against the route registry | 1 PR | ISO-5c; WS15 SEC-6 real-Postgres lane |
| ISO-12 | `FORCE` on every covered table, superuser-DSN warning, opt-in toggle in the operator docs | folded into ISO-6 (FORCE from the first shadow policy) | ISO-6 |

pg-mem does not implement row-level security, so ISO-6 onward is tested only
on real Postgres. That makes WS15 SEC-6 (the real-Postgres lane in the gate) a
dependency of ISO-10, not an option.

> **CORRECTED 2026-11-30 (Wave 3 ruling) — the phase table, as it now
> stands.** ADR 1189 asks that this table point at it once both are on main
> (`docs/adr/1189-tenant-on-database-transactions.md`, "Why a separate ADR").
> SEC-6 is a dependency of **ISO-6**, not only ISO-10: every ISO-6b test is
> live-only (the opt-in `npm run ci:pg-live` lane). The rows above are kept as
> written; this table supersedes them where they differ.
>
> | Phase | What lands | Depends on |
> |---|---|---|
> | ISO-5 (first step) | **Implemented by ADR 1189**: `app.tenant_id` on the adapter's ten transactions, the `app.tenant_bypass` host marker, autocommit statements counted per call site, the Data Health `tenant-context` check. It departs from ISO-5a above (one async context, no new one; the setting rides existing transactions, before any port exists). | — |
> | ISO-5a | The scoped/host executors on the first port, ambient-tenant errors (D7) | WS15 SEC-5 P1, which waits for the Wave 3 train to merge (a compile-time refactor, not a deploy) |
> | ISO-5b | The three roles and the ownership move | ISO-5a |
> | ISO-5c | Remaining ports behind the executors | SEC-5 per port |
> | ISO-6 map + posture | The table→shape map and a read-only isolation-posture probe on Data Health (superuser, `BYPASSRLS`, table owner = login, `rolinherit`). No DDL | — |
> | ISO-6a | App-side result-row shadow (D5 correction), Postgres and SQLite | the map |
> | ISO-6b | Database shadow policies, group 1 only, default `OPENWOP_PG_RLS=off` (no DDL issued); the compare-first reconciler, both functions, the notice listener, Data Health `rls-shadow`, `FORCE` (ISO-12), the `pg_dump --enable-row-security` drill fix (D4 correction) | SEC-6 lane, the map. **Not** ISO-5b (D2 correction). Groups 2–4 as D5's correction orders them |
> | ISO-7 | Four weeks of shadow per table group in production | ISO-6b; **a table's clock starts only once its port is behind the scoped executor (ISO-5c)**, because before that its statements are unscoped and silent |
> | ISO-8 | `enforce`. Until this PR the reconciler refuses `OPENWOP_PG_RLS=enforce` with a typed boot error | ISO-7 at zero for the group, ISO-5b roles, ISO-5c for every port touching the group, a dump role that sees every row (D4 correction), and TXC-N3/N6 closed |
> | ISO-9 | Nullable `tenant_id`, stamped at write and backfilled, on `run_budget`, `chat_messages`, `relay_outbound` and `effect_escape_ledger`. **Not** `idempotency` (host-only) or `envelope_correlations` (retired); D3 correction | — |
> | *(2026-12-03)* | *ISO-7 and ISO-8 above are superseded for group 1 by D6's correction of 2026-12-03: no four-week clock, no dependency on ISO-5b or ISO-5c, and the dump precondition is the host marker in `PGOPTIONS`.* | *D6 correction* |
> | ISO-10 | Cross-tenant route suite: on SQLite and memory now, with a shrink-only ratchet of uncovered routes; the real-Postgres leg once SEC-6 is required; the "under RLS" variant with ISO-8 | — |
> | ISO-11 | N ≥ 3 re-run with `shadow-inline`; Q1 on the production instance | the heavy slot; production for Q1 |
> | ISO-12 | Observe half with the map (posture probe); `FORCE` with ISO-6b; the enforce toggle with ISO-8 | as listed |

> **Implementation record: ISO-10 part 1 (P9, 2026-11-30).** The wave-3 architect
> ruling split ISO-10. The app-layer suite and its shrink-only ratchet are
> buildable now on SQLite and memory, where they are the isolation evidence. The
> real-Postgres leg is added when SEC-6 is required, and the "under RLS" variant
> waits for ISO-8. Landed: `backend/typescript/test/adr1185-iso10-cross-tenant-routes.test.ts`
> (the real app, two signed-in tenants, the other tenant's resources seeded through
> the create routes) covers 78 by-id routes in four families: runs, interrupts,
> workflows, and chat (conversations and sessions). Each case checks the refusal
> code, that no tenant-B data is in the body, and that the request reached a route.
> Reads also check that the owner succeeds; mutations re-read B's resource. Protocol
> run ids are probed both as B's bound id (403 `id_tenant_mismatch`) and rebound
> under A's tenant segment, which reaches the route's own check (404). The other
> 1,445 by-id routes are listed in `adr1185-iso10-uncovered-routes.json`, a
> shrink-only allowlist. The test fails on an unlisted new by-id route, a covered
> route still listed, or a listed route that no longer exists. No cross-tenant leak
> was found in the four families. Sabotage-witnessed: an allowlist entry removed and
> a fake by-id route each turn the ratchet red, and dropping the tenant check in
> `DELETE /runs/:runId` turns both DELETE cases red (A deleted B's run, 204).

> **Implementation record: ISO-9 (P6, 2026-11-30).** Postgres mig 58 / SQLite mig
> 60 add a nullable `tenant_id` (no default, no index, `lock_timeout` 5 s as migs
> 53 and 56) to `chat_messages`, `relay_outbound`, `effect_escape_ledger` and
> `run_budget`. The writers stamp it in the same statement from the parent row
> (chat session, relay device, run); `run_budget` is stamped from the caller's
> tenant (`consumeRunBudget(bucket, windowStart, tenantId)`), because a deep
> bucket's key cannot be split reliably. Older rows are filled by the
> `parent-tenant-columns` conversion (ADR 1164 runner): windows of parent keys, a
> `<table>|<key>` cursor across the four tables, idempotent (`tenant_id IS NULL`
> only). A pre-column deep `run_budget` row is never guessed; it keeps NULL and
> ages out with its window. Like ADR 1165's run children, the four tables are
> excluded from the tenant-wide bulk operations (`PARENT_TENANT_TABLES`,
> `isTenantBulkTable`): teardown reaches them through their parents (relay
> egress is now deleted with its device, which it never was before), and the
> fold re-stamps them from their moved parents as its last step. The shape map
> moves them to group 3 and the `iso-9` group is removed. Tests:
> `adr1185-iso9-tenant-columns.test.ts` (SQLite: v58 upgrade, re-run, writers,
> conversion, resume, fold, teardown, no by-tenant bulk statement) and
> `adr1185-iso9-tenant-columns-postgres-live.test.ts` (the same on a real server,
> plus the lock bound). Sabotage-witnessed per behaviour. Known gap, as for ADR
> 1165: a superseded revision still writes NULL for its remaining minutes after
> the conversion finishes. The job declares no `reopen` (an hourly count would
> scan `chat_messages`), so those rows stay NULL. The Data Health `tenant-keys`
> check counts them, and group 3's shadow must gate on a zero count, not on the
> done marker alone.

> **ADDED 2026-12-29 — group 2, step two: the shadow takes a group list.**
> `OPENWOP_PG_RLS_GROUPS` (unset = `1`, which is what every install ran
> before) selects the rollout groups that get a policy. `1,2` adds `events`,
> `interrupts`, `invocation_log`, `invocation_claim`, `webhooks`,
> `webhook_deliveries` and `audit_log`. The list must include 1, and any
> group past 2 is refused at boot like an unknown `OPENWOP_PG_RLS`.
> - The reconciler now reads and manages groups 1 and 2 whatever is selected
>   (`rlsShadowManagedTables`). So setting the list back to `1` removes
>   group 2's policies and flags at the next boot. The cross-instance
>   announcement accepts the same set.
> - Group 2 is shadow and rehearsal only. `rlsEnforceReadiness` still marks
>   every table outside group 1, and every nullable tenant column, as
>   `not-eligible`, so `enforce` cannot reach a group-2 table in this
>   release.
> - Plan equality (this ADR's per-group requirement):
>   `adr1185-rls-shadow-postgres-live.test.ts` seeds the seven tables and
>   explains 33 group-2 statement shapes, copied from the adapter, with the
>   policy on and off. A shape fails if it loses an index, or gains a Seq Scan
>   or a Sort.
> - Still open for group 2: live tests that run each group-2 storage method
>   (the 34 in `RLS_REPLAY_UNCOVERED_METHODS` from step one), the eligibility
>   rule for nullable tenant columns, and ISO-5b (a separate host login,
>   an operator step).

> **ADDED 2026-12-29 — group 2, step three: all 36 group-2 methods run under
> enforcement on real Postgres** (branch `feat/adr1185-group2-step3`).
> Case 19 of `adr1185-enforce-postgres-live.test.ts` enforces the seven
> group-2 tables in its scratch database, using the same passing readiness
> gate the other cases use, because `rlsEnforceReadiness` still marks them
> `not-eligible`. It calls each method with its declared scope. Results:
> - By-id and named-tenant calls stay inside the caller's tenant. A by-id call
>   on another tenant's row returns nothing, and a mismatched tenant argument
>   is refused with `TenantScopeMismatchError`. Host jobs see every tenant.
> - The final pin compares the methods the census saw on group-2 tables to
>   `RLS_DIRECT_VERIFIED_GROUP2` (36), plus the four writes that set up its
>   rows.
>
> **What changes.** `RLS_DIRECT_VERIFIED` now includes the 36. That takes the
> 15 named-tenant and host methods off `RLS_REPLAY_UNCOVERED_METHODS`
> (56 → 41). The 21 by-id (`AMBIENT`) methods stay on it. The scope-map test
> clears an ambient method only through the route replay (ADR 1235 B1),
> because only a request shows which tenant the caller's session carries.
> Nothing changes at run time, and no install can enforce group 2.
>
> **Found: a host-level audit row from inside a tenant request is refused.**
> `appendAudit` with no tenant, called while the transaction carries tenant
> A, writes nothing under the policy's `WITH CHECK`. The same call from a
> host job writes a row with a NULL tenant. Before `audit_log` can be
> enforced, one of these has to be decided:
> - such a row takes the request's tenant;
> - the write runs as a host job;
> - the policy admits NULL-tenant inserts.
>
> That choice is part of the eligibility rule for nullable tenant columns,
> which is still open. ISO-5b, the separate host login, also remains.

> **ADDED 2026-12-29 — group 2, step four: a NULL-tenant audit row is written
> in host scope** (branch `feat/adr1185-audit-host-row`). Step three's
> live case found that `appendAudit` with no tenant, called inside a tenant
> request, is refused by the enforcing policy. The scope map said such a row
> "runs as the caller", so it carried the request's tenant into an insert of a
> NULL-tenant row. D3 already decided who writes one: `audit_log` NULL means a
> host-level event, written in host scope only. The map now follows D3:
> - A `tenantArg` scope may name a host reason for when its argument names no
>   tenant (`hostWhenNone`). `appendAudit` uses `audit-host-row`. A row with a
>   tenant still runs as that tenant, mismatch check included.
> - The host-reason pin in `adr1185-storage-scope-map.test.ts` adds
>   `audit-host-row`, and a second pin lists the methods that use it (only
>   `appendAudit`). A wrapper case in `adr1185-rls-enforce.test.ts` checks all
>   three shapes inside a request.
> - Nothing changes at run time on any install today: `audit_log` is not bound
>   anywhere, so the wrapper calls `appendAudit` straight through.
>
> **Rejected alternatives.**
> - *The row takes the request's tenant.* It would change what 153 call sites
>   store, and a host-level event (an operator's action) would become readable
>   by the workspace it happened in.
> - *The policy admits NULL-tenant inserts.* Any tenant transaction could then
>   write rows that only host jobs read, so one workspace could plant rows in
>   the host's view of the table.
>
> **The eligibility rule for nullable tenant columns** (what step four set out
> to decide). A table whose tenant column is nullable becomes eligible on the
> same evidence as group 1, plus two conditions:
> 1. every method that can write a NULL-tenant row declares a host scope for
>    that case (`host` or `hostWhenNone`), as D3's shape for the table
>    requires; and
> 2. the census shows no would-be refusal for that table over the clean
>    window, so no writer still inserts a NULL row as a tenant.
>
> `rlsEnforceReadiness` keeps marking group 2 `not-eligible` until these
> conditions are coded, and ISO-5b (the separate host login, without which the
> marker can be forged) is still needed first, as D6 says.

## Alternatives considered

- **App-layer only (today, kept as the stance until ISO-8).** It costs nothing at
  runtime and works on every backend. But isolation is a property of 241 call
  sites and their callers, and a missing filter is a silent leak. The
  governance `audit_log` read, which filtered by tenant in the route handler
  after reading every tenant's rows (fixed in #6312), was exactly that kind of fault. It stays the *only*
  mechanism on SQLite and in memory, and the *first* mechanism everywhere.
- **Schema per tenant.** Strong isolation and a simple `search_path` switch per
  transaction (same round-trip cost as D1). But this host has anonymous
  `anon:<sid>` tenants, created per visitor. Tenants number in the thousands
  on the demo, so the catalog bloats and migrations become N per deploy. It
  also needs a cross-schema story for host jobs, and the tenant fold
  (anon → signed-in) becomes a schema merge. Rejected.
- **Database per tenant.** Strongest isolation, but each database needs its own
  connections, and the budget is four per instance against one Cloud SQL
  instance (CLAUDE.md Gate 5). That is impossible beyond a handful of tenants.
  Rejected. Kept as an enterprise-install option outside this host's code.
- **A session-level tenant setting** (D1 rejection). Cheaper per call, and
  leaks across checkouts.
- **`BYPASSRLS` for the host role** (D2). Simpler, but not portable to
  managed Postgres, and invisible in policy listings.

## Implementation record

| Phase | What landed | Tests |
|---|---|---|
| ISO-6 map + ISO-12 observe half (2026-11-30) | `storage/postgres/rlsShapeMap.ts`: every table either schema creates, with its shape, tenant column, rollout group and reason (D3 and D5 corrections). `storage/isolationPosture.ts` + `Storage.dbIsolationPosture` on both adapters: a read-only catalog probe of the login (superuser, `BYPASSRLS`, `rolinherit`) and each mapped table's owner and RLS flags; SQLite reports `sqlite`. Data Health `db-isolation-posture` (`not-applicable`, `unreadable`, `superuser`, `bypassrls`, `observed`), localized in en/es/fr/pt-BR. No DDL, no policy, no query changed. | `test/adr1185-rls-shape-map.test.ts` (SQLite migrations run; Postgres migration source parsed), `test/adr1185-isolation-posture.test.ts` (codes, both adapters, pg-mem), `test/adr1185-isolation-posture-postgres-live.test.ts` (real catalog: the map equals the migrated tables; superuser, ordinary, `BYPASSRLS` logins; ENABLE/FORCE flags), `frontend/react/src/settings/__tests__/dataHealthPage.test.tsx` |
| ISO-6a, app-side result-row shadow (2026-11-30) | `storage/tenantRowShadow.ts`, off by default (`OPENWOP_TENANT_SHADOW=log` turns it on; any other value is off; read once per process). Three hooks: the Postgres adapter's existing `pool.query` pass-through hands each result promise to `watchPgResult` (scope resolved synchronously in the caller's context; the caller gets the same promise, the shadow chains its own `.then` with a no-op rejection handler); `beginTenantTx` / `beginTenantTxFolded` stamp the checked-out client with the scope tenant and site, its `query` is wrapped once, and the stamp ends at COMMIT / ROLLBACK or the pool's `release` event; SQLite wraps `db.prepare` once at open, after migrations, so `.get` / `.all` get the same check. A row whose non-null `tenant_id` differs from the scope tenant counts as `cross_tenant` by table, with up to 8 statement fingerprints per table (literals replaced by `?`, prefixed by the transaction's site when known) and 64 tables; `'__global__'` counts as `global_read`. The table is read from the statement only on a mismatch (first mapped FROM / JOIN / INTO / UPDATE target, else `unknown`); `host-only`, `tenant-or-shared-read` and `retired` tables are skipped; the host-job bypass (including a host job that carries a tenant, e.g. tenant teardown) and unscoped statements are never judged. Never changes a result, throws or persists; logs `rls_shadow_violation` (layer `app`, table, statement shape, site, counts; no tenant ids, no values) at most once per table per minute with a suppressed count. Data Health `rls-shadow`: `off`, `shadow` (info), `violations` (attention at one cross-tenant row), with SQLite's database layer `not-applicable`; localized in en/es/fr/pt-BR with plural forms. Cost: off is one cached boolean read per autocommit statement and nothing else (no client wrapped, `prepare` not wrapped); on, `inspectRows` measured 9.3–10.0 ns per row over 1M rows (three runs, this Mac, under load). Not seen (6b's job): writes without `RETURNING`, filters, counts, select lists without `tenant_id`, SQLite `.iterate()`. | `test/adr1185-tenant-row-shadow.test.ts` (row check, skips, fingerprints, cost bound; off = no inspection, no client or `prepare` wrapped; the real Postgres adapter on pg-mem and the real SQLite adapter: cross-tenant counted with the caller's row unchanged, own tenant / unscoped / host job silent; a `beginTenantTx` client watched until COMMIT with its site, declared tenant outranking ambient, host job with a tenant not stamped; Data Health codes), `frontend/react/src/settings/__tests__/dataHealthPage.test.tsx` |
| ISO-6b, database shadow policies on group 1, plus ISO-12 `FORCE` (2026-11-30) | `storage/postgres/rlsShadowPolicies.ts`, off by default. `OPENWOP_PG_RLS` accepts unset/empty/`off`/`shadow`; `enforce` and any other value refuse to boot (`PgRlsModeRefusedError`, `pg_rls_mode_refused`), checked in `openPostgresStorage` before it connects. `OPENWOP_PG_RLS_TABLES` narrows to named group-1 tables (set and empty = none, the no-deploy rollback). The reconciler runs at boot, not awaited: compare-first from `pg_class`, `pg_policy`, the policy's version comment and the functions' source and PUBLIC `EXECUTE` (an unchanged env issues no DDL); one short transaction per table under `SET LOCAL lock_timeout = '2s'` and `pg_try_advisory_xact_lock` on the app migration key; the policy swap and the flags in one transaction; `55P03` or a busy key is `pending` and retried every 3 min; any other SQLSTATE is `failed` and not retried; a catalog read that fails with `42P01`/`42883` is not-applicable, any other failure is `failed` and retried at most 10 times; no retry is scheduled after `close()`. `off` drops the policy, the flags (only when no other policy is on the table) and both functions. The policy is the CASE form (see the D5 correction note above): `ok` (SQL, STABLE, PARALLEL SAFE, inlined) and `report` (plpgsql, VOLATILE, PARALLEL RESTRICTED, at most 10 WARNINGs per transaction, tenant ids as `left(md5(…), 8)`), both granted `EXECUTE` to `PUBLIC` in the creating transaction. The adapter's `pool.on('connect')` listener counts the WARNINGs per table, kind, op and the `beginTenantTx` site (stamped on the client only while a table is shadowed, cleared on release). Data Health `rls-shadow` gains the database layer: codes `violations`, `not-observable` (superuser or `BYPASSRLS` login, from the posture probe), `failed` (SQLSTATE, needs a fix and a restart), `pending` (lock wait, retried), `shadow`, `off`, localized in en/es/fr/pt-BR with plural forms; every count says "this instance". `scripts/restore-drill.sh` dumps with `--enable-row-security`; DEPLOY.md §11b and the README carry the operator notes (value list, the up-to-2 s lock stall per try, `FORCE` and `pg_dump`, Q6). | `test/adr1185-rls-shadow-policies.test.ts` (mode, tables, policy text, notice counter, catalog-failure classes, retry after close, Data Health codes), `test/adr1185-rls-shadow-postgres-live.test.ts` (pg-live lane: applied, idempotent, removed; cross-tenant read and write warn and still return/write; own tenant, bypass, unscoped silent; `null_row`; the cap; a non-owner role under revoked default privileges; the adapter's site attribution; a held lock → `pending`, never half-done; plan equality on 26 statement shapes, with seq scans off and again with planner defaults on 100k+ rows; a LIKE prefix scan on a `text_pattern_ops` index losing its index under the policy, which the comparison catches; `pg_dump --enable-row-security` whole and plain `pg_dump` refused; `restore-drill.sh --strict` against a shadowed source), `frontend/react/src/settings/__tests__/dataHealthPage.test.tsx` |

**ISO-6b measured (PG 15.20, this Mac).** With the ruling's `ok(t) OR report(…)` form the plan comparison went red on `listRuns` (index walk → bitmap scan plus full Sort) and the admission count (index-only → bitmap): that is the evidence for the CASE form. With the CASE form, under `enable_seqscan = off`, every shape keeps its indexes; three plans change on the same index and are listed, not failed (`workflowHasRuns` and the conversion scan go Index Only Scan → Index Scan, because the policy reads `tenant_id` from the heap; `listRunSummaries` goes Bitmap + Sort → Index Scan + Incremental Sort, the better plan). **Sabotage witnesses** (2026-11-30, each run alone in the heavy slot with a timeout, each red with its fix removed):

| File | Mutation | Red |
|---|---|---|
| unit | `readPgRlsMode` accepts `enforce` | 3 |
| unit | set-but-empty `OPENWOP_PG_RLS_TABLES` read as unset | 1 |
| unit | `not-observable` test removed (superuser / `BYPASSRLS`) | 1 |
| unit | notice regex without `^` | 1 |
| unit | every catalog error read as not-applicable | 2 |
| unit | retry scheduled after `close()` | 1 |
| unit | `failed` folded into `pending` | 1 |
| live | the ruling's OR form (`ok(t) OR report(…) = 1`) | 2 (both plan passes) |
| live | no compare-first | 1 |
| live | no warning cap | 1 |
| live | `off` keeps the flags | 3 |
| live | no notice listener | 1 |
| live | no site stamp | 1 |
| live | drill without `--enable-row-security` | 1 |
| live | no `GRANT EXECUTE … TO PUBLIC` | 2 |
| live | tenant ids in clear in the WARNING | 1 |

Not a witness: with no `lock_timeout` the held-lock case hangs (the reconcile waits on the lock forever), so that mutation is not run. An OR form written `… OR report(…) <> 0` stays green, because the planner estimates `<> 0` at 0.995; that is the reason for the CASE form, not a gap in the test.

**ISO-6b limits.**
- **A count is not a returned row.** A policy is evaluated on every row a scan visits. A filter the planner cannot push below the security qual (`LIKE`, jsonb operators: not leakproof) is applied after it, so the database layer can count rows the query then discards and never returns. Before the ISO-7 clock starts for a table, cross-check its database counts against the app layer's (6a), which counts only returned rows.
- **Counts are per instance**, since that instance started, in memory. Data Health says "this instance"; a multi-instance install reads each instance or the `rls_shadow_violation` log lines.
- **Enforce-readiness** (zero `cross_tenant` for 28 days per table, ruling §2.4) is **not built**: it needs persisted counters.
- A shadowed table is never scanned in a parallel worker (`report` is PARALLEL RESTRICTED).

The map's first run found one real drift between the backends: SQLite's
`workflows.tenant_id` is nullable with a `workflow_id`-only key, where
Postgres has `NOT NULL` and `(tenant_id, workflow_id)`. It is recorded on the
entry (`sqliteTenantKey`), not fixed here.

> **ADDED 2026-12-14 (#6818 audit) — by-id writes that are safe only through
> their callers.** `deleteRun` deleted another tenant's run children under
> enforcement: its owner read came back empty and it deleted by id anyway, on
> child tables enforcement does not cover. #6818 fixed it in the adapter, which
> now returns `false` before any child delete. A read-only sweep of the
> Postgres adapter for the same class (an update or delete keyed only by a
> caller-supplied id, on a table enforcement does not cover) found no other
> live instance. It did find five methods that are safe ONLY because every
> caller proves ownership first. A new caller must do the same, or the method
> needs an in-adapter guard as `deleteRun` got:
> - `updateChatMessageContent`: routes call `getChatSession(tenantId, …)`
>   first (`routes/chatSessions.ts`). It runs on the bare pool, so an adapter
>   guard needs a scoped transaction, which is a scope-map change.
> - `resolveInterrupt`: routes go through `loadOwnedRunForDecision` or a
>   verified resume token. The host callers (run cancel and its cascade,
>   agent-deployment delete, fork replay, the approval-gate timeout) resolve
>   interrupts they listed from a run they already hold.
> - `deleteNotification`: `routes/notifications.ts` calls
>   `assertTenantOwnership`, and the lead-SLA ladder (`speedToLead.ts`)
>   checks the saved row's tenant.
> - `deleteWebhook`, `rotateWebhookSecret`: `routes/webhooks.ts` and the test
>   seam 404 unless the subscription's tenant is the caller's.
>
> When `chat_messages`, `interrupts`, `notifications` or `webhooks` joins an
> enforcement group, classify these methods in `storageScopeMap.ts` with this
> caller dependency in their `why`.

> **ADDED 2026-12-29 — group 2, step one: the 34 methods on the group-2 tables
> are classified** (branch `feat/adr1185-group2-classify`). `events`,
> `interrupts`, `invocation_log`, `invocation_claim`, `webhooks`,
> `webhook_deliveries` and `audit_log` now have no unclassified method
> (`RLS_UNCLASSIFIED_METHODS` 155 → 121).
>
> - **By id (21), `AMBIENT`.** The by-id writes the #6818 audit named
>   (`resolveInterrupt`, `deleteWebhook`, `rotateWebhookSecret`) carry that
>   caller dependency in their `why`, as the note above asks.
> - **Named tenant (5), `tenantArg`.** `insertWebhook`, `listWebhooks`,
>   `enqueueWebhookDelivery`, `appendAudit` (input tenant, else
>   `payload.tenantId`, as the adapter stores it) and `listAudit`.
> - **Host (8).** Five new reasons, pinned by the scope-map test:
>   - `interrupt-token-lookup` (`getInterruptByToken`): the token is the
>     credential, and a one-click link often has no session.
>   - `open-interrupt-sweep` (`listOpenInterruptsAll`).
>   - `webhook-secret-retire` (`retireExpiredWebhookSecrets`,
>     `blankTerminalDeliverySecrets`).
>   - `webhook-delivery-drain` (`claimDueWebhookDeliveries`).
>   - `audit-gauge` (`countAuditRows`).
>
>   `pruneWebhookDeliveries` joins `retention-prune` and `backfillAuditTenant`
>   joins `tenant-key-conversion`.
>
> **Nothing changes at run time.** None of these tables is bound, so the
> wrapper calls each method straight through. All 34 are in
> `RLS_REPLAY_UNCOVERED_METHODS`, so no group-2 table reads as ready. What is
> left before group 2 can be shadowed:
> 1. the shadow code takes a group number instead of `rlsShadowGroup1()`;
> 2. each table's methods are reached by a live file (the replay scenario or a
>    direct call);
> 3. the plan-equality test for each group-2 statement shape;
> 4. the ISO-5b separate host login, which D6 moves ahead of enforcing group 2.
>    It needs a new database login and a secret on each install, so it is the
>    operator's step.

## Consequences

- Every tenant-scoped database call costs three extra round trips (`BEGIN`,
  `set_config`, `COMMIT`) and holds its connection for all four. § Measured cost
  gives the local price, and the production price scales with the
  Cloud Run → Cloud SQL round trip (open question Q1).
- The pool limit is reached sooner under the same load. Check this against
  the 4-connection budget before ISO-5c widens it past the runs port.
- Host jobs become visible as a reviewed, named set (`withHostScope` call
  sites), and so do the request-time cross-tenant lookups (D2a).
- Every install that opts in pays a one-time ownership move to
  `openwop_owner` (D2 correction), which needs `CREATEROLE` or an operator
  step, and briefly takes ACCESS EXCLUSIVE on each table.
- Under `enforce`, a missed path is a 500 with `tenant_scope_missing`, not an
  empty result (D7 correction). Shadow exists to find those first.
- Isolation on SQLite and memory is unchanged and labelled as such.

## Open questions

- [ ] **Q1** — Production round-trip time, Cloud Run → Cloud SQL (private IP).
  Locally a round trip is ~0.1 ms, so three extra cost little. At 0.5–1 ms
  they add 1.5–3 ms per call. Measure with the bench against a scratch
  database on the production instance before ISO-5c, and record it here.
  *(2026-12-03 review: `rehearse` pays the same round trips as `enforce`.
  Measure this before any production install rehearses, not only before it
  enforces.)*
- [ ] **Q2** — Can `cloudsqlsuperuser` create a role with `NOINHERIT` and grant
  it to the app user? (It can create roles, so expected yes.) Can it grant
  `BYPASSRLS`? (Not relied on.) Added by the review: can the login role run
  `ALTER TABLE … OWNER TO openwop_owner` on Cloud SQL once it is a member
  (expected yes, it owns the tables and may `SET ROLE` to the new owner)?
- [ ] **Q3** — Single-round-trip scoping. node-postgres does not pipeline
  queries. A future driver or `pg` pipeline mode could send `BEGIN;
  set_config; query; COMMIT` in one flight. Revisit if Q1 shows the round trips
  matter.
- [ ] **Q4** — `byok_secrets` `'__global__'`: normalise to NULL (a migration on
  a secrets table) or let the shared-read policy name the sentinel? Decide in
  ISO-6 with WS15 SEC-2. *(Narrowed by the D3 correction: there is no
  shared-read policy on `byok_secrets` any more, so the choice only affects
  the `byok-global-resolve` query and the tenant-id validator.)*
- [ ] **Q5** — Request p95 moves by less than 5% (the plan's exit test) is
  measured on production request latency in ISO-7, not by this bench.
- [ ] **Q6** — (added 2026-11-30, D4 correction) Does `gcloud sql export`
  (and Cloud SQL's managed export) fail, or return partial data, on a table
  with `FORCE ROW LEVEL SECURITY`? `cloudsqlsuperuser` is not a true
  superuser, so it is likely affected the way `pg_dump` is. Verify on a
  scratch database on the production instance before the first shadow table
  is enabled there.
