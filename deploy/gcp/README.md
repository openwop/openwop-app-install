# Deploy pack: Google Cloud Platform (GCP)

The steward's reference deployment — the stack behind `app.openwop.dev`. Cloud
Run backend, Firebase Hosting frontend, Secret Manager, Cloud SQL (Postgres),
and Cloud KMS for production BYOK.

This is the most battle-tested pack, but also the most cloud-specific. If you
don't specifically want GCP, see [`../README.md`](../README.md) for lighter
options (the vendor-neutral [`../compose`](../compose) pack runs the same image
with no cloud account).

## Files

| File | Location | Why |
|---|---|---|
| `up.sh` | `deploy/gcp/up.sh` | the orchestrator (this pack) |
| `alerts.sh` | `deploy/gcp/alerts.sh` | platform alerts (ADR 1242), dry run by default |
| `Dockerfile` | **repo root** | `gcloud run deploy --source .` builds it; shared by all packs |
| `firebase.json` | **repo root** | Firebase CLI resolves config + hosting `public` from the project root |
| `.firebaserc` | **repo root** | Firebase project/target binding |
| `DEPLOY.md` | **repo root** | the full GCP playbook (APIs, secrets, SQL, KMS, DNS) |

The Firebase configs and Dockerfile live at the repo root because the Firebase
CLI and Cloud Build expect them there; `up.sh` `cd`s to the repo root before
invoking `gcloud` / `firebase`, so it works unchanged from this subdirectory.

## First: the preflight

Before anything is deployed, name what the configuration is missing:

```bash
node scripts/pack-preflight.mjs --pack gcp --tier small-team --env-file my.env
```

It reads files and environment only (no cloud call, nothing sent) and never
prints a value. Exit 1 lists the required settings still missing; "Check by
hand" lists what only the platform can show (backups, bucket versioning, the
vector extension). The tiers and the settings are in
`deploy/pack-requirements.json` (ADR 1217 D1). After the deploy, run
`node scripts/doctor.mjs` against the running install: the preflight checks the
configuration, the doctor checks what the install observes.

## Quick path

Dry-run first (prints every command without mutating cloud state):

```bash
OPENWOP_GCP_PROJECT=<project> \
OPENWOP_RUN_SERVICE=<cloud-run-service> \
OPENWOP_RUN_REGION=<region> \
OPENWOP_FIREBASE_TARGET=<firebase-hosting-target> \
OPENWOP_PUBLIC_BASE_URL=https://<your-domain> \
bash deploy/gcp/up.sh

# When the printed commands look right, execute:
OPENWOP_DEPLOY_CONFIRM=1 ... bash deploy/gcp/up.sh
```

The script creates three Secret Manager secrets once and binds them to the
service: the session secret, the admin token and the local BYOK key
(`openwop-byok-encryption-key`, 64 hex). The BYOK key seals host-wide secrets
(billing keys, OAuth client secrets); KMS wraps tenant secrets. Keep a copy of it
outside the project (`gcloud secrets versions access latest --secret=openwop-byok-encryption-key`):
a restored database cannot open those secrets without it.

See the root [`DEPLOY.md`](../../DEPLOY.md) for the full 16-step recipe and
[`DEPLOY-SMOKE.md`](../../DEPLOY-SMOKE.md) for the post-deploy verification.

## What this pack satisfies (host contract)

| Capability | Provided by |
|---|---|
| Container runtime | Cloud Run (`--source .` → root Dockerfile) |
| Relational store | Cloud SQL (Postgres) — `OPENWOP_STORAGE_DSN` |
| BYOK secret wrap | Cloud KMS — `OPENWOP_BYOK_KMS_KEY=projects/.../cryptoKeys/...` |
| Identity | Firebase Auth (OIDC) — `OPENWOP_OIDC_*` |
| Edge / SPA / SSE | Firebase Hosting; SSE bypasses the `/api` CDN to the Cloud Run origin |
| Object store | optional GCS (S3-interop) or any S3-compatible — `OPENWOP_BLOB_S3_*` |

## SSE note

Firebase Hosting buffers the `/api` rewrite, which breaks SSE. `up.sh` builds
the SPA with `VITE_OPENWOP_SSE_BASE_URL` pointed **directly** at the Cloud Run
service URL so run streams bypass the CDN. This is the GCP-specific shape of the
same non-buffering-edge requirement every pack documents.

## Backup and restore

Pick a recovery tier (ADR 1201, [`../RESTORE.md`](../RESTORE.md)) and pass it as
`OPENWOP_RECOVERY_TIER` to `up.sh` (default `small-team`). The script sets it on
the service and prints the Cloud SQL flags that tier needs. It does not create
or change the database; DEPLOY.md §11 has both commands and how to patch an
existing instance.

| | `small-team` (default) | `production` |
|---|---|---|
| Extra spend | None | Regional HA, about 2x the instance |
| Cloud SQL | `ZONAL`, 7 backups, deletion protection. PITR optional (`OPENWOP_RECOVERY_PITR=true`) | `REGIONAL`, PITR, 30 backups, 7 days of logs, deletion protection |
| Targets | Lose at most 24 hours (5 minutes with PITR); serve again within 4 hours | Lose at most 5 minutes; serve again within 60 minutes |

Turn on object versioning for the blob bucket. Rehearse a restore with
`scripts/restore-drill.sh --tier <your tier>`.

Check the newest backup's age every day with
`scripts/backup-age.sh --pack gcp --instance <instance> --project <project>`: it
exits 1 when the newest successful Cloud SQL backup is over 25 hours old (ADR
1218 D4). The account needs `roles/cloudsql.viewer`. Schedule it, and add
`--report-to <app URL>` to show it on the Data Health page; see
[`../RESTORE.md`](../RESTORE.md#watch-the-backup-age-every-day-adr-1218-d4).
Cloud Monitoring can also alert on a failed backup, at its own cost.

## Alerts

Alerts: delivered by `gcp-monitoring`, tested `2026-12-18`, record `docs/qualification/alert-drills/2026-12-18-gcp.json`

The app writes an `app_alert` log line when a Data Health check needs someone,
but never sends anything itself (ADR 1242 D6). `alerts.sh` sets up the Google
Cloud side. Like `up.sh` it is a dry run by default:

```bash
# 1. the token the scheduled pass presents (once)
openssl rand -hex 32 | gcloud secrets create openwop-alerts-token --data-file=- --project=<project>
#    and bind it to the service as OPENWOP_ALERTS_TOKEN (merge flag, never --set-*):
gcloud run services update <service> --region=<region> --project=<project> \
  --update-secrets=OPENWOP_ALERTS_TOKEN=openwop-alerts-token:latest

# 2. see what it would create, then create it
OPENWOP_GCP_PROJECT=<project> OPENWOP_RUN_SERVICE=<service> OPENWOP_RUN_REGION=<region> \
OPENWOP_ALERT_EMAIL=<where alerts go> bash deploy/gcp/alerts.sh
OPENWOP_DEPLOY_CONFIRM=1 ... bash deploy/gcp/alerts.sh

# 3. declare it, so Data Health's Alerting check stops saying "unobservable"
gcloud run services update <service> ... --update-env-vars=OPENWOP_ALERT_DELIVERY=gcp-monitoring
```

It creates a Scheduler job that runs the alert pass every 15 minutes, three
log-based metrics (`openwop_app_alert`, `openwop_app_alert_heartbeat`, and
`openwop_tenant_scope_refused` with no labels), one email channel, and four
alert policies: a page line, a ticket line, the evaluator heartbeat missing for
45 minutes, and SLO A1 (5xx share) from Cloud Run's own request count.

**Cost.** Measured 2026-12-17 (ADR 1242 P2 record): the Scheduler job is free
while your billing account has at most 3 jobs in all, then $0.10 a month. The
three metrics write far less than the free 150 MiB a month. Alert-policy
charges start no sooner than 2027-09-01. Check your own billing account's job
count before you confirm.

**Prove it reaches you.** Run `scripts/alert-test.sh --url <your app>` and
report when the two test alerts arrived. `bash deploy/gcp/alerts.sh --remove`
takes it all down except the email channel. What each alert means is in
[`docs/runbooks/data-alerts.md`](../../docs/runbooks/data-alerts.md).
