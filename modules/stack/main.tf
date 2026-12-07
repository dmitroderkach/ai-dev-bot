# The stack module: the dev worker (docs/DEV_WORKER.md), its fast lane, the gate (dev_worker_ops.tf), the on-call and
# Claude Code update schedules, and what they share (network, Lambda dependencies layer, budget). The project's root
# configuration holds the backend, the provider (default tags Project / Environment) and one `module "stack"` call.

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }
}

data "aws_caller_identity" "current" {}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  name_prefix = "${var.project_name}-${var.environment}"
  # Addresses of this module's resources in the root plan (the gate's report compares them)
  address_prefix = var.module_address == "" ? "" : "${var.module_address}."

  oncall_secret_name             = var.oncall_secret_name != "" ? var.oncall_secret_name : "${var.project_name}-oncall"
  budget_alert_email_secret_name = var.budget_alert_email_secret_name != "" ? var.budget_alert_email_secret_name : "${var.project_name}-budget-alert-email"
  automation_app_key_secret_name = var.automation_github_app_private_key_secret_name != "" ? var.automation_github_app_private_key_secret_name : "${var.project_name}-github-app-private-key"

  # The worker's tasks: the module's network, or the project's
  worker_subnet_ids         = var.create_network ? [aws_subnet.public[0].id] : var.worker_subnet_ids
  worker_security_group_ids = var.create_network ? [aws_security_group.worker[0].id] : var.worker_security_group_ids
}

# JSON: claude_code_oauth_token, telegram_bot_token, telegram_chat_id, github_read_token, google_tts_api_key (filled by
# hand, docs/SETUP.md)
data "aws_secretsmanager_secret" "oncall" {
  name = local.oncall_secret_name
}

data "aws_secretsmanager_secret" "project_budget_alert_email" {
  name = local.budget_alert_email_secret_name
}

data "aws_secretsmanager_secret_version" "project_budget_alert_email" {
  count     = var.budget_enabled ? 1 : 0
  secret_id = data.aws_secretsmanager_secret.project_budget_alert_email.id
}

# ------------------------------------------------------------------------------------------------ network

resource "aws_vpc" "worker" {
  count                = var.create_network ? 1 : 0
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name = "${local.name_prefix}-vpc"
  }
}

resource "aws_internet_gateway" "worker" {
  count  = var.create_network ? 1 : 0
  vpc_id = aws_vpc.worker[0].id

  tags = {
    Name = "${local.name_prefix}-igw"
  }
}

resource "aws_subnet" "public" {
  count                   = var.create_network ? 1 : 0
  vpc_id                  = aws_vpc.worker[0].id
  cidr_block              = var.public_subnet_cidr
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = true

  tags = {
    Name = "${local.name_prefix}-public-subnet"
  }
}

resource "aws_route_table" "public" {
  count  = var.create_network ? 1 : 0
  vpc_id = aws_vpc.worker[0].id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.worker[0].id
  }

  tags = {
    Name = "${local.name_prefix}-public-rt"
  }
}

resource "aws_route_table_association" "public" {
  count          = var.create_network ? 1 : 0
  subnet_id      = aws_subnet.public[0].id
  route_table_id = aws_route_table.public[0].id
}

resource "aws_security_group" "worker" {
  count       = var.create_network ? 1 : 0
  name        = "${local.name_prefix}-worker-sg"
  description = "Egress-only security group of the dev worker tasks"
  vpc_id      = aws_vpc.worker[0].id

  egress {
    from_port        = 0
    to_port          = 0
    protocol         = "-1"
    cidr_blocks      = ["0.0.0.0/0"]
    ipv6_cidr_blocks = ["::/0"]
  }
}

# ------------------------------------------------------------------------------------------------ Lambda dependencies

# Layer zip with `python/` at the archive root (AWS Lambda Python layer layout); lambda/build-layer.sh fills it first,
# from the hash-pinned wheels of lambda/requirements.lock, extracted as stored (no pip, no installer files): the same
# tree on every host, its digest the committed lambda/layer.sha256 (build-layer.sh and CI's lambda-layer job check it).
data "archive_file" "lambda_deps_layer" {
  type        = "zip"
  source_dir  = "${path.module}/lambda/layer"
  output_path = "${path.module}/lambda/deps-layer.zip"
  # Same zip for the same tree on every machine: the provider stores the files' paths and bytes only (no directory
  # entries, a zero timestamp) and this mode instead of the host's umask, so a plan in CodeBuild matches one made locally
  output_file_mode = "0666"
}

resource "aws_lambda_layer_version" "lambda_deps" {
  layer_name               = "${local.name_prefix}-lambda-deps"
  filename                 = data.archive_file.lambda_deps_layer.output_path
  source_code_hash         = data.archive_file.lambda_deps_layer.output_base64sha256
  compatible_runtimes      = ["python3.12"]
  compatible_architectures = ["x86_64"]

  # The zip's path differs between a root that built the layer itself and a project consuming this module (it lives
  # under .terraform/modules there); a new version is published only when the content (source_code_hash) changes
  lifecycle {
    ignore_changes = [filename]
  }
}

# ------------------------------------------------------------------------------------------------ budget

resource "aws_budgets_budget" "project_monthly" {
  count        = var.budget_enabled ? 1 : 0
  name         = "${local.name_prefix}-project-monthly"
  budget_type  = "COST"
  limit_amount = format("%.2f", var.project_monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "TagKeyValue"
    values = [format("user:Project$%s", var.project_name)]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = var.project_budget_alert_threshold_percent
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [trimspace(data.aws_secretsmanager_secret_version.project_budget_alert_email[0].secret_string)]
  }
}
