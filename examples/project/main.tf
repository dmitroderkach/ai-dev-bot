# Example root configuration of a project (docs/SETUP.md): backend, provider and one module call. CI validates it
# with `terraform init -backend=false && terraform validate`; a real project copies it to terraform/ in its own
# repository, points `source` at this repository with a tag (git::https://github.com/<owner>/ai-dev-bot.git//modules/stack?ref=v1.0.0)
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

  # The automation GitHub App: dispatches the scheduled workflows (the on-call, the template update)
  automation_github_app_id              = "123456"
  automation_github_app_installation_id = "12345678"

  # The daily on-call (docs/ONCALL.md): the scheduler dispatches .github/workflows/oncall.yml (oncall_workflow), this
  # example's own checks with the template's agent run (examples/project/.github/workflows/oncall.yml); with template
  # updates its `uses:` pin moves with the module source
  oncall_enabled = true

  # Template updates (docs/TEMPLATE_UPDATES.md): the worker image and telegram-setup from the template at the pinned
  # version, and a PR in this repository for each newer published release
  # template_repository     = "<owner>/ai-dev-bot"
  # template_update_enabled = true

  # The repository's OIDC subject when it is the immutable form (docs/SETUP.md, step 4.5)
  # github_oidc_subject_prefix = "repo:<owner>@<owner id>/<repo>@<repo id>"
}

# The gate reads these two from the root plan (gate/report.py): keep them under these names
output "dev_worker_gate_addresses" {
  value = module.stack.dev_worker_gate_addresses
}

output "dev_worker_permissions_boundary" {
  value = module.stack.dev_worker_permissions_boundary
}

# Setup (docs/SETUP.md): the Telegram webhook (step 6) and the repository variables (step 7)
output "dev_bot_webhook_url" {
  value = module.stack.dev_bot_webhook_url
}

output "ci_role_arn" {
  value = module.stack.ci_role_arn
}

output "name_prefix" {
  value = module.stack.name_prefix
}

output "state_bucket" {
  value = module.stack.state_bucket
}
