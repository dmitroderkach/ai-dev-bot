# The `Errors` metric of the dev worker (docs/DEV_WORKER.md, "Failures"): every final failure of an external call is a
# JSON log line in the CloudWatch embedded metric format (scripts/dev-worker/src/core/Metrics.ts). Lambda extracts it by
# itself (the fast lane); the ECS worker's awslogs driver does not, so this filter turns the worker's lines into the
# same metric (namespace DevWorker, dimensions Project / Process / Service). Not part of the gate: a gated apply may
# change it (project_apply allows logs:* on the project's log groups).
#
# Alarms on the metric are not here yet: they need cloudwatch:PutMetricAlarm and an SNS topic in project_apply, a gate
# change the owner applies locally (a later PR).

resource "aws_cloudwatch_log_metric_filter" "dev_worker_errors" {
  count          = var.error_metric_filter_enabled ? 1 : 0
  name           = "${local.name_prefix}-dev-worker-errors"
  log_group_name = aws_cloudwatch_log_group.dev_worker.name
  pattern        = "{ $.Errors = 1 }"

  metric_transformation {
    namespace = "DevWorker"
    name      = "Errors"
    value     = "1"
    unit      = "Count"
    dimensions = {
      Project = "$.Project"
      Process = "$.Process"
      Service = "$.Service"
    }
  }
}
