# ADR 1218 — Recovery operations and drills

Status: Accepted (2026-12-09). P1, P3 (scripted form, 2026-12-25), P4, P5 implemented; P6 implemented 2026-12-25 (in the packs; the user's own bucket is REC-5 and still needs a yes); P8 (the first L2 drill) recorded 2026-12-17; P2 superseded by P8; the rest open
Date: 2026-12-03
Plan tasks: REC-1 (record), REC-4, REC-5, REC-7, REC-8, SEC-4, QUA-4, QUA-6, WL-17

ADR 1201 made recovery a per-install tier and gave each tier targets. This
record is the operating half: which drills run, where their results live, how a
stale backup becomes visible, how key rotation is rehearsed, and how a deploy
pack is qualified. The user's constraint decides most of it: no HA, PITR or
cloud spend on their own install, which stays `small-team`. So each task has a
zero-spend form that runs now on the home machine, and a named remainder that
waits for an install with budget. Host-only: no wire change, no RFC.

## Context

Measured on this worktree on 2026-12-03, except where a line says otherwise.

**The tier and its targets.** `host/recoveryTier.ts` owns the tiers; the copy
for shell scripts is `deploy/recovery-tiers.json`. Every tier with targets sets
`newestBackupMaxAgeHours: 25`. The plan's REC-7 said 26.

**The user's install** (recorded in ADR 1201, not re-read today): Cloud SQL
`openwop-app-pg`, `db-custom-1-3840`, 10 GB, ZONAL, PITR off, 7 daily backups at
04:00 UTC, deletion protection on since 2026-11-30. Whether
`OPENWOP_RECOVERY_TIER` is set on the service is not measured. Unset resolves to
`small-team` on Postgres and is reported as assumed (`recoveryTier.ts:95-107`).

**The drill.** `scripts/restore-drill.sh` restores a `pg_dump` archive into a
scratch database, checks schema version, row counts and event order, and with a
tier fails on the restore budget and, with `--newest-backup`, on a dump older
than 25 hours (read from the archive header). It writes a JSON report
(`:324-343`: time, verdict, seconds, schema versions, tier, targets,
`targetChecks`, `targetsMet`). The report holds no DSN. It also holds no
database size, PostgreSQL version or app version.

**What the drill is not.** It restores a logical dump. It does not restore to a
timestamp, so it cannot show a PITR recovery point; the script says so and
reports that target as `not-measured`. It does not restore a managed service's
own automated backup, which on Cloud SQL can only be restored into a Cloud SQL
instance. It checks no bucket and no key (its own header, lines 44–49).

**No drill has been run against any install.** ADR 1201's last line: "a
production drill per pack" is open.

**Backup age.** The only check is the drill's `--newest-backup`, and only for a
dump file. Data Health's `backups` check is permanently `unknown`
(`features/data-health/service.ts:148-165`) because the app cannot see the
database service (ADR 1167 D2). Nothing pages anyone.

**Object storage.** No pack sets versioning or a lifecycle rule. The only
mentions are a sentence in `deploy/gcp/README.md:77` and one in
`deploy/RESTORE.md:179`. `deploy/gcp/up.sh` creates no bucket.

**Key rotation.** Two keys, two procedures:

- The **KMS key** (`OPENWOP_BYOK_KMS_KEY`). The runbook exists:
  `DEPLOY.md:1431-1510`, "Rotating the BYOK KMS key (runbook, plan SEC-4)". It
  has never been run as a drill. `DEPLOY.md:1412-1420` creates the key with
  `--rotation-period=90d`, so on an install made that way Cloud KMS has been
  rotating by itself. Whether the user's key has more than one version is not
  measured. The runbook marks in-place rotation on Azure as unsupported.
- The **local key** (`OPENWOP_BYOK_ENCRYPTION_KEY`). ADR 1183 versioned it and
  added a re-wrap conversion with a five-step operator procedure. That procedure
  has not been run end to end outside its tests.

**Where results were to go.** The plan names `docs/steward/RESTORE-DRILLS.md`.
`docs/steward/` is stripped from the bundle (`build-whitelabel-zip.sh:125`).

**The machine.** An 8 GB Mac with a local PostgreSQL 15 and Docker through
Colima. Heavy steps run one at a time through `scripts/heavy.sh`.

**Boundaries audit.**

| Concept | Owner | This ADR |
|---|---|---|
| Tiers and targets | `host/recoveryTier.ts` | read, not changed |
| The drill | `scripts/restore-drill.sh` | two flags and three report fields |
| The restore runbook | `deploy/RESTORE.md` | sections added |
| Key rotation runbooks | `DEPLOY.md` step 12; ADR 1183 | run, and corrected by what the run finds |
| What the install reports | `features/data-health/service.ts` | the `backups` check gains reported facts |
| Pack settings | `deploy/<pack>/` templates | versioning and lifecycle variables |
| Upgrade fixtures | ADR 1215 D5 | reused for the pack upgrade step |
| Published evidence | `docs/qualification/` (ADR 1216 D4) | two result directories (`restore-drills/`, `key-rotation-drills/`) and `packs.json` |

## Decision

### D1 — REC-1 is decided and not applied on the user's install

PITR and REGIONAL availability are not turned on for `openwop-app-pg`. The
install stays `small-team`: zonal, daily backups, deletion protection, no extra
spend. Its stated limits are ADR 1201's: a zone outage takes it down until the
zone returns or a backup is restored, and up to a day of writes can be lost.
HA and PITR remain what the `production` tier provisions on an install that
pays for them. Nothing in this ADR may be read as a reason to enable them here.

One free step is recommended and needs the user's yes, because it is an env
change: set `OPENWOP_RECOVERY_TIER=small-team` on the service with
`scripts/update-env.sh`, so Data Health reports the tier as declared.

### D2 — The first drill (REC-4): three rungs, two of them free

| Rung | What it restores | Proves | Cost | When |
|---|---|---|---|---|
| **L1** | A local database seeded from the ADR 1215 `0.23.0-50t` fixture and upgraded, dumped and restored on the local Postgres with `--tier small-team --newest-backup` | The script, the budget check, the report, and D5's key check, end to end | None | Now |
| **L2** | A fresh `pg_dump` of the production database, taken through the Cloud SQL Auth Proxy, restored into a local scratch database | The real data restores, and how long the real size takes against the 120-minute budget | Network egress for one dump. Size not measured; the disk is 10 GB, so at most about a dollar | When the user says yes |
| **C1** | Cloud SQL's own automated backup, restored into a new instance, and on a `production` install a PITR restore to ten minutes before a deliberate bad write | The managed backup itself, and the 5-minute RPO | A second instance for the length of the drill | Deferred to an install with budget |

**L2 handling rules.** The dump is production data. It is written to a
directory outside any repo, restored only into a database whose name passes the
drill's own scratch-name guard, never used to boot the app, and deleted with the
scratch database when the report is written. The report holds no row.

**Which rung counts.** For the `small-team` tier, ADR 1201 D2b defines the drill
as a dump restore, so L2 is that tier's real first drill and L1 is its
rehearsal. `production` certification needs C1.

### D3 — Object-store versioning and lifecycle follow the tier (REC-5)

Each pack that provisions a bucket gains two settings, defaulted from the tier:

| Tier | Versioning | Noncurrent versions deleted after |
|---|---|---|
| `evaluation` | off | — |
| `small-team` | on | 7 days |
| `production` | on | 30 days |

The windows match the tier's backup retention, so a database restored from the
oldest kept backup still finds the objects its rows point at.

- **New installs** get the default. **An existing install's bucket is not
  changed by an upgrade.** `pack-preflight` (ADR 1217 D1) names the setting as
  recommended.
- `aws` (Terraform) and `azure` (Bicep) set it in the template. `gcp` prints the
  `gcloud storage buckets update` commands, as `up.sh` already does for the
  database (ADR 1201 D9 correction). Compose's MinIO, `fly` and `render` take
  any S3-compatible bucket: their READMEs give the provider-neutral steps.
- **The app does not probe the bucket.** Reading versioning state needs a
  permission the runtime identity does not have today, and Data Health's rule is
  to say `unknown` for what it cannot see. The `object-storage` check's action
  text gains the command to check it.
- **The user's bucket:** versioning stores overwritten and deleted objects for
  seven days. That is storage spend, small and not measured. Recommended, not
  applied here, and needs the user's yes.

### D4 — Backup age: a script measures it, the operator reports it, Data Health shows it (REC-7)

**The measurement** is `scripts/backup-age.sh --pack <name>`, shipped. It finds
the newest successful backup the way that pack stores one and prints its age:

| Pack | Source |
|---|---|
| `compose` | the newest `openwop-*.dump` in the `pgbackups` volume, by archive header |
| `gcp` | `gcloud sql backups list`, newest `SUCCESSFUL` |
| `aws` | the instance's latest automated snapshot time |
| `azure` | the server's earliest and latest restore points |
| `fly`, `render` | the platform's backup listing. Not verified by this project; the script says so and exits 3 until it is |

Exit 0 at or under the tier's `newestBackupMaxAgeHours` (25), 1 over it, 2 on bad
usage, 3 when it cannot measure. The threshold is read from
`deploy/recovery-tiers.json`, never typed again.

**The alert, at no cost.** The operator schedules the script daily (cron, a
systemd timer, or the pack's scheduler). Exit 1 is the alert: the README shows
the one-line wrapper that mails or posts it. An install with budget may also
wire the cloud's own backup alert; the pack README names it.

**In the app.** `POST /host/openwop-app/data-health/recovery-observations`,
superadmin, accepts exactly one of:

```
{ "kind": "backup", "newestBackupAt": "<ISO-8601>", "source": "<pack>" }
{ "kind": "drill",  "at": "<ISO-8601>", "tier": "<tier>", "verdict": "PASS|FAIL", "targetsMet": "all|partial|null" }
```

It stores the last of each kind in two `__app_meta` keys and writes an audit
row. `backup-age.sh --report-to <url>` and `restore-drill.sh --report-to <url>`
post it. The `backups` check then has these outcomes:

| Code | Status | When |
|---|---|---|
| `unobservable`, `unobservable-targets` | `unknown` | Nothing reported (today's behaviour, unchanged) |
| `reported-fresh` | `info` | A backup reported within 25 hours, aged at most 25 hours |
| `reported-stale` | `attention` | The last reported backup is older than 25 hours, or the last report itself is |
| `drill-overdue` | `attention` | A drill was once reported and the newest is over 100 days old |
| `drill-failed` | `attention` | The newest reported drill is `FAIL` |

**It is still never `ok`.** A report is the operator's statement, not something
the process observed (ADR 1167 D2). `attention` raises the ADR 1217 D6 banner,
which is the in-app half of the alert. An install that never reports keeps
today's `unknown` and is never nagged about a drill it never claimed to run.

> **Amended 2026-12-17 (ADR 1242 D7, P5):** the route accepts a third kind,
> `{ "kind": "alert-test", "at": …, "receivedAt": { "page": …, "ticket": … } }`:
> an operator's report that both test alerts arrived. It is stored under its own
> `__app_meta` key (`recovery_observation_alert_test`), audited as
> `data_health.alert_test_reported`, and read only by the `alerting` check
> (`tested` / `test-stale`, 100 days, this decision's quarterly line). It does
> not change the `backups` or `restore-drill` checks. A receipt before `at`, or
> more than 24 hours after it, is refused. ADR 1242 D4's split of the drill
> outcomes into `restore-drill` landed earlier (P0b).

### D5 — Key rotation: the runbooks are run, starting with the free one (SEC-4)

**Local-key rotation drill, zero spend, now.** On the home machine, against the
L1 database, with the built backend:

1. Seed secrets under key id `1`: a host-global ref, a tenant flat-path secret,
   a host OAuth client secret, and one legacy v1 row.
2. Dump the database (the "before rotation" backup).
3. Follow ADR 1183's five steps to key id `2`. Record each step's time.
4. Verify every secret from step 1 resolves, and that Data Health shows
   `byok-local-key-rewrap-to-2` done with zero remaining.
5. Remove the previous key, restart, verify again.
6. Restore the step 2 dump into a scratch database, boot with key `2` current
   and key `1` as previous, and verify every secret resolves. This is the claim
   in ADR 1183 step 5: a backup from before the rotation needs the old key.
7. Boot the same restore with key `1` absent. Every read must fail as
   `unknown_key_id` and resolve to null, never to an empty string.

The result is `docs/qualification/key-rotation-drills/<date>-local.json`.
Whatever the run finds wrong in the procedure is fixed in ADR 1183's procedure
and `DEPLOY.md`, by correction note.

**KMS rotation, in two parts.**

- *Read-only check, free:* list the key's versions and its rotation schedule
  (the runbook's commands 1 and 3) on the user's install. If more than one
  version exists, automatic rotation has already happened, and the daily decrypt
  of secrets written before it is the evidence. Needs the deploy account. Not
  run by this ADR.
- *A forced rotation drill* (the runbook's command 2, then a restore that
  decrypts a secret written before it). Each extra key version is billed
  monthly and must stay enabled for good. Deferred to an install with budget, or
  to the user's explicit yes.

Azure stays as the runbook has it: in-place rotation unsupported until a KMS
re-wrap job exists.

### D6 — The recurring drill and its results (REC-8)

- **Cadence:** every quarter, and after any change to how backups are taken.
- **The report gains three fields:** `appVersion`, `postgresMajor` and
  `databaseBytes` (the scratch database's size after restore). Without size, a
  restore time cannot be compared between drills.
- **`--record <dir>`** copies the report to `<dir>/<UTC date>-<tier>.json` and
  regenerates `<dir>/README.md`, a table of every report in the directory. A
  test pins that the recorded file contains no DSN, host name or project id.
- **Where.** An operator records into `deploy/drills/` in their own copy.
  Upstream ships only a README there and never a result, so a sync cannot
  conflict. This project's own drills are recorded in
  `docs/qualification/restore-drills/`, which ships: it is the published table
  WL-17 asks for.
- **Staying on schedule.** For an operator: D4's `drill-overdue`. For this
  project: the release skill reads the newest file in
  `docs/qualification/restore-drills/` and warns when it is over 100 days old. It
  warns and does not block, because nothing may hold a release.

### D7 — The second drill, with rotation (QUA-4)

At least ten weeks after the first recorded L2 drill: L2 again, plus D5's
local-key drill on the restored data's own fixture. Both results are recorded.
The plan's "including a KMS key rotation" is met in its zero-spend form by the
local-key rotation. The cloud KMS half is D5's deferred part. This task is
blocked on time: the date of the first drill plus 70 days.

### D8 — Qualifying a pack (QUA-6, WL-17)

A pack is qualified at a tier by three recorded results:

1. **Fresh install** from the pack at that tier: `pack-preflight` exits 0, the
   app reaches readiness, `doctor.mjs` exits 0 or names only checks the tier
   does not cover.
2. **Upgrade from the oldest supported release.** The v0.1.0 fixture (ADR 1215
   D5) restored into the pack's database, the current release started on it, and
   every conversion done.
3. **Restore drill** with `--tier <tier> --newest-backup`, `targetsMet: all` for
   what a dump drill measures.

`docs/qualification/packs.json` has one row per pack and tier: each step's
status (`passed`, `failed`, `not-run`), the reason for `not-run`, the release,
the date and the evidence file. A generated table sits beside it. A test
refuses a `passed` row whose evidence file is missing.

**What runs now, at no cost:** Compose, at `small-team`, on the home machine
under Colima: the base, backup and small-team files (ADR 1217 D2), all three
steps. That is Compose's ceiling (ADR 1201 D9).

**What waits for budget:** `gcp`, `aws`, `azure`, `fly` and `render`, and every
`production` row. Each is recorded `not-run: needs a funded install`. Their
templates are covered today by `adr1201-deploy-pack-tiers.test.ts`, which reads
the template text and deploys nothing.

**The claim rule.** "A+ certified" for a pack means all three steps passed at
`production` (ADR 1201 D9). "Qualified: small-team" is a different, lesser
statement and is worded that way everywhere it appears.

### Existing installs, both backends

No stored data changes. The observation route stores two host-global values.
SQLite installs resolve to `evaluation`, which has no targets: the drill runs
its data checks, `backup-age.sh` reports and never fails, and the `backups`
check keeps `unobservable`.

## Alternatives weighed

- **Turn PITR on for the user's install "because it is only log storage".**
  Rejected: the user decided no spend, and ADR 1201 made PITR an option of the
  tier for exactly this case.
- **Have the app query the cloud for backup state.** Rejected by ADR 1167: six
  integrations and credentials the app does not hold. A script the operator runs
  with their own credentials, reporting one timestamp, costs one route.
- **Let a reported backup turn the check `ok`.** Rejected: it would be the green
  tick ADR 1167 D2 forbids. A report can be wrong or forged by a script bug.
- **Keep drill results in `docs/steward/`.** Rejected: stripped from the bundle,
  and WL-17 asks for a published table.
- **One results directory for upstream and operators.** Rejected: both would
  write it, and every sync would conflict.
- **Count L1 as the first drill.** Rejected: it restores a fixture. It proves
  the tooling, not that this install's data comes back.
- **Wait for budget before qualifying anything.** Rejected: Compose can be
  qualified at its own ceiling today, and an honest table with five `not-run`
  rows is more use than no table.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Blocked on |
|---|---|---|---|
| P1 | D6 report fields and `--record`; the two result directories with READMEs | `adr1201-restore-drill-targets.test.ts` extended: fields present; a recorded file with a DSN in it fails. Sabotage: write the scratch DSN into the report. | — |
| P2 | D2 rung L1, recorded | The recorded report, `targetsMet: all` | ADR 1215 P4 (the fixture); local Postgres |
| P3 | D5 local-key rotation drill, recorded; corrections to ADR 1183's procedure if any | A scripted form of steps 1–7 as `adr1218-local-key-rotation-drill.test.ts` on SQLite, and its live twin. Sabotage: drop the previous key before the re-wrap is done (step 4 red); return `''` for an unreadable secret (step 7 red). | P2 |
| P4 | D4 `backup-age.sh` for compose and gcp; exit codes; the 25-hour read from the tiers file | Script test with a fixture dump dated 26 hours ago (exit 1) and 24 (exit 0). Sabotage: hard-code 26. | — |
| P5 | D4 observation route, the `backups` outcomes, four locales, `--report-to` | `adr1167-data-health.test.ts` new cases: none of the new outcomes is `ok`; a stale report is `attention`; a non-superadmin is refused; extra body fields are refused. Sabotage: return `ok` for `reported-fresh`. | — |
| P6 | D3 versioning and lifecycle settings in `aws`, `azure`; printed commands in `gcp`; README steps for the rest | `adr1201-deploy-pack-tiers.test.ts` extended: each tier's window. Sabotage: set small-team to 30 days. | — |
| P7 | D8 table, generator and test; Compose qualified at `small-team` | The table test. Sabotage: mark a row `passed` with no evidence file. | ADR 1217 P7; ADR 1215 P6 for the v0.1.0 fixture; machine time |
| P8 | D2 rung L2, recorded as the first drill | The recorded report | The user's yes (egress, production data on the home machine) |
| P9 | D5 KMS read-only check on the user's install | A recorded listing, versions and schedule only | The deploy account |
| P10 | D7 second drill with rotation | Two recorded drills at least 70 days apart | Time: P8's date plus 70 days |
| P11 | `backup-age.sh` for aws, azure, fly, render; rung C1; KMS forced rotation; the five other packs and every `production` row | Per-pack evidence | A funded install |

Rollback. Every phase is a script, a document, a template default for new
installs, or one additive route: revert the commit. P5's two `__app_meta` keys
are ignored by an older binary. No drill writes to a source database.

## Implementation record

| Phase | State | What landed | Evidence (test, and the sabotage that reddened it) |
|---|---|---|---|
| P1 | implemented 2026-12-09 | `restore-drill.sh`: `appVersion`, `postgresMajor`, `databaseBytes` in the report; `--record <dir>`; `--report-to <url>`. `scripts/lib/recovery-report.mjs` (shared helper). `docs/qualification/restore-drills/`, `docs/qualification/key-rotation-drills/` and `deploy/drills/`, each with a README | `adr1201-restore-drill-targets.test.ts` cases 11–15. Sabotage: the report writes `"scratchDsn": "$SCRATCH"` → case 12 red |
| P2 | superseded by P8, 2026-12-25 (decision recorded, not asked) | — | L1 was the rehearsal for L2 (D2 "Which rung counts"), and L2 ran first, on 2026-12-17 (P8). A fixture restore recorded now would add a synthetic row to `docs/qualification/restore-drills/`, whose table lists this project's own install and has no rung column, so it would read as a real restore. The script, budget check and report that L1 was to prove are proved by L2 and by `adr1201-restore-drill-targets`. Reopen only if the drill script changes before the next L2. |
| P3 | implemented 2026-12-25 (scripted form) | `adr1183-local-key-versioning.test.ts` cases 3c (SQLite file) and 3c-pg (real Postgres, ADR 1200 lane; skipped without a DSN): steps 1–7 of D5, the backup being a file copy or a `TEMPLATE` copy taken before the rotation. Result `docs/qualification/key-rotation-drills/2026-12-25-local.json`. No correction to ADR 1183's procedure was needed. It did not wait for P2: L1 was a rehearsal for L2, which P8 recorded 2026-12-17. Not measured: step times, and a boot of the built backend against the restore | Sabotage: the keyring ignoring previous keys for records that name a key id → 3c and 3c-pg red (`errored`, not `done`) |
| P4 | implemented 2026-12-09 | `scripts/backup-age.sh` for `compose` and `gcp`; exit codes 0/1/2/3; the threshold from `deploy/recovery-tiers.json`. `aws`, `azure`, `fly`, `render` exit 3 | `adr1218-backup-age.test.ts` (26 h → 1, 24 h → 0, and cases 2–9). Sabotage: `MAX_AGE_H=26` hard-coded → case 2 red |
| P5 | implemented 2026-12-09 | `POST /host/openwop-app/data-health/recovery-observations` (superadmin, closed-world, audited); the `backups` codes `reported-fresh`, `reported-stale`, `drill-overdue`, `drill-failed`; the Data Health page in en, es, fr, pt-BR | `adr1167-data-health.test.ts` (the two `ADR 1218 D4` describes, route test through `createApp` + `listen` + a session cookie); `dataHealthPage.test.tsx` "ADR 1218 D4". Sabotage: `reported-fresh` returns `ok` → red |
| D6 release warning (REC-8) | implemented 2026-12-20 | `scripts/check-migration-integrity.mjs` (the release gate `/cut-app-release` step 4 runs) prints `WARN restore-drill:` when the newest file in `docs/qualification/restore-drills/` is over 100 days old, did not PASS, or is missing. Exit code unchanged: it never holds a release. Placed in that gate rather than in the skill's prose so it runs every cut. | `adr1215-migration-ladder.test.ts`, four new cases (100 days quiet, 101 warns, a failed newest drill warns, none recorded warns; the real tree reads this project's drills). Sabotage: overdue line set to 0 |
| P6 | implemented 2026-12-25 | Shipped with ADR 1219 P8, which gave the `aws` and `azure` packs their bucket (#7659). `aws`: `aws_s3_bucket_versioning` and a lifecycle rule expiring noncurrent versions after `local.db_backup_retention_days`. `azure`: `isVersioningEnabled` and a management policy deleting versions after `effectiveBackupRetentionDays`. `gcp`: `up.sh` prints the versioning and lifecycle commands (7 or 30 days) and the command to check them. `compose`, `fly`, `render`: a README section with the provider-neutral steps. Correction to D3's table: the packs take the window from the database's backup retention, not from a second number, so an operator who raises one raises both. The `object-storage` check's action text is unchanged: the packs now set the setting, and the READMEs carry the check command | `adr1201-deploy-pack-tiers` case 2e. `terraform validate` (1.9.8) valid and `fmt` clean; `bicep build` (0.30.23) no warnings. Sabotage: the AWS window hard-coded to 30 days ⇒ red |
| P7–P11 | open | | as the phased plan says |

> **Decided 2026-12-09, building P1, P4 and P5, where the text above is silent.**
> The original text is unchanged; these notes fill its gaps.
>
> 1. **`appVersion`** is the restored data's own `__app_meta.app_version`: the
>    release that last started on that data, which is what makes two drills
>    comparable. `null` when the data has none. `postgresMajor` is the scratch
>    server's `server_version_num / 10000`. `databaseBytes` is
>    `pg_database_size` of the scratch database after the restore.
> 2. **`--record` file names.** `<UTC date>-<tier>.json`, `untiered` when no tier
>    was given. A second drill on the same day gets `-2`, `-3`, never an
>    overwrite. The README keeps everything above a marker line as written and
>    regenerates only the table below it, so each directory keeps its own
>    introduction.
> 3. **`--record` refuses a report with a connection detail.** Before copying, it
>    scans the report for any `scheme://` URL, the `--scratch` and `--source`
>    DSNs, and their host names (four characters or longer, so a one-letter user
>    name cannot match every report). A hit fails the drill (exit 1) and files
>    nothing. The test is the primary check (D6); this is the runtime half.
> 4. **"The two result directories"** are `docs/qualification/restore-drills/`
>    and `docs/qualification/key-rotation-drills/` (the boundaries table).
>    `deploy/drills/` from D6 ships too, with only its README; case 13 pins that
>    upstream never ships a result there. `key-rotation-drills/` holds a README
>    only until P3.
> 5. **`backup-age.sh` tier.** `--tier`, else `OPENWOP_RECOVERY_TIER`, else
>    `small-team`: both packs it reads run Postgres, where the app assumes the
>    same (`resolveRecoveryTier`). `--pitr` is accepted to pick the target row,
>    as in the drill. On `evaluation` it prints the age and exits 0.
> 6. **`backup-age.sh` compose source.** `--dir <path>` reads dumps on this
>    machine; `--container <name>` runs `pg_restore --list` inside the running
>    `db-backup` sidecar, which is how the `pgbackups` volume is reachable on a
>    Docker Desktop or Colima host. Every `openwop-*.dump` is read by its header
>    and the newest wins; a `.partial` file is never read, and an unreadable
>    header is skipped with a message. `gcp` takes the newest `SUCCESSFUL`
>    backup's `endTime` from `gcloud sql backups list --format=json`.
> 7. **`--report-to <url>`** (both scripts) takes the app's base URL, as
>    `doctor.mjs --url` does, and appends the route. The token comes from
>    `OPENWOP_TOKEN` (also `doctor.mjs`'s), never a flag, so it stays out of the
>    process list and shell history. A failed post is printed and does not change
>    the exit code: the exit code is the measurement, and a backup report that
>    stops arriving turns the check `reported-stale` after 25 hours by itself.
>    `restore-drill.sh --report-to` needs `--tier`, since the route needs one.
> 8. **The route's body** is validated closed-world: the exact key sets of D4,
>    times as ISO-8601 instants with a zone (a bare date or a zone-less time is
>    refused), at most five minutes in the future, `source` one of the six pack
>    names. It is stored with the server's `reportedAt` under the `__app_meta`
>    keys `recovery_observation_backup` and `recovery_observation_drill`, and
>    audited as `data_health.backup_reported` or `data_health.drill_reported`. A
>    stored value that no longer validates reads as no report.
> 9. **One check, one code.** When several outcomes hold, the most severe is
>    shown: `drill-failed`, then `reported-stale`, then `drill-overdue`, then
>    `reported-fresh`. `reported-stale` carries `stale: "report"` when the last
>    report is over 25 hours old (the scheduled check stopped; named first,
>    since a backup is never newer than the report that carried it) and
>    `stale: "backup"` otherwise. A passing, recent drill reported with no backup
>    report keeps `unobservable-targets`: a drill says nothing about how old the
>    newest backup is. The 25 hours are the tier's `newestBackupMaxAgeHours`.
> 10. **Not built here:** D6's release-skill warning (a drill over 100 days old in
>     `docs/qualification/restore-drills/`). It belongs to the release skill, not
>     to P1, and is still open.

## A+ exit test

1. *(Plan: "a drill restores to a point 10 minutes before a deliberate bad
   write".)* That is a PITR restore: rung C1, `production` tier, deferred. For
   `small-team`: an L2 drill restores the production data within the 120-minute
   budget with `targetsMet: all`.
2. Measured results meet the installed tier's targets from ADR 1201 D2.
3. A secret written before the dump decrypts after the restore, and fails closed
   without its key (D5 steps 6 and 7).
4. Two drills are on record at least 10 weeks apart, the second with a key
   rotation.
5. A backup reported as older than 25 hours raises `attention` and the banner;
   the check is never `ok`.
6. Compose is recorded `qualified: small-team` with three evidence files. The
   other five packs are recorded `not-run` with the reason. *(Plan: "all six
   packs pass WL-17". Not reachable without spend.)*

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | No new package. The route and outcomes belong to the existing always-on `data-health` feature; the rest is `scripts/`, `deploy/` and `docs/qualification/`. |
| Toggle or flag | No feature toggle. Existing env: `OPENWOP_RECOVERY_TIER`, `OPENWOP_RECOVERY_PITR`, the three `OPENWOP_BYOK_ENCRYPTION_KEY*` variables. No new env var. |
| Workflow / node pack / agent pack / chat | None — host infrastructure. |
| Public surface | One host-extension route, `POST /host/openwop-app/data-health/recovery-observations`. |
| RBAC and tenant isolation | `requireSuperadmin`, fail-closed, closed-world body, audited. It stores two host-global timestamps and no tenant data. Recorded drill reports hold no DSN, host or row. |
| Replay / fork safety | Untouched. The drill's event-order check reads `events`; nothing writes it. |
| Frontend | The existing Data Health page renders the new `backups` codes in en, es, fr and pt-BR. No new page, no chat UI. |

## RFC verdict

Host-extension only. A route under `/host/openwop-app/*`, scripts, deploy
templates and evidence files. Key formats and rotation are host-internal
(ADR 1183's own verdict). No RFC.

## Plan-vs-architecture corrections

1. **REC-7 "older than 26 hours".** The tier table says 25
   (`deploy/recovery-tiers.json`), and the script reads it from there.
2. **REC-7 "page".** The app cannot see backups and has no pager. The alert is a
   script's exit code on the operator's schedule, plus a Data Health `attention`.
3. **REC-8 `docs/steward/RESTORE-DRILLS.md`.** Stripped from the bundle. Results
   go to `docs/qualification/restore-drills/` (ours) and `deploy/drills/` (an
   operator's).
4. **REC-3 / REC-4 "restores to a scratch project at a chosen timestamp".** The
   drill restores a dump, not a timestamp. Timestamp restore is rung C1.
5. **REC-1.** Decided, not applied: the user's install stays `small-team`.
6. **REC-5 "turn on GCS versioning".** The GCP pack creates no bucket, so it
   prints the commands. Other packs set it by tier. Existing buckets are not
   changed by an upgrade.
7. **SEC-4 "add a KMS rotation runbook".** It exists (`DEPLOY.md:1431`). What is
   missing is a run. The free run is the local-key rotation of ADR 1183.
8. **QUA-6 "qualify all six packs".** One can be qualified now, at `small-team`.

## Open questions

- [ ] The production database's real size, and so L2's egress and restore time.
      Not measured. Assumed well under the 10 GB disk.
- [ ] Whether the user's KMS key already has several versions. Not measured;
      P9 reads it.
- [ ] Whether Colima can run the three-file Compose stack beside a local
      Postgres on 8 GB. Assumed yes with nothing else in the heavy slot.
- [ ] `fly` and `render` backup listings and restore paths. Not verified by this
      project (ADR 1201 D9 says the same).
- [ ] 100 days as the overdue line. Chosen as a quarter plus ten days of slack.

## Amendments this ADR makes

- **ADR 1167, D2.** Add: "> **Addition 2026-12-03 (ADR 1218 D4):** an operator
  may report a backup time or a drill result to
  `POST /host/openwop-app/data-health/recovery-observations`. The `backups` check
  then reads `info` or `attention` from that report. It still never reads `ok`:
  a report is the operator's statement, not an observation."
- **ADR 1167, D3.** Add: "> **Addition 2026-12-03:** `backups` gains the codes
  `reported-fresh`, `reported-stale`, `drill-overdue` and `drill-failed`
  (ADR 1218 D4)."
- **ADR 1201, D2b.** Add: "> **Addition 2026-12-03 (ADR 1218 D6):** the report
  gains `appVersion`, `postgresMajor` and `databaseBytes`; `--record <dir>` files
  it and regenerates the directory's table; `--report-to <url>` posts the
  verdict to Data Health."
- **ADR 1201, Consequences, last bullet, and Phases row "Open".** Add: "> **Updated
  2026-12-03 (ADR 1218 D8):** Compose can be qualified at `small-team` on the
  home machine at no cost. The other five packs and every `production` row are
  recorded `not-run: needs a funded install` in `docs/qualification/packs.json`."
- **ADR 1201, D9.** Add: "> **Addition 2026-12-03 (ADR 1218 D3):** bucket
  versioning and a noncurrent-version lifecycle follow the tier (off; 7 days;
  30 days) for new installs."
- **ADR 1183, "Operator rotation procedure".** Add: "> **Recorded 2026-12-03:**
  this procedure is rehearsed end to end by ADR 1218 D5, including a restore of
  a pre-rotation backup with and without the old key. Corrections the drill
  finds are added here."
- **`DEPLOY.md`, "Rotating the BYOK KMS key" (not an ADR; the coordinator
  decides).** Add one line: "This runbook has not been run as a drill. ADR 1218
  D5 records what has."

## P7 record (2026-12-17): the qualification table and the Compose runner

**What landed.** `docs/qualification/packs.json` (one row per pack and tier,
twelve rows), `docs/qualification/packs.md` generated from it by
`scripts/qualification-table.mjs` (`--check` for staleness), and
`scripts/qualify-compose.sh`, which runs D8's three steps on the Compose pack at
`small-team`. Evidence goes to `docs/qualification/packs/compose/`, one file per
step. Test: `adr1218-qualification-table.test.ts`. Sabotage:
`docs/qualification/sabotage/adr1218-qualification-table.patch` marks the
Compose install `passed` with an evidence file that does not exist (case 3 red).

**Rows today.** Every step is `not-run`, with its reason:
- `compose`/`small-team`: pending the first run of the runner. Its upgrade
  step also waits for the v0.1.0 fixture (ADR 1215 P6); the oldest built fixture
  is 0.22.0. The runner takes `--fixture <version>`, and its evidence records
  `oldestSupported: false` for anything but 0.1.0, so a run on 0.22.0 is
  recorded honestly and does not satisfy D8 step 2.
- `compose`/`production`: above Compose's ceiling (ADR 1201 D9).
- `gcp`, `aws`, `azure`, `fly`, `render`, both tiers: needs a funded install.

**Decisions the runner makes** (it shares the steward's Docker engine with other
work, and must work on any engine):
1. **Its own Compose project** (`-p openwop-qual…`, refused otherwise), so its
   containers, network and volumes are its own. Teardown is
   `docker compose -p <project> down -v`, per step and on exit. It never prunes,
   and never stops or removes a container it did not start; the test reads the
   script for both.
2. **Refusals before anything starts:** a project that already has containers;
   free engine memory under `--min-free-mb` (default 2048: the engine's total
   minus what running containers use now); a port it needs already taken;
   Compose older than 2.24 (the loopback port override needs `!override`).
3. **Loopback only.** The web and database ports bind to 127.0.0.1. Secrets are
   generated per run into a 0600 file under a temp directory deleted on exit.
4. **Step 1's "checks the tier does not cover"** are the configuration states
   ADR 1242 D5 exempts: `object-storage/none`, `secret-wrapping/local`,
   `media-bytes/in-database`. Any other `attention` fails the step.
5. **Step 3 drills the backup sidecar's newest dump** into a scratch database on
   the stack's own Postgres, with `--tier small-team --newest-backup`. It passes
   only on `verdict: PASS` and `targetsMet: all`. It needs PostgreSQL 16+ client
   tools on the host (the stack runs 16).

Not yet run anywhere: the runner's first real run is the qualification itself,
on the release manager's machine, through `heavy.sh`. Its evidence and the
`packs.json` update follow in their own PR.

## P8, the first L2 drill (2026-12-17)

The user approved L2 on 2026-12-17 (about $1 of egress, production data on the
home machine under D2's handling rules), and in the same answer decided QUA-6:
qualify Compose at `small-team` only; the five cloud packs and every
`production` row stay `not-run: needs a funded install`.

**Run.** On Pro-4, through the Cloud SQL Auth Proxy, into the scratch database
`openwop_l2_drill` on the local Postgres 15, which the drill dropped when it
wrote its report. The DSN was read from Secret Manager into the process and
never printed; the filed reports hold no connection detail (scanned).

| Run | Verdict | Restore | Notes |
|---|---|---|---|
| 1 (12:53Z) | FAIL | 18 s | Every check passed except event order: 205 runs out of sequence. |
| 2 (12:57Z) | PASS, targets partial | 20 s of a 120-min budget | After the fix below. Backup age not measured: a fresh dump has none (`--newest-backup` needs `--dump`). |

**The copy was deleted.** The restored scratch database (`openwop_l2_drill`,
on the steward's local Postgres) was dropped when the run exited, and the
drill's temporary dump file was removed by its own cleanup; checked afterwards
(no such database, no dump file). This record holds counts only: no row data,
no DSN.

Measured: schema version 59, app version 0.25.0, 46 tables, 525 MB restored
(the dump is 49 MB), dump 13–16 s. One table (`idempotency`) differed by a few
rows: the source took writes during the dump. This answers the open question on
the production database's size and L2's cost: well under the 10 GB disk, and
the egress of a 49 MB dump.

**The finding.** All 205 runs start at sequence 1 instead of 0, with no gap and
no duplicate after that; 202 of them start with `run.started`. The production
database itself holds the same 205 (counted read-only), so the restore
preserved them exactly. They date from May to July 2026 (201) and September
2026 (4); none is newer. It is reported for the data owner; it is not a
restore failure.

> **CORRECTED 2026-12-17 (review by d9): the `runs` table is not empty.** This
> paragraph said it was, and inferred a lost sequence-0 event from that. The
> count behind it was taken without the RLS marker: production enforces row
> security on `runs`, and a session without `app.tenant_bypass=on` sees zero
> rows of it with no error. The drill itself was not affected. Read-only, through
> the same proxy and DSN (counts only):
> - The drill's `PGOPTIONS` reads back `app.tenant_bypass=on`; without it the
>   setting is unset. Neither the stored DSN nor the drill's source DSN carries
>   `options=`.
> - The five tables with row security (`chat_sessions`, `dispatch_outbox`,
>   `idempotent_response`, `runs`, `workspace_files`) all have
>   `relrowsecurity` and `relforcerowsecurity` true. With the marker: 326, 0,
>   0, 5,938 and 1 rows. Without it: 0 each.
> - So the drill's source and restored counts were real, and its PASS stands.
>
> **The 205 runs, joined with the marker.** 202 have a `runs` row, all paused
> (`waiting-approval` 148, `waiting-input` 54). 198 of them have no
> `event_log_schema_version`: they are every pre-v3 run on this install (all 5
> from May, 99 from June and 94 from July; none from before August is in
> sequence). The pre-v3 event log numbered from 1, so these are an old format,
> not lost events. The other 4 are v3 runs from September, the only real
> anomaly. The remaining 3 out-of-sequence `run_id`s have no `runs` row; their
> first event is `ui.a2ui-surface`.
>
> **The drill now reads the marker back** from the source and the restored
> session, prints it, and refuses (source: exit 2) or fails (restored) when it
> does not read `on`. A DSN's own `options=` replaces `PGOPTIONS`, which is how
> both sides could have read 0 and passed. Test:
> `adr1201-restore-drill-targets.test.ts`, "prints the RLS marker of each
> session and refuses without it".

**The fix to the drill.** The drill judges the restore. With `--source`, the
same event-order count is now read from the source: equal counts are a warning
("the restore preserved them"), and only breakage the restore added fails.
Without `--source` any broken run still fails. `adr1201-restore-drill-targets`
case 18 (sabotage: accepting any source count turns it red); case 13 now
regenerates the table from the README and the filed results.

**QUA-4.** The second drill (L2 again, with D5's local-key rotation) is due on
or after **2027-02-25**, 70 days after this one.

