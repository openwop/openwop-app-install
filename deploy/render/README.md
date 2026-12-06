# Deploy pack: Render / Railway

Low-config PaaS. The [`render.yaml`](render.yaml) Blueprint provisions all three
pieces — backend (Docker), managed Postgres, and the static SPA — from this
repo. Good for a hobby/eval deploy with almost no infra work.

> Status: syntax-reviewed scaffold (YAML validates). Validate against a live
> Render Blueprint apply — see [`../README.md`](../README.md).

## Render (Blueprint)

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, point it at the repo. Render reads
   `deploy/render.yaml`? No — Render looks for `render.yaml` at the repo root.
   Either move/symlink it to the root, or paste its contents when creating the
   Blueprint. (Kept here so all packs live under `deploy/`.)
3. Render creates `openwop-db`, `openwop-backend`, `openwop-frontend` and
   generates `OPENWOP_SESSION_SECRET`. It asks you for
   `OPENWOP_BYOK_ENCRYPTION_KEY` (the Blueprint marks it `sync: false`):
   generate it with `openssl rand -hex 32` (64 hex characters) and **keep a copy
   outside Render**, with your database backups. It wraps every stored
   credential, so a restored database without it cannot open any of them
   (deploy/RESTORE.md).
   The `small-team` recovery tier needs a Postgres plan that keeps at least 7
   days of backups (ADR 1201 D2); `production` needs high availability and
   point-in-time recovery.
4. **Manual wiring after the first deploy** (the two service URLs aren't known
   until they exist, and Render's `fromService` doesn't expose a ready-made full
   URL):
   - On `openwop-frontend`, set `VITE_OPENWOP_BASE_URL` and
     `VITE_OPENWOP_SSE_BASE_URL` to the backend URL
     (`https://openwop-backend.onrender.com`), then redeploy so the SPA bundle
     picks them up.
   - On `openwop-backend`, set `OPENWOP_CORS_ORIGINS` to the frontend URL.

The SPA calls the backend cross-origin; Render web services stream SSE without
buffering, so run output streams correctly. The backend strips the `/api`
prefix itself, so `VITE_OPENWOP_BASE_URL` pointed at the backend root works.

## Railway

Railway has no blueprint equivalent here, but the same image deploys cleanly:

1. **New Project → Deploy from Repo**, set the Dockerfile to `./Dockerfile`.
2. Add a **Postgres** plugin; Railway injects `DATABASE_URL` — map it to
   `OPENWOP_STORAGE_DSN`.
3. Set variables: `NODE_ENV=production`, `OPENWOP_DEPLOY_POSTURE=cookie-per-visitor`,
   `OPENWOP_SURFACE_BACKEND=durable`, `OPENWOP_SESSION_SECRET`
   (`openssl rand -base64 32`) and `OPENWOP_BYOK_ENCRYPTION_KEY`
   (`openssl rand -hex 32`: the key must be 64 hex characters).
4. Deploy the SPA as a second service (static) or via the compose nginx image,
   pointing `VITE_OPENWOP_BASE_URL` at the backend service URL.

## Upgrading to signed-in tenants (`auth` posture)

Neither Render nor Railway has managed KMS. Use the portable local-AES key for a
single-tenant install, or point `OPENWOP_BYOK_KMS_KEY` at AWS KMS / Azure Key
Vault cross-cloud (`aws-kms:…` / `azure-keyvault:…`). Wire `OPENWOP_OIDC_*` to
any OIDC issuer.

Host surfaces in the `auth` posture (ADR 0636): keep `OPENWOP_SURFACE_BACKEND=durable`,
add `OPENWOP_SURFACE_OBSERVABILITY=memory` (it has no durable adapter) and either
`OPENWOP_SURFACE_BLOB=s3` with the `OPENWOP_BLOB_S3_*` settings or
`OPENWOP_SURFACE_BLOB=memory` plus `OPENWOP_ALLOW_INMEMORY_SURFACES=blob` to
acknowledge ephemeral uploads by name. The boot error prints these lines if you
miss one; `OPENWOP_ALLOW_INMEMORY_SURFACES=true` also boots but makes EVERY
surface ephemeral.

## Host contract

| Capability | Provided by |
|---|---|
| Container runtime | Render/Railway web service (root Dockerfile) |
| Relational store | managed Postgres → `OPENWOP_STORAGE_DSN` |
| BYOK secret wrap | local-AES (default) or cross-cloud KMS |
| Identity | anon cookie, or any OIDC issuer |
| Edge / SPA / SSE | platform edge (non-buffering); SPA static, CORS-allowed |

## Backup and restore

Set the recovery tier with `OPENWOP_RECOVERY_TIER` (in `render.yaml`; ADR 1201,
[`../RESTORE.md`](../RESTORE.md)). It defaults to `small-team`.

- **`small-team`** works on any plan with daily backups. Targets: lose at most
  24 hours (5 minutes with point-in-time recovery, then also set
  `OPENWOP_RECOVERY_PITR=true`), serve again within 4 hours.
- **`production`** needs a Render Postgres plan with a high-availability
  standby and point-in-time recovery. Targets: lose at most 5 minutes, serve
  again within 60 minutes.

This project has not verified what each Render plan includes, so check the
platform's documentation, then prove it: run
`scripts/restore-drill.sh --tier <your tier>`. This pack counts as certified for
the production tier only after that drill passes against the production
targets (ADR 1201 D9).
