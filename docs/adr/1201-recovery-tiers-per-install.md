# ADR 1201 — Recovery tiers per install

Status: Accepted (2026-11-30). P1–P5 implemented (#6480–#6484, see Phases);
the 2026-12-01 grade fixes are recorded below. Open: per-pack production drills
and migration fixture tests per fixture release.
Host-only: no wire change, no RFC. Data A+ plan decisions D1, D2, D8 and D9.

## The user's decision

> "I don't have the budget right now, but this should be programmed as a per
> install configuration, prepare for customers who have the budget, but also
> allow for small team implementations (like me)" — user, 2026-11-30.

And: "Proceed with the rest of your recommendations."

So the database-recovery recommendations (regional HA, point-in-time recovery,
longer backup retention) are no longer one fixed requirement. Each install
declares a **recovery tier**, and every artifact that talks about recovery (the
deploy packs, Data Health, the doctor script, the restore drill and the
runbook) reads that one declaration.

## Context

Measured on `origin/main` at `686378a16`:

- **Data Health (ADR 1167)** reports a `backups` check that is permanently
  `unknown`, because the app cannot see the operator's database service. It
  states no targets, so an operator cannot tell what "good" is for their install.
- **`deploy/RESTORE.md`** gives loose figures ("a few minutes", "up to a day")
  and leaves the targets to the operator. **`scripts/restore-drill.sh`** times a
  restore but passes or fails only on whether the data came back, never on time.
- **The deploy packs** (#6297) default to the zero-spend posture (7 days of
  backups, no HA) and name the production flags in prose only. Nothing ties a
  pack's settings to what Data Health or the drill expects.
- **The user's own instance** (`openwop-dev`, `openwop-app-pg`): ZONAL, PITR
  off, 7 daily backups at 04:00 UTC, `db-custom-1-3840`, 10 GB SSD. Deletion
  protection was enabled on 2026-11-30.
- **No setting called a recovery tier exists** anywhere (grep for
  `RECOVERY_TIER`, `recoveryTier`, `recovery-tier`: zero hits).
- **Releases:** v0.1.0 (2026-06-30) to v0.23.0 (2026-11-27), 24 tags. There is
  no install telemetry, so we cannot know which versions are still running.
- **The backend image does not contain `deploy/`** (`Dockerfile` copies
  `backend/typescript/src`, `schemas/`, `packs/`, never `deploy/`).

## Decision

### D1 — Database spend is a per-install tier

Three tiers. The names are the values of `OPENWOP_RECOVERY_TIER`.

| Tier | Who it is for | Database | Extra spend over the instance |
|---|---|---|---|
| `evaluation` | Trying the app; SQLite installs | Anything, including SQLite | None. **No recovery promise.** |
| `small-team` | Small teams and solo operators (the user's install) | Postgres, zonal | **None.** PITR is an optional add-on (`OPENWOP_RECOVERY_PITR=true`), which costs log storage only. |
| `production` | Customers with the budget | Postgres, regional HA, PITR on | About 2x the instance for HA, plus PITR log storage and 30 days of backups. |

**Deletion protection is free and is in every tier** (`evaluation` too, where
the pack provisions a managed database). It is a template default, not an
option the tiers differ on.

**What each tier states about its limits, in its own words** (these sentences
appear in Data Health, the drill and RESTORE.md, not only here):

- `small-team`: "A zone outage takes the database down until the zone returns
  or you restore the last backup into another zone. Without PITR you can lose up
  to a day of writes." It is honest about this rather than hiding it.
- `evaluation`: "No backup is assumed and no target is promised. A lost disk is
  lost data."

### D1a — Where the tier lives, and who owns it

- **The runtime declaration is one env var, `OPENWOP_RECOVERY_TIER`**, with
  `OPENWOP_RECOVERY_PITR` (`true`/`false`) as the one small-team option. Env is
  how every other per-install setting in this app is declared, it is visible to
  the running app (so Data Health can report it), and it needs no storage.
- **The deploy packs take a tier parameter** (`recovery_tier` in Terraform,
  `recoveryTier` in Bicep, `OPENWOP_RECOVERY_TIER` in the GCP script, Compose,
  Fly and Render). That one parameter both chooses the database settings (HA,
  PITR, retention) **and** sets `OPENWOP_RECOVERY_TIER` on the app, so what was
  provisioned and what is declared start equal. An operator who changes the
  database by hand later must change the env var too; Data Health says what it
  could and could not observe.
- **The owner is `backend/typescript/src/host/recoveryTier.ts`.** It parses the
  two env vars, holds the targets table and produces the startup errors. Nothing
  else parses them.
- **The shell drill cannot import TypeScript and the image has no `deploy/`**, so
  the targets are copied to `deploy/recovery-tiers.json` for the drill, and a
  backend test pins the copy byte-for-byte to the TypeScript table
  (`adr1201-recovery-tier.test.ts`). The TypeScript table is the source; the
  JSON is a test-pinned copy.

**Alternatives weighed:**

| Option | Cost now | Debt | Verdict |
|---|---|---|---|
| Env var only | Smallest | Packs and declaration can disagree from day one | Rejected alone |
| Pack config only | No app change | The app cannot report what it was never told | Rejected |
| A settings row in the database | A UI to change it | The tier would be editable by a superadmin without the infra changing, and lost with the database it describes | Rejected |
| **Pack parameter that sets the env var** | Both | One declaration, read by everything | **Chosen** |

### D1b — A typo fails closed

Same contract as the strict-profile checks (ADR 0981): the errors are collected
by `serverStartupErrors()` and the server refuses to start, listing all of them.

| Setting | Refused at start |
|---|---|
| `OPENWOP_RECOVERY_TIER` | Any value other than `evaluation`, `small-team`, `production` (after trimming; case-sensitive, so `Production` is a typo) |
| `OPENWOP_RECOVERY_PITR` | Any value other than `true` or `false` |
| `production` on a non-Postgres DSN | The tier's targets cannot be met on SQLite or memory |
| `production` with `OPENWOP_RECOVERY_PITR=false` | Production requires PITR; an explicit `false` contradicts the tier |
| `OPENWOP_RECOVERY_PITR=true` on `evaluation` | Evaluation promises nothing; the setting would be silently meaningless |

There is no escape hatch: each refusal is a contradiction in the operator's own
declaration, not a risk to accept. Fix: remove or correct the value.

> **Grade fix, 2026-12-01 (data RT-1) — `small-team` on SQLite is NOT refused
> at start, by decision.** It is the same kind of contradiction as `production`
> on SQLite, but #6480 shipped without the row, so an install may already
> declare it, and an upgrade must not refuse to boot what booted yesterday. It
> is reported loudly instead: the Data Health `recovery-tier` check is
> `attention` with code `small-team-sqlite` (D2a), so the page shows a warning
> and `scripts/doctor.mjs` exits 1. Revisit as a refusal only behind a release
> that names it in its "Upgrading from" notes.

**Unset is not an error**, because every existing install has it unset and an
upgrade must not refuse to boot. Unset resolves to `small-team` on Postgres and
`evaluation` otherwise, and is reported as *assumed*, never as declared.

### D2 — Recovery targets per tier

| Target | `production` | `small-team` | `small-team` + PITR | `evaluation` |
|---|---|---|---|---|
| **RPO** (data you can lose) | ≤ 5 minutes | ≤ 24 hours | ≤ 5 minutes | none promised |
| **RTO** (incident to serving again) | ≤ 60 minutes | ≤ 4 hours | ≤ 4 hours | none promised |
| **Failover** (zone loss) | minutes, automatic (HA standby) | none: restore into another zone, within the RTO | same | none |
| **Drill restore budget** | ≤ 30 minutes | ≤ 120 minutes | ≤ 120 minutes | none |
| **Newest backup age** | ≤ 25 hours | ≤ 25 hours | ≤ 25 hours | none |
| **Backup retention** | ≥ 30 days | ≥ 7 days | ≥ 7 days | none |
| **PITR log retention** | ≥ 7 days | — | ≥ 7 days | — |
| **Deletion protection** | on | on | on | on where the pack provisions a database |

**Why these numbers:**

- **5 minutes RPO** is Cloud SQL's documented PITR figure, as the Data A+ plan
  recommendation cites it. It applies only with PITR on. Other clouds' PITR is
  taken to be of the same order until a drill on that pack shows otherwise
  (D9: certification is per pack, by drill).
- **24 hours RPO** follows from one backup a day: an incident just before the
  next backup loses the day since the last one.
- **60 minutes RTO (production)** is the figure the user approved in the Data A+
  plan.
- **4 hours RTO (small team)** is chosen, and here is the case for it. A small
  team has no one on call around the clock, so the realistic recovery is: notice,
  decide, restore, repoint, verify, during one working session. The mechanical
  part (Cloud SQL restoring a 10 GB backup to a new instance) is tens of
  minutes; the human part dominates. 4 hours fits one session with margin, and a
  tighter number would be a promise a solo operator cannot keep at 3 a.m. A
  looser one (24 h) would let a broken restore procedure pass the drill.
- **The drill restore budget is half the RTO.** The drill measures only the
  mechanical restore. The other half is the time to notice, decide, repoint
  `OPENWOP_STORAGE_DSN` and verify, which no script can time. A drill that uses
  the whole RTO leaves nothing for the people.
- **Newest backup age 25 hours** is the daily cadence plus an hour for the
  backup itself to run. It is what the drill checks when you hand it your newest
  backup (`--newest-backup`): a backup older than that means the RPO is already
  broken.
- **Failover "in minutes"**: Cloud SQL, RDS Multi-AZ and Azure zone-redundant HA
  all document automatic failover in the range of one to a few minutes. We state
  "minutes" and do not invent a tighter number we have not measured.

  > **Correction, 2026-12-01 (grade fix RT-4):** P1 shipped
  > `failoverMinutes: 5` for `production`, and the page and doctor rendered it as
  > "Fails over in about 5 minutes": the invented number this bullet rules out.
  > It is now `null` in every tier (the field stays, for a figure a drill may one
  > day measure); whether a tier has a standby is `ha`, and the page and doctor
  > say "automatic, in minutes".

### D2a — Data Health reports declared, observed and targets separately

`buildDataHealthReport` gains a top-level `recovery` block and one new check:

```
recovery: {
  tier, declared,          // the tier, and whether the operator set it
  pitr, pitrDeclared,
  targets,                 // the row above, or null for evaluation
  observed: { database },  // what the app CAN see
  limits,                  // the stated limits of this tier, as codes
}
```

The new check `recovery-tier` is **never `ok`**, by the ADR 1167 D2 honesty
rule: the tier's substance (backups, PITR, HA) is not observable from inside the
app. Its outcomes:

| Code | Status | When |
|---|---|---|
| `declared` | `info` | Declared, and nothing the app can observe contradicts it |
| `assumed` | `info` | Not declared; the default applies. Action: declare it |
| `production-unmet` | `attention` | `production` declared, but the app observes the evaluation profile (no KMS key or no durable object store, ADR 1167 D3) |
| `evaluation` | `info` | Evaluation tier; lists what it lacks. Params carry `database`, so an install already on Postgres is told to declare a tier, not to "use Postgres" (UX grade fix RT-1) |
| `small-team-sqlite` | `attention` | `small-team` declared on SQLite or memory: the tier's backups, targets and drill all assume Postgres (D1b note) |

The `backups` check stays `unknown` (it still never turns green) and now carries
the tier's targets in its params, and its action names the drill command for
this tier. The page localizes both checks from their codes in all four locales
(ADR 1167 D7). `scripts/doctor.mjs` prints the tier, whether it was declared,
and the targets.

### D2b — The restore drill passes or fails against the tier

`scripts/restore-drill.sh` takes `--tier` (default: `OPENWOP_RECOVERY_TIER`;
none means the old behaviour, no target check) and `--pitr`. With a tier:

- **FAIL** when the measured restore time exceeds the tier's drill restore
  budget.
- **FAIL** with `--newest-backup` when the dump's own creation time (read from
  the archive header, not the file's mtime, which a copy resets) is older than
  25 hours.
- PITR's 5-minute RPO is **not** measurable by a dump restore. The report says
  `rpo: not measured by this drill` and points at the cloud's PITR restore,
  rather than passing it.
- `evaluation` has no targets: the drill runs its data checks and says so.

The JSON report gains `tier`, `targets`, and a `targetChecks` list, each with
its own verdict, so the quarterly evidence is self-describing.

> **Grade fixes, 2026-12-01:**
> - **`--backup-tz <zone>`** (default `UTC`). The archive header stores the dump
>   machine's wall-clock fields with no zone; `pg_restore --list` prints them
>   back in its own zone with an abbreviation `Date.parse` mostly cannot read
>   (`CET`), so a fresh dump FAILED "unreadable" on a drill machine outside
>   UTC/GMT (FIWF-2, code RT-1, data RT-4). The drill now runs `pg_restore` in
>   the backup's zone and reads the wall clock in that zone.
> - **`--newest-backup` needs a tier with targets** (exit 2), where it used to
>   be ignored silently (data RT-2).
> - **`targetsMet`: `all` | `partial`** in the report (null without targets),
>   and a `PASS` that left a target unmeasured says which in its headline
>   (code RT-3, data RT-3). Certification (D9) needs `all` for what a dump drill
>   can measure; the PITR RPO stays `not-measured` by design.

> **UPDATED 2026-12-03 (ADR 1218 D6):** the report gains `appVersion`, `postgresMajor` and
> `databaseBytes`; `--record <dir>` files it and regenerates the directory's table;
> `--report-to <url>` posts the verdict to Data Health.

### D8 — The upgrade window

- **Promise:** an install on **any published release** (v0.1.0 to the current
  release) upgrades to the current release, following `upgrade-plan.mjs`.
- **Fixture set** (the releases a migration fixture test must cover), computed
  by `node scripts/upgrade-plan.mjs --fixture-set` from `releases.json`, so it
  cannot drift from the manifest:
  1. **v0.1.0**, the oldest published release;
  2. **every release that changed how migrations run**: those with
     `rollingSafe: false` (0.2.0, 0.11.0), a `requiredStop` (0.14.0), or the new
     optional manifest field `migrationRunnerChange` (a reason string). The ADR
     1163 migration lock is **unreleased** today, so the release that ships it
     must set `migrationRunnerChange` at cut time; the `cut-app-release` skill
     says so;
  3. **the 3 latest** releases.
  Today that is 0.1.0, 0.2.0, 0.11.0, 0.14.0, 0.21.0, 0.22.0, 0.23.0.

  > **CORRECTED 2026-12-16 (ADR 1215 D5 correction):** every rule above applies
  > to the releases BEFORE the current one. The current release
  > (`releases.json` `latest`) is the upgrade target, not a starting point, and
  > its fixture can only be built from its tag after it is cut, so it joins the
  > set at the next cut. At the v0.25.0 cut the set is 0.1.0, 0.2.0, 0.11.0,
  > 0.14.0, 0.22.0, 0.23.0, 0.24.0.
- **Forward policy, from 1.0:** an install on any release published in the last
  12 months upgrades directly. An older install upgrades through a named
  **upgrade stop**: a release marked `requiredStop` with that reason. The release
  manager names one at least once every 12 months. Before 1.0, every published
  release is in the window, as above.

### D9 — What A+ covers

- **A+ certifies the `production` tier** on a deploy pack. The certification is
  evidence, not a label: the pack's production template, a Data Health report
  with no `attention`, and a restore drill that passes against the `production`
  targets on a real install of that pack.
- **`aws`, `azure`, `gcp`:** production templates ship (HA, PITR, 30-day
  retention, deletion protection).

  > **Correction, 2026-12-01 (code RT-5):** `gcp` ships no database template.
  > `deploy/gcp/up.sh` does not create or patch Cloud SQL; it PRINTS the
  > `gcloud sql` flags each tier needs, and the operator applies them. So GCP
  > certification rests on the operator having applied those flags, which the
  > drill (not the script) proves. AWS and Azure also enforce the small-team
  > 7-day backup floor since the same date (Terraform precondition `>= 7`; Bicep
  > `max(7, …)`), and Render no longer generates the BYOK key (DEBT-7b).
- **`fly`, `render`:** production needs the platform's HA-and-PITR plan. The
  templates name the plan settings; this project has not verified the platform
  behaviour, so these two are certified only once a drill on them passes.
- **`compose`: "evaluation and small teams".** PITR on Compose needs WAL
  archiving (WAL-G or pgBackRest) to off-host object storage, its own base-backup
  schedule, and a restore procedure we would have to maintain and could not drill
  in CI. That is not feasible to certify now. Compose offers `evaluation` and
  `small-team` (the existing backup sidecar is its daily-backup path), and its
  README says production belongs on a managed database. Compose with an external
  managed Postgres may declare `production`, because the tier describes the
  database, not the compose file.

  > **UPDATED 2026-12-03 (ADR 1217 D2):** `docker-compose.small-team.yml` adds pgvector,
  > MinIO and the small-team declaration for new installs. The base file's images are
  > unchanged, so an existing data directory is never started under a different image.

- **SQLite evaluation installs keep working.** They resolve to `evaluation`,
  boot as before, and Data Health and the drill say what they lack.
- **Job-search exports:** unchanged. They keep the quoted source text, as built.

> **UPDATED 2026-12-03 (ADR 1218 D3):** bucket versioning and a noncurrent-version
> lifecycle follow the tier (off; 7 days; 30 days) for new installs.

## Consequences

- Every existing install boots unchanged: unset resolves to a tier and is
  reported as assumed.
- An operator who declares `production` without the infra gets a startup refusal
  only for contradictions the app can see (SQLite, PITR off). HA and backup
  retention are not observable, so they are checked by the drill and the pack,
  not at boot.
- **Certification is open for all six packs** until a production drill runs on
  each. That needs live infrastructure and spend, which this work does not
  create.

  > **UPDATED 2026-12-03 (ADR 1218 D8):** Compose can be qualified at `small-team` on the
  > home machine at no cost. The other five packs and every `production` row are recorded
  > `not-run: needs a funded install` in `docs/qualification/packs.json`.

## Phases

| Phase | What | PR | Commits | Tests |
|---|---|---|---|---|
| P0 | This ADR | #6474 | `0779320cd` | — |
| P1 | `host/recoveryTier.ts`, startup validation, `deploy/recovery-tiers.json` parity, Data Health `recovery` block and checks, doctor | #6480 | `a1eb59641` | `adr1201-recovery-tier.test.ts` |
| P2 | Data Health page: the tier, the targets, the new codes, in en/es/fr/pt-BR | #6481 | `dd309f0e0`, `cc11789b9` | `dataHealthPage.test.tsx` (ADR 1201 block) |
| P3 | Deploy-pack templates for both tiers; deploy/README | #6482 | `f34f5b19e`, `6afea2371` | `adr1201-deploy-pack-tiers.test.ts` |
| P4 | Restore drill reads the tier's targets; RESTORE.md per tier | #6483 | `8b7da681d` | `adr1201-restore-drill-targets.test.ts` |
| P5 | Upgrade window: `--fixture-set`, `migrationRunnerChange`, DEPLOY.md and the release skill | #6484 | `8f109e680` | `upgrade-plan.test.ts` |
| Grade fixes | Failover figure removed, 7-day floor in AWS/Azure, Render BYOK key, drill `--backup-tz` / tier check / `targetsMet`, page copy (2026-12-01) | `fix/data-aplus-grade-recovery` | this branch | the four files above |
| Open | Migration fixture tests per fixture release (build a database at each tag); production drill per pack | — | — | — |

> **UPDATED 2026-12-03 (ADR 1215, ADR 1218 D8):** row "Open": migration fixture tests per
> fixture release are ADR 1215 D5–D6. Production drills per pack are ADR 1218. (ADR 1218
> D8) Compose can be qualified at `small-team` on the home machine at no cost. The other
> five packs and every `production` row are recorded `not-run: needs a funded install` in
> `docs/qualification/packs.json`.

## Tests

See the phase table. Each test file names the defects it goes red on.
