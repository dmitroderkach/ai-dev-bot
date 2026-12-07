# The two permissions boundaries (dev_worker_ops.tf): the project's (aws_iam_policy.project_boundary) and the gate's
# (aws_iam_policy.gate_boundary). Every role of the module carries one of them; gate-boundary allows nothing outside the
# project's resources but global reads and the few global actions the gate needs; no role under either boundary can
# change the boundaries or which role is under which (only the owner's local apply can); a role is created or given
# rights only with one of the two; and gate-boundary covers every Allow the gate's roles are given, so putting them
# under it breaks nothing. Their size: modules/stack/tests/boundary_size.tftest.hcl. Offline: the AWS provider is
# mocked; the ARNs the policies name are known while planning (overrides). Run: terraform -chdir=modules/stack init
# -backend=false && terraform -chdir=modules/stack test

mock_provider "aws" {
  override_data {
    target = data.aws_availability_zones.available
    values = { names = ["eu-central-1a"] }
  }
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }
  # The account's GitHub OIDC provider (one per account), when the stack reads it instead of creating it
  override_data {
    target = data.aws_iam_openid_connect_provider.github
    values = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  # Secrets named by inputs, none of them <project_name>-… (the longest gate-boundary: each by its exact ARN)
  override_data {
    target = data.aws_secretsmanager_secret.oncall
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:shared/telegram-oncall-of-several-projects-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.dev_worker
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:custom/dev-worker-of-the-example-project-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.gate_github_app
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:custom/gate-github-app-of-the-example-project-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.project_budget_alert_email
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:shared/budget-alert-email-of-the-team-AbCdEf" }
  }
  override_data {
    target = data.aws_secretsmanager_secret.github_app_private_key
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:shared/automation-github-app-private-key-AbCdEf" }
  }
  # The boundaries' ARNs (the roles name them)
  override_resource {
    target          = aws_iam_policy.project_boundary
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary" }
  }
  override_resource {
    target          = aws_iam_policy.gate_boundary
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary" }
  }
  # Every other ARN the gate roles' policies name
  override_resource {
    target          = aws_s3_bucket.dev_ops
    override_during = plan
    values          = { arn = "arn:aws:s3:::example-project-prod-dev-ops-123456789012" }
  }
  override_resource {
    target          = aws_s3_bucket.dev_worker_state
    override_during = plan
    values          = { arn = "arn:aws:s3:::example-project-prod-dev-worker-state-123456789012" }
  }
  override_resource {
    target          = aws_cloudwatch_log_group.dev_ops
    override_during = plan
    values          = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:/aws/codebuild/example-project-prod-tf-plan" }
  }
  override_resource {
    target          = aws_sqs_queue.dev_worker_inbox
    override_during = plan
    values          = { arn = "arn:aws:sqs:eu-central-1:123456789012:example-project-prod-dev-worker-inbox.fifo" }
  }
  override_resource {
    target          = aws_sqs_queue.fast_lane_inbox
    override_during = plan
    values          = { arn = "arn:aws:sqs:eu-central-1:123456789012:example-project-prod-fast-lane-inbox.fifo" }
  }
  override_resource {
    target          = aws_sqs_queue.fast_lane_candidate_inbox
    override_during = plan
    values          = { arn = "arn:aws:sqs:eu-central-1:123456789012:example-project-prod-fast-lane-candidate-inbox.fifo" }
  }
  override_resource {
    target          = aws_ecr_repository.image_candidates
    override_during = plan
    values          = { arn = "arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-image-candidates" }
  }
  override_resource {
    target          = aws_ecr_repository.dev_worker
    override_during = plan
    values          = { arn = "arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-dev-worker" }
  }
  override_resource {
    target          = aws_ecr_repository.dev_worker_candidate
    override_during = plan
    values          = { arn = "arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-dev-worker-candidate" }
  }
  override_resource {
    target          = aws_lambda_function.dev_ops
    override_during = plan
    values          = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-dev-ops" }
  }
  override_resource {
    target          = aws_lambda_function.fast_lane
    override_during = plan
    values          = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-fast-lane" }
  }
  override_resource {
    target          = aws_lambda_function.fast_lane_candidate
    override_during = plan
    values          = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-fast-lane-candidate" }
  }
  # The fast lane's policy (the candidate test path's rights: run "a_project_on_the_template_has_no_candidate_feature")
  override_resource {
    target          = aws_lambda_function.dev_bot
    override_during = plan
    values          = { arn = "arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-dev-bot" }
  }
  override_resource {
    target          = aws_cloudwatch_log_group.fast_lane
    override_during = plan
    values          = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:/aws/lambda/example-project-prod-fast-lane" }
  }
  override_resource {
    target          = aws_cloudwatch_log_group.fast_lane_candidate
    override_during = plan
    values          = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:/aws/lambda/example-project-prod-fast-lane-candidate" }
  }
  override_resource {
    target          = aws_ecs_cluster.dev_worker
    override_during = plan
    values          = { arn = "arn:aws:ecs:eu-central-1:123456789012:cluster/example-project-prod-dev-worker" }
  }
  override_resource {
    target          = aws_iam_role.dev_worker_execution
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-execution-role" }
  }
  override_resource {
    target          = aws_iam_role.dev_worker_task
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-task-role" }
  }
  override_resource {
    target          = aws_codebuild_project.tf_plan
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-tf-plan" }
  }
  override_resource {
    target          = aws_codebuild_project.tf_apply
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-tf-apply" }
  }
  override_resource {
    target          = aws_codebuild_project.image_build
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-image-build" }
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
  override_resource {
    target          = aws_codebuild_project.github_gate
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-github-gate" }
  }
  override_resource {
    target          = aws_codebuild_project.image_candidate
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-image-candidate" }
  }
  override_resource {
    target          = aws_codebuild_project.template_apply
    override_during = plan
    values          = { arn = "arn:aws:codebuild:eu-central-1:123456789012:project/example-project-prod-template-apply" }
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
  # A runner repository outside the project's names (shared): gate-boundary names it exactly
  runner_ecr_repository_name = "shared-self-hosted-runner-images"
  runner_ecr_repository_arn  = "arn:aws:ecr:eu-central-1:123456789012:repository/shared-self-hosted-runner-images"
}

# (a) Every role of the module is under one of the two boundaries; under gate-boundary exactly the gate's roles by
# name (modules/stack/lambda/tests/test_template_update_gate.py checks the sources for a role without one)
run "every_role_has_a_boundary" {
  command = plan
  plan_options {
    target = [
      aws_iam_role.tf_apply, aws_iam_role.fast_lane, aws_iam_role.oncall_schedule_lambda, aws_iam_role.oncall_scheduler,
      aws_iam_role.ci, aws_iam_role.image_candidate, aws_iam_role.dev_worker_execution, aws_iam_role.dev_worker_task,
      aws_iam_role.dev_bot, aws_iam_role.dev_ops_lambda, aws_iam_role.tf_plan, aws_iam_role.image_build,
      aws_iam_role.image_publish, aws_iam_role.telegram_setup, aws_iam_role.github_gate, aws_iam_role.template_apply,
    ]
  }

  assert {
    condition = alltrue([
      for role in concat([aws_iam_role.tf_apply, aws_iam_role.fast_lane, aws_iam_role.oncall_schedule_lambda, aws_iam_role.oncall_scheduler], aws_iam_role.ci) :
      role.permissions_boundary == "arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary"
    ])
    error_message = "A role a gated apply may change is not under the project's boundary"
  }

  assert {
    condition = alltrue([
      for role in concat([
        aws_iam_role.dev_worker_execution, aws_iam_role.dev_worker_task, aws_iam_role.dev_bot, aws_iam_role.dev_ops_lambda,
        aws_iam_role.tf_plan, aws_iam_role.image_publish, aws_iam_role.telegram_setup, aws_iam_role.github_gate
      ], aws_iam_role.image_candidate, aws_iam_role.image_build, aws_iam_role.template_apply) :
      role.permissions_boundary == "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"
      && contains(local.gate_bounded_role_arns, "arn:aws:iam::123456789012:role/${role.name}")
    ])
    error_message = "A gate role is not under gate-boundary, or not among its names (local.gate_bounded_role_arns)"
  }

  assert {
    condition     = length(local.gate_bounded_role_arns) == 11 && !contains(local.gate_bounded_role_arns, "arn:aws:iam::123456789012:role/example-project-prod-tf-apply-role")
    error_message = "gate-boundary's role names are not the 11 gate roles (tf-apply keeps the project's boundary)"
  }
}

run "boundaries_reach" {
  command = plan
  plan_options {
    target = [aws_iam_policy.project_boundary, aws_iam_policy.gate_boundary]
  }

  # (b) gate-boundary allows only the project's resources (by name; the secrets and the runner repository the inputs
  # name, exactly), and on "*" only the global reads and these global actions: the ECR login, ECS task definitions (no
  # resource-level permissions), Cloud Control (acts with the caller's own rights); with a condition, EC2 by the
  # Project tag, event source mappings of the project's functions and two service-linked roles. Nothing reaches IAM
  # users, groups, keys or identity providers.
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement : statement.Effect != "Allow" || (
        try(statement.NotAction, null) == null && try(statement.NotResource, null) == null &&
        !contains(flatten([statement.Action]), "iam:*") &&
        alltrue([for resource in flatten([statement.Resource]) : !can(regex("^arn:aws:iam::[^:]*:(user|group|oidc-provider|saml-provider|server-certificate|mfa|sms-mfa)", resource))]) &&
        (
          flatten([statement.Resource]) == ["*"]
          ? (
            try(statement.Condition, null) == null
            ? alltrue([for action in flatten([statement.Action]) : contains([
              "ec2:Describe*", "ecs:Describe*", "ecs:List*", "ecr:Describe*", "lambda:ListLayer*", "lambda:ListEventSourceMappings",
              "lambda:GetAccountSettings", "iam:Get*", "iam:List*", "sqs:ListQueues", "events:List*", "events:Describe*",
              "scheduler:List*", "logs:Describe*", "secretsmanager:ListSecrets", "budgets:ViewBudget", "servicecatalog:Get*",
              "servicecatalog:List*", "resource-groups:Get*", "resource-groups:List*", "tag:Get*", "codebuild:List*",
              "cloudwatch:Describe*", "cloudwatch:Get*", "cloudwatch:List*", "s3:ListAllMyBuckets", "states:List*", "sns:List*",
              "dynamodb:List*", "sts:GetCallerIdentity", "cloudformation:GetResource", "cloudformation:GetResourceRequestStatus",
              "ecr:GetAuthorizationToken", "ecs:RegisterTaskDefinition", "ecs:DeregisterTaskDefinition",
              "cloudformation:CreateResource", "cloudformation:UpdateResource", "cloudformation:DeleteResource",
            ], action)])
            : contains([
              jsonencode({ StringEquals = { "aws:ResourceTag/Project" = "example-project" } }),
              jsonencode({ StringEquals = { "aws:RequestTag/Project" = "example-project" } }),
              jsonencode({ Null = { "ec2:CreateAction" = "false" } }),
              jsonencode({ ArnLikeIfExists = { "lambda:FunctionArn" = "arn:aws:lambda:*:*:function:example-project-*" } }),
              jsonencode({ StringEquals = { "iam:AWSServiceName" = ["ecs.amazonaws.com", "appregistry.servicecatalog.amazonaws.com"] } }),
            ], jsonencode(statement.Condition))
          )
          : alltrue([
            for resource in flatten([statement.Resource]) :
            can(regex("[:/]example-project-\\*$", resource))
            # Event source mappings (their ARNs carry no name): only their tags, of the project's functions
            || (resource == "arn:aws:lambda:*:*:event-source-mapping:*" && flatten([statement.Action]) == ["lambda:*Tag*"]
            && jsonencode(try(statement.Condition, null)) == jsonencode({ ArnLikeIfExists = { "lambda:FunctionArn" = "arn:aws:lambda:*:*:function:example-project-*" } }))
            || contains([
              data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.dev_worker.arn,
              data.aws_secretsmanager_secret.gate_github_app.arn, data.aws_secretsmanager_secret.project_budget_alert_email.arn,
              data.aws_secretsmanager_secret.github_app_private_key.arn, var.runner_ecr_repository_arn,
            ], resource)
          ])
        )
      )
    ])
    error_message = "An Allow of gate-boundary reaches outside the project's resources"
  }

  # terraform reads an event source mapping's tags on every refresh (lambda:ListTags on event-source-mapping:<uuid>, no
  # project name in it): youtube-pip's template-apply plan was refused without it (2026-12-06)
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
      statement.Effect == "Allow"
      && anytrue([for pattern in flatten([statement.Action]) : can(regex("^${replace(pattern, "*", ".*")}$", "lambda:ListTags"))])
      && anytrue([for pattern in flatten([statement.Resource]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", "arn:aws:lambda:eu-central-1:123456789012:event-source-mapping:0b4f7c1e-1111-2222-3333-444455556666"))])
    ])
    error_message = "gate-boundary does not let terraform read an event source mapping's tags"
  }

  # The resources named by inputs get only what the gate does with them: reads of the secrets, the worker's secret
  # written (telegram-setup's webhook secret), images pushed to the runner repository
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement : statement.Effect != "Allow" || alltrue([
        for resource in flatten([statement.Resource]) : !contains([
          data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.gate_github_app.arn,
          data.aws_secretsmanager_secret.project_budget_alert_email.arn, data.aws_secretsmanager_secret.github_app_private_key.arn,
          data.aws_secretsmanager_secret.dev_worker.arn, var.runner_ecr_repository_arn,
          ], resource) || alltrue([for action in flatten([statement.Action]) : contains([
            "secretsmanager:Get*", "secretsmanager:Describe*", "secretsmanager:List*", "ecr:*Layer*", "ecr:PutImage",
            "ecr:BatchGetImage", "ecr:DescribeImages",
          ], action) || (action == "secretsmanager:PutSecretValue" && resource == data.aws_secretsmanager_secret.dev_worker.arn)
        ])
      ])
    ])
    error_message = "gate-boundary allows more than reads (and the gate's own writes) on a secret or repository named by an input"
  }

  # (c) Under gate-boundary a role is created or given rights only with one of the two boundaries, with gate-boundary
  # only by the gate's role names, and no role's boundary is put or removed at all
  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
      statement.Effect == "Deny" && try(statement.Resource, "") == "*"
      && alltrue([for action in ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DeleteRolePolicy", "iam:DetachRolePolicy"] : contains(flatten([statement.Action]), action)])
      && toset(flatten([try(statement.Condition.StringNotEquals["iam:PermissionsBoundary"], [])])) == toset(["arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary", "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"])
    ])
    error_message = "gate-boundary does not deny a role created or given rights without one of the two boundaries"
  }

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
      statement.Effect == "Deny" && try(statement.Resource, "") == "*" && try(statement.Condition, null) == null
      && alltrue([for action in ["iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary"] : contains(flatten([statement.Action]), action)])
    ])
    error_message = "gate-boundary does not deny changing a role's boundary"
  }

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
      statement.Effect == "Deny" && contains(flatten([statement.Action]), "iam:CreateRole")
      && toset(flatten([try(statement.NotResource, [])])) == toset([for arn in local.gate_bounded_role_arns : replace(arn, ":123456789012:", ":*:")])
      && try(statement.Condition.StringEquals["iam:PermissionsBoundary"], "") == "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"
    ])
    error_message = "gate-boundary does not keep itself to the gate's role names"
  }

  # (d) No role under either boundary changes either boundary policy: an unconditional Deny in each boundary covers
  # each change of a policy on both ARNs (Action, or NotAction leaving it out)
  assert {
    condition = alltrue(flatten([
      for policy in [aws_iam_policy.project_boundary.policy, aws_iam_policy.gate_boundary.policy] : [
        for action in ["iam:CreatePolicy", "iam:CreatePolicyVersion", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:DeletePolicy", "iam:TagPolicy", "iam:UntagPolicy"] : [
          for target in ["example-project-prod-permissions-boundary", "example-project-prod-gate-boundary"] : anytrue([
            for statement in jsondecode(policy).Statement : (
              statement.Effect == "Deny" && try(statement.Condition, null) == null &&
              (
                try(statement.NotAction, null) != null
                ? !anytrue([for pattern in flatten([statement.NotAction]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
                : anytrue([for pattern in flatten([try(statement.Action, [])]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
              ) &&
              anytrue([for resource in flatten([try(statement.Resource, [])]) : can(regex("^${replace(replace(resource, ".", "\\."), "*", ".*")}$", "arn:aws:iam::123456789012:policy/${target}"))])
            )
          ])
        ]
      ]
    ]))
    error_message = "A boundary lets a role under it change one of the boundary policies"
  }

  # (d) …nor which boundary a role is under: the project's boundary denies putting any other one and removing one, and
  # every change of a gate role (its boundary included: the gate's role names by prefix, gate_pass_role_arns, dev-*)
  assert {
    condition = (
      anytrue([
        for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement :
        statement.Effect == "Deny" && try(statement.Resource, "") == "*" && contains(flatten([statement.Action]), "iam:PutRolePermissionsBoundary")
        && try(statement.Condition.StringNotEquals["iam:PermissionsBoundary"], "") == "arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary"
      ]) &&
      anytrue([
        for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement :
        statement.Effect == "Deny" && try(statement.Resource, "") == "*" && try(statement.Condition, null) == null && contains(flatten([statement.Action]), "iam:DeleteRolePermissionsBoundary")
      ]) &&
      alltrue([
        for role in local.gate_bounded_role_arns : anytrue([
          for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement : (
            statement.Effect == "Deny" && try(statement.Condition, null) == null &&
            anytrue([for pattern in flatten([try(statement.Action, [])]) : can(regex("^${replace(pattern, "*", ".*")}$", "iam:PutRolePermissionsBoundary"))]) &&
            anytrue([for resource in flatten([try(statement.Resource, [])]) : can(regex("^${replace(replace(resource, ".", "\\."), "*", ".*")}$", role))])
          )
        ])
      ])
    )
    error_message = "The project's boundary lets a role under it change which boundary a role is under"
  }
}

# (f) gate-boundary covers every Allow (action, resource) of the gate roles' own policies (inline, and project_read /
# project_apply where attached): an Allow of the boundary with the same condition, or none, whose action and resource
# patterns contain them. The AWS managed policies (AWSLambdaBasicExecutionRole, AmazonECSTaskExecutionRolePolicy: logs
# and image pulls on "*") are narrowed to the project's log groups and repositories, as the project's boundary does for
# the fast lane. Narrowed on purpose, listed here: "*" of resource-level actions (the project's resources only:
# Transcribe jobs named <project>-…, the worker cluster's tasks, metadata reads of ECR, SQS, logs, budgets and CodeBuild,
# ECS cluster and tags), event source mappings (by the function they map, a broader condition than project_apply's),
# Lambda tags outside the project (project_apply's event source mapping statement), AppRegistry writes
# (servicecatalog:*; no gate role uses them), and schedule groups and capacity providers (named by AWS, the module
# manages none: tf-apply works under the project's boundary without them).
run "gate_boundary_covers_the_gate_roles" {
  command = plan
  plan_options {
    target = [
      aws_iam_policy.gate_boundary, aws_iam_policy.project_read, aws_iam_policy.project_apply,
      aws_iam_role_policy.image_candidate, aws_iam_role_policy.dev_worker_execution_secrets, aws_iam_role_policy.dev_worker_task,
      aws_iam_role_policy.dev_bot, aws_iam_role_policy.dev_ops_lambda, aws_iam_role_policy.tf_plan, aws_iam_role_policy.image_build,
      aws_iam_role_policy.image_publish, aws_iam_role_policy.telegram_setup, aws_iam_role_policy.github_gate,
      aws_iam_role_policy.template_apply,
    ]
  }

  assert {
    condition = length(flatten([
      for statement in flatten([
        for policy in concat([
          aws_iam_policy.project_read.policy, aws_iam_policy.project_apply.policy,
          aws_iam_role_policy.dev_worker_execution_secrets.policy, aws_iam_role_policy.dev_worker_task.policy,
          aws_iam_role_policy.dev_bot.policy, aws_iam_role_policy.dev_ops_lambda.policy, aws_iam_role_policy.tf_plan.policy,
          aws_iam_role_policy.image_publish.policy, aws_iam_role_policy.telegram_setup.policy,
          aws_iam_role_policy.github_gate.policy,
          ], aws_iam_role_policy.image_candidate[*].policy, aws_iam_role_policy.image_build[*].policy,
        aws_iam_role_policy.template_apply[*].policy) : [for statement in jsondecode(policy).Statement : statement if statement.Effect == "Allow"]
        ]) : [
        for action in flatten([statement.Action]) : [
          for resource in flatten([statement.Resource]) : "${action} ${resource}"
          if !anytrue([
            for boundary in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
            boundary.Effect == "Allow"
            && (try(boundary.Condition, null) == null || jsonencode(try(boundary.Condition, null)) == jsonencode(try(statement.Condition, null)))
            && anytrue([for pattern in flatten([boundary.Action]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
            && anytrue([for pattern in flatten([boundary.Resource]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", resource))])
          ])
          && !(resource == "*" && contains([
            "transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob", "ecs:StopTask",
            "ecr:List*", "ecr:GetLifecyclePolicy", "ecr:GetRepositoryPolicy", "sqs:GetQueueAttributes", "sqs:GetQueueUrl",
            "sqs:ListQueueTags", "logs:ListTagsForResource", "logs:ListTagsLogGroup", "budgets:ListTagsForResource",
            "codebuild:BatchGet*", "ecs:CreateCluster", "ecs:TagResource", "lambda:CreateEventSourceMapping",
            "lambda:UpdateEventSourceMapping", "lambda:DeleteEventSourceMapping", "lambda:GetEventSourceMapping", "lambda:ListTags",
            "lambda:TagResource", "lambda:UntagResource", "servicecatalog:*",
          ], action))
          && !can(regex(":(schedule-group/|capacity-provider/|event-source-mapping:)", resource))
        ]
      ]
    ])) == 0
    # The same expression: the (action, resource) pairs not covered
    error_message = "gate-boundary does not cover these Allows of the gate roles' policies: ${jsonencode(flatten([
      for statement in flatten([
        for policy in concat([
          aws_iam_policy.project_read.policy, aws_iam_policy.project_apply.policy,
          aws_iam_role_policy.dev_worker_execution_secrets.policy, aws_iam_role_policy.dev_worker_task.policy,
          aws_iam_role_policy.dev_bot.policy, aws_iam_role_policy.dev_ops_lambda.policy, aws_iam_role_policy.tf_plan.policy,
          aws_iam_role_policy.image_publish.policy, aws_iam_role_policy.telegram_setup.policy,
          aws_iam_role_policy.github_gate.policy,
          ], aws_iam_role_policy.image_candidate[*].policy, aws_iam_role_policy.image_build[*].policy,
        aws_iam_role_policy.template_apply[*].policy) : [for statement in jsondecode(policy).Statement : statement if statement.Effect == "Allow"]
        ]) : [
        for action in flatten([statement.Action]) : [
          for resource in flatten([statement.Resource]) : "${action} ${resource}"
          if !anytrue([
            for boundary in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
            boundary.Effect == "Allow"
            && (try(boundary.Condition, null) == null || jsonencode(try(boundary.Condition, null)) == jsonencode(try(statement.Condition, null)))
            && anytrue([for pattern in flatten([boundary.Action]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
            && anytrue([for pattern in flatten([boundary.Resource]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", resource))])
          ])
          && !(resource == "*" && contains([
            "transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob", "ecs:StopTask",
            "ecr:List*", "ecr:GetLifecyclePolicy", "ecr:GetRepositoryPolicy", "sqs:GetQueueAttributes", "sqs:GetQueueUrl",
            "sqs:ListQueueTags", "logs:ListTagsForResource", "logs:ListTagsLogGroup", "budgets:ListTagsForResource",
            "codebuild:BatchGet*", "ecs:CreateCluster", "ecs:TagResource", "lambda:CreateEventSourceMapping",
            "lambda:UpdateEventSourceMapping", "lambda:DeleteEventSourceMapping", "lambda:GetEventSourceMapping", "lambda:ListTags",
            "lambda:TagResource", "lambda:UntagResource", "servicecatalog:*",
          ], action))
          && !can(regex(":(schedule-group/|capacity-provider/|event-source-mapping:)", resource))
        ]
      ]
    ]))}"
  }
}

# (c) The CI role is the project's choice (ci_oidc.tf, ci_oidc_enabled): opted out, the plan has no CI role, no policy
# and no OIDC provider (neither created nor read), so a template update never brings them; by default the role and its
# policy exist under the project's boundary and trust the provider the stack creates, or the account's existing one
# with create_github_oidc_provider = false.
run "an_opted_out_stack_has_no_ci_role" {
  command = plan
  variables {
    ci_oidc_enabled = false
  }
  plan_options {
    target = [aws_iam_role.ci, aws_iam_role_policy.ci, aws_iam_openid_connect_provider.github, data.aws_iam_openid_connect_provider.github]
  }

  assert {
    condition     = length(aws_iam_role.ci) == 0 && length(aws_iam_role_policy.ci) == 0
    error_message = "With ci_oidc_enabled = false the plan must have no CI role and no CI policy"
  }

  assert {
    condition     = length(aws_iam_openid_connect_provider.github) == 0 && length(data.aws_iam_openid_connect_provider.github) == 0
    error_message = "With ci_oidc_enabled = false the stack must neither create nor read the GitHub OIDC provider"
  }

  assert {
    condition     = output.ci_role_arn == ""
    error_message = "With ci_oidc_enabled = false the output ci_role_arn must be empty"
  }
}

run "a_stack_creates_the_oidc_provider_by_default" {
  command = plan
  plan_options {
    target = [aws_iam_role.ci, aws_iam_role_policy.ci]
  }

  assert {
    condition     = length(aws_iam_role.ci) == 1 && length(aws_iam_role_policy.ci) == 1
    error_message = "By default the stack has the CI role and its policy"
  }

  assert {
    condition     = aws_iam_role.ci[0].name == "example-project-prod-ci-role" && aws_iam_role.ci[0].permissions_boundary == "arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary"
    error_message = "The CI role is not under the project's boundary"
  }

  assert {
    condition     = aws_iam_role_policy.ci[0].name == "example-project-prod-ci-policy"
    error_message = "The CI policy is not the role's"
  }

  assert {
    condition     = length(aws_iam_openid_connect_provider.github) == 1 && length(data.aws_iam_openid_connect_provider.github) == 0
    error_message = "By default the stack creates the account's OIDC provider (the first project of an account)"
  }
}

run "an_account_with_the_oidc_provider" {
  command = plan
  variables {
    create_github_oidc_provider = false
  }
  plan_options {
    target = [aws_iam_role.ci]
  }

  assert {
    condition     = length(aws_iam_openid_connect_provider.github) == 0 && length(data.aws_iam_openid_connect_provider.github) == 1
    error_message = "create_github_oidc_provider = false must read the account's OIDC provider"
  }

  assert {
    condition     = jsondecode(aws_iam_role.ci[0].assume_role_policy).Statement[0].Principal.Federated == "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    error_message = "The CI role does not trust the account's OIDC provider"
  }
}

# (d) The on-call workflow calls the template's agent run by the template's tag: it is a template update file of every
# project with the on-call (oncall_schedule.tf), so the update itself brings it to dev-ops and template-apply (gate
# inputs a project's own PR could change only with a local apply)
run "the_oncall_workflow_is_a_template_update_file" {
  command = plan
  variables {
    oncall_enabled        = true
    oncall_workflow       = "e2e-manual.yml"
    template_source_file  = "terraform/stack.tf"
    template_update_files = ["terraform/stack.tf", "docs/ONCALL.md"]
  }
  plan_options {
    target = [aws_lambda_function.dev_ops, aws_codebuild_project.template_apply]
  }

  assert {
    condition     = aws_lambda_function.dev_ops.environment[0].variables.TEMPLATE_UPDATE_FILES == "terraform/stack.tf,docs/ONCALL.md,.github/workflows/e2e-manual.yml"
    error_message = "dev-ops does not check the on-call workflow's pins"
  }

  assert {
    condition = anytrue([
      for variable in aws_codebuild_project.template_apply[0].environment[0].environment_variable :
      variable.name == "TEMPLATE_UPDATE_FILES" && variable.value == "terraform/stack.tf,docs/ONCALL.md,.github/workflows/e2e-manual.yml"
    ])
    error_message = "template-apply does not check the on-call workflow's pins"
  }
}

run "without_the_oncall_only_the_listed_files" {
  command = plan
  variables {
    oncall_enabled        = false
    template_update_files = ["terraform/stack.tf", "terraform/stack.tf"]
  }
  plan_options {
    target = [aws_lambda_function.dev_ops]
  }

  assert {
    condition     = aws_lambda_function.dev_ops.environment[0].variables.TEMPLATE_UPDATE_FILES == "terraform/stack.tf"
    error_message = "Without the on-call the update files are the listed ones, once each"
  }
}

# (d) The candidate test path (candidate.tf, image-build) develops the worker itself: it exists only where the worker is
# built from this repository (local.worker_built_here: template_repository empty, the template's own stack). A project
# on the template (this file's variables) has none of it: no resource, no right, no environment variable. The
# boundaries do not depend on it (the gate's role names stay, so the update that removes it is no boundary change).
run "a_project_on_the_template_has_no_candidate_feature" {
  command = plan

  assert {
    condition = alltrue([for count in [
      length(aws_ecr_repository.dev_worker_candidate), length(aws_ecr_lifecycle_policy.dev_worker_candidate),
      length(aws_ecr_repository_policy.dev_worker_candidate_lambda), length(aws_ecs_task_definition.dev_worker_candidate),
      length(aws_sqs_queue.fast_lane_candidate_inbox), length(aws_cloudwatch_log_group.fast_lane_candidate),
      length(aws_lambda_function.fast_lane_candidate), length(aws_lambda_function_event_invoke_config.fast_lane_candidate),
      length(aws_iam_role.image_candidate), length(aws_iam_role_policy.image_candidate), length(aws_codebuild_project.image_candidate),
      length(aws_ecr_repository.image_candidates), length(aws_ecr_lifecycle_policy.image_candidates),
      length(aws_iam_role.image_build), length(aws_iam_role_policy.image_build), length(aws_codebuild_project.image_build),
    ] : count == 0])
    error_message = "A project on the template has a resource of the candidate test path"
  }

  assert {
    condition = !anytrue([
      for policy in [
        aws_iam_role_policy.dev_bot.policy, aws_iam_role_policy.dev_ops_lambda.policy, aws_iam_role_policy.fast_lane.policy,
        aws_iam_role_policy.dev_worker_task.policy,
      ] : strcontains(policy, "candidate") || strcontains(policy, "image-build")
    ])
    error_message = "A policy of a project on the template grants or denies something of the candidate test path"
  }

  assert {
    condition = (
      length([for name in keys(aws_lambda_function.dev_bot.environment[0].variables) : name if strcontains(name, "CANDIDATE")]) == 0
      && length([for name in keys(aws_lambda_function.dev_ops.environment[0].variables) : name if strcontains(name, "CANDIDATE") || name == "IMAGE_BUILD_PROJECT"]) == 0
      && length([for name in keys(aws_lambda_function.fast_lane.environment[0].variables) : name if strcontains(name, "CANDIDATE")]) == 0
    )
    error_message = "dev-bot, dev-ops or the fast lane of a project on the template has a candidate environment variable"
  }

  assert {
    condition = (
      !contains(keys(aws_cloudwatch_log_group.dev_ops), "example-project-prod-image-build")
      && !contains(keys(aws_cloudwatch_log_group.dev_ops), "example-project-prod-image-candidate")
      && !contains([for rule in aws_s3_bucket_lifecycle_configuration.dev_ops.rule : rule.id], "candidates-expire-after-two-weeks")
    )
    error_message = "A project on the template keeps the candidate builds' log groups or the candidates' expiry rule"
  }

  # Unchanged by the feature: the gate's role names (template-apply's rights on them delete the two roles in the update
  # that removes them; gate-boundary names them, so removing the names would be a boundary change)
  assert {
    condition = alltrue([for name in ["image-build", "image-candidate"] :
      contains(local.gate_bounded_role_arns, "arn:aws:iam::123456789012:role/example-project-prod-${name}-role")
    ]) && length(local.gate_bounded_role_arns) == 11
    error_message = "The gate's role names depend on the candidate feature (a boundary change for every project)"
  }
}

run "the_template_has_the_candidate_feature" {
  command = plan
  variables {
    template_repository     = ""
    template_update_enabled = false
  }

  assert {
    condition = alltrue([for count in [
      length(aws_ecr_repository.dev_worker_candidate), length(aws_ecr_lifecycle_policy.dev_worker_candidate),
      length(aws_ecr_repository_policy.dev_worker_candidate_lambda), length(aws_ecs_task_definition.dev_worker_candidate),
      length(aws_sqs_queue.fast_lane_candidate_inbox), length(aws_cloudwatch_log_group.fast_lane_candidate),
      length(aws_lambda_function.fast_lane_candidate), length(aws_lambda_function_event_invoke_config.fast_lane_candidate),
      length(aws_iam_role.image_candidate), length(aws_iam_role_policy.image_candidate), length(aws_codebuild_project.image_candidate),
      length(aws_ecr_repository.image_candidates), length(aws_ecr_lifecycle_policy.image_candidates),
      length(aws_iam_role.image_build), length(aws_iam_role_policy.image_build), length(aws_codebuild_project.image_build),
    ] : count == 1])
    error_message = "The template's own stack lacks a resource of the candidate test path"
  }

  assert {
    condition = alltrue([for name in ["CANDIDATE_TASK_DEFINITION_ARN", "CANDIDATE_FAST_LANE_FUNCTION", "CANDIDATE_FAST_LANE_QUEUE_URL", "CANDIDATE_REPO", "CANDIDATE_IMAGE_TAG", "CANDIDATE_RECORD_KEY", "IMAGE_CANDIDATE_PROJECT"] :
      contains(keys(aws_lambda_function.dev_bot.environment[0].variables), name)
      ]) && alltrue([for name in ["IMAGE_BUILD_PROJECT", "CANDIDATES_REPO_URL", "CANDIDATES_REPO"] :
      contains(keys(aws_lambda_function.dev_ops.environment[0].variables), name)
    ])
    error_message = "dev-bot or dev-ops of the template's own stack lacks a candidate environment variable"
  }

  assert {
    condition = (
      strcontains(aws_iam_role_policy.dev_bot.policy, "example-project-prod-dev-worker-candidate")
      && strcontains(aws_iam_role_policy.dev_bot.policy, "gate/candidate.json")
      && strcontains(aws_iam_role_policy.dev_ops_lambda.policy, "example-project-prod-image-build")
      && strcontains(aws_iam_role_policy.dev_ops_lambda.policy, "candidates/*")
      && strcontains(aws_iam_role_policy.fast_lane.policy, "fast-lane-candidate-inbox")
      && strcontains(aws_iam_role_policy.dev_worker_task.policy, "state/candidate.json")
    )
    error_message = "A policy of the template's own stack lacks its candidate statement"
  }

  assert {
    condition = alltrue([
      for role in concat(aws_iam_role.image_candidate, aws_iam_role.image_build) :
      role.permissions_boundary == "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"
    ])
    error_message = "A candidate build's role is not under gate-boundary"
  }

  # gate-boundary covers the candidate roles' policies and the candidate statements of dev-bot and dev-ops (the rule of
  # gate_boundary_covers_the_gate_roles, for the policies that differ in this stack)
  assert {
    condition = length(flatten([
      for statement in flatten([
        for policy in concat(aws_iam_role_policy.image_candidate[*].policy, aws_iam_role_policy.image_build[*].policy, [aws_iam_role_policy.dev_bot.policy, aws_iam_role_policy.dev_ops_lambda.policy]) :
        [for statement in jsondecode(policy).Statement : statement if statement.Effect == "Allow"]
        ]) : [
        for action in flatten([statement.Action]) : [
          for resource in flatten([statement.Resource]) : "${action} ${resource}"
          if !anytrue([
            for boundary in jsondecode(aws_iam_policy.gate_boundary.policy).Statement :
            boundary.Effect == "Allow"
            && (try(boundary.Condition, null) == null || jsonencode(try(boundary.Condition, null)) == jsonencode(try(statement.Condition, null)))
            && anytrue([for pattern in flatten([boundary.Action]) : can(regex("^${replace(pattern, "*", ".*")}$", action))])
            && anytrue([for pattern in flatten([boundary.Resource]) : can(regex("^${replace(replace(pattern, ".", "\\."), "*", ".*")}$", resource))])
          ])
          && !(resource == "*" && contains(["ecs:StopTask", "ecs:TagResource"], action))
        ]
      ]
    ])) == 0
    error_message = "gate-boundary does not cover an Allow of the candidate test path"
  }
}
