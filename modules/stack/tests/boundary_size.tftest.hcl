# IAM takes a managed policy of at most 6144 characters (whitespace not counted; jsonencode writes none): a longer
# permissions boundary fails the owner's local apply. Both boundaries (the project's and the gate's, dev_worker_ops.tf)
# repeat the project name (every pattern is <project>-…), so they are checked with a 30-character project name and the
# ARNs as long as the real ones, in their longest form: every secret and the runner repository named by inputs outside
# the project's names (gate-boundary names each exactly). Offline: the AWS provider is mocked.
# Run: terraform -chdir=modules/stack init -backend=false && terraform -chdir=modules/stack test

mock_provider "aws" {
  override_data {
    target = data.aws_availability_zones.available
    values = { names = ["eu-central-1a"] }
  }
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }
  # Secret ARNs end in a random 6-character suffix; names from inputs, none of them <project_name>-…
  override_data {
    target = data.aws_secretsmanager_secret.dev_worker
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:custom/dev-worker-of-the-example-project-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.gate_github_app
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:custom/gate-github-app-of-the-example-project-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.oncall
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:shared/telegram-oncall-of-several-projects-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.project_budget_alert_email
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:shared/budget-alert-email-of-the-team-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.github_app_private_key
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:shared/automation-github-app-private-key-AbCdEf" }
  }
  # The worker on Hetzner (run "boundary_fits_iam_on_hetzner"): its secret is in the project's boundary too
  override_data {
    target = data.aws_secretsmanager_secret.hetzner
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-project-with-long-name-hetzner-AbCdEf" }
  }
  override_resource {
    target          = aws_sqs_queue.dev_worker_inbox
    override_during = plan
    values          = { arn = "arn:aws:sqs:eu-central-1:123456789012:example-project-with-long-name-prod-dev-worker-inbox.fifo" }
  }
}

variables {
  # 30 characters
  project_name              = "example-project-with-long-name"
  environment               = "prod"
  aws_region                = "eu-central-1"
  github_owner              = "example-owner"
  github_repo               = "example-project"
  dev_worker_git_user_name  = "Example Owner"
  dev_worker_git_user_email = "12345+example-owner@users.noreply.github.com"
  oncall_enabled            = false
  # A runner repository outside the project's names (shared): gate-boundary names it exactly
  runner_ecr_repository_name = "shared-self-hosted-runner-images"
  runner_ecr_repository_arn  = "arn:aws:ecr:eu-central-1:123456789012:repository/shared-self-hosted-runner-images"
}

run "boundary_fits_iam" {
  command = plan
  # Only the boundaries (and what they read): other names of the module have limits of their own (an S3 bucket name
  # takes at most 63 characters)
  plan_options {
    target = [aws_iam_policy.project_boundary, aws_iam_policy.gate_boundary]
  }

  assert {
    condition     = length(aws_iam_policy.project_boundary.policy) < 6144
    error_message = "The permissions boundary is ${length(aws_iam_policy.project_boundary.policy)} characters with a 30-character project name (IAM's limit: 6144)"
  }

  assert {
    condition     = length(aws_iam_policy.gate_boundary.policy) < 6144
    error_message = "The gate's boundary is ${length(aws_iam_policy.gate_boundary.policy)} characters with a 30-character project name (IAM's limit: 6144)"
  }

  # IAM users, groups, their keys and identity providers have no deny of their own (dev_worker_ops.tf,
  # gate_deny_statements): no Allow may reach them. IAM actions are allowed only on this project's roles and policies
  # (by ARN), or Get* / List* / CreateServiceLinkedRole (with a condition) anywhere; nothing allows everything.
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement : statement.Effect != "Allow" || (
        alltrue([for resource in flatten([statement.Resource]) : !can(regex("^arn:aws:iam::[^:]*:(user|group|oidc-provider|saml-provider|server-certificate|mfa|sms-mfa)", resource))]) &&
        alltrue([for action in flatten([statement.Action]) : !startswith(action, "iam:") || contains(["iam:Get*", "iam:List*", "iam:CreateServiceLinkedRole"], action) || alltrue([for resource in flatten([statement.Resource]) : can(regex("^arn:aws:iam::\\*:(role|policy)/", resource))])]) &&
        !(contains(flatten([statement.Action]), "*") && contains(flatten([statement.Resource]), "*")) &&
        !contains(flatten([statement.Action]), "iam:*")
      )
    ])
    error_message = "An Allow of the permissions boundary reaches IAM users, groups or identity providers"
  }

  # template-apply (dev_worker_ops.tf) merges and applies the gate: no role under the boundary may start or retry it,
  # in any form (an unconditional Deny whose actions and resources cover each start action and its project; only
  # dev-bot's role, outside the boundary, has an Allow for it), nor change or pass its role
  assert {
    condition = alltrue([
      for action in ["codebuild:StartBuild", "codebuild:StartBuildBatch", "codebuild:RetryBuild", "codebuild:RetryBuildBatch"] : anytrue([
        for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement : (
          statement.Effect == "Deny" && try(statement.Condition, null) == null &&
          (
            try(statement.NotAction, null) != null
            ? !anytrue([for pattern in flatten([statement.NotAction]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
            : anytrue([for pattern in flatten([try(statement.Action, [])]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
          ) &&
          anytrue([for resource in flatten([try(statement.Resource, [])]) : can(regex("^${replace(replace(resource, ".", "\\."), "*", ".*")}$", "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-with-long-name-prod-template-apply"))])
        )
      ])
    ])
    error_message = "The permissions boundary does not deny starting template-apply to every role under it"
  }

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement :
      statement.Effect == "Deny" && contains(flatten([try(statement.Action, [])]), "iam:PassRole") && contains(flatten([try(statement.Resource, [])]), "arn:aws:iam::*:role/example-project-with-long-name-prod-template-apply-*")
    ])
    error_message = "The permissions boundary does not protect template-apply's role"
  }
}

# The worker on Hetzner adds Roles Anywhere to gate-boundary and the Hetzner secret to the project's boundary
run "boundary_fits_iam_on_hetzner" {
  command = plan
  plan_options {
    target = [aws_iam_policy.project_boundary, aws_iam_policy.gate_boundary]
  }

  variables {
    worker_backend         = "hetzner"
    hetzner_ca_certificate = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
  }

  assert {
    condition     = length(aws_iam_policy.project_boundary.policy) < 6144 && length(aws_iam_policy.gate_boundary.policy) < 6144
    error_message = "On Hetzner a boundary is over IAM's 6144 characters: project ${length(aws_iam_policy.project_boundary.policy)}, gate ${length(aws_iam_policy.gate_boundary.policy)}"
  }
}
