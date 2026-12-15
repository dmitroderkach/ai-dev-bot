# Alarms (docs/DEV_WORKER.md, "Failures"): CloudWatch alarms on the dev worker's failures and on the gate Lambdas'
# crashes, delivered through an SNS topic to dev-bot, which says one plain-words line in the owner's chat language
# ("🚨 Alarm: <what it watches> (triggered)", "✅ … (cleared)" after an ALARM only; the words per alarm name in
# lambda/gate_messages.py, alarm.*, the descriptions below for any other alarm and for the AWS console).
#
# - DevWorker/Errors (scripts/dev-worker/src/core/Metrics.ts): every final failure of an external call, a log line in
#   CloudWatch's embedded metric format that CloudWatch turns into the metric by itself (the ECS worker's log group as
#   the fast lane's Lambda; a log metric filter on top counted each failure twice, 2026-12-06), dimensions Project (NAME_PREFIX) / Process (PROCESS_NAME) / Service. The Service values are open-ended, so the
#   alarm sums them with a Metrics Insights query for this project's process.
# - AWS/Lambda Errors of dev-bot, dev-ops and the fast lane: their handlers catch what they expect, so any error there is
#   a crash or a timeout.
#
# The topic, its subscription and the alarms are not part of the gate (a gated apply may change them: project_apply,
# statements ProjectAlarms / ProjectAlarmTopics); the permission for the topic to invoke dev-bot is (the boundary keeps
# every permission of dev-bot to the owner). dev-bot trusts no notification's text: it says the line only when the alarm
# itself (DescribeAlarms) is in that state, with the alarm's own description. An alarm of dev-bot itself reaches the
# chat only while dev-bot still answers SNS.

locals {
  alarm_topic_name  = "${local.name_prefix}-alarms"
  alarm_topic_arn   = "arn:aws:sns:${var.aws_region}:${data.aws_caller_identity.current.account_id}:${local.alarm_topic_name}"
  alarm_name_prefix = "${local.name_prefix}-"

  # The PROCESS_NAME dimension of each lane (the worker's container, the fast lane's function)
  worker_process_name    = "worker"
  fast_lane_process_name = "fast-lane"

  # Thresholds: one evaluation window; a datapoint at or above the threshold in it raises the alarm. Checked against
  # a week of data (docs/DEV_WORKER.md, "Failures"): the process threshold set while every worker failure was counted
  # twice is one lower now that each counts once
  alarm_period_seconds = 600
  # Final failures of external calls of one process within the window (each already retried by its client)
  process_errors_threshold = 4
  # Unhandled errors of a Lambda within the window (a crash or a timeout)
  lambda_errors_threshold = 1

  alarm_period_minutes = local.alarm_period_seconds / 60

  # Process → what the owner reads
  process_error_alarms = var.alarms_enabled ? {
    (local.worker_process_name)    = "the worker"
    (local.fast_lane_process_name) = "the fast lane"
  } : {}

  lambda_error_alarms = var.alarms_enabled ? {
    "dev-bot" = {
      function = aws_lambda_function.dev_bot.function_name
      # With the Hetzner backend dev-bot also drives the servers through the Hetzner API: its failures (a 503) count
      words = var.worker_backend == "hetzner" ? "dev-bot (the Telegram webhook, the gate's buttons, the schedule, the worker's Hetzner servers) fails or runs out of time, also when the Hetzner API fails (e.g. 503)" : "dev-bot (the Telegram webhook, the gate's buttons, the schedule) fails or runs out of time"
    }
    "dev-ops" = {
      function = aws_lambda_function.dev_ops.function_name
      words    = "dev-ops (the worker's gate requests) fails or runs out of time"
    }
    "fast-lane" = {
      function = local.fast_lane_function
      words    = "the fast lane fails or runs out of time"
    }
  } : {}
}

# Not encrypted with KMS: CloudWatch cannot publish to a topic under the AWS managed key, and the notifications carry no
# secrets (alarm names and states)
resource "aws_sns_topic" "alarms" {
  count = var.alarms_enabled ? 1 : 0
  name  = local.alarm_topic_name

  # Only this project's CloudWatch alarms publish here (the account's own principals still need sns:Publish in their
  # policies)
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "ProjectAlarms"
      Effect    = "Allow"
      Principal = { Service = "cloudwatch.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = local.alarm_topic_arn
      Condition = {
        ArnLike      = { "aws:SourceArn" = "arn:aws:cloudwatch:${var.aws_region}:${data.aws_caller_identity.current.account_id}:alarm:${local.alarm_name_prefix}*" }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_sns_topic_subscription" "alarms_dev_bot" {
  count     = var.alarms_enabled ? 1 : 0
  topic_arn = aws_sns_topic.alarms[0].arn
  protocol  = "lambda"
  endpoint  = aws_lambda_function.dev_bot.arn
}

# Part of the gate (dev_worker_ops.tf gate_addresses): applied by the owner locally
resource "aws_lambda_permission" "dev_bot_alarms" {
  count         = var.alarms_enabled ? 1 : 0
  statement_id  = "AllowExecutionFromAlarmTopic"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.dev_bot.function_name
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.alarms[0].arn
}

resource "aws_cloudwatch_metric_alarm" "process_errors" {
  for_each = local.process_error_alarms

  alarm_name          = "${local.alarm_name_prefix}${each.key}-errors"
  alarm_description   = "${each.value}: at least ${local.process_errors_threshold} failed external calls in ${local.alarm_period_minutes} min"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  threshold           = local.process_errors_threshold
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms[0].arn]
  ok_actions          = [aws_sns_topic.alarms[0].arn]

  metric_query {
    id          = "errors"
    expression  = "SELECT SUM(Errors) FROM SCHEMA(DevWorker, Process, Project, Service) WHERE Project = '${local.name_prefix}' AND Process = '${each.key}'"
    period      = local.alarm_period_seconds
    return_data = true
  }
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each = local.lambda_error_alarms

  alarm_name          = "${local.alarm_name_prefix}${each.key}-lambda-errors"
  alarm_description   = each.value.words
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  threshold           = local.lambda_errors_threshold
  treat_missing_data  = "notBreaching"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = local.alarm_period_seconds
  dimensions          = { FunctionName = each.value.function }
  alarm_actions       = [aws_sns_topic.alarms[0].arn]
  ok_actions          = [aws_sns_topic.alarms[0].arn]
}
