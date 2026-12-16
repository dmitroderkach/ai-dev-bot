# Scheduled workflows (docs/ONCALL.md): EventBridge Scheduler starts the daily on-call (oncall_workflow) and the weekly
# Claude Code update (claude-code-update.yml) through workflow_dispatch with the automation GitHub App; the same Lambda
# runs the template update flow (docs/TEMPLATE_UPDATES.md). GitHub's own
# `schedule` trigger started runs hours late and stopped for good once GitHub disabled the schedule of a public
# repository after 60 days without activity.

data "aws_secretsmanager_secret" "github_app_private_key" {
  name = local.automation_app_key_secret_name
}

locals {
  # The template version this module was applied from: the ref of its git source in the root configuration's module
  # manifest (terraform init writes .terraform/modules/modules.json; this module's entry has Dir = path.module), so an
  # rc pin reads as vX.Y.Z-rc.N. The scheduler sees from it that a merged template update is applied: its environment
  # changes with the apply (tf-apply's, which gets the manifest in its bundle, or the owner's local one). Empty for a
  # local source (the template's own stack) or without the manifest. The module's other readers: the fast lane's
  # PLATFORM_VERSION (fast_lane.tf: the pinned status's platform version).
  module_manifest = "${path.root}/.terraform/modules/modules.json"
  module_source   = fileexists(local.module_manifest) ? try([for m in jsondecode(file(local.module_manifest)).Modules : m.Source if m.Dir == path.module][0], "") : ""
  module_version  = try(regex("[?&]ref=(v[0-9]+\\.[0-9]+\\.[0-9]+(?:-rc\\.[0-9]+)?)$", local.module_source)[0], "")
  # The files whose template pins the update PR moves (the scheduler), dev-ops and template-apply check: the project's
  # list (or the module source's file) and, with the daily on-call, its workflow, which calls the template's agent run by
  # the template's tag (docs/ONCALL.md). That one comes with the module, so a project gets it with the template update
  # itself, not with a change of its own (template_update_files is a gate input: dev-ops and template-apply read it). A
  # workflow without template pins stays out of every update PR
  oncall_workflow_file = var.oncall_enabled && trimspace(var.oncall_workflow) != "" ? ".github/workflows/${trimspace(var.oncall_workflow)}" : ""
  template_update_files = distinct(concat(
    length(var.template_update_files) > 0 ? var.template_update_files : [var.template_source_file],
    compact([local.oncall_workflow_file]),
  ))
}

# The handler and the gate Lambdas' shared modules (lambda/gate_common.py, lambda/gate_messages.py: the chat phrases)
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

  source {
    content  = file("${path.module}/lambda/gate_messages.py")
    filename = "gate_messages.py"
  }

  source {
    content  = file("${path.module}/lambda/template_pins.py")
    filename = "template_pins.py"
  }

  # The checks of a commit, also where the check-runs API is closed (a private repository)
  source {
    content  = file("${path.module}/lambda/github_checks.py")
    filename = "github_checks.py"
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
  # The template update makes a dozen GitHub calls and may wait for a dev-ops request (up to 30 s)
  timeout = 120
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
      TEMPLATE_UPDATE_FILES             = join(",", local.template_update_files)
      TEMPLATE_UPDATE_PRERELEASES       = var.template_update_prereleases ? "true" : "false"
      CI_CHECKS_REQUIRED                = var.ci_checks_required ? "true" : "false"
      # The template update flow (docs/TEMPLATE_UPDATES.md, "The flow in the chat"): its record, the owner's chat (bot
      # token and chat id of the on-call secret), the one request it asks dev-ops for, the applied version
      STATE_BUCKET      = aws_s3_bucket.dev_worker_state.bucket
      ONCALL_SECRET_ARN = data.aws_secretsmanager_secret.oncall.arn
      DEV_OPS_FUNCTION  = aws_lambda_function.dev_ops.function_name
      MODULE_VERSION    = local.module_version
      # What the worker image and the bot last ran from (published/*.json): the update PR says which steps run; the
      # owner's decisions under the follow-up requests (gate/<id>.decision.json)
      OPS_BUCKET = aws_s3_bucket.dev_ops.bucket
      # Follow-ups of an apply that did not publish (lambda/oncall_schedule.py, Followups): never while template-apply
      # runs; empty (template updates off): no follow-ups
      TEMPLATE_APPLY_PROJECT = local.template_apply_enabled ? local.template_apply_project : ""
      # After an apply: the fast lane redraws the pinned status with the new platform version (its refresh_status)
      FAST_LANE_FUNCTION = local.fast_lane_function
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
    Statement = concat([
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
      },
      {
        # Template update flow: the bot token and chat id for its messages, github_read_token for check runs (the same
        # reads as dev-ops). Messages go straight to the chat, not through dev-ops: the worker may invoke dev-ops, so a
        # "notify" action there would let it post anything as the gate
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      },
      {
        # Template update flow: the update request (dev-ops only sends requests; the owner's ✅ acts)
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.dev_ops.arn
      },
      {
        # Template update flow: its record in the worker's state bucket (no ListBucket: a missing record reads as
        # AccessDenied, which the Lambda takes as missing; its first write is conditional, If-None-Match)
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/template-update.json"
      },
      {
        # Follow-ups of an apply that did not publish: their record (what was planned and asked for the applied
        # version), next to the update flow's
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/template-followups.json"
      },
      {
        # Follow-ups: the owner's decision under each of their requests (written by dev-bot; the next request waits
        # for it), read only
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate/*.decision.json"
      },
      {
        # Template update flow: what the worker image and the bot last ran from (published/*.json in the ops bucket,
        # written by image-publish and telegram-setup; the project's boundary keeps that bucket read-only)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/published/*"
      },
      {
        # Template update flow: the owner's chat language (/language: the worker's settings file), read only
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/settings.json"
      },
      {
        # The pinned status after an apply: the platform version it shows (the status record, read only), and the
        # fast lane's refresh_status that redraws it with the applied one (lambda/oncall_schedule.py,
        # refresh_status_versions)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/status.json"
      },
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.fast_lane.arn
      }
      ],
      # Follow-ups: whether template-apply runs (it publishes and sets the bot up itself), read only; the name, not the
      # resource (a gate resource)
      local.template_apply_enabled ? [{
        Effect   = "Allow"
        Action   = ["codebuild:ListBuildsForProject", "codebuild:BatchGetBuilds"]
        Resource = "arn:aws:codebuild:${var.aws_region}:${local.account_id}:project/${local.template_apply_project}"
    }] : [])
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

# Template updates (docs/TEMPLATE_UPDATES.md): the same Lambda checks the template's published releases, opens or
# updates one PR moving the project's template pins and, once its checks are green, asks dev-ops for the one update
# request (template-apply does the rest on the owner's ✅). Opt-in per project (template_update_enabled).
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

    # Every minute by default (template_update_schedule): a failed check is simply retried by the next run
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
