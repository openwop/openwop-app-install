# OpenWOP app — AWS deploy pack (Fargate + RDS + Secrets Manager + KMS + ALB).
#
# Provisions the backend on ECS Fargate behind an Application Load Balancer,
# with RDS Postgres for storage, Secrets Manager for the session/admin/BYOK
# secrets, and a KMS key for production BYOK envelope encryption
# (OPENWOP_BYOK_KMS_KEY=aws-kms:<key-arn>). The SPA (S3 + CloudFront) is left to
# the README so this file stays focused on the backend control plane.
#
# Status: syntax-reviewed scaffold. Run `terraform init && terraform validate &&
# terraform plan` in your account before apply — it has NOT been applied live.
# Uses the default VPC to keep the footprint small; swap in your own VPC for
# production.

terraform {
  required_version = ">= 1.5"

  # CC-5 (CODEBASE-ASSESSMENT.md) — PRODUCTION HARDENING CHECKLIST. This file is
  # a syntax-reviewed eval scaffold (default VPC, public Fargate task). Before a
  # real apply, an operator SHOULD:
  #   1. Configure a REMOTE STATE backend with locking — local terraform.tfstate
  #      embeds the generated DB password in plaintext. Uncomment + fill:
  #        backend "s3" {
  #          bucket         = "<your-tfstate-bucket>"
  #          key            = "openwop-app/terraform.tfstate"
  #          region         = "<region>"
  #          dynamodb_table = "<your-lock-table>"
  #          encrypt        = true
  #        }
  #   2. Put the Fargate task + RDS in PRIVATE subnets behind a NAT gateway and
  #      set assign_public_ip = false (see the ECS service below).
  #   3. Require HTTPS: provide acm_certificate_arn so the ALB terminates TLS
  #      (the HTTP-only listener is dev/eval only).
  #   4. Set skip_final_snapshot = false for any environment whose data matters.
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "aws" {
  region = var.region
}

locals {
  name = var.name_prefix
  tags = { Project = "openwop-app", ManagedBy = "terraform" }
}

# ── Network (default VPC for a small footprint) ──────────────────────────────
data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

# ── Generated secrets ────────────────────────────────────────────────────────
resource "random_password" "session" {
  length  = 48
  special = false
}

resource "random_password" "db" {
  length  = 32
  special = false
}

# ── KMS key for BYOK envelope encryption ─────────────────────────────────────
resource "aws_kms_key" "byok" {
  description             = "${local.name} OpenWOP BYOK envelope key"
  deletion_window_in_days = 14
  enable_key_rotation     = true
  tags                    = local.tags
}

resource "aws_kms_alias" "byok" {
  name          = "alias/${local.name}-byok"
  target_key_id = aws_kms_key.byok.key_id
}

# ── Secrets Manager ──────────────────────────────────────────────────────────
resource "aws_secretsmanager_secret" "session" {
  name = "${local.name}-session-secret"
  tags = local.tags
}

resource "aws_secretsmanager_secret_version" "session" {
  secret_id     = aws_secretsmanager_secret.session.id
  secret_string = random_password.session.result
}

resource "aws_secretsmanager_secret" "byok_local_key" {
  count = var.byok_encryption_key == null ? 0 : 1
  name  = "${local.name}-byok-encryption-key"
  tags  = local.tags
}

resource "aws_secretsmanager_secret_version" "byok_local_key" {
  count         = var.byok_encryption_key == null ? 0 : 1
  secret_id     = aws_secretsmanager_secret.byok_local_key[0].id
  secret_string = var.byok_encryption_key
}

# ADR 1217 D1 — a warning, not a failure, so an existing plan still applies.
check "byok_local_key" {
  assert {
    condition     = var.byok_encryption_key != null
    error_message = "byok_encryption_key is unset: host-wide secrets (billing keys, OAuth client secrets) cannot be stored. Set it to openssl rand -hex 32 and keep a copy outside AWS (node scripts/pack-preflight.mjs --pack aws)."
  }
}

resource "aws_secretsmanager_secret" "storage_dsn" {
  name = "${local.name}-storage-dsn"
  tags = local.tags
}

resource "aws_secretsmanager_secret_version" "storage_dsn" {
  secret_id     = aws_secretsmanager_secret.storage_dsn.id
  secret_string = "postgres://${var.db_username}:${random_password.db.result}@${aws_db_instance.pg.address}:5432/${var.db_name}"
}

# ── RDS Postgres ─────────────────────────────────────────────────────────────
resource "aws_security_group" "db" {
  name   = "${local.name}-db"
  vpc_id = data.aws_vpc.default.id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = local.tags
}

resource "aws_db_instance" "pg" {
  identifier             = "${local.name}-pg"
  engine                 = "postgres"
  engine_version         = "16"
  instance_class         = var.db_instance_class
  allocated_storage      = 20
  db_name                = var.db_name
  username               = var.db_username
  password               = random_password.db.result
  vpc_security_group_ids = [aws_security_group.db.id]
  publicly_accessible    = false

  # ── Recovery (deploy/RESTORE.md) ──
  # Automated backups ON by default. On RDS a retention period above 0 is what
  # enables point-in-time recovery: you can restore to any second inside the
  # window, not only to the nightly snapshot.
  backup_retention_period = local.db_backup_retention_days
  backup_window           = "08:00-09:00" # UTC; keep clear of the app's hourly jobs
  # RDS refuses a backup window that overlaps the maintenance window, and when
  # no maintenance window is given it picks a RANDOM 30-minute slot — which can
  # land inside 08:00–09:00 and fail `terraform apply`. Pin it clear of backups.
  maintenance_window      = var.db_maintenance_window
  copy_tags_to_snapshot   = true
  # A second, synchronously replicated instance in another zone. Off by default
  # because it roughly doubles the database cost; turn it on for production.
  multi_az = local.db_multi_az
  # `terraform destroy` now takes a final snapshot instead of discarding the
  # data. (This was `skip_final_snapshot = true` until the 2026-11 data review:
  # an evaluation convenience that made a mistyped destroy unrecoverable.)
  skip_final_snapshot       = var.db_skip_final_snapshot
  final_snapshot_identifier = var.db_skip_final_snapshot ? null : "${local.name}-pg-final"
  deletion_protection       = local.db_deletion_protection

  # ADR 1201 D1b — the production tier refuses a setting below its targets,
  # the same way the app refuses a contradictory OPENWOP_RECOVERY_TIER.
  lifecycle {
    precondition {
      condition     = var.recovery_tier != "production" || (local.db_multi_az && local.db_backup_retention_days >= 30 && local.db_deletion_protection)
      error_message = "recovery_tier = production needs db_multi_az = true, db_backup_retention_days >= 30 and db_deletion_protection = true. Unset them to take the tier's values, or use recovery_tier = small-team."
    }
    precondition {
      condition     = local.db_backup_retention_days >= 7
      error_message = "Every recovery tier keeps at least 7 days of backups (ADR 1201 D2): db_backup_retention_days below 7 breaks the small-team target, and 0 turns backups off."
    }
  }

  tags = local.tags
}

# ── Recovery tier (ADR 1201) ─────────────────────────────────────────────────
locals {
  recovery_production      = var.recovery_tier == "production"
  db_backup_retention_days = var.db_backup_retention_days != null ? var.db_backup_retention_days : (local.recovery_production ? 30 : 7)
  db_multi_az              = var.db_multi_az != null ? var.db_multi_az : local.recovery_production
  db_deletion_protection   = var.db_deletion_protection != null ? var.db_deletion_protection : true
}

# ── ALB ──────────────────────────────────────────────────────────────────────
resource "aws_security_group" "alb" {
  name   = "${local.name}-alb"
  vpc_id = data.aws_vpc.default.id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = local.tags
}

resource "aws_lb" "app" {
  name               = "${local.name}-alb"
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = data.aws_subnets.default.ids
  # SSE correctness: do NOT enable response buffering. The ALB streams by
  # default; keep the idle timeout long enough for live run streams.
  idle_timeout = 4000
  tags         = local.tags
}

resource "aws_lb_target_group" "app" {
  name        = "${local.name}-tg"
  port        = 8080
  protocol    = "HTTP"
  vpc_id      = data.aws_vpc.default.id
  target_type = "ip"
  health_check {
    path     = "/readiness"
    matcher  = "200"
    interval = 30
    timeout  = 5
  }
  tags = local.tags
}

resource "aws_lb_listener" "https" {
  count             = var.acm_certificate_arn == "" ? 0 : 1
  load_balancer_arn = aws_lb.app.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.acm_certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }
}

# HTTP listener: forwards directly when no ACM cert is supplied (dev), else
# redirects to HTTPS.
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.app.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = var.acm_certificate_arn == "" ? "forward" : "redirect"
    target_group_arn = var.acm_certificate_arn == "" ? aws_lb_target_group.app.arn : null
    dynamic "redirect" {
      for_each = var.acm_certificate_arn == "" ? [] : [1]
      content {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

# ── ECS Fargate service ──────────────────────────────────────────────────────
resource "aws_security_group" "app" {
  name   = "${local.name}-app"
  vpc_id = data.aws_vpc.default.id
  ingress {
    from_port       = 8080
    to_port         = 8080
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = local.tags
}

resource "aws_ecs_cluster" "app" {
  name = local.name
  tags = local.tags
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${local.name}"
  retention_in_days = 14
  tags              = local.tags
}

# Execution role — pulls the image + reads secrets at task launch.
resource "aws_iam_role" "execution" {
  name               = "${local.name}-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  name = "${local.name}-exec-secrets"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = concat([aws_secretsmanager_secret.session.arn, aws_secretsmanager_secret.storage_dsn.arn], aws_secretsmanager_secret.alerts_token[*].arn, aws_secretsmanager_secret.blob_secret_key[*].arn, aws_secretsmanager_secret.byok_local_key[*].arn)
    }]
  })
}

# Task role — the running container; needs KMS encrypt/decrypt for BYOK.
resource "aws_iam_role" "task" {
  name               = "${local.name}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy" "task_kms" {
  name = "${local.name}-task-kms"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["kms:Encrypt", "kms:Decrypt"]
      Resource = [aws_kms_key.byok.arn]
    }]
  })
}

data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_ecs_task_definition" "app" {
  family                   = local.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name      = "backend"
    image     = var.image
    essential = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment = concat([
      { name = "NODE_ENV", value = "production" },
      { name = "PORT", value = "8080" },
      { name = "OPENWOP_DEPLOY_POSTURE", value = var.deploy_posture },
      # ADR 1201 — the tier this stack was provisioned at. RDS keeps point-in-time
      # recovery whenever backups are on, which every tier requires.
      { name = "OPENWOP_RECOVERY_TIER", value = var.recovery_tier },
      { name = "OPENWOP_RECOVERY_PITR", value = "true" },
      { name = "OPENWOP_COOKIE_SECURE", value = "true" },
      { name = "OPENWOP_SURFACE_BACKEND", value = "durable" },
      { name = "OPENWOP_BYOK_KMS_KEY", value = "aws-kms:${aws_kms_key.byok.arn}" },
      { name = "OPENWOP_CORS_ORIGINS", value = var.cors_origins },
      ],
      # ADR 1242 — declared only when alerts.tf creates the delivery.
      var.enable_alerts ? [{ name = "OPENWOP_ALERT_DELIVERY", value = "cloudwatch" }] : [],
      # ADR 1219 D8 — declared only when blob.tf creates the bucket.
      var.enable_blob_storage ? [
        { name = "OPENWOP_SURFACE_BLOB", value = "s3" },
        { name = "OPENWOP_BLOB_S3_BUCKET", value = aws_s3_bucket.blob[0].bucket },
        { name = "OPENWOP_BLOB_S3_REGION", value = var.region },
        { name = "OPENWOP_BLOB_S3_ACCESS_KEY_ID", value = aws_iam_access_key.blob[0].id },
      ] : [],
    )
    secrets = concat([
      { name = "OPENWOP_SESSION_SECRET", valueFrom = aws_secretsmanager_secret.session.arn },
      { name = "OPENWOP_STORAGE_DSN", valueFrom = aws_secretsmanager_secret.storage_dsn.arn },
      ],
      [for s in aws_secretsmanager_secret.alerts_token : { name = "OPENWOP_ALERTS_TOKEN", valueFrom = s.arn }],
      [for s in aws_secretsmanager_secret.byok_local_key : { name = "OPENWOP_BYOK_ENCRYPTION_KEY", valueFrom = s.arn }],
      [for s in aws_secretsmanager_secret.blob_secret_key : { name = "OPENWOP_BLOB_S3_SECRET_ACCESS_KEY", valueFrom = s.arn }],
    )
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.app.name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "backend"
      }
    }
  }])

  tags = local.tags
}

resource "aws_ecs_service" "app" {
  name            = local.name
  cluster         = aws_ecs_cluster.app.id
  task_definition = aws_ecs_task_definition.app.arn
  desired_count   = var.desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = data.aws_subnets.default.ids
    security_groups  = [aws_security_group.app.id]
    # CC-5: public IP is for the default-VPC eval path (no NAT). For production,
    # use private subnets + a NAT gateway and set this to false.
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = "backend"
    container_port   = 8080
  }

  depends_on = [aws_lb_listener.http]
  tags       = local.tags
}
