# Deploy pack: AWS (ECS Fargate)

Enterprise target. Terraform provisions the backend on **ECS Fargate** behind an
**ALB**, with **RDS Postgres**, **Secrets Manager**, and a dedicated **KMS key**
for production BYOK envelope encryption (`OPENWOP_BYOK_KMS_KEY=aws-kms:<arn>` —
the AWS backend added in `backend/typescript/src/byok/kmsBackends.ts`).

> Status: syntax-reviewed scaffold. NOT applied live. Run `terraform validate`
> + `terraform plan` in your account and review before `apply`. Uses the default
> VPC for a small footprint — substitute your own VPC for production.

## What it creates

| Capability | Resource |
|---|---|
| Container runtime | ECS Fargate service + task (root Dockerfile image) |
| Relational store | RDS Postgres 16 → DSN in Secrets Manager |
| BYOK secret wrap | KMS key + alias; task role has `kms:Encrypt/Decrypt` |
| Secrets | Secrets Manager (session secret, storage DSN) |
| Edge / SSE | ALB (streams by default; 4000s idle timeout for long runs) |
| Identity | anon cookie; set `OPENWOP_OIDC_*` for Cognito/any OIDC |

## First: the preflight

Before anything is deployed, name what the configuration is missing:

```bash
node scripts/pack-preflight.mjs --pack aws --tier small-team --env-file my.env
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
# 1. Build + push the backend image to ECR (run from the repo root).
aws ecr create-repository --repository-name openwop-app || true
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGION=us-east-1
REPO="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/openwop-app"
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin "$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
docker build -t "$REPO:latest" .
docker push "$REPO:latest"

# 2. Apply the infra.
cd deploy/aws
terraform init
# The local BYOK key seals host-wide secrets (billing keys, OAuth client
# secrets); KMS wraps tenant secrets. Generate it once and keep a copy outside
# AWS: a restored database cannot open those secrets without it.
openssl rand -hex 32 > byok.key && chmod 600 byok.key
terraform apply -var="image=$REPO:latest" -var="region=$REGION" \
  -var="byok_encryption_key=$(cat byok.key)"
```

Leave `byok_encryption_key` out and the plan still applies, with a warning;
host-wide secrets then cannot be stored.

`terraform output backend_url` prints the ALB URL; check `…/readiness`.

## Frontend (SPA)

Host the static SPA on **S3 + CloudFront** (not included in this Terraform to
keep it focused). Build `frontend/react` with `VITE_OPENWOP_BASE_URL` and
`VITE_OPENWOP_SSE_BASE_URL` pointed at the ALB/backend URL, upload `dist/` to a
bucket, front it with CloudFront, then set `-var="cors_origins=https://<cf-domain>"`
and re-apply so the backend allows the SPA origin. CloudFront must **not** buffer
`/api` (use a streaming-friendly cache policy / origin request policy) — the same
non-buffering-edge requirement every pack documents.

## Production notes

- Set `acm_certificate_arn` to terminate HTTPS at the ALB (HTTP redirects to
  HTTPS automatically). Without it the listener serves HTTP for eval only.
- `OPENWOP_DEPLOY_POSTURE=auth` is fully supported here: RDS + the KMS key meet
  the persistent-secret requirement out of the box. Wire `OPENWOP_OIDC_*` to
  Cognito (`https://cognito-idp.<region>.amazonaws.com/<pool>`) or any issuer.
- Move off the default VPC and add private subnets + NAT for the Fargate tasks
  in a real deployment.

## Backup and restore

Pick a recovery tier with `recovery_tier` (ADR 1201, [`../RESTORE.md`](../RESTORE.md)).
It sets the database's recovery settings and tells the app its tier
(`OPENWOP_RECOVERY_TIER`), so the two agree.

| | `small-team` (default) | `production` |
|---|---|---|
| Extra spend | None | Multi-AZ standby, about 2x the instance |
| Backups | 7 days, with point-in-time recovery | 30 days, with point-in-time recovery |
| Zone outage | Down until the zone returns or you restore | Fails over in minutes |
| Deletion protection | On | On |
| Targets | Lose at most 5 minutes (RDS keeps point-in-time recovery while backups are on); serve again within 4 hours | Lose at most 5 minutes; serve again within 60 minutes |

```hcl
recovery_tier = "production"
```

`db_multi_az`, `db_backup_retention_days` and `db_deletion_protection` default
to the tier's values. Set one only to go beyond the tier: `production` refuses
a plan that goes below its targets, and no tier accepts
`db_backup_retention_days = 0`. Deletion protection is on in both tiers because
it is free; to destroy a stack, set `db_deletion_protection = false` and apply
first. `terraform destroy` takes a final snapshot unless
`db_skip_final_snapshot = true` (only for a throwaway stack).

Rehearse a restore: `scripts/restore-drill.sh --tier <your tier> --pitr on`.

## Media and file storage

Off by default, because a bucket is spend. Set `enable_blob_storage = true` and
`blob.tf` creates a private S3 bucket (public access blocked, SSE-S3), an IAM
user that can only get, put, delete and list in it, and its access key. The task
definition then gets `OPENWOP_SURFACE_BLOB=s3`, the bucket, the region and the
key id, and the secret key from Secrets Manager.

- The app's S3 adapter signs with a static key; it does not read the ECS task
  role, so the IAM user is how it gets access. The secret key is also in the
  Terraform state, like the database password: keep the state private.
- Versioning and a lifecycle rule (ADR 1218 D3) are not set. They let you
  restore a deleted file, and they also keep deleted personal data for as long
  as the rule says. Decide that for your install, then add them to the bucket.
- Bytes already stored in the database move to the bucket by the
  `media-bytes-to-object-storage` conversion after the next boot (Data Health).

## Alerts

Alerts: unobservable on this pack until a two-severity alert drill is recorded in `docs/qualification/alert-drills/`.

`alerts.tf` is off by default. Turn it on with:

```hcl
enable_alerts     = true
alert_email       = "<where alerts go>"
alerts_target_url = "https://<your domain on the ALB certificate>"   # EventBridge calls HTTPS only
```

It creates the alerts token, sets it on the task with `OPENWOP_ALERT_DELIVERY=cloudwatch`,
and adds an EventBridge rule that runs the alert pass every 15 minutes. It also adds
metric filters on the app's log group (`app_alert` per severity,
`app_alert_heartbeat`, and `tenant_scope_refused` with no dimensions), an SNS email
topic, and four alarms: a page, a ticket, the evaluator heartbeat missing for 45
minutes, and SLO A1 (ALB 5xx share). **Confirm the SNS subscription from your
inbox**, or no mail arrives.

Cost: within the CloudWatch and EventBridge free tiers for this handful of alarms,
**not verified by a run**. No CI here runs terraform, so run `terraform validate`
and `terraform plan` first. Then prove delivery with `scripts/alert-test.sh` and
report the arrival times. What each alert means is in
[`docs/runbooks/data-alerts.md`](../../docs/runbooks/data-alerts.md).
