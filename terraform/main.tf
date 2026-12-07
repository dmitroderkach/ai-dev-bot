# The template's own stack (docs/SETUP.md): ai-dev-bot runs its own dev bot (worker, fast lane, gate) and the weekly
# Claude Code update, like any project on the template. The module comes from this repository's own commit
# (`../modules/stack`), so the stack always runs the code it is reviewed with; the gate builds the worker image and runs
# telegram-setup from this repository (template_repository is empty).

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
    key            = "stack/terraform.tfstate"
    region         = "eu-central-1"
    dynamodb_table = "ai-dev-bot-terraform-locks"
    encrypt        = true
  }
}

provider "aws" {
  region = "eu-central-1"

  default_tags {
    tags = {
      Project     = "ai-dev-bot"
      Environment = "prod"
      ManagedBy   = "terraform"
    }
  }
}

module "stack" {
  source = "../modules/stack"

  project_name              = "ai-dev-bot"
  environment               = "prod"
  aws_region                = "eu-central-1"
  github_owner              = "dmitroderkach"
  github_repo               = "ai-dev-bot"
  dev_worker_git_user_name  = "Dmytro Derkach"
  dev_worker_git_user_email = "14731091+dmitroderkach@users.noreply.github.com"

  # This repository's OIDC customization uses the immutable subject (gh api
  # repos/dmitroderkach/ai-dev-bot/actions/oidc/customization/sub): the CI role trusts only it
  github_oidc_subject_prefix = "repo:dmitroderkach@14731091/ai-dev-bot@1484633021"

  # The automation GitHub App (ai-dev-bot-automation): dispatches the weekly Claude Code update and opens its PR
  automation_github_app_id              = "6073596"
  automation_github_app_installation_id = "189389011"

  # The template has no on-call of its own (a project's on-call calls the template's agent run: docs/ONCALL.md); the
  # template's own Claude Code update runs from here
  oncall_enabled             = false
  claude_code_update_enabled = true

  # The template does not subscribe to its own releases
  template_update_enabled = false

  # The Gemini speech budget's pull subscription: youtube-pip shares the GCP project and pulls the default one
  dev_worker_tts_budget_subscription = "tts-budget-worker-ai-dev-bot"
}

# Temporary, this stack only: 1.0.0-rc.13 (applied here at 02714ac) created the CI role and its policy without count;
# the module has count again, so they go back to index 0 with no change. Remove after the owner's next local apply
moved {
  from = module.stack.aws_iam_role.ci
  to   = module.stack.aws_iam_role.ci[0]
}

moved {
  from = module.stack.aws_iam_role_policy.ci
  to   = module.stack.aws_iam_role_policy.ci[0]
}

# Temporary, this stack only: the candidate test path (candidate.tf, image-build) exists only where the worker is built
# from this repository (template_repository empty) and its resources got count; this stack keeps them at index 0 with no
# change. Remove after the owner's next local apply
moved {
  from = module.stack.aws_ecr_repository.dev_worker_candidate
  to   = module.stack.aws_ecr_repository.dev_worker_candidate[0]
}

moved {
  from = module.stack.aws_ecr_lifecycle_policy.dev_worker_candidate
  to   = module.stack.aws_ecr_lifecycle_policy.dev_worker_candidate[0]
}

moved {
  from = module.stack.aws_ecr_repository_policy.dev_worker_candidate_lambda
  to   = module.stack.aws_ecr_repository_policy.dev_worker_candidate_lambda[0]
}

moved {
  from = module.stack.aws_ecs_task_definition.dev_worker_candidate
  to   = module.stack.aws_ecs_task_definition.dev_worker_candidate[0]
}

moved {
  from = module.stack.aws_sqs_queue.fast_lane_candidate_inbox
  to   = module.stack.aws_sqs_queue.fast_lane_candidate_inbox[0]
}

moved {
  from = module.stack.aws_cloudwatch_log_group.fast_lane_candidate
  to   = module.stack.aws_cloudwatch_log_group.fast_lane_candidate[0]
}

moved {
  from = module.stack.aws_lambda_function.fast_lane_candidate
  to   = module.stack.aws_lambda_function.fast_lane_candidate[0]
}

moved {
  from = module.stack.aws_lambda_function_event_invoke_config.fast_lane_candidate
  to   = module.stack.aws_lambda_function_event_invoke_config.fast_lane_candidate[0]
}

moved {
  from = module.stack.aws_iam_role.image_candidate
  to   = module.stack.aws_iam_role.image_candidate[0]
}

moved {
  from = module.stack.aws_iam_role_policy.image_candidate
  to   = module.stack.aws_iam_role_policy.image_candidate[0]
}

moved {
  from = module.stack.aws_codebuild_project.image_candidate
  to   = module.stack.aws_codebuild_project.image_candidate[0]
}

moved {
  from = module.stack.aws_ecr_repository.image_candidates
  to   = module.stack.aws_ecr_repository.image_candidates[0]
}

moved {
  from = module.stack.aws_ecr_lifecycle_policy.image_candidates
  to   = module.stack.aws_ecr_lifecycle_policy.image_candidates[0]
}

moved {
  from = module.stack.aws_iam_role.image_build
  to   = module.stack.aws_iam_role.image_build[0]
}

moved {
  from = module.stack.aws_iam_role_policy.image_build
  to   = module.stack.aws_iam_role_policy.image_build[0]
}

moved {
  from = module.stack.aws_codebuild_project.image_build
  to   = module.stack.aws_codebuild_project.image_build[0]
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

output "name_prefix" {
  value = module.stack.name_prefix
}

output "state_bucket" {
  value = module.stack.state_bucket
}
