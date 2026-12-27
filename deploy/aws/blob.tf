# ADR 1219 D8 (P8, second half) — an S3 bucket for media and file bytes.
# Off by default: nothing here is created unless `enable_blob_storage = true`,
# because a bucket is spend.
#
# What it creates when enabled:
#   - a private bucket (all public access blocked, owner-enforced objects,
#     SSE-S3 at rest), named from `name_prefix`;
#   - an IAM user that can only get, put, delete and list in that bucket, and
#     its access key. The app's S3 adapter signs with a static key
#     (OPENWOP_BLOB_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY) and does not read the
#     ECS task role, so the task role cannot be used here;
#   - the secret key in Secrets Manager, handed to the task as a secret.
#
# The secret key is also in the Terraform state, like the database password.
# Keep the state private. Versioning and a lifecycle rule (ADR 1218 D3) are not
# set here: deleted personal data would then stay in old versions. Decide that
# per install (see README).

variable "enable_blob_storage" {
  type        = bool
  default     = false
  description = "Create an S3 bucket for media and file bytes and point the app at it (OPENWOP_SURFACE_BLOB=s3). Off by default: a bucket is spend."
}

locals {
  blob = var.enable_blob_storage ? 1 : 0
}

resource "aws_s3_bucket" "blob" {
  count         = local.blob
  bucket_prefix = "${local.name}-media-"
  tags          = local.tags
}

resource "aws_s3_bucket_public_access_block" "blob" {
  count                   = local.blob
  bucket                  = aws_s3_bucket.blob[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "blob" {
  count  = local.blob
  bucket = aws_s3_bucket.blob[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "blob" {
  count  = local.blob
  bucket = aws_s3_bucket.blob[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# ADR 1218 D3 (P6) — the bucket keeps overwritten and deleted objects for as
# long as the database keeps backups, so a database restored from its oldest
# backup still finds the files its rows point at. One number for both: the
# window IS local.db_backup_retention_days (7 on small-team, 30 on production,
# or the operator's override).
resource "aws_s3_bucket_versioning" "blob" {
  count  = local.blob
  bucket = aws_s3_bucket.blob[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "blob" {
  count  = local.blob
  bucket = aws_s3_bucket.blob[0].id
  rule {
    id     = "noncurrent-versions-follow-backup-retention"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = local.db_backup_retention_days
    }
  }
  depends_on = [aws_s3_bucket_versioning.blob]
}

resource "aws_iam_user" "blob" {
  count = local.blob
  name  = "${local.name}-blob"
  tags  = local.tags
}

resource "aws_iam_user_policy" "blob" {
  count = local.blob
  name  = "${local.name}-blob"
  user  = aws_iam_user.blob[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = ["${aws_s3_bucket.blob[0].arn}/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = [aws_s3_bucket.blob[0].arn]
      },
    ]
  })
}

resource "aws_iam_access_key" "blob" {
  count = local.blob
  user  = aws_iam_user.blob[0].name
}

resource "aws_secretsmanager_secret" "blob_secret_key" {
  count = local.blob
  name  = "${local.name}-blob-secret-key"
  tags  = local.tags
}

resource "aws_secretsmanager_secret_version" "blob_secret_key" {
  count         = local.blob
  secret_id     = aws_secretsmanager_secret.blob_secret_key[0].id
  secret_string = aws_iam_access_key.blob[0].secret
}

output "blob_bucket" {
  value       = var.enable_blob_storage ? aws_s3_bucket.blob[0].bucket : null
  description = "The S3 bucket for media and file bytes, when enable_blob_storage is true."
}
