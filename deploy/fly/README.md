# Deploy pack: Fly.io

The fastest self-serve cloud deploy. Runs the shared backend image as a Fly
Machine with Fly Postgres and Fly secrets. Fly's proxy streams SSE natively, so
the SPA can talk to the backend over a single origin.

> Status: syntax-reviewed scaffold. Not yet validated against a live `fly`
> deploy — see [`../README.md`](../README.md) and verify in your account.

## Prerequisites

- [`flyctl`](https://fly.io/docs/flyctl/install/) and a Fly account.
- Run all commands from the **repo root** (the Dockerfile build context).

## First: the preflight

Before anything is deployed, name what the configuration is missing:

```bash
node scripts/pack-preflight.mjs --pack fly --tier small-team --env-file my.env
```

It reads files and environment only (no cloud call, nothing sent) and never
prints a value. Exit 1 lists the required settings still missing; "Check by
hand" lists what only the platform can show (backups, bucket versioning, the
vector extension). The tiers and the settings are in
`deploy/pack-requirements.json` (ADR 1217 D1). After the deploy, run
`node scripts/doctor.mjs` against the running install: the preflight checks the
configuration, the doctor checks what the install observes.

## Deploy the backend

```bash
# 1. Create the app (edit `app` in deploy/fly/fly.toml first, or pass --name).
fly apps create openwop-app

# 2. Managed Postgres, attached as DATABASE_URL.
fly postgres create --name openwop-db --region iad
fly postgres attach openwop-db --app openwop-app    # sets DATABASE_URL secret

# 3. Map DATABASE_URL → OPENWOP_STORAGE_DSN and set the required secrets.
fly secrets set --app openwop-app \
  OPENWOP_STORAGE_DSN="$(fly ssh console --app openwop-app -C 'printenv DATABASE_URL' 2>/dev/null | tr -d '\r')" \
  OPENWOP_SESSION_SECRET="$(openssl rand -base64 32)" \
  OPENWOP_BYOK_ENCRYPTION_KEY="$(openssl rand -hex 32)"
# (Simpler: read DATABASE_URL from `fly secrets list` / the attach output and
#  paste it into OPENWOP_STORAGE_DSN.)

# 4. Deploy.
fly deploy --config deploy/fly/fly.toml --dockerfile Dockerfile
```

Backend URL: `https://openwop-app.fly.dev`. Check `…/api/readiness`.

## Frontend (static SPA)

The backend image does not serve the SPA. Two options:

1. **Same-origin via a second Fly app** (recommended): build a tiny nginx app
   from [`../compose/frontend.Dockerfile`](../compose/frontend.Dockerfile) with
   `VITE_OPENWOP_BASE_URL=/api` and an nginx `proxy_pass` to the backend app —
   gives you one origin and no CORS.
2. **Any static host** (Fly static, Netlify, Cloudflare Pages, S3+CDN): build
   `frontend/react` with `VITE_OPENWOP_BASE_URL=https://openwop-app.fly.dev/api`
   and `VITE_OPENWOP_SSE_BASE_URL=https://openwop-app.fly.dev`, then set
   `OPENWOP_CORS_ORIGINS` on the backend to the SPA origin.

## Upgrading to signed-in tenants (`auth` posture)

Set `OPENWOP_DEPLOY_POSTURE=auth`, wire an OIDC issuer (`OPENWOP_OIDC_*`), and a
real KMS key. Fly has no managed KMS — use AWS KMS or Azure Key Vault
cross-cloud (`OPENWOP_BYOK_KMS_KEY=aws-kms:…` / `azure-keyvault:…`, see
[`../../backend/typescript/.env.example`](../../backend/typescript/.env.example))
or keep the portable local-AES key for a single-tenant install.

## Host contract

| Capability | Provided by |
|---|---|
| Container runtime | Fly Machine (root Dockerfile, `$PORT=8080`) |
| Relational store | Fly Postgres → `OPENWOP_STORAGE_DSN` |
| BYOK secret wrap | local-AES (default) or cross-cloud KMS |
| Identity | anon cookie, or any OIDC issuer |
| Edge / SPA / SSE | Fly proxy (non-buffering); SPA served per above |

## Alerts

Alerts: unobservable on this pack until a two-severity alert drill is recorded in `docs/qualification/alert-drills/`.

The app writes an `app_alert` line when a Data Health check needs someone, but
it never sends anything itself (ADR 1242 D6). On Fly the notifier
delivers them. It is **off until you create it, and it costs money**: one always-on `shared-cpu-1x` machine (256 MB) and a 1 GB volume, in a second app. Fly's machine schedules run hourly at best, and alerts need a pass every 15 minutes, so it is a small machine running a loop, not a schedule.

1. Give the backend a token and the delivery form:
   ```bash
   fly secrets set OPENWOP_ALERTS_TOKEN=$(openssl rand -hex 32) OPENWOP_ALERT_DELIVERY=notifier
   ```
2. Create the notifier from [`fly.alerts.toml`](fly.alerts.toml). The file's header has the
   exact steps. It needs the same token, the backend's public URL and your
   webhook (ntfy, a Slack-compatible incoming webhook, or any HTTP(S) endpoint
   you own).

Every 15 minutes it asks the backend for an alert pass, reads what is firing,
and posts each alert that starts or stops to your webhook, once. A backend that
does not answer is posted as a page. It keeps what it already posted on a disk,
so a restart does not post everything again.

**Prove it reaches you.** Run `scripts/alert-test.sh --url <your app>` with a
superadmin token in `OPENWOP_TOKEN`. It writes one `page` and one `ticket` test
alert. When both have arrived, report the times with the `--report` command it
prints, and record the drill in `docs/qualification/alert-drills/`. Until then
this pack's alerts are unobservable, and the line above says so.

**The limit.** The notifier runs on Fly, like the app. A Fly outage in the region stops both, and nothing is posted. Add an uptime check on your public URL from somewhere
else. What each alert means, and what to do, is in
[`docs/runbooks/data-alerts.md`](../../docs/runbooks/data-alerts.md).

## Backup and restore

Set the recovery tier with `OPENWOP_RECOVERY_TIER` (in `fly.toml`; ADR 1201,
[`../RESTORE.md`](../RESTORE.md)). It defaults to `small-team`.

- **`small-team`** works on any plan with daily backups. Targets: lose at most
  24 hours (5 minutes with point-in-time recovery, then also set
  `OPENWOP_RECOVERY_PITR=true`), serve again within 4 hours.
- **`production`** needs a Fly Postgres plan with a high-availability
  standby and point-in-time recovery. Targets: lose at most 5 minutes, serve
  again within 60 minutes.

This project has not verified what each Fly plan includes, so check the
platform's documentation, then prove it: run
`scripts/restore-drill.sh --tier <your tier>`. This pack counts as certified for
the production tier only after that drill passes against the production
targets (ADR 1201 D9).

### Keep old file versions as long as your backups

Turn on object versioning for the bucket, and delete noncurrent versions after
as many days as you keep database backups: 7 on `small-team`, 30 on
`production`. A database restored from its oldest backup then still finds the
files its rows point at. On an S3-compatible store that is a bucket versioning
setting plus a lifecycle rule with a noncurrent-version expiration. The app
cannot see this setting, so Data Health does not report it (ADR 1218 D3).
