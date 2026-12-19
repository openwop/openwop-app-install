# Backup and restore — operator runbook

This is how you get an OpenWOP install back after losing data. It applies to
every deploy pack. Read it before you need it, and rehearse it: a backup that
has never been restored is a hope, not a backup.

## What a full recovery needs

A database backup alone is not enough. Four things have to come back together.

| # | What | Where it lives | If it is missing after a restore |
|---|---|---|---|
| 1 | **The database** | Postgres (`OPENWOP_STORAGE_DSN`) | Nothing works. |
| 2 | **The secret-wrapping key** | Your KMS key (`OPENWOP_BYOK_KMS_KEY`), and the local key `OPENWOP_BYOK_ENCRYPTION_KEY` | The database restores, but every stored credential in it is unreadable: provider keys, OAuth tokens, the Stripe key. They cannot be recovered. They must be entered again. |
| 3 | **Object storage** | Your bucket (`OPENWOP_BLOB_S3_*` or `OPENWOP_BLOB_GCS_BUCKET`) | Session replays and run exports are gone. Rows that point at them remain. |
| 4 | **Deploy configuration** | Your env vars, secrets manager and pack settings | The app boots with defaults: wrong auth posture, no provider keys, no domain. |

**Never lose `OPENWOP_BYOK_ENCRYPTION_KEY`, and never change it in place.** Store
it in your secrets manager, and keep a second copy somewhere that does not share a
failure with the first. To rotate it, follow ADR 1183 § Operator rotation
procedure: the old key stays configured as a previous key until every stored
secret has been re-encrypted. Before you remove the previous key, retire every
older revision: no instance of a revision that predates the rotation may still be
running. A superseded instance keeps running after traffic moves (and after its
revision is deleted), and it keeps writing under the old key even after the
re-wrap job reports done. Archive retired keys: a backup taken before a
rotation still needs the key that was current when it was taken.

> Media library files are still stored inside the database today, so item 1
> covers them. A later release moves them to object storage (item 3). The
> release notes will say when.

## Recovery tiers and targets

Every install declares a **recovery tier** (ADR 1201). It is how much you spend
on the database to get your data back, and it sets the targets the restore drill
holds you to. A deploy pack that takes a tier sets it for you; otherwise set
`OPENWOP_RECOVERY_TIER` yourself. A value the app does not know stops it from
starting, so a typo cannot quietly downgrade you.

| | `production` | `small-team` | `small-team` + PITR | `evaluation` |
|---|---|---|---|---|
| For | Teams with the budget | Small teams and solo operators | Same, with a little more spend | Trying the app, SQLite |
| Database | Postgres, regional HA, point-in-time recovery | Postgres, one zone, daily backups | Same, plus point-in-time recovery | Anything |
| Extra spend | About 2x the instance, plus log storage | **None** | Log storage | None |
| Most data you can lose (RPO) | 5 minutes | 24 hours | 5 minutes | No promise |
| Back to serving (RTO) | 60 minutes | 4 hours | 4 hours | No promise |
| Zone outage | Fails over automatically, in minutes | Down until the zone returns, or until you restore the last backup elsewhere | Same | No promise |
| Restore drill budget | 30 minutes | 120 minutes | 120 minutes | None |
| Backups kept | 30 days | 7 days | 7 days | None |
| Deletion protection | On | On | On | On where the pack creates a database |

Set it with:

```bash
OPENWOP_RECOVERY_TIER=small-team      # or production, or evaluation
OPENWOP_RECOVERY_PITR=true            # small-team only, when you turned PITR on
```

Unset, the app assumes `small-team` on Postgres and `evaluation` on SQLite, and
the Data health page says it was assumed, not declared.

**What the small-team tier does not give you, said plainly:** if the database's
zone goes down, the app is down until the zone comes back or you restore the
last backup into another zone, and without point-in-time recovery you can lose
up to a day of writes. That is the trade for spending nothing extra. If either
is not acceptable, move to `production`.

**What the evaluation tier does not give you:** no backup is assumed and no
target is promised. A lost disk is lost data.

**Why the drill budget is half the RTO.** The drill times only the restore
itself. The rest of the RTO is for people: noticing the incident, deciding to
restore, pointing the app at the restored database, and checking it.

**Why small team is 4 hours.** A small team has nobody on call around the clock.
Restoring a 10 GB backup into a new instance takes tens of minutes; noticing,
deciding and checking take the rest. Four hours fits one working session with
margin.

The app cannot see your backups, point-in-time recovery or standby, so the Data
health page never marks them green. It shows your tier, whether you declared
it, and the targets. The drill is the proof.

## What each pack gives you

Each pack takes the tier as one setting and chooses the database settings from
it. The pack READMEs give the exact values.

| Pack | Tiers it offers | How you choose |
|---|---|---|
| `aws/` | small-team, production | `recovery_tier` in Terraform. Production: Multi-AZ, 30 days, deletion protection. RDS always has point-in-time recovery while backups are on |
| `azure/` | small-team, production | `recoveryTier` in Bicep. Production: zone-redundant HA (needs a General Purpose SKU), 30 days |
| `gcp/` | small-team, production | `OPENWOP_RECOVERY_TIER` for `up.sh`, and the matching `gcloud sql` flags in DEPLOY.md §11 |
| `fly/` | small-team, production | `OPENWOP_RECOVERY_TIER` in `fly.toml`. Production needs a Fly Postgres plan with HA and point-in-time recovery |
| `render/` | small-team, production | `OPENWOP_RECOVERY_TIER` in `render.yaml`. Production needs a Render Postgres plan with HA and point-in-time recovery |
| `compose/` | evaluation, small-team | **Evaluation and small teams only.** The backup sidecar is the daily backup. It has no point-in-time recovery. For production, point Compose at a managed Postgres |

Where a pack says a plan is needed, this project has not verified the
platform's behaviour. Read the platform's documentation, then prove it with the
drill. **A pack is certified for the production tier only when a drill on it
passes against the production targets** (ADR 1201 D9).

## Rehearse it: the restore drill

`scripts/restore-drill.sh` restores a backup into a scratch database, checks
that what came back is usable, and prints how long it took.

```bash
# Dump the live database now and restore it into a scratch database.
scripts/restore-drill.sh \
  --source  "$OPENWOP_STORAGE_DSN" \
  --scratch "postgres://user:pass@host:5432/openwop_restore_drill" \
  --report  drill-report.json

# Or restore a backup file you already have.
scripts/restore-drill.sh --dump openwop-20261126T040000Z.dump \
  --scratch "postgres://user:pass@host:5432/openwop_restore_drill"
```

It checks that the dump restores, that the schema version is present (and equal
to the source's), that row counts match, and that the event log is still a
gapless sequence for every run.

**Give it your tier** and it also passes or fails against the tier's targets:

```bash
# Hand it your newest backup: it fails if the restore is over the tier's budget,
# or if that backup is more than 25 hours old (the daily RPO is already broken).
scripts/restore-drill.sh --dump openwop-newest.dump \
  --scratch "postgres://user:pass@host:5432/openwop_restore_drill" \
  --tier small-team --pitr off --newest-backup --report drill-report.json
```

`--tier` defaults to `OPENWOP_RECOVERY_TIER`, and `--newest-backup` needs a
tier with targets. The backup's age comes from the dump's own header, not the
file's date, which a copy resets. The header holds the dump machine's wall-clock
time with no zone, so the drill reads it in `--backup-tz <zone>` (default `UTC`,
what managed databases and containers run in). Pass your zone when the dumps
are taken on a machine set to another one. A dump restore cannot prove the
5-minute RPO of point-in-time recovery, so the report marks it `not-measured`:
prove it with your cloud's point-in-time restore.

The report lists each target with its own verdict, and `targetsMet`: `all` when
every target was measured and passed, `partial` when one was not measured. A
tier certification (ADR 1201 D9) needs `targetsMet: "all"` for what a dump drill
can measure, so run it with `--newest-backup` on your newest backup. A `PASS`
with a target left unmeasured prints which one.

The drill only reads the source. It drops and recreates the scratch database,
and refuses to run unless that database's name contains `scratch`, `drill` or
`restore`.

It does **not** check items 2, 3 and 4 above. After a drill, check them by hand:

1. Start the app against the restored database with your real configuration.
2. Sign in and open a workspace that has a provider key saved. Run something
   that uses the key. If it works, the wrapping key came back.
3. Open a session replay or download a run export. If it loads, object storage
   came back.

Keep the report from each drill. Run one after any change to how you back up,
and at least once a quarter.

### Record the drill, and tell Data Health (ADR 1218 D6, D4)

The report also carries `appVersion` (the release that wrote the restored data),
`postgresMajor` and `databaseBytes` (the restored database's size), so two drills
can be compared. It never holds a connection string, a host name, a password or
a row.

```bash
scripts/restore-drill.sh --dump openwop-newest.dump \
  --scratch "postgres://user:pass@host:5432/openwop_restore_drill" \
  --tier small-team --newest-backup \
  --record deploy/drills \
  --report-to https://your-app.example      # with OPENWOP_TOKEN set to a superadmin token
```

- `--record <dir>` copies the report to `<dir>/<date>-<tier>.json` and
  regenerates the table in `<dir>/README.md`. Record your own drills in
  [`drills/`](drills/README.md). It refuses a report that contains a connection
  detail.
- `--report-to <app URL>` posts the drill's verdict to Data Health. The page then
  flags a failed drill, and a drill more than 100 days old. It never turns the
  backups check green: a report is your statement, not something the app saw.

## Watch the backup age every day (ADR 1218 D4)

A backup that stopped yesterday is invisible until you need it. The app cannot
see your database's backups, so `scripts/backup-age.sh` checks them with your own
credentials and exits 1 when the newest one is older than your tier allows (25
hours, read from `recovery-tiers.json`):

```bash
scripts/backup-age.sh --pack compose --container openwop-db-backup-1   # Compose's backup sidecar
scripts/backup-age.sh --pack compose --dir /path/to/dumps               # or a directory of openwop-*.dump
scripts/backup-age.sh --pack gcp --instance openwop-app-pg --project my-project
```

Exit codes: `0` fresh (or the `evaluation` tier, which has no target), `1` too
old, `2` bad usage, `3` could not measure. The `aws`, `azure`, `fly` and `render`
packs are not read yet and exit 3: check their backups in the provider's console.

Schedule it daily. The exit code is the alert, so wrap it in whatever reaches
you:

```bash
# crontab: mail when the check fails
0 6 * * * cd /srv/openwop && scripts/backup-age.sh --pack compose --container openwop-db-backup-1 \
  || echo "backup-age exit $?" | mail -s "openwop: backup check failed" ops@example.com
```

Add `--report-to https://your-app.example` (with `OPENWOP_TOKEN` set to a
superadmin token) and the Data Health page shows the report too. It reads
"attention" when the reported backup is over 25 hours old, and also when no
report has arrived for 25 hours, so a check that silently stopped running is
flagged as well. An install with budget can also turn on its cloud's own backup
alert.

## Restoring for real

1. **Stop the app.** No instance may write while you restore.
2. **Restore the database.**
   - Managed Postgres with point-in-time recovery: restore to a new instance at
     a time just before the incident, using your cloud's console or CLI. Point
     `OPENWOP_STORAGE_DSN` at the new instance.
   - From a dump file:
     ```bash
     createdb -h HOST -U USER openwop_restored
     pg_restore --dbname="postgres://USER:PASS@HOST:5432/openwop_restored" \
       --no-owner --no-privileges --exit-on-error openwop-YYYYMMDDTHHMMSSZ.dump
     ```
3. **Confirm the wrapping key** is the same one the backup was taken with.
4. **Restore the bucket** if objects were lost (object versioning, or your
   bucket backup).
5. **Start the same app version the backup was taken on.** Upgrades are
   forward-only. Starting an older version against a newer database is refused.
   Starting a newer version runs its migrations, which is fine, but do it as a
   deliberate second step.
6. **Check `/readiness`**, then sign in and repeat the three checks above.

## Before every upgrade

Take a backup first, and write down the version you are on. Rollback is: redeploy
the previous image **and** restore that backup. There are no down-migrations.
`node scripts/upgrade-plan.mjs <your version>` prints the steps for your upgrade.
