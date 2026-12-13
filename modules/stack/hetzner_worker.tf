# The worker on a Hetzner Cloud server (worker_backend = "hetzner"; docs/DEV_WORKER.md, "Backends"): dev-bot creates a
# server per run (lambda/hetzner_worker.py), the server boots with the cloud-init dev-bot renders (lambda/
# hetzner_cloud_init.py, which carries hetzner/host.py) and runs the same image and entry point as the ECS task, with
# the environment and the secrets of the same task definition. AWS from outside AWS through IAM Roles Anywhere, with the
# project's own CA (its certificate: hetzner_ca_certificate; its key only in the secret hetzner_secret_name, which
# dev-bot alone reads): per run dev-bot issues two certificates, the host's (pulls the image, reads the worker's
# secrets, ships its logs: the ECS execution role's rights) and the worker's (the credentials sidecar the worker's
# container takes its network from: the ECS task role's rights). Nothing here exists with worker_backend = "ecs".
#
# All of it is part of the gate (dev_worker_ops.tf gate_addresses): who may get the worker's credentials is decided
# here. Applied by the owner locally (or by template-apply, whose role is under gate-boundary); tf-apply's boundary
# allows nothing on Roles Anywhere.

locals {
  hetzner             = var.worker_backend == "hetzner"
  hetzner_secret_name = var.hetzner_secret_name != "" ? var.hetzner_secret_name : "${var.project_name}-hetzner"
  # The subjects (CN) of the certificates dev-bot issues per run: <prefix>-host-<run id>, <prefix>-worker-<run id>.
  # Each role trusts only its own: the worker's certificate never gets the host's rights, nor the reverse
  hetzner_host_cn_prefix   = "${local.name_prefix}-host-"
  hetzner_worker_cn_prefix = "${local.name_prefix}-worker-"
  # By name: dev-bot's environment and the profile name them without waiting on the roles
  hetzner_host_role_name   = "${local.name_prefix}-dev-worker-host-role"
  hetzner_worker_role_name = "${local.name_prefix}-dev-worker-hetzner-role"
  hetzner_host_role_arn    = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.hetzner_host_role_name}"
  hetzner_worker_role_arn  = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.hetzner_worker_role_name}"
  # An AWS session of a certificate lasts an hour; the signing helper renews it as long as the certificate is valid
  # (hetzner_max_run_hours, plus the margin dev-bot adds)
  hetzner_session_seconds = 3600
}

# dev-bot's side (lambda/hetzner_worker.py): what it needs to start, stop and delete a run's server. Names, not
# resources, where a resource would wait on dev-bot's own (the roles and the trust anchor are applied with it)
locals {
  hetzner_settings = local.hetzner ? jsonencode({
    project          = var.project_name
    name_prefix      = local.name_prefix
    region           = var.aws_region
    server_type      = var.hetzner_server_type
    image            = "docker-ce"
    locations        = var.hetzner_locations
    max_run_seconds  = var.hetzner_max_run_hours * 3600
    container        = local.dev_worker_container
    registry         = split("/", aws_ecr_repository.dev_worker.repository_url)[0]
    trust_anchor_arn = aws_rolesanywhere_trust_anchor.hetzner[0].arn
    profile_arn      = aws_rolesanywhere_profile.hetzner[0].arn
    host_role_arn    = local.hetzner_host_role_arn
    worker_role_arn  = local.hetzner_worker_role_arn
    session_seconds  = local.hetzner_session_seconds
  }) : ""

  hetzner_dev_bot_statements = [for statement in [
    {
      # The Hetzner API token and the CA's key: dev-bot is the only role given them
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = one(data.aws_secretsmanager_secret.hetzner[*].arn)
    },
    {
      # The worker's environment and secrets come from its task definition (no resource-level permission)
      Effect   = "Allow"
      Action   = "ecs:DescribeTaskDefinition"
      Resource = "*"
    },
    {
      # A run that ended with messages still in the worker's queue (one sent as its parked server was let go): a new
      # run starts for them
      Effect   = "Allow"
      Action   = "sqs:GetQueueAttributes"
      Resource = aws_sqs_queue.dev_worker_inbox.arn
    },
    {
      # The run record and the revoked certificates (the ops bucket: no role outside the gate writes there)
      Effect   = "Allow"
      Action   = ["s3:GetObject", "s3:PutObject"]
      Resource = "${aws_s3_bucket.dev_ops.arn}/hetzner/*"
    },
    {
      # The CA's certificate from the trust anchor; the CRL of ended runs' certificates
      Effect    = "Allow"
      Action    = ["rolesanywhere:GetTrustAnchor", "rolesanywhere:UpdateCrl"]
      Resource  = "*"
      Condition = { StringEquals = { "aws:ResourceTag/Project" = var.project_name } }
    },
    {
      Effect    = "Allow"
      Action    = ["rolesanywhere:ImportCrl", "rolesanywhere:TagResource"]
      Resource  = "*"
      Condition = { StringEquals = { "aws:RequestTag/Project" = var.project_name } }
    },
  ] : statement if local.hetzner]
}

data "aws_secretsmanager_secret" "hetzner" {
  count = local.hetzner ? 1 : 0
  name  = local.hetzner_secret_name
}

resource "aws_rolesanywhere_trust_anchor" "hetzner" {
  count   = local.hetzner ? 1 : 0
  name    = "${local.name_prefix}-dev-worker"
  enabled = true

  source {
    source_type = "CERTIFICATE_BUNDLE"
    source_data {
      x509_certificate_data = var.hetzner_ca_certificate
    }
  }

  # The Project tag explicitly (not only the root's default tags): both boundaries allow Roles Anywhere by it
  tags = { Project = var.project_name }

  lifecycle {
    precondition {
      condition     = var.hetzner_ca_certificate != ""
      error_message = "worker_backend = \"hetzner\" needs hetzner_ca_certificate (docs/SETUP.md, \"Optional: the worker on Hetzner\")."
    }
  }
}

resource "aws_rolesanywhere_profile" "hetzner" {
  count            = local.hetzner ? 1 : 0
  name             = "${local.name_prefix}-dev-worker"
  enabled          = true
  role_arns        = [aws_iam_role.dev_worker_host[0].arn, aws_iam_role.dev_worker_hetzner[0].arn]
  duration_seconds = local.hetzner_session_seconds
  tags             = { Project = var.project_name }
}

# Trust of a role for the certificates of this trust anchor whose subject starts with `cn_prefix`
locals {
  hetzner_trust = {
    for role, cn_prefix in(local.hetzner ? { host = local.hetzner_host_cn_prefix, worker = local.hetzner_worker_cn_prefix } : {}) : role => jsonencode({
      Version                                     = "2012-10-17"
      Statement = [{
        Effect    = "Allow"
        Principal = { Service = "rolesanywhere.amazonaws.com" }
        Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]
        Condition = {
          ArnEquals  = { "aws:SourceArn" = aws_rolesanywhere_trust_anchor.hetzner[0].arn }
          StringLike = { "aws:PrincipalTag/x509Subject/CN" = "${cn_prefix}*" }
        }
      }]
    })
  }
}

# The host: the ECS execution role's rights (the image of this project's repositories, the worker's log group, the two
# secrets the task definition names). Never the Hetzner secret
resource "aws_iam_role" "dev_worker_host" {
  count = local.hetzner ? 1 : 0
  name  = local.hetzner_host_role_name
  # The gate's boundary (dev_worker_ops.tf): this project's resources only
  permissions_boundary = aws_iam_policy.gate_boundary.arn
  assume_role_policy   = local.hetzner_trust["host"]
}

resource "aws_iam_role_policy" "dev_worker_host" {
  count = local.hetzner ? 1 : 0
  name  = "${local.name_prefix}-dev-worker-host-policy"
  role  = aws_iam_role.dev_worker_host[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        # The worker's repository, and the protected candidate one in candidate mode (candidate.tf)
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = concat([aws_ecr_repository.dev_worker.arn], aws_ecr_repository.dev_worker_candidate[*].arn)
      },
      {
        # The Docker awslogs driver (the worker's and the sidecar's streams) and the bootstrap's own lines
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_worker.arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.dev_worker.arn]
      },
      {
        # Parked (the worker stopped, its billed hour not over): a message in the worker's queue wakes it. The count
        # only: no message is read
        Effect   = "Allow"
        Action   = "sqs:GetQueueAttributes"
        Resource = aws_sqs_queue.dev_worker_inbox.arn
      },
    ]
  })
}

# The worker (its container, through the credentials sidecar): the ECS task role's rights, the same policy document
resource "aws_iam_role" "dev_worker_hetzner" {
  count                = local.hetzner ? 1 : 0
  name                 = local.hetzner_worker_role_name
  permissions_boundary = aws_iam_policy.gate_boundary.arn
  assume_role_policy   = local.hetzner_trust["worker"]
}

resource "aws_iam_role_policy_attachment" "dev_worker_hetzner_read" {
  count      = local.hetzner ? 1 : 0
  role       = aws_iam_role.dev_worker_hetzner[0].name
  policy_arn = aws_iam_policy.project_read.arn
}

resource "aws_iam_role_policy" "dev_worker_hetzner" {
  count  = local.hetzner ? 1 : 0
  name   = "${local.name_prefix}-dev-worker-hetzner-policy"
  role   = aws_iam_role.dev_worker_hetzner[0].id
  policy = local.dev_worker_task_policy
}
