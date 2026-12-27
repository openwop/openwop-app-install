# Deploy pack: Azure (Container Apps)

Enterprise / Microsoft-shop target. Bicep provisions the backend on **Azure
Container Apps**, with **PostgreSQL Flexible Server**, and **Key Vault** for
production BYOK envelope encryption. The container app's **user-assigned managed
identity** wraps/unwraps the DEK via Key Vault
(`OPENWOP_BYOK_KMS_KEY=azure-keyvault:<key-url>` — the Azure backend in
`backend/typescript/src/byok/kmsBackends.ts`), authenticated by
`DefaultAzureCredential` (`AZURE_CLIENT_ID` is wired to the identity).

> Status: syntax-reviewed scaffold. NOT deployed live. Validate with
> `az bicep build` + `az deployment group what-if` before `create`.

## What it creates

| Capability | Resource |
|---|---|
| Container runtime | Azure Container Apps (root Dockerfile image) |
| Relational store | PostgreSQL Flexible Server → DSN as an ACA secret |
| BYOK secret wrap | Key Vault RSA key + Crypto User role on the app identity |
| Identity (cloud) | user-assigned managed identity (Key Vault auth) |
| Edge / SSE | ACA ingress (streams; SSE-safe) |
| App identity (users) | anon cookie; set `OPENWOP_OIDC_*` for Entra ID / any OIDC |

## First: the preflight

Before anything is deployed, name what the configuration is missing:

```bash
node scripts/pack-preflight.mjs --pack azure --tier small-team --env-file my.env
```

It reads files and environment only (no cloud call, nothing sent) and never
prints a value. Exit 1 lists the required settings still missing; "Check by
hand" lists what only the platform can show (backups, bucket versioning, the
vector extension). The tiers and the settings are in
`deploy/pack-requirements.json` (ADR 1217 D1). After the deploy, run
`node scripts/doctor.mjs` against the running install: the preflight checks the
configuration, the doctor checks what the install observes.

## Deploy

```bash
RG=openwop-rg
az group create --name $RG --location eastus

# 1. Build + push the backend image (ACR shown; any registry works).
az acr create --resource-group $RG --name openwopacr --sku Basic
az acr login --name openwopacr
docker build -t openwopacr.azurecr.io/openwop-app:latest .   # from repo root
docker push openwopacr.azurecr.io/openwop-app:latest

# 2. Deploy the infra.
# dbAdminPassword goes into the postgres:// DSN, so it must be URL-safe; it must
# also meet Azure's complexity policy (upper+lower+digit). base64url satisfies
# both (sessionSecret is not in a URL, so plain base64 is fine).
az deployment group create \
  --resource-group $RG \
  --template-file deploy/azure/main.bicep \
  --parameters \
      image=openwopacr.azurecr.io/openwop-app:latest \
      dbAdminPassword="$(openssl rand -base64 24 | tr '+/' '-_')" \
      sessionSecret="$(openssl rand -base64 32)" \
      byokEncryptionKey="$(cat byok.key)"
```

`byok.key` is the local BYOK key: `openssl rand -hex 32 > byok.key`, made once
and kept outside Azure. Key Vault wraps tenant secrets; this key seals host-wide
ones (billing keys, OAuth client secrets), and a restored database cannot open
them without it. Leave the parameter out and host-wide secrets cannot be stored.

The deployment outputs `backendUrl` (check `…/readiness`) and `byokKeyUri`.

> ACR pull: grant the container app's managed identity `AcrPull` on the registry
> (or use admin creds / a registry secret). Omitted from the template since the
> registry may be external.

## Frontend (SPA)

Host the static SPA on **Azure Static Web Apps** or **Storage static website +
Front Door**. Build `frontend/react` with `VITE_OPENWOP_BASE_URL` /
`VITE_OPENWOP_SSE_BASE_URL` pointed at the ACA backend URL, then pass
`corsOrigins=https://<spa-host>` so the backend allows the SPA origin. Front Door
must not buffer `/api` (disable response caching on that route) — the same
non-buffering-edge requirement every pack documents.

## Production notes

- `OPENWOP_DEPLOY_POSTURE=auth` is fully supported: Postgres + the Key Vault key
  meet the persistent-secret requirement. Wire `OPENWOP_OIDC_*` to Entra ID
  (`https://login.microsoftonline.com/<tenant>/v2.0`) or any issuer.
- The Postgres firewall rule opens `0.0.0.0` (Azure-services) for simplicity;
  use VNet integration + a private endpoint for production.

## Backup and restore

Pick a recovery tier with `recoveryTier` (ADR 1201, [`../RESTORE.md`](../RESTORE.md)).
It sets the database's recovery settings and tells the app its tier
(`OPENWOP_RECOVERY_TIER`), so the two agree.

| | `small-team` (default) | `production` |
|---|---|---|
| Extra spend | None (Burstable `Standard_B1ms`) | General Purpose `Standard_D2ds_v4` with zone-redundant HA, about 2x |
| Backups | 7 days, with point-in-time restore | 30 days, with point-in-time restore |
| Zone outage | Down until the zone returns or you restore | Fails over in minutes |
| Deletion protection | `CanNotDelete` lock | `CanNotDelete` lock |
| Targets | Lose at most 5 minutes (Flexible Server always keeps point-in-time restore); serve again within 4 hours | Lose at most 5 minutes; serve again within 60 minutes |

```bash
az deployment group create … --parameters recoveryTier=production
```

`dbBackupRetentionDays` and `dbHighAvailabilityMode` default to the tier's
values. On `production` an override can raise retention but never lower it below
30 days, and HA is always zone-redundant. Choose `dbGeoRedundantBackup` when the
server is created; it cannot be changed later. To delete the server, remove the
lock first (`dbDeleteLock=false`, or delete the lock in the portal).

Rehearse a restore: `scripts/restore-drill.sh --tier <your tier> --pitr on`.

## Media and file storage

Off by default, because a storage account is spend. Pass
`enableBlobStorage=true` and `main.bicep` creates a storage account (public
access off, HTTPS and TLS 1.2+ only) with a private `media` container. The
container app then gets `OPENWOP_SURFACE_BLOB=azure`, the account and container
names, and the account key as a container app secret.

- Versioning and a lifecycle rule (ADR 1218 D3) are not set. They let you
  restore a deleted file, and they also keep deleted personal data for as long
  as the rule says. Decide that for your install, then add them to the account.
- Bytes already stored in the database move to the container by the
  `media-bytes-to-object-storage` conversion after the next boot (Data Health).

## Alerts

Alerts: unobservable on this pack until a two-severity alert drill is recorded in `docs/qualification/alert-drills/`.

`alerts.bicep` is a module of `main.bicep`, off by default. Turn it on with
`enableAlerts=true alertEmail=<where alerts go> alertsToken=$(openssl rand -hex 32)`.

It sets the token on the app with `OPENWOP_ALERT_DELIVERY=azure-monitor`, and adds a
scheduled Container Apps job that runs the alert pass every 15 minutes. It also adds
an email action group, scheduled-query rules for page lines, ticket lines and the
evaluator heartbeat missing for 45 minutes, and a count-only saved search for
`tenant_scope_refused`.

**Not covered here: SLO A1 (5xx share).** Container Apps does not log requests by
status, and its metric alerts cannot divide two series, so watch it with your own
availability check.

Cost: **this needs spend.** Scheduled-query rules bill per rule per month, and the
job bills as Container Apps usage. No CI here runs bicep, so run
`az bicep build --file main.bicep` and `what-if` first. Then prove delivery with
`scripts/alert-test.sh` and report the arrival times. What each alert means is in
[`docs/runbooks/data-alerts.md`](../../docs/runbooks/data-alerts.md).
