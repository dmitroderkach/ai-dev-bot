# Scheduled workflows (docs/ONCALL.md): EventBridge Scheduler starts the daily on-call (oncall_workflow) and the weekly
# Claude Code update (claude-code-update.yml) through workflow_dispatch with the automation GitHub App; the same Lambda
# opens the template update PR (docs/TEMPLATE_UPDATES.md). GitHub's own
# `schedule` trigger started runs hours late and stopped for good once GitHub disabled the schedule of a public
# repository after 60 days without activity.

data "aws_secretsmanager_secret" "github_app_private_key" {
  name = local.automation_app_key_secret_name
}

# The handler and the gate Lambdas' shared module (lambda/gate_common.py)
data "archive_file" "oncall_schedule" {
  type             = "zip"
  output_path      = "${path.module}/lambda/oncall_schedule.zip"
  output_file_mode = "0666"

  source {
    content  = file("${path.module}/lambda/oncall_schedule.py")
    filename = "oncall_schedule.py"
  }

  source {
    content  = file("${path.module}/lambda/gate_common.py")
    filename = "gate_common.py"
  }
}

resource "aws_lambda_function" "oncall_schedule" {
  function_name    = "${local.name_prefix}-oncall-schedule"
  role             = aws_iam_role.oncall_schedule_lambda.arn
  runtime          = "python3.12"
  architectures    = ["x86_64"]
  handler          = "oncall_schedule.schedule_handler"
  filename         = data.archive_file.oncall_schedule.output_path
  source_code_hash = data.archive_file.oncall_schedule.output_base64sha256
  # The template update makes a dozen GitHub calls
  timeout = 60
  layers  = [aws_lambda_layer_version.lambda_deps.arn]

  environment {
    variables = {
      GITHUB_OWNER                      = var.github_owner
      GITHUB_REPO                       = var.github_repo
      GITHUB_APP_ID                     = var.automation_github_app_id
      GITHUB_APP_INSTALLATION_ID        = var.automation_github_app_installation_id
      GITHUB_APP_PRIVATE_KEY_SECRET_ARN = data.aws_secretsmanager_secret.github_app_private_key.arn
      SCHEDULED_WORKFLOW                = var.oncall_workflow
      SCHEDULED_REF                     = var.oncall_branch
      TEMPLATE_REPOSITORY               = var.template_repository
      TEMPLATE_UPDATE_FILES             = join(",", length(var.template_update_files) > 0 ? var.template_update_files : [var.template_source_file])
    }
  }
}

resource "aws_iam_role" "oncall_schedule_lambda" {
  name = "${local.name_prefix}-oncall-schedule-lambda-role"
  # Changeable by a gated apply of the dev worker (dev_worker_ops.tf), which needs the boundary on every role it changes
  permissions_boundary = aws_iam_policy.project_boundary.arn

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "oncall_schedule_lambda" {
  name = "${local.name_prefix}-oncall-schedule-lambda-policy"
  role = aws_iam_role.oncall_schedule_lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "*"
      },
      {
        # The automation App key: an installation token with Actions: write starts the workflow; Contents and Pull
        # requests: write open the template update PR
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.github_app_private_key.arn
      }
    ]
  })
}

resource "aws_iam_role" "oncall_scheduler" {
  name = "${local.name_prefix}-oncall-scheduler-role"
  # Changeable by a gated apply of the dev worker (dev_worker_ops.tf), which needs the boundary on every role it changes
  permissions_boundary = aws_iam_policy.project_boundary.arn

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "oncall_scheduler" {
  name = "${local.name_prefix}-oncall-scheduler-policy"
  role = aws_iam_role.oncall_scheduler.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_function.oncall_schedule.arn
    }]
  })
}

resource "aws_scheduler_schedule" "oncall" {
  count = var.oncall_enabled ? 1 : 0
  name  = "${local.name_prefix}-oncall-daily"

  schedule_expression          = var.oncall_schedule
  schedule_expression_timezone = var.oncall_schedule_timezone

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.oncall_schedule.arn
    role_arn = aws_iam_role.oncall_scheduler.arn

    retry_policy {
      maximum_retry_attempts       = 3
      maximum_event_age_in_seconds = 3600
    }
  }
}

# Template updates (docs/TEMPLATE_UPDATES.md): the same Lambda checks the template's published releases and opens or
# updates one PR moving the project's template pins. Opt-in per project (template_update_enabled).
resource "aws_scheduler_schedule" "template_update" {
  count = var.template_update_enabled ? 1 : 0
  name  = "${local.name_prefix}-template-update"

  schedule_expression          = var.template_update_schedule
  schedule_expression_timezone = var.oncall_schedule_timezone

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.oncall_schedule.arn
    role_arn = aws_iam_role.oncall_scheduler.arn
    input    = jsonencode({ action = "template_update" })

    # Hourly: a failed check is simply retried by the next run
    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 3600
    }
  }

  lifecycle {
    precondition {
      condition     = var.template_repository != ""
      error_message = "template_update_enabled needs template_repository (owner/name of the template)."
    }
  }
}

# Weekly Claude Code update (docs/ONCALL.md, "Claude Code updates"): the same Lambda dispatches claude-code-update.yml,
# which tries the newest Claude Code / Agent SDK and opens a PR (or reports what broke).
resource "aws_scheduler_schedule" "claude_code_update" {
  count = var.claude_code_update_enabled ? 1 : 0
  name  = "${local.name_prefix}-claude-code-update-weekly"
  # Paused: kept but not fired (a project whose Claude Code updates now come from the template's releases)
  state = var.claude_code_update_paused ? "DISABLED" : "ENABLED"

  schedule_expression          = var.claude_code_update_schedule
  schedule_expression_timezone = var.oncall_schedule_timezone

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.oncall_schedule.arn
    role_arn = aws_iam_role.oncall_scheduler.arn
    input    = jsonencode({ workflow = "claude-code-update.yml" })

    retry_policy {
      maximum_retry_attempts       = 3
      maximum_event_age_in_seconds = 3600
    }
  }
}
