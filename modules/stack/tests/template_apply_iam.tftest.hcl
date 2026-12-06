# template-apply's role has no permissions boundary (it applies the gate), so its own policy keeps every other role of
# the project bounded: it may create or give rights without the boundary only to the gate's role names, a gate role goes
# only to the service it is for, and no boundary is removed or replaced. Offline: the AWS provider is mocked.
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
  # ARNs the policy names, known while planning
  override_resource {
    target          = aws_s3_bucket.dev_ops
    override_during = plan
    values          = { arn = "arn:aws:s3:::example-project-prod-dev-ops-123456789012" }
  }
  override_resource {
    target          = aws_cloudwatch_log_group.dev_ops
    override_during = plan
    values          = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:/aws/codebuild/example-project-prod-template-apply" }
  }
  override_resource {
    target          = aws_codebuild_project.github_gate
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-github-gate" }
  }
  override_resource {
    target          = aws_codebuild_project.image_publish
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-image-publish" }
  }
  override_resource {
    target          = aws_codebuild_project.telegram_setup
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-telegram-setup" }
  }
}

variables {
  project_name              = "example-project"
  environment               = "prod"
  aws_region                = "eu-central-1"
  github_owner              = "example-owner"
  github_repo               = "example-project"
  dev_worker_git_user_name  = "Example Owner"
  dev_worker_git_user_email = "12345+example-owner@users.noreply.github.com"
  oncall_enabled            = false
  template_repository       = "example-owner/ai-dev-bot"
  template_update_enabled   = true
}

run "template_apply_keeps_other_roles_bounded" {
  command = plan
  plan_options {
    target = [aws_iam_role_policy.template_apply]
  }

  # No Allow of template-apply's own policy reaches a role outside the gate's names with a role right (project_apply
  # gives those only with the boundary)
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      statement.Effect != "Allow" || !anytrue([
        for action in flatten([try(statement.Action, [])]) :
        contains(["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:PutRolePermissionsBoundary", "iam:*"], action)
        ]) || !anytrue([
        for resource in flatten([try(statement.Resource, [])]) :
        anytrue([
          for role in ["example-project-prod-fast-lane-role", "example-project-prod-something-new-role", "example-project-staging-dev-bot-role"] :
          can(regex("^${replace(replace(resource, ".", "\\."), "*", ".*")}$", "arn:aws:iam::123456789012:role/${role}"))
        ])
      ])
    ])
    error_message = "template-apply's policy allows a role right without the boundary on a role outside the gate's names"
  }

  # Whatever another policy allows: creating or giving rights to a role outside the gate's names needs the boundary
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      statement.Effect == "Deny"
      && alltrue([for action in ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy"] : contains(flatten([statement.Action]), action)])
      && length(try(statement.NotResource, [])) > 0
      && try(statement.Condition.StringNotEquals["iam:PermissionsBoundary"], "") == "arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary"
    ])
    error_message = "template-apply's policy does not deny an unbounded role outside the gate's names"
  }

  # A gate role goes only to its service (the gate App's key is readable by github-gate's role: never by a Lambda)
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      statement.Effect == "Deny" && statement.Action == "iam:PassRole"
      && contains(flatten([statement.Resource]), "arn:aws:iam::123456789012:role/example-project-prod-github-gate-*")
      && try(statement.Condition.StringNotEquals["iam:PassedToService"], "") == "codebuild.amazonaws.com"
    ])
    error_message = "template-apply's policy lets github-gate's role go to another service than CodeBuild"
  }

  # No boundary removed
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      statement.Effect == "Deny" && statement.Action == "iam:DeleteRolePermissionsBoundary" && statement.Resource == "*"
    ])
    error_message = "template-apply's policy does not deny removing a permissions boundary"
  }
}
