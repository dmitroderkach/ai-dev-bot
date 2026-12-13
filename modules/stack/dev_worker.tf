# Dev worker (docs/DEV_WORKER.md): Claude Code on an on-demand ECS task, started / stopped and talked to from the
# project's Telegram chat through the dev-bot Lambda. Own ECS cluster; its tasks run in a public subnet with a public IP
# (the module's network, or the project's: create_network).

locals {
  # JSON: github_app_id, github_app_installation_id, github_app_private_key (the worker's own GitHub App, this repository
  # only), google_tts_api_key, telegram_webhook_secret (the setup-telegram CLI (scripts/dev-worker/src/cli/setup-telegram.ts))
  dev_worker_secret_name = var.dev_worker_secret_name != "" ? var.dev_worker_secret_name : "${var.project_name}-dev-worker"
  dev_worker_container   = "dev-worker"
  # The task definitions' ARNs (family, no revision) built from names, never read from the resources: a worker change
  # (any environment variable) replaces a task definition, and an ARN taken from it would make dev-bot's policy and
  # environment "known after apply", so the plan would touch the gate and need the owner's local apply
  dev_worker_task_family         = "${local.name_prefix}-dev-worker"
  dev_worker_task_definition_arn = "arn:aws:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task-definition/${local.dev_worker_task_family}"
}

data "aws_secretsmanager_secret" "dev_worker" {
  name = local.dev_worker_secret_name
}

resource "aws_ecs_cluster" "dev_worker" {
  name = "${local.name_prefix}-dev-worker"
}

resource "aws_ecr_repository" "dev_worker" {
  name                 = "${local.name_prefix}-dev-worker"
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "dev_worker" {
  repository = aws_ecr_repository.dev_worker.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 3 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 3
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_cloudwatch_log_group" "dev_worker" {
  name              = "/ecs/${local.name_prefix}-dev-worker"
  retention_in_days = 14
}

# Session transcripts (transcripts/), working copy snapshot, session id and settings, background task records (state/),
# plans of plan mode (plans/), Claude Code's memory (memory/): kept for good. Subagent transcripts and tool results
# (claude/) and voice uploads (inbox/) are temporary and expire a week after they were written; so do the on-call
# agent's transcripts (oncall/, written by the on-call runner; docs/ONCALL.md, "Agent isolation"), after two weeks.
resource "aws_s3_bucket" "dev_worker_state" {
  bucket = "${local.name_prefix}-dev-worker-state-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket_public_access_block" "dev_worker_state" {
  bucket                  = aws_s3_bucket.dev_worker_state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dev_worker_state" {
  bucket = aws_s3_bucket.dev_worker_state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Versioning: a deleted or overwritten object (a memory file, a plan, a transcript trimmed by Claude Code) can be
# restored from its previous version for a while; how long per prefix: var.dev_worker_state_noncurrent_days.
resource "aws_s3_bucket_versioning" "dev_worker_state" {
  bucket = aws_s3_bucket.dev_worker_state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "dev_worker_state" {
  bucket = aws_s3_bucket.dev_worker_state.id
  # Rules on noncurrent versions need versioning on first
  depends_on = [aws_s3_bucket_versioning.dev_worker_state]

  # One rule per prefix (S3 lifecycle filters cannot exclude a prefix): previous versions expire after the prefix's
  # days; the temporary prefixes (claude/, inbox/) also expire themselves a week after they were written, the on-call
  # agent's transcripts (oncall/) after var.oncall_transcript_retention_days.
  dynamic "rule" {
    for_each = var.dev_worker_state_noncurrent_days
    content {
      id     = "${rule.key}-versions"
      status = "Enabled"
      filter {
        prefix = "${rule.key}/"
      }
      dynamic "expiration" {
        for_each = contains(["claude", "inbox"], rule.key) ? [var.dev_worker_state_retention_days] : rule.key == "oncall" ? [var.oncall_transcript_retention_days] : []
        content {
          days = expiration.value
        }
      }
      noncurrent_version_expiration {
        noncurrent_days = rule.value
      }
    }
  }

  # Delete markers left alone once their object's previous versions have expired
  rule {
    id     = "expired-delete-markers"
    status = "Enabled"
    filter {}
    expiration {
      expired_object_delete_marker = true
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# The owner's messages in order; kept while the worker starts (the worker skips ones sent before its /up).
resource "aws_sqs_queue" "dev_worker_inbox" {
  name                        = "${local.name_prefix}-dev-worker-inbox.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  message_retention_seconds   = 86400
  visibility_timeout_seconds  = 60
}

resource "aws_iam_role" "dev_worker_execution" {
  name = "${local.name_prefix}-dev-worker-execution-role"
  # The gate's boundary (dev_worker_ops.tf): this project's resources only
  permissions_boundary = aws_iam_policy.gate_boundary.arn
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "dev_worker_execution_default" {
  role       = aws_iam_role.dev_worker_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "dev_worker_execution_secrets" {
  name = "${local.name_prefix}-dev-worker-execution-secrets"
  role = aws_iam_role.dev_worker_execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = [data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.dev_worker.arn]
    }]
  })
}

# The worker's own AWS rights: its state bucket, its queue, AWS Transcribe for voice messages, reads of this project's
# resources (terraform plan, logs; aws_iam_policy.project_read) and the dev-ops Lambda (dev_worker_ops.tf). No changes
# to the infrastructure and no secret values (but the budget alert e-mail a plan reads): those go through the owner.
resource "aws_iam_role" "dev_worker_task" {
  name = "${local.name_prefix}-dev-worker-task-role"
  # The gate's boundary (dev_worker_ops.tf): this project's resources only
  permissions_boundary = aws_iam_policy.gate_boundary.arn
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }], local.dev_ops_test_trust)
  })
}

resource "aws_iam_role_policy_attachment" "dev_worker_task_read" {
  role       = aws_iam_role.dev_worker_task.name
  policy_arn = aws_iam_policy.project_read.arn
}

resource "aws_iam_role_policy" "dev_worker_task" {
  name   = "${local.name_prefix}-dev-worker-task-policy"
  role   = aws_iam_role.dev_worker_task.id
  policy = local.dev_worker_task_policy
}

# The worker's rights, on ECS (the task role above) and on a Hetzner server (hetzner_worker.tf: the role its credentials
# sidecar takes through IAM Roles Anywhere): one policy document for both
locals {
  dev_worker_task_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.dev_worker_state.arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.dev_worker_inbox.arn
      },
      {
        # Voice / audio messages: speech to text (the media is uploaded to the state bucket, inbox/)
        Effect   = "Allow"
        Action   = ["transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob"]
        Resource = "*"
      },
      {
        # Plans of main, image builds and publish requests (dev-ops CLI)
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.dev_ops.arn
      },
      {
        # The gate's records are in the ops bucket, candidate mode's too (candidate.tf), never written by the worker; and
        # with the candidate feature none to the old state/ place of its record either (defence in depth; nothing reads
        # it)
        Effect = "Deny"
        Action = ["s3:PutObject", "s3:DeleteObject"]
        Resource = concat(
          local.worker_built_here ? ["${aws_s3_bucket.dev_worker_state.arn}/state/candidate.json"] : [],
          ["${aws_s3_bucket.dev_ops.arn}/*"],
        )
      },
      {
        # Whatever else gets attached: no secret values
        Effect      = "Deny"
        Action      = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
        NotResource = data.aws_secretsmanager_secret.project_budget_alert_email.arn
      }
    ]
  })
}

# The worker's container: the task definition below, and the candidate one (candidate.tf) with only the image changed
locals {
  dev_worker_container_definition = {
    name      = local.dev_worker_container
    image     = "${aws_ecr_repository.dev_worker.repository_url}:latest"
    essential = true
    # SIGTERM (/down, StopTask) → the worker saves the session to S3 and reports; Fargate allows at most 120 s
    stopTimeout = 120
    environment = concat([
      { name = "AWS_REGION", value = var.aws_region },
      { name = "QUEUE_URL", value = aws_sqs_queue.dev_worker_inbox.id },
      { name = "STATE_BUCKET", value = aws_s3_bucket.dev_worker_state.bucket },
      { name = "GITHUB_REPO", value = "${var.github_owner}/${var.github_repo}" },
      # The workflow whose runs carry the on-call reports; empty: no daily on-call, no reports to look for
      { name = "ONCALL_WORKFLOW", value = var.oncall_enabled ? var.oncall_workflow : "" },
      { name = "CLAUDE_MODEL", value = var.dev_worker_model },
      { name = "TRANSCRIBE_LANGUAGE", value = var.transcribe_language },
      { name = "IDLE_TIMEOUT_SECONDS", value = tostring(var.dev_worker_idle_timeout_seconds) },
      { name = "TTS_MONTHLY_BUDGET_USD", value = tostring(var.dev_worker_tts_monthly_budget_usd) },
      { name = "TTS_BUDGET_SUBSCRIPTION", value = var.dev_worker_tts_budget_subscription },
      { name = "GIT_USER_NAME", value = var.dev_worker_git_user_name },
      { name = "GIT_USER_EMAIL", value = var.dev_worker_git_user_email },
      # Dimensions of the DevWorker/Errors metric (scripts/dev-worker/src/core/Metrics.ts; alarms.tf filters on them)
      { name = "NAME_PREFIX", value = local.name_prefix },
      { name = "PROCESS_NAME", value = local.worker_process_name },
      ],
      length(var.trusted_github_logins) > 0 ? [{ name = "TRUSTED_GITHUB_LOGINS", value = join(",", var.trusted_github_logins) }] : [],
      var.dev_worker_extra_environment, [
        # dev-ops CLI (scripts/dev-worker/dev-ops.sh, dev_worker_ops.tf)
        { name = "DEV_OPS_FUNCTION", value = aws_lambda_function.dev_ops.function_name },
        { name = "OPS_BUCKET", value = aws_s3_bucket.dev_ops.bucket },
        # By name (locals): the task definitions never wait on the gate's projects in an apply
        { name = "DEV_OPS_PROJECTS", value = join(",", concat([local.tf_plan_project, local.tf_apply_project, local.image_build_project, local.image_publish_project, local.telegram_setup_project, local.github_gate_project], local.template_apply_enabled ? [local.template_apply_project] : [])) }
    ])
    secrets = [
      { name = "CLAUDE_CODE_OAUTH_TOKEN", valueFrom = "${data.aws_secretsmanager_secret.oncall.arn}:claude_code_oauth_token::" },
      { name = "TELEGRAM_BOT_TOKEN", valueFrom = "${data.aws_secretsmanager_secret.oncall.arn}:telegram_bot_token::" },
      { name = "TELEGRAM_CHAT_ID", valueFrom = "${data.aws_secretsmanager_secret.oncall.arn}:telegram_chat_id::" },
      # The worker's own GitHub App (docs/DEV_WORKER.md, "Claude Code as a separate user"); the keys must exist in the secret
      { name = "GITHUB_APP_ID", valueFrom = "${data.aws_secretsmanager_secret.dev_worker.arn}:github_app_id::" },
      { name = "GITHUB_APP_INSTALLATION_ID", valueFrom = "${data.aws_secretsmanager_secret.dev_worker.arn}:github_app_installation_id::" },
      { name = "GITHUB_APP_PRIVATE_KEY", valueFrom = "${data.aws_secretsmanager_secret.dev_worker.arn}:github_app_private_key::" },
      # Voice replies (Google Cloud Text-to-Speech API key, docs/DEV_WORKER.md); the key must exist in the secret
      { name = "GOOGLE_TTS_API_KEY", valueFrom = "${data.aws_secretsmanager_secret.dev_worker.arn}:google_tts_api_key::" }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.dev_worker.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "dev-worker"
      }
    }
  }
}

resource "aws_ecs_task_definition" "dev_worker" {
  family                   = local.dev_worker_task_family
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.dev_worker_cpu)
  memory                   = tostring(var.dev_worker_memory)
  execution_role_arn       = aws_iam_role.dev_worker_execution.arn
  task_role_arn            = aws_iam_role.dev_worker_task.arn

  container_definitions = jsonencode([local.dev_worker_container_definition])

  # A new revision is registered before the old one is deregistered: an apply that fails in between leaves the family
  # with its previous revision (dev-bot runs the family's latest), never with none
  lifecycle {
    create_before_destroy = true
  }
}

# ------------------------------------------------------------------------------------------------ dev-bot Lambda

resource "aws_iam_role" "dev_bot" {
  name = "${local.name_prefix}-dev-bot-role"
  # The gate's boundary (dev_worker_ops.tf): this project's resources only
  permissions_boundary = aws_iam_policy.gate_boundary.arn
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "dev_bot_basic" {
  role       = aws_iam_role.dev_bot.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "dev_bot" {
  name = "${local.name_prefix}-dev-bot-policy"
  role = aws_iam_role.dev_bot.id
  policy = jsonencode({
    Version = "2012-10-17"
    # Candidate mode's rights (candidate.tf) only where the worker is built from this repository (local.worker_built_here)
    Statement = concat([
      {
        Effect = "Allow"
        Action = ["ecs:RunTask"]
        # The candidate one only in candidate mode, after the owner's ✅ (candidate.tf)
        # By name (locals): a replaced task definition leaves this policy unchanged
        Resource = concat(
          ["${local.dev_worker_task_definition_arn}:*"],
          local.worker_built_here ? ["${local.dev_worker_candidate_task_definition_arn}:*"] : [],
        )
      },
      {
        # propagateTags: tagging the task it starts (the account requires ecs:TagResource for tags on create)
        Effect    = "Allow"
        Action    = "ecs:TagResource"
        Resource  = "arn:aws:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task/${aws_ecs_cluster.dev_worker.name}/*"
        Condition = { StringEquals = { "ecs:CreateAction" = "RunTask" } }
      },
      {
        Effect    = "Allow"
        Action    = ["ecs:ListTasks", "ecs:DescribeTasks", "ecs:StopTask"]
        Resource  = "*"
        Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.dev_worker.arn } }
      },
      {
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = [aws_iam_role.dev_worker_execution.arn, aws_iam_role.dev_worker_task.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.dev_worker_inbox.arn
      },
      {
        # The fast lane (fast_lane.tf): the owner's messages while the working worker is not running, and waking it
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.fast_lane_inbox.arn
      },
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = concat([aws_lambda_function.fast_lane.arn], aws_lambda_function.fast_lane_candidate[*].arn)
      },
      ],
      # Candidate mode (candidate.tf): the candidate fast lane's queue; the record in the ops bucket (written by
      # image-candidate, extended and removed here); the protected candidate tag's digest, checked before each start
      [for queue in aws_sqs_queue.fast_lane_candidate_inbox : {
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = queue.arn
      }],
      local.worker_built_here ? [{
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.dev_ops.arn}/${local.candidate_record_key}"
      }] : [],
      [for repository in aws_ecr_repository.dev_worker_candidate : {
        Effect   = "Allow"
        Action   = "ecr:DescribeImages"
        Resource = repository.arn
      }],
      local.hetzner_dev_bot_statements,
      [
        {
          Effect   = "Allow"
          Action   = ["secretsmanager:GetSecretValue"]
          Resource = [data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.dev_worker.arn]
        },
        {
          Effect   = "Allow"
          Action   = ["s3:GetObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/meta.json"
        },
        {
          # Routing: while the worker is in a turn (its progress record), messages go to the fast lane
          Effect = "Allow"
          Action = ["s3:GetObject"]
          Resource = [
            "${aws_s3_bucket.dev_worker_state.arn}/state/progress.json",
            # The fast lane's marker while it handles a message: later messages follow it there, in order
            "${aws_s3_bucket.dev_worker_state.arn}/fast-lane/busy.json",
          ]
        },
        {
          # A worker task started here: the progress record says it is being started (the pinned status shows it)
          Effect   = "Allow"
          Action   = ["s3:PutObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/progress.json"
        },
        {
          # Idle watchdog: the worker's activity, and the last answer already warned about
          Effect   = "Allow"
          Action   = ["s3:GetObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/activity.json"
        },
        {
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:PutObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/idle-alert.json"
        },
        {
          # Start requested while a stopped worker was still saving its session (consumed on its STOPPED event)
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/pending-start.json"
        },
        {
          # Hand-overs of the fast lane (dev_bot.py hand_over): the task is read from here, never from the invocation
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:DeleteObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/fast-lane/handover/*"
        },
        {
          # Scheduled tasks of the owner (written by both lanes): due ones are read and sent; a one-off task is removed, a
          # recurring series rewritten with its next occurrence (removed after its last; unconfirmed drafts after a day)
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/scheduled/*"
        },
        {
          # The owner's current working time zone (both lanes' /timezone): a series runs at its wall-clock time there;
          # the chat language (/language): the language of dev-bot's lines and of the gate builds it starts
          Effect = "Allow"
          Action = "s3:GetObject"
          Resource = [
            "${aws_s3_bucket.dev_worker_state.arn}/state/settings.json",
            "${aws_s3_bucket.dev_worker_state.arn}/state/meta.json",
          ]
        },
        {
          Effect    = "Allow"
          Action    = "s3:ListBucket"
          Resource  = aws_s3_bucket.dev_worker_state.arn
          Condition = { StringLike = { "s3:prefix" = ["state/scheduled/*"] } }
        },
        {
          # Gate (dev_worker_ops.tf): what the owner is asked to approve, and the answer, written once
          Effect   = "Allow"
          Action   = "s3:GetObject"
          Resource = "${aws_s3_bucket.dev_ops.arn}/gate/*"
        },
        {
          Effect   = "Allow"
          Action   = "s3:PutObject"
          Resource = "${aws_s3_bucket.dev_ops.arn}/gate/*.decision.json"
        },
        {
          # Alarms (alarms.tf): a notification is said in the chat only when the alarm itself is in that state
          Effect   = "Allow"
          Action   = "cloudwatch:DescribeAlarms"
          Resource = "arn:aws:cloudwatch:${var.aws_region}:${data.aws_caller_identity.current.account_id}:alarm:${local.alarm_name_prefix}*"
        },
        {
          # Alarms: one marker per state change said in the chat, written once (If-None-Match), so a replay says nothing
          Effect   = "Allow"
          Action   = "s3:PutObject"
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/alarms/*"
        },
        {
          # Only on the owner's ✅; template-apply only for a template update request (the only role allowed to start it)
          Effect   = "Allow"
          Action   = "codebuild:StartBuild"
          Resource = concat([aws_codebuild_project.tf_apply.arn, aws_codebuild_project.image_publish.arn, aws_codebuild_project.telegram_setup.arn, aws_codebuild_project.github_gate.arn], aws_codebuild_project.image_candidate[*].arn, aws_codebuild_project.template_apply[*].arn)
        }
    ])
  })
}

# The handler and the gate Lambdas' shared modules (lambda/gate_common.py: the Bot API, the S3 records, owner_reason;
# lambda/gate_messages.py: the chat phrases)
data "archive_file" "dev_bot" {
  type        = "zip"
  output_path = "${path.module}/lambda/dev_bot.zip"
  # Same zip (and hash) on every machine: a plan in CodeBuild matches one made locally
  output_file_mode = "0666"

  source {
    content  = file("${path.module}/lambda/dev_bot.py")
    filename = "dev_bot.py"
  }

  source {
    content  = file("${path.module}/lambda/gate_common.py")
    filename = "gate_common.py"
  }

  source {
    content  = file("${path.module}/lambda/gate_messages.py")
    filename = "gate_messages.py"
  }

  # The worker on Hetzner (hetzner_worker.tf): the backend, the server's cloud-init and its bootstrap; only there
  dynamic "source" {
    for_each = local.hetzner ? ["hetzner_worker.py", "hetzner_cloud_init.py", "hetzner_host.py"] : []
    content {
      content  = file("${path.module}/lambda/${source.value}")
      filename = source.value
    }
  }
}

resource "aws_lambda_function" "dev_bot" {
  function_name    = "${local.name_prefix}-dev-bot"
  role             = aws_iam_role.dev_bot.arn
  runtime          = "python3.12"
  architectures    = ["x86_64"]
  handler          = "dev_bot.handler"
  filename         = data.archive_file.dev_bot.output_path
  source_code_hash = data.archive_file.dev_bot.output_base64sha256
  timeout          = 30
  # tzdata for zoneinfo (recurring scheduled tasks in the owner's zone), not left to the runtime's system files
  layers = [aws_lambda_layer_version.lambda_deps.arn]

  environment {
    variables = merge({
      CLUSTER_ARN         = aws_ecs_cluster.dev_worker.arn
      TASK_DEFINITION_ARN = local.dev_worker_task_definition_arn
      CONTAINER_NAME      = local.dev_worker_container
      SUBNET_IDS          = join(",", local.worker_subnet_ids)
      SECURITY_GROUP_IDS  = join(",", local.worker_security_group_ids)
      QUEUE_URL           = aws_sqs_queue.dev_worker_inbox.id
      STATE_BUCKET        = aws_s3_bucket.dev_worker_state.bucket
      ONCALL_SECRET_ARN   = data.aws_secretsmanager_secret.oncall.arn
      DEV_SECRET_ARN      = data.aws_secretsmanager_secret.dev_worker.arn
      IDLE_ALERT_MINUTES  = tostring(var.dev_worker_idle_alert_minutes)
      # A name, not the resource: the fast lane's environment names dev-bot (no cycle)
      FAST_LANE_FUNCTION     = local.fast_lane_function
      FAST_LANE_QUEUE_URL    = aws_sqs_queue.fast_lane_inbox.id
      OPS_BUCKET             = aws_s3_bucket.dev_ops.bucket
      TF_APPLY_PROJECT       = aws_codebuild_project.tf_apply.name
      IMAGE_PUBLISH_PROJECT  = aws_codebuild_project.image_publish.name
      TELEGRAM_SETUP_PROJECT = local.telegram_setup_project
      GITHUB_GATE_PROJECT    = local.github_gate_project
      # Template updates (template-apply): empty when off
      TEMPLATE_APPLY_PROJECT = local.template_apply_enabled ? local.template_apply_project : ""
      # Alarms (alarms.tf): the topic that delivers them and this project's alarm names (a name, not the resource)
      ALARM_TOPIC_ARN   = var.alarms_enabled ? local.alarm_topic_arn : ""
      ALARM_NAME_PREFIX = local.alarm_name_prefix
      },
      # Candidate mode (candidate.tf), only where the worker is built from this repository (local.worker_built_here):
      # unset, dev-bot has no candidate mode. Names, not resources, where the candidate function's environment names
      # dev-bot and for the task definitions (replaced on every worker change: dev_worker_task_definition_arn)
      local.worker_built_here ? {
        CANDIDATE_TASK_DEFINITION_ARN = local.dev_worker_candidate_task_definition_arn
        CANDIDATE_FAST_LANE_FUNCTION  = local.candidate_fast_lane_function
        CANDIDATE_FAST_LANE_QUEUE_URL = aws_sqs_queue.fast_lane_candidate_inbox[0].id
        CANDIDATE_REPO                = aws_ecr_repository.dev_worker_candidate[0].name
        CANDIDATE_IMAGE_TAG           = local.candidate_image_tag
        CANDIDATE_RECORD_KEY          = local.candidate_record_key
        IMAGE_CANDIDATE_PROJECT       = aws_codebuild_project.image_candidate[0].name
      } : {},
      # The worker on Hetzner (hetzner_worker.tf): unset, dev-bot runs ECS tasks
      local.hetzner ? {
        WORKER_BACKEND     = "hetzner"
        HETZNER_SECRET_ARN = one(data.aws_secretsmanager_secret.hetzner[*].arn)
        HETZNER_SETTINGS   = local.hetzner_settings
      } : {}
    )
  }
}

# Telegram webhook target; requests are authenticated by X-Telegram-Bot-Api-Secret-Token and the owner's chat id.
resource "aws_lambda_function_url" "dev_bot" {
  function_name      = aws_lambda_function.dev_bot.function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "dev_bot_function_url_invoke" {
  statement_id           = "AllowPublicInvokeFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.dev_bot.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

# A public Function URL also needs lambda:InvokeFunction for "*" (AWS, since October 2025): granted only for calls
# through the URL (condition lambda:InvokedViaFunctionUrl), so no other account can invoke dev-bot directly. The AWS
# provider 5.x (the module's constraint) cannot set that condition on aws_lambda_permission, so the statement is the
# CloudFormation resource type through Cloud Control (InvokedViaFunctionUrl). Its schema is the published one
# (schemas/), so a plan needs no cloudformation:DescribeType; a refresh reads it with cloudformation:GetResource
# (project_read), which reads with the caller's own lambda:GetPolicy. In-account callers (the fast lane's hand-over)
# invoke through their identity policies; the alarm topic and EventBridge have their own statements below.
resource "aws_cloudcontrolapi_resource" "dev_bot_function_invoke_via_url" {
  type_name = "AWS::Lambda::Permission"
  schema    = file("${path.module}/schemas/aws-lambda-permission.json")
  desired_state = jsonencode({
    FunctionName          = aws_lambda_function.dev_bot.arn
    Action                = "lambda:InvokeFunction"
    Principal             = "*"
    InvokedViaFunctionUrl = true
  })
}

# Stops of the worker task → dev-bot reports the ones the worker did not report itself (crash, failed start).
resource "aws_cloudwatch_event_rule" "dev_worker_stopped" {
  name        = "${local.name_prefix}-dev-worker-stopped"
  description = "Dev worker ECS task stopped (docs/DEV_WORKER.md)"
  event_pattern = jsonencode({
    source        = ["aws.ecs"]
    "detail-type" = ["ECS Task State Change"]
    detail = {
      clusterArn = [aws_ecs_cluster.dev_worker.arn]
      lastStatus = ["STOPPED"]
    }
  })
}

resource "aws_cloudwatch_event_target" "dev_worker_stopped" {
  rule      = aws_cloudwatch_event_rule.dev_worker_stopped.name
  target_id = "dev-bot-lambda"
  arn       = aws_lambda_function.dev_bot.arn
}

resource "aws_lambda_permission" "dev_bot_events" {
  statement_id  = "AllowExecutionFromEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.dev_bot.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.dev_worker_stopped.arn
}

# Idle watchdog (docs/DEV_WORKER.md): every few minutes the dev-bot checks whether the worker is still up long after
# its last answer with no turn running, and warns in the chat once per answer.
resource "aws_cloudwatch_event_rule" "dev_worker_idle_watch" {
  name                = "${local.name_prefix}-dev-worker-idle-watch"
  description         = "Dev worker scheduled tasks (due ones go to the worker) and idle watchdog (docs/DEV_WORKER.md)"
  schedule_expression = "rate(1 minute)"
}

resource "aws_cloudwatch_event_target" "dev_worker_idle_watch" {
  rule      = aws_cloudwatch_event_rule.dev_worker_idle_watch.name
  target_id = "dev-bot-lambda"
  arn       = aws_lambda_function.dev_bot.arn
}

resource "aws_lambda_permission" "dev_bot_idle_watch" {
  statement_id  = "AllowExecutionFromIdleWatch"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.dev_bot.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.dev_worker_idle_watch.arn
}
