# ADR 1374 — Postgres steps after a deferred contract still run

Status: implemented

Date: 2026-12-25. Corrects ADR 1169 F6 (decision 2026-12-20), item 1's "stops before"
and item 2's refusal of "any Postgres migration after a deferred contract".

## Context

ADR 1169 F6 made the boot runner (`applyMigrations`, `storage/postgres/schema.ts`)
**stop** before the first declared contract (`PG_CONTRACTS`) the revision was not
granted (`OPENWOP_PG_CONTRACT_GRANT`), and boot one step below it. The schema
version is one integer (`__schema_version.version`), so nothing after the deferred
contract could run. The migration guard therefore **refused** every Postgres
migration numbered after a deferred contract: "postgres:N comes after <contract>,
which is deferred … would not run".

What that cost, 2026-12-22 to 12-25: `main` added expand-only migrations 62–64
(an index, a nullable column, an index) after contract 61 (`DROP TABLE
envelope_correlations`, ADR 1008). KickTodo, an adopter on 0.26.1 where 61 was
still deferred, could not sync `main` at all. A side release branch with
cherry-picks had to be cut, and v0.27.0 told operators to finish 0.26.1's second
deploy first. Every future contract would block every later release for the
contract window (`OPENWOP_CONTRACT_MIN_DAYS`, 7 days) the same way.

ADR 1169 F6 considered this option ("let later steps run past a deferred contract")
and rejected it for now: it "needs a per-step applied set instead of the one
version stamp, and every reader of `__schema_version` … would have to follow."
This ADR measures that claim. The readers are: the runner itself; the webhook
writer gate (`result.to >= WEBHOOK_CREATOR_VERSION`); the rehearsal
(`scripts/lib/apply-pg-migrations.mjs`); the scripts' prediction (`pgReached`,
used by the guard and by the deploy ledger); and tests. Nothing else in `src/`
reads the table (`rlsShapeMap` only classifies it). The release manifest and the
integrity gate read the MIGRATIONS map, not the table. So the set is small, and
a representation that keeps `version` meaningful leaves older readers correct.

## Decision

**Option B: the runner skips an ungranted contract, and the steps that declare
they depend on it, and applies every other step in order.** A later boot with
the grant runs each skipped step exactly once.

### 1. Storage: one extra column on the one row

```
__schema_version.version            the highest step that has run
__schema_version.deferred_versions  TEXT NOT NULL DEFAULT '' — the steps that have
                                    NOT run, as "61,66"
```

Invariant: every step at or below `version` has run except those listed. A listed
step may also trail `version` (a contract that is the newest step).

- The runner adds the column with `ALTER TABLE … ADD COLUMN IF NOT EXISTS … DEFAULT ''`
  on every boot, under the migration advisory lock (ADR 1163). A database that never
  skipped anything therefore reads exactly as before: `''`, and `version` contiguous.
- Each step's transaction writes `version` and the list together, so the list cannot
  disagree with the stamp. A skipped step enters the list in the transaction of the
  next step that runs past it. It leaves the list in the transaction that runs it.
  Skips that trail every applied step are written once at the end.
- A list entry above this binary's newest migration (a rollback to an older binary
  with this runner) is kept untouched and reported as `unknown-step`.
- A list part that is not an integer refuses the boot (`parseDeferredVersions`):
  a corrupt record must not silently drop a contract.

Why not the alternatives:
- *`version` = the contiguous floor, plus a list of steps applied above it.* An
  older binary (one that reads only `version`) would re-run 62–64 on its next boot
  with a grant. Every step would then have to be re-runnable, which ADR 1163 found
  false for past steps.
- *A separate `__schema_applied(version)` table.* It works, but every boot then
  needs an existence probe that pg-mem (the hermetic harness) cannot answer
  (`information_schema.tables` is empty there, and a repeated `CREATE TABLE IF NOT
  EXISTS` with constraints fails there). The state would also live in two tables
  written in one transaction, instead of one row.
- *An `INTEGER[]` column.* pg-mem's array support is partial. A comma list in TEXT
  is enough for a list that is empty almost always and holds one or two numbers
  otherwise.

### 2. The grant is unchanged

`OPENWOP_PG_CONTRACT_GRANT` keeps its meaning and values: unset, `''` or `all` runs
every contract; an integer N runs contracts at versions ≤ N; anything else is 0.
The guard still stamps `deferred - 1` (or the head's newest version). Being a
ceiling, it also defers a later contract whose own expand has aged while an earlier
contract is deferred. That is conservative, and the guard prints it. A list-valued
grant was not added, because every running revision and every adopter's runbook
already holds the scalar form.

### 3. Dependencies: declared, checked, fail closed

A later step that depends on what a deferred contract does must not run before it.

- **Declaration.** On the migration-kind line: `// migration-kind: expand
  after=pg:61` (comma-separated for several: `after=pg:61,pg:70`). The runner reads
  `PG_AFTER` (version → earlier versions) in `schema.ts`. `adr1163-migration-lock.test.ts`
  holds `PG_AFTER` equal to the declarations, as it already does `PG_CONTRACTS`. A
  contract implicitly depends on the expand it completes (`expands=pg:N`).
- **Runner rule (`stepDeps`).** A step is skipped if it is a contract above the
  grant, or if any dependency is skipped. Steps are visited in ascending order, so
  the rule is transitive.
- **The undeclared default is "runs", and it is made safe by a check, not by
  trust.** The guard (`plan`) refuses a deploy where an undeclared step would run
  past a skipped step and:
  - the two name a common SQL object (`touchedObjects`: the tables and indexes
    the step's statements create, alter, drop, write or reference, lower-cased,
    `public.` stripped); or
  - either step's objects cannot be read. `touchedObjects` is an ALLOWLIST at two
    levels, and returns "unreadable" for anything outside them:
    - *JavaScript.* The body is tokenized once, literals before comments, so a
      `/*` inside a literal never hides code. It reads a step only when its body
      is nothing but `client.query(<one string literal>)` calls plus control flow
      and logging. It is unreadable when a `.query(` argument is not one literal
      (a variable, a call, an interpolated `${…}`), a literal is concatenated with
      `+`, the client is used for anything but `.query(` (handed to a helper,
      aliased, destructured), a second parameter exists, another receiver calls
      `.query(`, or the body calls any function outside a fixed set (`console.*`,
      `Error`, `String`, a regex literal's `.test`). Any template literal that
      holds `${…}` anywhere in the body is unreadable, because the code inside
      the braces is not in view. So is a tagged template (`` helper`…` ``). So
      is any call the name check cannot see: through `)(` or `](`, an optional
      call `?.(`, an arrow or function in the body, an `await` on anything but
      the client's query (a thenable's `then` is a call), and a `new` of
      anything but an Error. So is any free identifier other than the client, a
      catch binding, keywords and `console` / `Error` / `String` / `Number`: a
      name from module scope may be a helper, a pool, a thenable or a getter.
    - *SQL.* Each literal is split into statements (string-, dollar-quote- and
      comment-aware). Every statement must have a verb the reader fully
      understands: `SET LOCAL lock_timeout | statement_timeout` (`search_path`
      or any other setting is unreadable, because it changes what every later
      name means); `CREATE TABLE … ( … )` with no `LIKE`,
      `INHERITS`, `PARTITION OF`, `AS` or anything after the `)`, collecting
      `REFERENCES` targets; `CREATE [UNIQUE] INDEX … ON t …`; `ALTER TABLE t`
      with only `ADD COLUMN` / `DROP COLUMN` / `ALTER COLUMN` actions and no
      `CASCADE`; `DROP TABLE` names without `CASCADE`; `DROP INDEX` only of an
      index the same step created with `CREATE INDEX name ON t` (not `IF NOT
      EXISTS`), because an index name does not say its table; and single-table
      `UPDATE`, `INSERT … VALUES` and `DELETE` with no `FROM`, `USING`, `JOIN`,
      `SELECT` or `WITH`. Anything else is unreadable: `TRUNCATE`, `COMMENT`,
      `SELECT`, `DO`, `CALL`, a dollar-quoted body, `CREATE VIEW` / `FUNCTION` /
      `TRIGGER` / `SEQUENCE`, `RENAME`, `ADD CONSTRAINT`. Within an accepted
      statement, these are unreadable too:
      - a SQL call to anything but a short list of side-effect-free built-ins
        (`now`, `lower`, `upper`, `coalesce`, `nullif`, `length`,
        `gen_random_uuid`, `greatest`, `least`, `abs`) or a type modifier
        (`numeric(10, 2)`), wherever it appears (a `DEFAULT`, `SET`, `VALUES`,
        `USING`, `GENERATED` or index expression), and any schema-qualified call.
        A user function is helper indirection at the SQL level: its body may
        touch any table;
      - a `::` cast to anything but a plain data type (a cast to a user type runs
        its cast function, and `'t'::regclass` names an object);
      - a string inside a call's parentheses (`setval('t_seq', 1)`);
      - any `&`, so that `U&"\0077ebhooks"` cannot spell a table name the
        reader would misread;
      - an operator other than the built-in comparison and arithmetic ones (`=`,
        `<>`, `<=`, `+`, `||`, …), lexed as Postgres lexes them, since any other
        operator may be user-defined;
      - a column type that is not a built-in (a domain's CHECK may call any
        function, and `c webhooks` types a column with a table's row type), or
        an index access method or operator class that is not a built-in.

      Names are compared bare. The schema is dropped, because the role's
      `search_path` decides whether `app.t` is `t`. Case is folded, and a name
      is cut to Postgres's 63-byte limit. Each of these can only over-match. A
      non-ASCII name is unreadable.

  > *Corrected in review of #7756 (same day):* the first version read only the
  > literals it found and returned them as the complete set. A step with one
  > readable statement plus a concatenated, variable or helper-run one, or a `DO`
  > block running `EXECUTE format(…)`, returned a PARTIAL set as if complete. The
  > JavaScript half of the allowlist above is the fix.
  >
  > *Corrected again in the second review of #7756:* the SQL half was still a
  > keyword denylist, and it returned partial sets for `TRUNCATE`, `UPDATE … FROM
  > a, b`, `DELETE … USING`, `COMMENT ON COLUMN`, `setval('…')`, `PARTITION OF`,
  > `LIKE`, and `INSERT … SELECT FROM a, b`. Comments were also stripped before the
  > literal walk, so a `/*` in one literal and a `*/` in a later one swallowed the
  > code between them. It is now the verb allowlist above, with a case per shape
  > in `scripts/test-healthy-deploys.mjs`. Every step after the one contract in the
  > corpus (62–65) still reads, so no `after=` declaration was needed.
  >
  > *Corrected a third time (third review of #7756):* four shapes still returned a
  > set that missed a table. The first was a query hidden inside a template
  > literal's `${…}` elsewhere in the body. The second was a tagged-template
  > helper call. The third was a `U&"…"` Unicode-escaped identifier, read as the
  > table `u`. The fourth was a call to a user function in a `DEFAULT`, `SET`,
  > `VALUES`, `USING`, `GENERATED` or index expression. On real PG 15 the third
  > and fourth each deleted rows from a table the set did not name. The rules
  > above close all four. Operators outside the built-in set and casts to
  > non-data types are now refused as well. Steps 55, 57–59 and 61–65 still read:
  > the only call they make is `now()`.
  >
  > *Corrected a fourth time (fourth review of #7756):* three more shapes named an
  > object while hiding its table or schema. `SET LOCAL search_path` re-pointed
  > every later name. A call through `)(` or `](` slipped past the JavaScript
  > call check. `DROP INDEX` named an index but not its table. The rules above
  > close the class they belong to. Settings are allowlisted. Every JavaScript
  > call and free name is allowlisted. `DROP INDEX` must use an index the same
  > step created. Types, index methods and operator classes must be built-ins.
  > Names are compared bare, so they can only over-match. Steps 55, 57–59 and
  > 61–65 still read; they set only `lock_timeout` and use only built-in types.
  > The reader now also reads a step as its arrow block only. Before this, the
  > last step's text ran on to the end of the `MIGRATIONS` table, and the stricter
  > free-name rule would have made every newest step unreadable.
  >
  > *Merged with main (pg 66):* main added pg 66, MSG-2's `ADD CONSTRAINT … CHECK
  > … NOT VALID`, as a second contract (expands pg 59). Under grant 60 both 61 and
  > 66 now wait. The highest step run is 65, and `deferred_versions` is `61,66`.
  > The corpus check skips a later contract, because the grant is a ceiling: while
  > 61 waits, 66 waits too. The reader does not accept `ADD CONSTRAINT`, so pg 66
  > reads as unreadable. That refuses nothing today, since no step follows it. While
  > 66 is pending, though, the next undeclared step after it is refused until it
  > declares `after=pg:66`, or until the reader learns `ADD/DROP CONSTRAINT … CHECK`.

  The fix it prints: declare `after=pg:N`, and the step then waits. The same check
  runs over the real corpus in `adr1163-migration-lock.test.ts` ("every step after a
  declared contract either declares after= on it or names no SQL object the
  contract names"). So a violation reds the PR that adds the step, not an adopter's
  deploy days later.
- The guard also refuses an `after=` that names a step at or above the declaring
  step, or that cannot be parsed.

Why "runs" is the right default, and why it is safe:
1. *The contract rule already makes the code tolerate a pending contract.* ADR 1169
   F6: "a binary at the contract's version may run on the schema one step below
   it." A contract only removes or tightens what no binary since its expand still
   uses. A later step that names none of the contract's objects cannot observe
   whether the contract ran. Skipped and fresh orders therefore end at the same
   schema.
2. *The disjointness test is conservative.* It works at table granularity (two
   steps on different columns of one table conflict). It fails closed on anything
   outside its allowlist. It refuses:
   - dynamic SQL, JavaScript helpers and module-scope names;
   - calls to user SQL functions;
   - user types, operators and operator classes;
   - settings other than timeouts;
   - every verb it does not fully understand.

   A false refusal costs the author one `after=` declaration. What remains is
   what the CATALOG adds to a table the step names, at run time:
   - a trigger or rule on it;
   - a column default or CHECK already on it that calls a function;
   - a foreign key's referential action;
   - its inheritance children or partitions;
   - a DML target that is really a view;
   - a built-in operator name such as `=` overloaded for a user-defined type.

   For example, a later step updates a table whose existing trigger writes the
   table the contract drops. The corpus defines one trigger (pg 56, on
   `host_ext_kv`, which writes only `host_ext_kv`) and no rule, view,
   inheritance or partition. Closing this needs the live catalog, which the
   guard does not read. That is the residual risk; the contract rule above still
   covers the application code.
3. *"Waits" as the default would rebuild the problem.* Every later step would wait
   for the contract, which is the stop this ADR removes.

### 4. Code gates on "has the step run", not "is the version past it"

`stepApplied(result, v)` is `result.to >= v && v not pending`. The webhook creator
gate moved to it (`index.ts`). A binary must run correctly while any declared
contract, or any step that declares `after=` on one, is pending. This is ADR 1169
F6's rule widened from "the contract" to "the contract and its declared dependents".

### 5. Rolling deploys, rollbacks and older binaries

- **New binary, database written by an older runner.** No column yet: added with
  `''`, and `version` is read as before. A database an older runner left at 60
  under grant 60 (stopped before 61) is upgraded in place: 61 is skipped, 62+ run,
  and the row becomes `version = LATEST, deferred_versions = '61'`.
- **Older binary (any runner before this ADR), database written by this runner.**
  It reads only `version`, the highest step run. It applies nothing at or below
  that, so it never re-runs a step. It never runs a skipped contract either, even
  when granted. The contract waits for the next deploy of a binary with this runner,
  which is the conservative outcome. Its `UPDATE … SET version, applied_at` and its
  `INSERT (id, version, applied_at)` leave the list intact or defaulted. The schema
  it sees is a superset of what it expects, except for the skipped contract's
  effect, which is by definition something old code does not need.
  - Safe for *dependents* too: a step that declares `after=` exists only in source
    written after this ADR, so every binary that knows such a step has this runner
    and reads the list.
- **Concurrent boots** stay serialised by the ADR 1163 advisory lock. The column
  add runs inside it.
- **Rollback to an older binary with this runner** keeps unknown list entries and
  can run a known skipped step if its grant allows; a later forward deploy finds
  the list consistent.

### 6. Scripts

- `scripts/lib/pg-contract-grant.mjs`: `pgReached(src, grant, from, pendingFrom)`
  mirrors the runner and returns `{ reached, pending, deferred, latest }`. The
  existing fields keep their names. `reached` is now the highest step run. New:
  `pgAfter`, `stepDeps` and `touchedObjects`. `declaredKind` returns `after`.
- `scripts/migration-guard.mjs`: `newEntries` counts the serving revision's
  skipped steps as new (`pgBaseState`). `plan` returns `pending` (each skipped
  step with its reason and `waitsFor`), applies the runner's rule and the §3 check,
  and no longer refuses later steps for being later. `preflight` prints one
  `deferred` line per skipped step, then `willRun`, then the `grant`. The state file
  keeps `contractGrant`, `schemaBase` (the highest step the serving revision ran)
  and `deferred` (the first skipped contract). It adds `schemaBasePending` and
  `pending`.
- `scripts/deploy.sh`: reads `schemaBasePending` and exports
  `OPENWOP_DEPLOY_PG_BASE_PENDING` beside `OPENWOP_DEPLOY_PG_BASE`. The grant
  stamping is unchanged.
- `scripts/deploy-canary.mjs` `schemaNow`: records `postgres` (highest step run)
  plus `pgPending` when non-empty. `deploy-ledger.mjs` `liveSince` skips a record
  whose `pgPending` names the expand asked about. A record without the field reads
  as before.
- `scripts/lib/apply-pg-migrations.mjs` (the rehearsal) asserts the recorded
  version and the recorded list against what the runner reported, and prints which
  steps were not rehearsed and why.
- SQLite is unchanged. It has no contracts and no deferral (one process). The map
  still mirrors Postgres step for step, so `check-migration-integrity.mjs` is
  unaffected: both maps stay contiguous, the ladder offset is unchanged, and the
  new `PG_AFTER` map has no `N: (` entries for its key scan to pick up.
- `releases.json`: `requiredStop`, `rollingSafe` and `operatorActions` of released
  entries are history and stay as they are. `releases.next.json` gets a
  `migrationRunnerChange` sentence, which `upgrade-plan.mjs` prints as a step note.
  No operator action is needed: the grant values are unchanged.

## What this does not do

- It does not make the grant a list. A later contract waits behind an earlier
  deferred one (§2).
- It does not prove commutation semantically. The object check is a static
  approximation (§3, point 2). Dynamic SQL, JavaScript helpers, user SQL
  functions, user types and operators, non-timeout settings and any verb outside
  the allowlist are refused. The residual risk is what the catalog adds to a
  named table at run time: triggers, rules, existing defaults and CHECKs,
  referential actions, inheritance children or partitions, a view as a DML
  target, and an overloaded built-in operator.
- The guard still replays the base commit from version 0 under the base's grant.
  A database whose contract already ran under an earlier `all` grant is
  over-counted as "new". This is the same harmless over-count as before ADR 1374:
  every contract step is idempotent (`IF EXISTS`).
- App migrations (`APP_MIGRATIONS`) still cannot defer. An unaged app contract is
  refused as before.

## Implementation (one PR)

| Phase | What | Where | Witness |
|---|---|---|---|
| P1 | Runner skips, records `deferred_versions`, `PG_AFTER`, `stepApplied`, webhook gate | `storage/postgres/schema.ts`, `storage/postgres/index.ts` | `adr1163-migration-lock.test.ts` (ADR 1169 F6 + ADR 1374 blocks), `-postgres-live` (ADR 1374 block: fresh = upgraded catalog, older contiguous row, declared dependent) |
| P2 | Scripts mirror the runner; guard stops refusing later steps, adds the §3 check; ledger `pgPending`; rehearsal assertion; deploy.sh export | `scripts/lib/pg-contract-grant.mjs`, `scripts/migration-guard.mjs`, `scripts/deploy-canary.mjs`, `scripts/lib/deploy-ledger.mjs`, `scripts/lib/apply-pg-migrations.mjs`, `scripts/deploy.sh` | `scripts/test-healthy-deploys.mjs` (ADR 1374 cases + end to end) |
| P3 | Docs: correction notes in ADR 1169 F6 and DEPLOY.md, `releases.next.json` runner note, CHANGELOG | docs | `check-adr-refs`, `check-migration-integrity` |

## Open questions

- [x] Representation: one TEXT column on the existing row (§1).
- [x] Default for an undeclared later step: runs, guarded by the object check (§3).
- [ ] A list-valued grant, so an aged later contract need not wait behind a young
  earlier one. Not needed until two contracts are in flight at once.
