# Platform alerts for the aws deploy pack (ADR 1242 D6, P6). OFF by default:
# nothing here is created unless `enable_alerts = true`.
#
# What it creates when enabled:
#   - the alerts token (random, in Secrets Manager), set on the task as
#     OPENWOP_ALERTS_TOKEN, with OPENWOP_ALERT_DELIVERY=cloudwatch;
#   - the pass driver: an EventBridge rule every 15 minutes calling an API
#     destination, POST <backend>/host/openwop-app/data-health/alerts/evaluate
#     with the token;
#   - metric filters on the app's log group: app_alert lines that are not
#     resolved (one metric per severity: CloudWatch alarms cannot sum across a
#     dimension), the evaluator heartbeat, and tenant_scope_refused with NO
#     dimensions (its `path` can carry ids);
#   - an SNS topic with one email subscription (confirm it from the inbox);
#   - four alarms: page lines > 0, ticket lines > 0, heartbeat missing for 45
#     minutes, and SLO A1 (ALB 5xx share).
#
# Spend: within the CloudWatch and EventBridge free tiers for this handful of
# alarms and one rule a quarter-hour. NOT verified by a run (ADR 1242 D6 table).
# Not validated by terraform in CI either: run `terraform validate` and
# `terraform plan` before you apply.

variable "enable_alerts" {
  type        = bool
  default     = false
  description = "ADR 1242 — create the alert pass driver, metric filters, alarms and email topic."
}

variable "alert_email" {
  type        = string
  default     = ""
  description = "Where alerts are emailed (SNS subscription). Required when enable_alerts is true."
  validation {
    condition     = !var.enable_alerts || length(var.alert_email) > 3
    error_message = "alert_email is required when enable_alerts is true."
  }
}

variable "alerts_target_url" {
  type        = string
  default     = ""
  description = "The backend's public HTTPS base URL (your domain on the ALB's certificate). EventBridge API destinations accept HTTPS only. Required when enable_alerts is true."
  validation {
    condition     = !var.enable_alerts || startswith(var.alerts_target_url, "https://")
    error_message = "alerts_target_url must be an https:// URL when enable_alerts is true."
  }
}

locals {
  alerts = var.enable_alerts ? 1 : 0
  # ADR 1242 D9 item 7 — the parity test reads these as text. a1_objective must
  # equal SLO_CATALOG's A1 objective (ratio_min).
  alert_msg     = "app_alert"
  heartbeat_msg = "app_alert_heartbeat"
  refused_msg   = "tenant_scope_refused"
  a1_objective  = 0.995
  alert_ns      = "openwop/${local.name}"
}

# ── the token ─────────────────────────────────────────────────────────────────
resource "random_password" "alerts_token" {
  count   = local.alerts
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "alerts_token" {
  count = local.alerts
  name  = "${local.name}-alerts-token"
  tags  = local.tags
}

resource "aws_secretsmanager_secret_version" "alerts_token" {
  count         = local.alerts
  secret_id     = aws_secretsmanager_secret.alerts_token[0].id
  secret_string = random_password.alerts_token[0].result
}

# ── the pass driver ───────────────────────────────────────────────────────────
resource "aws_cloudwatch_event_connection" "alerts" {
  count              = local.alerts
  name               = "${local.name}-alerts"
  authorization_type = "API_KEY"
  auth_parameters {
    api_key {
      key   = "Authorization"
      value = "Bearer ${random_password.alerts_token[0].result}"
    }
  }
}

resource "aws_cloudwatch_event_api_destination" "alerts_evaluate" {
  count                            = local.alerts
  name                             = "${local.name}-alerts-evaluate"
  invocation_endpoint              = "${trimsuffix(var.alerts_target_url, "/")}/host/openwop-app/data-health/alerts/evaluate"
  http_method                      = "POST"
  invocation_rate_limit_per_second = 1
  connection_arn                   = aws_cloudwatch_event_connection.alerts[0].arn
}

resource "aws_cloudwatch_event_rule" "alerts_pass" {
  count               = local.alerts
  name                = "${local.name}-alerts-pass"
  schedule_expression = "rate(15 minutes)"
  tags                = local.tags
}

data "aws_iam_policy_document" "events_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "alerts_events" {
  count              = local.alerts
  name               = "${local.name}-alerts-events"
  assume_role_policy = data.aws_iam_policy_document.events_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy" "alerts_events" {
  count = local.alerts
  name  = "${local.name}-alerts-invoke"
  role  = aws_iam_role.alerts_events[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["events:InvokeApiDestination"]
      Resource = [aws_cloudwatch_event_api_destination.alerts_evaluate[0].arn]
    }]
  })
}

resource "aws_cloudwatch_event_target" "alerts_pass" {
  count     = local.alerts
  rule      = aws_cloudwatch_event_rule.alerts_pass[0].name
  target_id = "evaluate"
  arn       = aws_cloudwatch_event_api_destination.alerts_evaluate[0].arn
  role_arn  = aws_iam_role.alerts_events[0].arn
  input     = "{}"
  http_target {
    header_parameters = { "OpenWOP-Version" = "2" }
  }
}

# ── metric filters ────────────────────────────────────────────────────────────
resource "aws_cloudwatch_log_metric_filter" "app_alert" {
  for_each       = var.enable_alerts ? toset(["page", "ticket"]) : toset([])
  name           = "${local.name}-app-alert-${each.key}"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"${local.alert_msg}\" && $.state != \"resolved\" && $.alertSeverity = \"${each.key}\" }"
  metric_transformation {
    name      = "app_alert_${each.key}"
    namespace = local.alert_ns
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "heartbeat" {
  count          = local.alerts
  name           = "${local.name}-app-alert-heartbeat"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"${local.heartbeat_msg}\" }"
  metric_transformation {
    name      = "app_alert_heartbeat"
    namespace = local.alert_ns
    value     = "1"
    unit      = "Count"
  }
}

# No dimensions on purpose (ADR 1242 D6): the line's path can carry ids.
resource "aws_cloudwatch_log_metric_filter" "tenant_scope_refused" {
  count          = local.alerts
  name           = "${local.name}-tenant-scope-refused"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"${local.refused_msg}\" }"
  metric_transformation {
    name      = "tenant_scope_refused"
    namespace = local.alert_ns
    value     = "1"
    unit      = "Count"
  }
}

# ── delivery ──────────────────────────────────────────────────────────────────
resource "aws_sns_topic" "alerts" {
  count = local.alerts
  name  = "${local.name}-data-alerts"
  tags  = local.tags
}

resource "aws_sns_topic_subscription" "alerts_email" {
  count     = local.alerts
  topic_arn = aws_sns_topic.alerts[0].arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# ── alarms ────────────────────────────────────────────────────────────────────
resource "aws_cloudwatch_metric_alarm" "app_alert" {
  for_each            = aws_cloudwatch_log_metric_filter.app_alert
  alarm_name          = "${local.name}-data-alert-${each.key}"
  alarm_description   = "A Data Health signal at severity ${each.key} is firing. The app's app_alert log line names it; see docs/runbooks/data-alerts.md."
  namespace           = local.alert_ns
  metric_name         = "app_alert_${each.key}"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
  tags                = local.tags
}

resource "aws_cloudwatch_metric_alarm" "evaluator_silent" {
  count               = local.alerts
  alarm_name          = "${local.name}-data-evaluator-silent"
  alarm_description   = "No evaluator heartbeat for 45 minutes: the alert pass is not running, so no other data alert can fire. See 'data evaluator silent' in docs/runbooks/data-alerts.md."
  namespace           = local.alert_ns
  metric_name         = "app_alert_heartbeat"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 3
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
  tags                = local.tags
}

resource "aws_cloudwatch_metric_alarm" "a1_availability" {
  count               = local.alerts
  alarm_name          = "${local.name}-a1-http-availability"
  alarm_description   = "SLO A1: more than ${1 - local.a1_objective} of requests answered 5xx over 15 minutes. See docs/runbooks/slo-alerts.md."
  comparison_operator = "GreaterThanThreshold"
  threshold           = 1 - local.a1_objective
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
  tags                = local.tags

  metric_query {
    id          = "share"
    expression  = "IF(total > 0, errors / total, 0)"
    label       = "5xx share"
    return_data = true
  }
  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = { LoadBalancer = aws_lb.app.arn_suffix }
      period      = 900
      stat        = "Sum"
    }
  }
  metric_query {
    id = "total"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = { LoadBalancer = aws_lb.app.arn_suffix }
      period      = 900
      stat        = "Sum"
    }
  }
}
