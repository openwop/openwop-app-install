variable "region" {
  type        = string
  default     = "us-east-1"
  description = "AWS region."
}

variable "name_prefix" {
  type        = string
  default     = "openwop-app"
  description = "Prefix for all resource names."
}

variable "image" {
  type        = string
  description = "Backend container image (push the root Dockerfile to ECR first; see README)."
}

variable "deploy_posture" {
  type        = string
  default     = "cookie-per-visitor"
  description = "OPENWOP_DEPLOY_POSTURE: cookie-per-visitor | bearer-shared | auth."
}

variable "cors_origins" {
  type        = string
  default     = ""
  description = "Comma-separated allowed SPA origins (the CloudFront/S3 URL)."
}

variable "acm_certificate_arn" {
  type        = string
  default     = ""
  description = "ACM cert ARN for HTTPS on the ALB. Empty = HTTP-only (dev/eval)."
}

variable "db_name" {
  type    = string
  default = "openwop"
}

variable "db_username" {
  type    = string
  default = "openwop"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}

# ── Recovery (deploy/RESTORE.md, ADR 1201) ──
# One setting picks the database's recovery posture AND tells the app which tier
# it runs at (OPENWOP_RECOVERY_TIER), so the two start equal.
#   small-team  — zero extra spend: one zone, 7 days of backups (RDS keeps
#                 point-in-time recovery inside that window), deletion protection.
#   production  — Multi-AZ standby (about 2x the instance), 30 days of backups,
#                 deletion protection. Targets: lose at most 5 minutes, serve
#                 again within 60 minutes.
variable "recovery_tier" {
  description = "Recovery tier: small-team (no extra spend) or production (Multi-AZ, 30 days). See deploy/RESTORE.md."
  type        = string
  default     = "small-team"
  validation {
    condition     = contains(["small-team", "production"], var.recovery_tier)
    error_message = "recovery_tier must be small-team or production (ADR 1201)."
  }
}

# The three settings below default to what the tier chooses (null = the tier's
# value). Set one only to go beyond the tier; production refuses to go below it.
variable "db_backup_retention_days" {
  description = "Days of automated backups to keep, 7 to 35. Default: 7 (small-team) or 30 (production). Every recovery tier needs at least 7 (ADR 1201 D2), so a plan with less is refused."
  type        = number
  default     = null
  validation {
    condition     = var.db_backup_retention_days == null ? true : (var.db_backup_retention_days >= 0 && var.db_backup_retention_days <= 35)
    error_message = "RDS keeps automated backups for 0 to 35 days."
  }
}

variable "db_maintenance_window" {
  description = "Weekly RDS maintenance window (UTC, ddd:hh24:mi-ddd:hh24:mi). Must not overlap the 08:00-09:00 backup window."
  type        = string
  default     = "sun:10:00-sun:10:30"
}

variable "db_multi_az" {
  description = "Run a standby in a second availability zone. Default: false (small-team) or true (production). Roughly doubles the database cost."
  type        = bool
  default     = null
}

variable "db_skip_final_snapshot" {
  description = "Discard the database on destroy with no final snapshot. Only for a throwaway evaluation stack."
  type        = bool
  default     = false
}

variable "db_deletion_protection" {
  description = "Refuse to delete the database until this is turned off. Default: true in every tier (it is free)."
  type        = bool
  default     = null
}

variable "task_cpu" {
  type    = string
  default = "512"
}

variable "task_memory" {
  type    = string
  default = "1024"
}

variable "desired_count" {
  type    = number
  default = 1
}

# The local BYOK key (64 hex; openssl rand -hex 32). The KMS key wraps signed-in
# tenants' secrets, but host-wide secrets (billing keys, OAuth client secrets) are
# sealed by this local key, and the app never generates one in production. Keep a
# copy outside AWS: a restored database cannot open those secrets without it.
# Optional so an existing plan still applies; a check warns while it is unset.
variable "byok_encryption_key" {
  type        = string
  default     = null
  sensitive   = true
  description = "OPENWOP_BYOK_ENCRYPTION_KEY: 64 hex characters (openssl rand -hex 32). Keep a copy outside AWS."
  validation {
    condition     = var.byok_encryption_key == null ? true : can(regex("^[0-9a-fA-F]{64}$", var.byok_encryption_key))
    error_message = "byok_encryption_key must be 64 hex characters (openssl rand -hex 32)."
  }
}
