# The worker backends (worker_backend, hetzner_worker.tf): with the default (ecs) nothing of the Hetzner backend
# exists and no gate policy changes; with hetzner the Roles Anywhere trust anchor of the project's CA, its profile and
# the two roles under gate-boundary, each trusting only its own certificates, every one of them a gate address, Roles
# Anywhere in gate-boundary only by the Project tag and in the project's boundary not at all, and the Hetzner secret
# kept from every role under the project's boundary. The mocks are gate_boundary.tftest.hcl's, plus the Hetzner
# resources'. Offline: the AWS provider is mocked. Run: terraform -chdir=modules/stack init -backend=false &&
# terraform -chdir=modules/stack test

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
    values = {
      arn            = "arn:aws:ecr:eu-central-1:123456789012:repository/example-project-prod-dev-worker"
      repository_url = "123456789012.dkr.ecr.eu-central-1.amazonaws.com/example-project-prod-dev-worker"
    }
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
  # The worker on Hetzner (hetzner_worker.tf)
  override_data {
    target = data.aws_secretsmanager_secret.hetzner
    values = { arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-project-hetzner-AbCdEf" }
  }
  override_resource {
    target          = aws_rolesanywhere_trust_anchor.hetzner
    override_during = plan
    values          = { arn = "arn:aws:rolesanywhere:eu-central-1:123456789012:trust-anchor/0f8fad5b-d9cb-469f-a165-70867728950e" }
  }
  override_resource {
    target          = aws_rolesanywhere_profile.hetzner
    override_during = plan
    values          = { arn = "arn:aws:rolesanywhere:eu-central-1:123456789012:profile/0f8fad5b-d9cb-469f-a165-70867728950f" }
  }
  override_resource {
    target          = aws_iam_role.dev_worker_host
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-host-role" }
  }
  override_resource {
    target          = aws_iam_role.dev_worker_hetzner
    override_during = plan
    values          = { arn = "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-hetzner-role" }
  }
  override_resource {
    target          = aws_cloudwatch_log_group.dev_worker
    override_during = plan
    values          = { arn = "arn:aws:logs:eu-central-1:123456789012:log-group:/ecs/example-project-prod-dev-worker" }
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
  # A CA certificate's shape (the trust anchor's input; its key is never in Terraform)
  hetzner_ca_certificate = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUVGVzdCBDQSBmb3IgdGVycmFmb3JtIHRlc3Rz\n-----END CERTIFICATE-----\n"
}

# (a) The default (ECS): nothing of the Hetzner backend exists, and no policy of the gate mentions Roles Anywhere or
# the Hetzner secret, so an ECS project takes the release with no change of its gate (the full plans of the default are
# compared with the previous release in the PR: identical)
run "ecs_projects_get_nothing_of_it" {
  command = plan

  assert {
    condition = (
      length(aws_rolesanywhere_trust_anchor.hetzner) + length(aws_rolesanywhere_profile.hetzner) +
      length(aws_iam_role.dev_worker_host) + length(aws_iam_role.dev_worker_hetzner) +
      length(aws_iam_role_policy.dev_worker_host) + length(aws_iam_role_policy.dev_worker_hetzner) +
      length(aws_iam_role_policy_attachment.dev_worker_hetzner_read) + length(data.aws_secretsmanager_secret.hetzner)
    ) == 0
    error_message = "worker_backend = \"ecs\" creates or reads something of the Hetzner backend"
  }

  assert {
    condition = alltrue([
      for policy in concat(
        [aws_iam_policy.project_boundary.policy, aws_iam_policy.gate_boundary.policy, aws_iam_policy.project_read.policy, aws_iam_policy.project_apply.policy],
        aws_iam_role_policy.template_apply[*].policy,
      ) : !strcontains(policy, "rolesanywhere") && !strcontains(policy, "hetzner")
    ])
    error_message = "A gate policy of an ECS project mentions Roles Anywhere or the Hetzner secret"
  }

  assert {
    condition     = length(local.gate_bounded_role_arns) == 11 && !anytrue([for address in output.dev_worker_gate_addresses : strcontains(address, "hetzner")])
    error_message = "An ECS project's gate names a role or an address of the Hetzner backend"
  }

  # dev-bot: no new right, no new variable (its code checks WORKER_BACKEND; without it the ECS path runs), none of the
  # backend's files in its zip
  assert {
    condition = (
      !strcontains(aws_iam_role_policy.dev_bot.policy, "hetzner") && !strcontains(aws_iam_role_policy.dev_bot.policy, "rolesanywhere") &&
      !strcontains(aws_iam_role_policy.dev_bot.policy, "DescribeTaskDefinition") &&
      length([for name in keys(aws_lambda_function.dev_bot.environment[0].variables) : name if strcontains(name, "HETZNER") || name == "WORKER_BACKEND"]) == 0
    )
    error_message = "An ECS project's dev-bot gets a right or a variable of the Hetzner backend"
  }
}

# (b) worker_backend = "hetzner": the trust anchor of the project's CA, one profile for the two roles, each role under
# gate-boundary and trusting only its own certificates of that trust anchor
run "hetzner_roles_trust_only_their_certificates" {
  command = plan

  variables {
    worker_backend = "hetzner"
  }

  assert {
    condition     = aws_rolesanywhere_trust_anchor.hetzner[0].source[0].source_data[0].x509_certificate_data == var.hetzner_ca_certificate && aws_rolesanywhere_trust_anchor.hetzner[0].tags.Project == "example-project"
    error_message = "The trust anchor is not the project's CA, or has no Project tag (both boundaries allow Roles Anywhere by it)"
  }

  assert {
    condition = (
      toset(aws_rolesanywhere_profile.hetzner[0].role_arns) == toset([
        "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-host-role",
        "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-hetzner-role",
      ]) && aws_rolesanywhere_profile.hetzner[0].duration_seconds == 3600 && aws_rolesanywhere_profile.hetzner[0].tags.Project == "example-project"
    )
    error_message = "The profile is not the two roles with one-hour sessions"
  }

  assert {
    condition = alltrue([
      for pair in [
        [aws_iam_role.dev_worker_host[0], "example-project-prod-host-*"],
        [aws_iam_role.dev_worker_hetzner[0], "example-project-prod-worker-*"],
        ] : pair[0].permissions_boundary == "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary" && jsonencode(jsondecode(pair[0].assume_role_policy).Statement) == jsonencode([{
          Effect    = "Allow"
          Principal = { Service = "rolesanywhere.amazonaws.com" }
          Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]
          Condition = {
            ArnEquals  = { "aws:SourceArn" = "arn:aws:rolesanywhere:eu-central-1:123456789012:trust-anchor/0f8fad5b-d9cb-469f-a165-70867728950e" }
            StringLike = { "aws:PrincipalTag/x509Subject/CN" = pair[1] }
          }
      }])
    ])
    error_message = "A Hetzner role is not under gate-boundary, or trusts more than its own certificates of the project's trust anchor"
  }

  assert {
    condition     = aws_iam_role_policy.dev_worker_hetzner[0].policy == aws_iam_role_policy.dev_worker_task.policy
    error_message = "The worker on Hetzner has other rights than the ECS task role"
  }

  # The host: the execution role's rights (the image, the worker's log group, the two secrets of the task definition);
  # never the Hetzner secret
  assert {
    condition = (
      !strcontains(aws_iam_role_policy.dev_worker_host[0].policy, "hetzner") &&
      jsonencode(jsondecode(aws_iam_role_policy.dev_worker_host[0].policy).Statement[3].Resource) == jsonencode([data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.dev_worker.arn])
    )
    error_message = "The host role reads other secrets than the task definition's two"
  }

  assert {
    condition = alltrue([
      for role in ["example-project-prod-dev-worker-host-role", "example-project-prod-dev-worker-hetzner-role"] :
      contains(local.gate_bounded_role_arns, "arn:aws:iam::123456789012:role/${role}")
    ]) && length(local.gate_bounded_role_arns) == 13
    error_message = "gate-boundary's role names miss the Hetzner roles"
  }

  assert {
    condition = alltrue([
      for address in [
        "aws_rolesanywhere_trust_anchor.hetzner", "aws_rolesanywhere_profile.hetzner", "aws_iam_role.dev_worker_host",
        "aws_iam_role_policy.dev_worker_host", "aws_iam_role.dev_worker_hetzner", "aws_iam_role_policy.dev_worker_hetzner",
        "aws_iam_role_policy_attachment.dev_worker_hetzner_read",
      ] : contains(output.dev_worker_gate_addresses, "module.stack.${address}")
    ])
    error_message = "A resource of the Hetzner backend is not a gate address (tf-plan would offer ✅ for it)"
  }

  # dev-bot creates, stops and deletes the servers: it alone reads the Hetzner secret, and it gets the run's settings
  assert {
    condition = (
      aws_lambda_function.dev_bot.environment[0].variables.WORKER_BACKEND == "hetzner" &&
      aws_lambda_function.dev_bot.environment[0].variables.HETZNER_SECRET_ARN == data.aws_secretsmanager_secret.hetzner[0].arn &&
      jsondecode(aws_lambda_function.dev_bot.environment[0].variables.HETZNER_SETTINGS).max_run_seconds == 72 * 3600 &&
      jsondecode(aws_lambda_function.dev_bot.environment[0].variables.HETZNER_SETTINGS).locations == ["nbg1", "fsn1", "hel1"] &&
      jsondecode(aws_lambda_function.dev_bot.environment[0].variables.HETZNER_SETTINGS).server_type == "cpx42" &&
      jsondecode(aws_lambda_function.dev_bot.environment[0].variables.HETZNER_SETTINGS).host_role_arn == "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-host-role"
    )
    error_message = "dev-bot lacks the Hetzner backend's settings"
  }

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_role_policy.dev_bot.policy).Statement :
      statement.Effect == "Allow" && statement.Action == "secretsmanager:GetSecretValue" && statement.Resource == data.aws_secretsmanager_secret.hetzner[0].arn
      ]) && !anytrue([
      for policy in concat(
        [aws_iam_role_policy.dev_worker_task.policy, aws_iam_role_policy.dev_worker_execution_secrets.policy, aws_iam_role_policy.fast_lane.policy, aws_iam_role_policy.tf_apply.policy],
        aws_iam_role_policy.template_apply[*].policy,
      ) : strcontains(policy, data.aws_secretsmanager_secret.hetzner[0].arn)
    ])
    error_message = "The Hetzner secret is not dev-bot's alone"
  }
}

# (c) The boundaries on Hetzner: gate-boundary allows Roles Anywhere only on the project's resources (the Project tag);
# the project's boundary (tf-apply) allows none of it and denies everything but reads on the Hetzner secret
run "hetzner_boundaries" {
  command = plan

  variables {
    worker_backend = "hetzner"
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_policy.gate_boundary.policy).Statement : statement.Effect != "Allow" || !anytrue([for action in flatten([statement.Action]) : startswith(action, "rolesanywhere:")]) || (
        flatten([statement.Action]) == ["rolesanywhere:List*"] && try(statement.Condition, null) == null
        ) || contains([
          jsonencode({ StringEquals = { "aws:ResourceTag/Project" = "example-project" } }),
          jsonencode({ StringEquals = { "aws:RequestTag/Project" = "example-project" } }),
      ], jsonencode(try(statement.Condition, null)))
    ]) && strcontains(aws_iam_policy.gate_boundary.policy, "rolesanywhere:*")
    error_message = "gate-boundary allows Roles Anywhere beyond the project's tagged resources"
  }

  assert {
    condition     = !strcontains(jsonencode([for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement : statement if statement.Effect == "Allow"]), "rolesanywhere")
    error_message = "The project's boundary (tf-apply) allows Roles Anywhere"
  }

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_policy.project_boundary.policy).Statement :
      statement.Effect == "Deny" && try(statement.NotAction, null) != null && !contains(flatten([statement.NotAction]), "secretsmanager:GetSecretValue")
      && contains(flatten([statement.Resource]), "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-project-hetzner-AbCdEf")
    ])
    error_message = "The project's boundary does not keep the Hetzner secret to reads of its metadata"
  }

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_iam_role_policy.template_apply[0].policy).Statement :
      try(statement.Sid, "") == "WorkerRolesToRolesAnywhere" && statement.Effect == "Deny"
      && jsonencode(statement.Condition) == jsonencode({ StringNotEquals = { "iam:PassedToService" = "rolesanywhere.amazonaws.com" } })
    ])
    error_message = "template-apply may pass the Hetzner roles to something other than Roles Anywhere"
  }
}

# (d) The trust anchor needs the CA's certificate
run "hetzner_needs_the_ca_certificate" {
  command = plan

  variables {
    worker_backend         = "hetzner"
    hetzner_ca_certificate = ""
  }

  expect_failures = [aws_rolesanywhere_trust_anchor.hetzner]
}
