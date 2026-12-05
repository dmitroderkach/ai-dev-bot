# Candidate test path (docs/DEV_WORKER.md, "Candidate test"): the owner tries an image built from a branch
# (`dev-ops build dev-worker <ref>`, the candidates repository) on the worker and the fast lane before the merge.
# `dev-ops test dev-worker <tag>` asks the owner (✅ / 🚫); on ✅ dev-bot points these two resources at that image (by
# digest) and turns candidate mode on (state/candidate.json): /up starts the candidate task definition, the owner's
# messages for the fast lane go to the candidate function. Off on /down or an hour without /up; :latest again after.
#
# Gate: dev-bot's rights over these resources (dev_worker.tf) and the repository policy below (dev_worker_gate_addresses).
# The task definition and the function mirror the worker's and the fast lane's, which are not gate resources either:
# what they run is decided by dev-bot on the owner's ✅ for one exact image. dev-bot retags the approved digest to
# `dev-worker-candidate` and checks the tag still points at it before every start (image-build, which runs branch code,
# can push any tag to the candidates repository).

locals {
  # The fixed tag the candidate task definition runs; only dev-bot moves it (to the digest the owner approved)
  candidate_worker_tag         = "dev-worker-candidate"
  candidate_fast_lane_function = "${local.name_prefix}-fast-lane-candidate"
}

# The worker's task definition with the candidate image: same roles, network (dev-bot's RunTask), environment and logs
resource "aws_ecs_task_definition" "dev_worker_candidate" {
  family                   = "${local.name_prefix}-dev-worker-candidate"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.dev_worker_cpu)
  memory                   = tostring(var.dev_worker_memory)
  execution_role_arn       = aws_iam_role.dev_worker_execution.arn
  task_role_arn            = aws_iam_role.dev_worker_task.arn

  container_definitions = jsonencode([merge(local.dev_worker_container_definition, {
    image = "${aws_ecr_repository.image_candidates.repository_url}:${local.candidate_worker_tag}"
  })])
}

# The fast lane's own queue in candidate mode: the regular fast lane keeps reading its queue until a minute of silence,
# so a shared queue could hand a message to either function
resource "aws_sqs_queue" "fast_lane_candidate_inbox" {
  name                        = "${local.name_prefix}-fast-lane-candidate-inbox.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  message_retention_seconds   = 3600
  visibility_timeout_seconds  = 60
}

resource "aws_cloudwatch_log_group" "fast_lane_candidate" {
  name              = "/aws/lambda/${local.candidate_fast_lane_function}"
  retention_in_days = 14
}

# The fast lane with the candidate image: created with the published image, moved by dev-bot on ✅
# (lambda:UpdateFunctionCode to the approved digest), so Terraform does not track its image
resource "aws_lambda_function" "fast_lane_candidate" {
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
      QUEUE_URL = aws_sqs_queue.fast_lane_candidate_inbox.id
      # The pinned status shows 🧪 for this lane
      CANDIDATE_LANE = "1"
    })
  }

  lifecycle {
    ignore_changes = [image_uri]
  }

  depends_on = [aws_cloudwatch_log_group.fast_lane_candidate, aws_ecr_repository_policy.image_candidates_lambda]
}

resource "aws_lambda_function_event_invoke_config" "fast_lane_candidate" {
  function_name                = aws_lambda_function.fast_lane_candidate.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 300
}

# Lambda pulls the candidate fast lane's image from the candidates repository: only for this project's functions
resource "aws_ecr_repository_policy" "image_candidates_lambda" {
  repository = aws_ecr_repository.image_candidates.name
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
