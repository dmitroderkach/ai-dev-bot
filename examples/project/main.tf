# Example root configuration of a project (docs/SETUP.md): backend, provider and one module call. CI validates it
# with `terraform init -backend=false && terraform validate`; a real project copies it to terraform/ in its own
# repository, points `source` at this repository with a tag (git::https://github.com/<owner>/ai-dev-bot.git//modules/stack?ref=v0.1.0)
# and fills the values.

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

  # backend "s3" {
  #   bucket         = "<project>-tf-state-<account id>"
  #   key            = "stack/terraform.tfstate"
  #   region         = "eu-central-1"
  #   dynamodb_table = "<project>-terraform-locks"
  #   encrypt        = true
  # }
}

provider "aws" {
  region = "eu-central-1"

  default_tags {
    tags = {
      Project     = "example-project"
      Environment = "prod"
      ManagedBy   = "terraform"
    }
  }
}

module "stack" {
  source = "../../modules/stack"

  project_name              = "example-project"
  environment               = "prod"
  aws_region                = "eu-central-1"
  github_owner              = "example-owner"
  github_repo               = "example-project"
  dev_worker_git_user_name  = "Example Owner"
  dev_worker_git_user_email = "12345+example-owner@users.noreply.github.com"

  # The automation GitHub App: dispatches the scheduled workflows, opens the Claude Code update PR
  automation_github_app_id              = "123456"
  automation_github_app_installation_id = "12345678"

  oncall_enabled             = false
  claude_code_update_enabled = true
}

# The gate reads these two from the root plan (gate/report.py): keep them under these names
output "dev_worker_gate_addresses" {
  value = module.stack.dev_worker_gate_addresses
}

output "dev_worker_permissions_boundary" {
  value = module.stack.dev_worker_permissions_boundary
}

output "dev_bot_webhook_url" {
  value = module.stack.dev_bot_webhook_url
}

output "ci_role_arn" {
  value = module.stack.ci_role_arn
}
