# IAM takes a managed policy of at most 6144 characters (whitespace not counted; jsonencode writes none): a longer
# permissions boundary fails the owner's local apply. The boundary repeats the project name (every pattern is
# <project>-…), so it is checked with a 30-character project name and the ARNs as long as the real ones. Offline: the
# AWS provider is mocked. Run: terraform -chdir=modules/stack init -backend=false && terraform -chdir=modules/stack test

mock_provider "aws" {
  override_data {
    target = data.aws_availability_zones.available
    values = { names = ["eu-central-1a"] }
  }
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }
  # Secret ARNs end in a random 6-character suffix
  override_data {
    target = data.aws_secretsmanager_secret.dev_worker
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-project-with-long-name-dev-worker-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.gate_github_app
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-project-with-long-name-gate-github-app-AbCdEf" }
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
}

run "boundary_fits_iam" {
  command = plan
  # Only the boundary (and what it reads): other names of the module have limits of their own (an S3 bucket name takes
  # at most 63 characters)
  plan_options {
    target = [aws_iam_policy.project_boundary]
  }

  assert {
    condition     = length(aws_iam_policy.project_boundary.policy) < 6144
    error_message = "The permissions boundary is ${length(aws_iam_policy.project_boundary.policy)} characters with a 30-character project name (IAM's limit: 6144)"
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
