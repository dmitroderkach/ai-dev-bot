# Candidate test path (docs/DEV_WORKER.md, "Candidate test"): the owner tries an image built from a branch
# (`dev-ops build dev-worker <ref>`, the candidates repository) on the worker and the fast lane before the merge.
#
# `dev-ops test dev-worker <tag>` asks the owner (✅ / 🚫) with the image's digests. On ✅ dev-bot starts image-candidate
# (CodeBuild, started by dev-bot only), which copies exactly the approved digests from the candidates repository into
# the protected repository below (tags `candidate`, `candidate-lambda`), checks the copies' digests, moves the candidate
# fast lane to the approved Lambda digest and writes the candidate mode record into the ops bucket (gate/candidate.json,
# next to the gate records: no role outside the gate can write there). While it is on, dev-bot starts the candidate task
# definition (after checking `candidate` still has the recorded digest) and routes the fast lane to the candidate
# function. Off on /down once a candidate worker has started (a /down before that keeps it) or an hour without a worker;
# :latest again after.
#
# Nothing in the candidates repository decides what runs: image-build runs branch code and may push any tag there, so
# only digests the owner approved are copied, by the gate, into a repository image-build cannot push to.
#
# Gate: this file's repository, executor and policies (dev_worker_gate_addresses), dev-bot's rights (dev_worker.tf). The
# task definition and the function mirror the worker's and the fast lane's, which are not gate resources either.
#
# Only where the worker's code lives in this repository (local.worker_built_here: template_repository empty, the
# template itself or a project that keeps its own copy of the worker): candidates develop the worker. A project on the
# template gets its worker from the template's releases and has none of it (no resources, no rights, no environment);
# its dev-ops `build` / `test` answer that candidates are off here. image-build and the candidates repository
# (dev_worker_ops.tf) go with it.

locals {
  # The worker is built from this repository (the gate builds its image and runs telegram-setup from here, not from a
  # template): the candidate feature exists only then
  worker_built_here            = var.template_repository == ""
  candidate_fast_lane_function = "${local.name_prefix}-fast-lane-candidate"
  # dev-bot runs it by this ARN (family, no revision), built from the name: see dev_worker_task_definition_arn
  dev_worker_candidate_task_family         = "${local.name_prefix}-dev-worker-candidate"
  dev_worker_candidate_task_definition_arn = "arn:aws:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task-definition/${local.dev_worker_candidate_task_family}"
  image_candidate_project                  = "${local.name_prefix}-image-candidate"
  # The candidate mode record in the ops bucket (written by image-candidate, extended and removed by dev-bot)
  candidate_record_key = "gate/candidate.json"
  # The protected repository's tags: only image-candidate moves them, to the digests the owner approved
  candidate_image_tag  = "candidate"
  candidate_lambda_tag = "candidate-lambda"
  # crane (copies an image by digest between repositories): version and the sha256 of its Linux x86_64 tarball, as in
  # scripts/build-dev-worker-image.sh
  candidate_crane_version = "0.22.1"
  candidate_crane_sha256  = "0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0"
}

# Approved candidates only: written by image-candidate alone (image-build has no rights here)
resource "aws_ecr_repository" "dev_worker_candidate" {
  count = local.worker_built_here ? 1 : 0

  name                 = "${local.name_prefix}-dev-worker-candidate"
  image_tag_mutability = "MUTABLE"
  force_delete         = true
}

# Its own repository, so the worker repository's "keep the last 3 images" never counts a candidate against :latest
resource "aws_ecr_lifecycle_policy" "dev_worker_candidate" {
  count = local.worker_built_here ? 1 : 0

  repository = aws_ecr_repository.dev_worker_candidate[0].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Drop replaced candidates (untagged) after a week"
      selection = {
        tagStatus   = "untagged"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 7
      }
      action = { type = "expire" }
    }]
  })
}

# Lambda pulls the candidate fast lane's image from here: only for the candidate function
resource "aws_ecr_repository_policy" "dev_worker_candidate_lambda" {
  count = local.worker_built_here ? 1 : 0

  repository = aws_ecr_repository.dev_worker_candidate[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "LambdaPull"
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
      Condition = {
        StringLike = {
          "aws:sourceArn" = "arn:aws:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:${local.candidate_fast_lane_function}"
        }
      }
    }]
  })
}

# The worker's task definition with the approved candidate: same roles, network (dev-bot's RunTask), environment, logs
resource "aws_ecs_task_definition" "dev_worker_candidate" {
  count = local.worker_built_here ? 1 : 0

  family                   = local.dev_worker_candidate_task_family
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.dev_worker_cpu)
  memory                   = tostring(var.dev_worker_memory)
  execution_role_arn       = aws_iam_role.dev_worker_execution.arn
  task_role_arn            = aws_iam_role.dev_worker_task.arn

  container_definitions = jsonencode([merge(local.dev_worker_container_definition, {
    image = "${aws_ecr_repository.dev_worker_candidate[0].repository_url}:${local.candidate_image_tag}"
  })])

  # As the worker's (dev_worker.tf): the family never loses its last revision to a failed apply
  lifecycle {
    create_before_destroy = true
  }
}

# The fast lane's own queue in candidate mode: the regular fast lane keeps reading its queue until a minute of silence,
# so a shared queue could hand a message to either function
resource "aws_sqs_queue" "fast_lane_candidate_inbox" {
  count = local.worker_built_here ? 1 : 0

  name                        = "${local.name_prefix}-fast-lane-candidate-inbox.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  message_retention_seconds   = 3600
  visibility_timeout_seconds  = 60
}

resource "aws_cloudwatch_log_group" "fast_lane_candidate" {
  count = local.worker_built_here ? 1 : 0

  name              = "/aws/lambda/${local.candidate_fast_lane_function}"
  retention_in_days = 14
}

# The fast lane with the approved candidate: created with the published image, moved by image-candidate on ✅
# (lambda:UpdateFunctionCode to the approved digest in the protected repository), so Terraform does not track its image
resource "aws_lambda_function" "fast_lane_candidate" {
  count = local.worker_built_here ? 1 : 0

  function_name                  = local.candidate_fast_lane_function
  role                           = aws_iam_role.fast_lane.arn
  package_type                   = "Image"
  image_uri                      = aws_lambda_function.fast_lane.image_uri
  architectures                  = ["x86_64"]
  timeout                        = aws_lambda_function.fast_lane.timeout
  memory_size                    = aws_lambda_function.fast_lane.memory_size
  reserved_concurrent_executions = 1

  image_config {
    entry_point       = ["node", "/opt/dev-worker/fast-lane.mjs"]
    working_directory = "/opt/dev-worker"
  }

  ephemeral_storage {
    size = 2048
  }

  environment {
    variables = merge(aws_lambda_function.fast_lane.environment[0].variables, {
      QUEUE_URL = aws_sqs_queue.fast_lane_candidate_inbox[0].id
      # The pinned status shows 🧪 for this lane
      CANDIDATE_LANE = "1"
    })
  }

  lifecycle {
    ignore_changes = [image_uri]
  }

  depends_on = [aws_cloudwatch_log_group.fast_lane_candidate, aws_ecr_repository_policy.dev_worker_candidate_lambda]
}

resource "aws_lambda_function_event_invoke_config" "fast_lane_candidate" {
  count = local.worker_built_here ? 1 : 0

  function_name                = aws_lambda_function.fast_lane_candidate[0].function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 300
}

# ------------------------------------------------------------------------------------------------ image-candidate

resource "aws_iam_role" "image_candidate" {
  count = local.worker_built_here ? 1 : 0

  name               = "${local.name_prefix}-image-candidate-role"
  assume_role_policy = local.codebuild_trust
  # The gate's boundary (dev_worker_ops.tf): this project's resources only
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy" "image_candidate" {
  count = local.worker_built_here ? 1 : 0

  name = "${local.name_prefix}-image-candidate-policy"
  role = aws_iam_role.image_candidate[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The gate bundle (local.gate_bundle_fetch)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.image_candidate_project].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        # Read the approved digests from the candidates repository
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability", "ecr:DescribeImages"]
        Resource = aws_ecr_repository.image_candidates[0].arn
      },
      {
        # Copy them into the protected repository
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload",
          "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:DescribeImages"
        ]
        Resource = aws_ecr_repository.dev_worker_candidate[0].arn
      },
      {
        # The candidate fast lane to the approved digest; then a status redraw (🧪)
        Effect   = "Allow"
        Action   = ["lambda:UpdateFunctionCode", "lambda:GetFunction", "lambda:GetFunctionConfiguration", "lambda:InvokeFunction"]
        Resource = aws_lambda_function.fast_lane_candidate[0].arn
      },
      {
        # The candidate mode record, next to the gate records
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/${local.candidate_record_key}"
      },
      {
        # The result goes to the owner's chat
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      }
    ]
  })
}

resource "aws_codebuild_project" "image_candidate" {
  count = local.worker_built_here ? 1 : 0

  name          = local.image_candidate_project
  description   = "Dev worker: copies an approved candidate (by digest) into the protected candidate repository and turns candidate mode on (started by dev-bot only, candidate.tf)."
  service_role  = aws_iam_role.image_candidate[0].arn
  build_timeout = 30

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"

    environment_variable {
      name  = "SOURCE_REPO"
      value = aws_ecr_repository.image_candidates[0].repository_url
    }
    environment_variable {
      name  = "TARGET_REPO"
      value = aws_ecr_repository.dev_worker_candidate[0].repository_url
    }
    environment_variable {
      name  = "FUNCTION"
      value = local.candidate_fast_lane_function
    }
    environment_variable {
      name  = "OPS_BUCKET"
      value = aws_s3_bucket.dev_ops.bucket
    }
    environment_variable {
      name  = "RECORD_KEY"
      value = local.candidate_record_key
    }
    environment_variable {
      name  = "IDLE_SECONDS"
      value = "3600"
    }
    # Set by dev-bot: what the owner approved (the gate record of the test request)
    environment_variable {
      name  = "TAG"
      value = ""
    }
    environment_variable {
      name  = "DIGEST"
      value = ""
    }
    environment_variable {
      name  = "LAMBDA_DIGEST"
      value = ""
    }
    environment_variable {
      name  = "REQUEST_ID"
      value = ""
    }
    # Set by dev-bot: the owner's chat language (the result line)
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.image_candidate_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash", "secrets-manager" = local.telegram_secrets }
      phases = {
        build = {
          commands = [
            "[[ \"$DIGEST\" =~ ^sha256:[0-9a-f]{64}$ ]] && [[ \"$LAMBDA_DIGEST\" =~ ^sha256:[0-9a-f]{64}$ ]] && [[ \"$TAG\" =~ ^dev-worker-[A-Za-z0-9._-]+$ ]] && [[ \"$REQUEST_ID\" =~ ^[0-9a-f-]{36}$ ]]",
            "curl -fsSL -o /tmp/crane.tgz https://github.com/google/go-containerregistry/releases/download/v${local.candidate_crane_version}/go-containerregistry_Linux_x86_64.tar.gz",
            "echo '${local.candidate_crane_sha256}  /tmp/crane.tgz' | sha256sum -c -",
            "tar xzf /tmp/crane.tgz -C /usr/local/bin crane",
            "aws ecr get-login-password | crane auth login \"$${TARGET_REPO%%/*}\" -u AWS --password-stdin",
            # By digest: exactly what the owner approved, whatever the candidates repository's tags say now
            "crane copy \"$SOURCE_REPO@$DIGEST\" \"$TARGET_REPO:${local.candidate_image_tag}\"",
            "crane copy \"$SOURCE_REPO@$LAMBDA_DIGEST\" \"$TARGET_REPO:${local.candidate_lambda_tag}\"",
            "test \"$(crane digest \"$TARGET_REPO:${local.candidate_image_tag}\")\" = \"$DIGEST\"",
            "test \"$(crane digest \"$TARGET_REPO:${local.candidate_lambda_tag}\")\" = \"$LAMBDA_DIGEST\"",
            "aws lambda update-function-code --function-name \"$FUNCTION\" --image-uri \"$TARGET_REPO@$LAMBDA_DIGEST\" >/dev/null",
            "aws lambda wait function-updated --function-name \"$FUNCTION\"",
            "NOW=$(date +%s); printf '{\"tag\":\"%s\",\"digest\":\"%s\",\"lambda_digest\":\"%s\",\"request_id\":\"%s\",\"since\":%s,\"until\":%s}' \"$TAG\" \"$DIGEST\" \"$LAMBDA_DIGEST\" \"$REQUEST_ID\" \"$NOW\" \"$((NOW + IDLE_SECONDS))\" | aws s3 cp - \"s3://$OPS_BUCKET/$RECORD_KEY\"",
          ]
        }
        post_build = {
          commands = [
            local.gate_bundle_fetch,
            "if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ]; then TEXT=\"$(${local.gate_message} candidate.on tag=\"$TAG\" digest=\"$${DIGEST:7:12}\")\"; else TEXT=\"$(${local.gate_message} candidate.failed tag=\"$TAG\" build=\"$CODEBUILD_BUILD_ID\")\"; fi; curl -fsS -o /dev/null \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage\" --data-urlencode \"chat_id=$TELEGRAM_CHAT_ID\" --data-urlencode \"text=$TEXT\" || true",
            "if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ]; then aws lambda invoke --function-name \"$FUNCTION\" --invocation-type Event --cli-binary-format raw-in-base64-out --payload '{\"action\":\"refresh_status\"}' /tmp/refresh.json >/dev/null || true; fi",
          ]
        }
      }
    })
  }
}
