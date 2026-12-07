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

# The candidate test path exists only where the worker is built from this repository (candidate.tf, worker_built_here):
# the template update that brings that rule removes it from a project on the template (this file's variables), and
# template-apply applies the removal with one ✅. Every delete of it is allowed by template-apply's policies (its own
# and project_apply) and by gate-boundary, and denied by neither. The repositories go with their images: force_delete
# is in their state since they were created (0.2.0), so DeleteRepository (force) is the only right that takes.
run "template_apply_may_remove_the_candidate_feature" {
  command = plan
  plan_options {
    target = [aws_iam_role_policy.template_apply, aws_iam_policy.project_apply, aws_iam_policy.gate_boundary]
  }

  assert {
    condition = alltrue([
      for request in [
        "ecr:DeleteRepository arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-dev-worker-candidate",
        "ecr:DeleteRepositoryPolicy arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-dev-worker-candidate",
        "ecr:DeleteLifecyclePolicy arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-dev-worker-candidate",
        "ecr:DeleteRepository arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-image-candidates",
        "ecr:DeleteLifecyclePolicy arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-image-candidates",
        "iam:DeleteRolePolicy arn:aws:iam::123456789012:role/example-project-prod-image-build-role",
        "iam:DeleteRole arn:aws:iam::123456789012:role/example-project-prod-image-build-role",
        "iam:DeleteRolePolicy arn:aws:iam::123456789012:role/example-project-prod-image-candidate-role",
        "iam:DeleteRole arn:aws:iam::123456789012:role/example-project-prod-image-candidate-role",
        "codebuild:DeleteProject arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-image-build",
        "codebuild:DeleteProject arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-image-candidate",
        "lambda:DeleteFunction arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-fast-lane-candidate",
        "lambda:DeleteFunctionEventInvokeConfig arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-fast-lane-candidate",
        "sqs:DeleteQueue arn:aws:sqs:eu-central-1:123456789012:example-project-prod-fast-lane-candidate-inbox.fifo",
        "logs:DeleteLogGroup arn:aws:logs:eu-central-1:123456789012:log-group:/aws/lambda/example-project-prod-fast-lane-candidate",
        "logs:DeleteLogGroup arn:aws:logs:eu-central-1:123456789012:log-group:/aws/codebuild/example-project-prod-image-build",
        "logs:DeleteLogGroup arn:aws:logs:eu-central-1:123456789012:log-group:/aws/codebuild/example-project-prod-image-candidate",
        "ecs:DeregisterTaskDefinition *",
        ] : (
        # Allowed by template-apply's own policy or project_apply (a condition there is the role's boundary: these
        # roles are under the gate's)
        anytrue([
          for statement in concat(jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement, jsondecode(aws_iam_policy.project_apply.policy).Statement) :
          statement.Effect == "Allow"
          && anytrue([for pattern in flatten([statement.Action]) : can(regex("^${replace(pattern, "*", ".*")}$", split(" ", request)[0]))])
          && anytrue([for pattern in flatten([statement.Resource]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", split(" ", request)[1]))])
          && (try(statement.Condition, null) == null || try(statement.Condition.StringEquals["iam:PermissionsBoundary"], "") == "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary")
        ])
        # and by gate-boundary, which template-apply's role is under
        && anytrue([
          for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
          statement.Effect == "Allow" && try(statement.Condition, null) == null
          && anytrue([for pattern in flatten([statement.Action]) : can(regex("^${replace(pattern, "*", ".*")}$", split(" ", request)[0]))])
          && anytrue([for pattern in flatten([statement.Resource]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", split(" ", request)[1]))])
        ])
        # and denied by no statement of either (a Deny conditioned on a role without one of the boundaries, or on alarm
        # actions, does not apply to these requests)
        && !anytrue([
          for statement in concat(jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement, jsondecode(aws_iam_policy.gate_boundary.policy).Statement) :
          statement.Effect == "Deny"
          && anytrue([for pattern in flatten([try(statement.Action, [])]) : can(regex("^${replace(pattern, "*", ".*")}$", split(" ", request)[0]))])
          && (
            anytrue([for pattern in flatten([try(statement.Resource, [])]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", split(" ", request)[1]))])
            || (try(statement.NotResource, null) != null && !anytrue([for pattern in flatten([try(statement.NotResource, [])]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", split(" ", request)[1]))]))
          )
          && !contains(flatten([for key, value in try(statement.Condition.StringNotEquals, {}) : flatten([value]) if key == "iam:PermissionsBoundary"]), "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary")
          && !contains(keys(try(statement.Condition, {})), "StringEquals")
          && !contains(keys(try(statement.Condition, {})), "ForAnyValue:StringNotLike")
        ])
      )
    ])
    error_message = "template-apply may not delete every resource of the candidate test path"
  }
}
