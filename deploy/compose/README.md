# Deploy pack: Docker Compose (vendor-neutral)

The **default** way to run the OpenWOP app. No cloud account, no `gcloud`, no
Firebase — just Docker. Runs the same backend image every cloud pack uses, with
a bundled Postgres and an nginx edge that serves the SPA and streams `/api`.

Good for: laptops, a single VPS, homelabs, air-gapped/on-prem, evaluation, and
as the reference any cloud pack is measured against.

## Quick start

```bash
cd deploy/compose
cp .env.example .env

# Generate the secrets (POSTGRES_PASSWORD is hex — it goes into the DSN, so it
# must be URL-safe; session/BYOK keys may be base64):
echo "OPENWOP_SESSION_SECRET=$(openssl rand -base64 32)" >> .env
echo "OPENWOP_BYOK_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" >> .env

docker compose up --build
open http://localhost:8080
```

Three services come up: `db` (Postgres), `backend` (the app container), and
`web` (nginx serving the SPA + proxying `/api`). The browser only ever talks to
`web`; `backend` and `db` stay on the internal network.

## What this pack satisfies (host contract)

| Capability | Provided by | Notes |
|---|---|---|
| Container runtime | `backend` service | the shared `../../Dockerfile`, `$PORT=8080` |
| Relational store | `db` (Postgres 16) | durable; `pgdata` volume survives restarts |
| Durable surfaces | Postgres | `OPENWOP_SURFACE_BACKEND=durable` (kv/table/cache/queue) |
| BYOK secret wrap | local-AES master key | `OPENWOP_BYOK_ENCRYPTION_KEY`; no cloud KMS |
| Identity | anon cookie (default) | or any OIDC issuer via `OPENWOP_OIDC_*` |
| Edge / SPA / SSE | nginx | `proxy_buffering off` → SSE streams on a single origin |
| Object store | optional MinIO | `--profile blob` (S3-compatible) |

## SSE note

OpenWOP run output streams over Server-Sent Events. The nginx config
(`nginx.conf`) sets `proxy_buffering off` on `/api`, so streams are delivered
incrementally over one same-origin `/api` path — no separate SSE origin and no
CORS. If you put your own CDN/proxy in front of this stack, it **must not
buffer** `/api`, or run output will arrive only after a run completes. Verify
with:

```bash
curl -N http://localhost:8080/api/runs/<runId>/events   # -N = no buffering; events stream in
```

## Object storage (optional)

```bash
# Bring up MinIO and point host.blob at it:
OPENWOP_SURFACE_BLOB=s3 docker compose --profile blob up --build
# MinIO console: http://localhost:9001  (minioadmin / minioadmin by default)
```

## Going to production on your own host

- Put a TLS terminator in front (Caddy/Traefik/your LB) and set
  `OPENWOP_COOKIE_SECURE=true`.
- Use a managed Postgres instead of the bundled `db` by pointing
  `OPENWOP_STORAGE_DSN` at it and removing the `db` service.
- For signed-in tenants (`OPENWOP_DEPLOY_POSTURE=auth`) wire an OIDC issuer and
  a real KMS key — at that point a cloud pack (`../aws`, `../azure`, `../gcp`)
  is usually the better fit. See `../README.md`.
  In that posture the boot guard (ADR 0636) requires every surface that HAS a
  durable adapter to use one: add `OPENWOP_SURFACE_OBSERVABILITY=memory` (no
  durable adapter exists) and either `--profile blob` with `OPENWOP_SURFACE_BLOB=s3`
  or `OPENWOP_SURFACE_BLOB=memory` + `OPENWOP_ALLOW_INMEMORY_SURFACES=blob`.

## Backup and restore

**Compose is for evaluation and small teams** (ADR 1201 D9). It does not offer
the production recovery tier: that needs point-in-time recovery, which on
Compose would mean running WAL archiving (WAL-G or pgBackRest) to off-host
storage yourself. For production, point `OPENWOP_STORAGE_DSN` at a managed
Postgres with HA and point-in-time recovery, and declare
`OPENWOP_RECOVERY_TIER=production` for that database.

The default stack takes **no backups**, so it runs at the `evaluation` tier,
which promises no recovery. Add the backup sidecar to reach `small-team`:

```bash
docker compose -f docker-compose.yml -f docker-compose.backup.yml up -d
```

The override also sets `OPENWOP_RECOVERY_TIER=small-team` on the backend. It
writes a `pg_dump` every 6 hours into the `pgbackups` volume and keeps 7 days.
That volume is on the same host as the database, so set
`OPENWOP_BACKUP_COPY_CMD` to copy each dump somewhere else. This is not
point-in-time recovery: you can lose up to one interval. Rehearse a restore with
`scripts/restore-drill.sh --tier small-team --newest-backup --dump <newest dump>`;
see [`../RESTORE.md`](../RESTORE.md).

Check every day that the sidecar is still writing dumps:
`scripts/backup-age.sh --pack compose --container <the db-backup container>`
exits 1 when the newest dump is over 25 hours old (ADR 1218 D4). Run it from
cron and mail yourself on a non-zero exit; the one-line wrapper is in
[`../RESTORE.md`](../RESTORE.md#watch-the-backup-age-every-day-adr-1218-d4).

## Alerts

Alerts: unobservable on this pack until a two-severity alert drill is recorded in `docs/qualification/alert-drills/`.

The app writes an `app_alert` line when a Data Health check needs someone, but
it never sends anything itself (ADR 1242 D6). On Compose the notifier sidecar
delivers them:

```bash
# in .env
OPENWOP_ALERTS_TOKEN=$(openssl rand -hex 32)
OPENWOP_ALERT_WEBHOOK_URL=https://ntfy.sh/<a topic only you know>   # or a Slack-compatible webhook

docker compose -f docker-compose.yml -f docker-compose.alerts.yml up -d
```

Every 15 minutes it asks the backend for an alert pass, reads what is firing,
and posts each alert that starts or stops to your webhook, once. A backend that
does not answer is posted as a page. The overlay also sets
`OPENWOP_ALERT_DELIVERY=notifier`, which Data Health's Alerting check reports.

**Prove it reaches you.** Run `scripts/alert-test.sh --url <your app>` with a
superadmin token in `OPENWOP_TOKEN`. It writes one `page` and one `ticket` test
alert. When both have arrived, report the times with the `--report` command it
prints. The Alerting check then reads "tested" for 100 days.

**Silence a signal** you are already handling:

```bash
docker compose -f docker-compose.yml -f docker-compose.alerts.yml run --rm alert-notify \
  node /notify/alert-notify.mjs --silence data.pool.pressure --for 24h
```

**The limit.** The notifier runs on the same host as the app. If the host goes
down, nothing is posted. Add an uptime check on your public URL from somewhere
else. What each alert means, and what to do, is in
[`docs/runbooks/data-alerts.md`](../../docs/runbooks/data-alerts.md).
