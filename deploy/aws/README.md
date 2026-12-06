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
terraform apply -var="image=$REPO:latest" -var="region=$REGION"
```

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
