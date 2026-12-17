# A throwaway second stack of this repository (README.md beside this file): the live check of the worker on Hetzner
# (worker_backend = "hetzner", docs/DEV_WORKER.md "Backends") with its own bot and chat, destroyed after the check. The
# module comes from this repository's own commit (`../../modules/stack`), like the template's own stack
# (terraform/main.tf); its state is a key of its own in the same state bucket. Every apply of it is the owner's local
# one: its gate builds cannot read this state (their rights are hetzner-test-* only), so no dev-ops plan for it.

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

  backend "s3" {
    bucket         = "ai-dev-bot-tf-state-387568562943"
    key            = "hetzner-test/terraform.tfstate"
    region         = "eu-central-1"
    dynamodb_table = "ai-dev-bot-terraform-locks"
    encrypt        = true
  }
}

provider "aws" {
  region = "eu-central-1"

  default_tags {
    tags = {
      Project     = "hetzner-test"
      Environment = "prod"
      ManagedBy   = "terraform"
    }
  }
}

locals {
  # The CA's certificate (public; README.md, step 2): committed beside this file. Its key is only in the secret
  # hetzner-test-hetzner. Missing: the plan stops at the trust anchor's precondition
  ca_certificate_file = "${path.module}/hetzner-ca.crt"
}

module "stack" {
  source = "../../modules/stack"

  project_name              = "hetzner-test"
  environment               = "prod"
  aws_region                = "eu-central-1"
  github_owner              = "dmitroderkach"
  github_repo               = "ai-dev-bot"
  terraform_dir             = "terraform/hetzner-test"
  dev_worker_git_user_name  = "Dmytro Derkach"
  dev_worker_git_user_email = "14731091+dmitroderkach@users.noreply.github.com"

  # The worker on Hetzner, the subject of the check
  worker_backend         = "hetzner"
  hetzner_ca_certificate = fileexists(local.ca_certificate_file) ? file(local.ca_certificate_file) : ""

  # The ai-dev-bot repository's Apps, reused (their keys copied into this stack's secrets, README.md step 3): the
  # logins the worker and the fast lane trust are theirs, not hetzner-test-*
  automation_github_app_id              = "6073596"
  automation_github_app_installation_id = "189389011"
  trusted_github_logins                 = ["dmitroderkach", "ai-dev-bot-dev-worker[bot]", "ai-dev-bot-automation[bot]", "ai-dev-bot-gate[bot]"]

  # The account's GitHub OIDC provider and the repository's CI role variable belong to ai-dev-bot's stack; no on-call,
  # no template updates, no budget of its own (a test of days)
  ci_oidc_enabled         = false
  oncall_enabled          = false
  template_update_enabled = false
  budget_enabled          = false

  # No voice in the test chat (google_tts_api_key "" in both secrets)
  dev_worker_tts_monthly_budget_usd  = 0
  dev_worker_tts_budget_subscription = "tts-budget-worker-hetzner-test"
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

output "name_prefix" {
  value = module.stack.name_prefix
}

output "state_bucket" {
  value = module.stack.state_bucket
}
