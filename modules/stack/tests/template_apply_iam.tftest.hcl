# template-apply's role is under the gate's boundary, not the project's (it applies the gate). Its own policy keeps
# every role bounded too (gate-boundary enforces the same: modules/stack/tests/gate_boundary.tftest.hcl): it may create
# or give rights to a role only with one of the two boundaries, with the gate's boundary only by the gate's exact role
# names, a gate role goes only to the service it is for, and no boundary is removed. Offline: the AWS provider is mocked.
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

run "template_apply_keeps_every_role_bounded" {
  command = plan
  plan_options {
    target = [aws_iam_role_policy.template_apply]
  }

  # Every Allow of a role right in template-apply's own policy needs the gate's boundary on the role and names the gate's
  # roles exactly (project_apply gives role rights only with the project's boundary): no wildcard, no other role
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      statement.Effect != "Allow" || !anytrue([
        for action in flatten([try(statement.Action, [])]) :
        contains(["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePolicy", "iam:DetachRolePolicy", "iam:*"], action)
        ]) || (
        try(statement.Condition.StringEquals["iam:PermissionsBoundary"], "") == "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"
        && alltrue([for resource in flatten([statement.Resource]) : !strcontains(resource, "*")])
        && !anytrue([
          for resource in flatten([statement.Resource]) :
          contains(["fast-lane", "something-new", "dev-x", "tf-apply", "oncall-schedule-lambda", "ci"], trimsuffix(trimprefix(resource, "arn:aws:iam::123456789012:role/example-project-prod-"), "-role"))
        ])
      )
    ])
    error_message = "template-apply's policy allows a role right without the gate's boundary, or on a role outside the gate's names"
  }

  # Whatever another policy allows: a role is created, given rights or a boundary only with one of the two boundaries
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      statement.Effect == "Deny" && try(statement.Resource, "") == "*"
      && alltrue([for action in ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:PutRolePermissionsBoundary"] : contains(flatten([statement.Action]), action)])
      && toset(flatten([try(statement.Condition.StringNotEquals["iam:PermissionsBoundary"], [])])) == toset(["arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary", "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"])
    ])
    error_message = "template-apply's policy does not deny a role without one of the two boundaries"
  }

  # Each gate role goes only to its service (the gate App's key is readable by github-gate's role: never by a Lambda)
  assert {
    condition = alltrue([
      for role, service in {
        "github-gate"          = "codebuild.amazonaws.com"
        "template-apply"       = "codebuild.amazonaws.com"
        "tf-plan"              = "codebuild.amazonaws.com"
        "tf-apply"             = "codebuild.amazonaws.com"
        "image-build"          = "codebuild.amazonaws.com"
        "image-publish"        = "codebuild.amazonaws.com"
        "image-candidate"      = "codebuild.amazonaws.com"
        "telegram-setup"       = "codebuild.amazonaws.com"
        "dev-bot"              = "lambda.amazonaws.com"
        "dev-ops-lambda"       = "lambda.amazonaws.com"
        "dev-worker-task"      = "ecs-tasks.amazonaws.com"
        "dev-worker-execution" = "ecs-tasks.amazonaws.com"
        } : anytrue([
          for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
          statement.Effect == "Deny" && statement.Action == "iam:PassRole"
          && contains(flatten([statement.Resource]), "arn:aws:iam::123456789012:role/example-project-prod-${role}-role")
          && try(statement.Condition.StringNotEquals["iam:PassedToService"], "") == service
      ])
    ])
    error_message = "template-apply's policy lets a gate role go to another service than its own"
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
