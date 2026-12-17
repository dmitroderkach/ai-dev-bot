# Dev worker operations (docs/DEV_WORKER.md, "Infrastructure and images"): Terraform and Docker images for the dev
# worker, which itself only reads AWS. Changes go through the owner's button in Telegram:
#
# - tf-plan (CodeBuild, read-only role): plans main, posts the plan to the owner's chat with ✅ Apply / 🚫 and keeps it
#   (with the Lambda zips it was made with) in the ops bucket. Started by the dev-ops Lambda, which the worker invokes.
# - tf-apply (CodeBuild, apply role): applies exactly that saved plan. Started only by dev-bot when the owner presses ✅
#   under the message tf-plan sent; dev-bot checks the pressed message against the gate record tf-plan wrote.
# - image-build (CodeBuild): builds an image from any branch / commit into the candidates repository, which neither CI
#   nor the worker runs. Started by the dev-ops Lambda, with the commit it resolved and recorded (candidates/<tag>.json
#   in the ops bucket: what a test request checks). Only where the worker is built from this repository
#   (local.worker_built_here, candidate.tf), like the candidate test path it feeds.
# - image-publish (CodeBuild): builds an image from a main commit and pushes it as :latest. Started only by dev-bot when
#   the owner presses ✅ under the request the dev-ops Lambda posted.
# - telegram-setup (CodeBuild): runs the committed, self-contained bundle of the setup-telegram CLI
#   (scripts/dev-worker/release/setup-telegram.mjs, built from scripts/dev-worker/src/cli/setup-telegram.ts; no npm
#   install, no build) of a main commit (the bot's webhook to dev-bot; the old default command menu removed and the
#   fast lane invoked to set the owner chat's menu when it changed). The only role besides dev-bot's that reads the bot
#   token and the webhook secret. Started only by dev-bot on the owner's ✅ under the request the dev-ops Lambda posted.
# - github-gate (CodeBuild): squash-merges a PR at the approved head commit, or tags a release on the approved main
#   commit, with the gate GitHub App (the only identity besides the owner's that may update main and create version
#   tags: repository rulesets). Its script (codebuild/github_gate.py) comes from the gate bundle; the only role that
#   reads the App's key. Started only by dev-bot on the owner's ✅ under the request the dev-ops Lambda posted.
# - template-apply (CodeBuild, only with template_update_enabled; docs/TEMPLATE_UPDATES.md): a template update in one
#   ✅. Checks the update PR again (a pure pin bump to a tag on the template's main, on top of a fully applied main),
#   merges it through github-gate, applies the merge commit (the gate included: its role is under the gate's boundary,
#   not the project's), publishes the images and sets the bot up through image-publish and telegram-setup when the
#   template changed their inputs since what they last ran from (published/*.json: those builds record it when they
#   succeed), and sends one message. Started only by dev-bot on the owner's ✅ under the dev-ops template
#   update request; the project's boundary denies starting it to every role under it.
#
# The gate's own files (gate/, codebuild/github_gate.py, lambda/gate_messages.py, lambda/template_pins.py) reach these
# builds as the gate bundle: a zip in the ops bucket under its sha256, which each buildspec checks
# (local.gate_bundle_fetch).
#
# The worker never holds write credentials: it cannot start tf-apply / image-publish / telegram-setup / github-gate /
# template-apply nor write the ops bucket, and
# only main is ever applied. The gate itself (this file, the worker's and dev-bot's roles, the dev-bot Lambda) is out
# of reach of the apply role and of every role it may create (the project's permissions boundary below): changes to it
# are applied by the owner locally, and tf-plan offers no ✅ for a plan that touches it (output dev_worker_gate_addresses).
#
# Two permissions boundaries, and every role of the module carries one: the project's (aws_iam_policy.project_boundary:
# tf-apply, the fast lane, the scheduler, the CI role and whatever a gated apply creates) and the gate's
# (aws_iam_policy.gate_boundary: every other gate role, template-apply's included). Both allow this project's resources
# only; a template release applied by template-apply changes anything within them, the boundaries themselves (and which
# role is under which) only the owner's local apply.
#
# Extending what the gated apply may manage: add a statement to aws_iam_policy.project_apply (and the reads a plan of
# it needs to aws_iam_policy.project_read), then apply locally.
#
# Names: roles of the gate are <project>-<env>-{dev-,tf-,image-,telegram-setup-,github-gate-,template-apply-}…, and every
# CodeBuild project of the project belongs to the gate (the boundary protects them by these patterns, template-apply's
# StartBuild among them); other roles never take those prefixes.

locals {
  # Keep in sync with terraform/dev-worker/Dockerfile (TERRAFORM_VERSION)
  dev_ops_terraform_version = "1.15.4"
  dev_ops_repo_url          = "https://github.com/${var.github_owner}/${var.github_repo}.git"
  # Template code (docs/TEMPLATE_UPDATES.md): with template_repository set, the dev worker image and telegram-setup come
  # from the template at the version the project's module source pins in template_source_file at the commit being
  # built (run in /tmp/repo, the project checkout; the template lands in /tmp/template). Empty: the project repository.
  template_repo_regex = replace(var.template_repository, ".", "\\.")
  # The tag itself, never a branch of the same name (a bare --branch would prefer one), checked out detached at its
  # commit; that commit is used only when the template's main contains it (by the branch's full name: a tag named main
  # never stands in), for every version: rc tags are not protected by the template's tag ruleset, and no tag is trusted
  # to still point where the checks saw it. Fails closed (no build), as gate/module-on-main.sh does for the module.
  template_checkout = "TREF=\"$(grep -oE 'github\\.com/${local.template_repo_regex}\\.git//modules/stack\\?ref=v[0-9]+\\.[0-9]+\\.[0-9]+(-rc\\.[0-9]+)?' '${var.template_source_file}' | head -1 | sed 's/.*ref=//')\" && [ -n \"$TREF\" ] && git init --quiet /tmp/template && git -C /tmp/template remote add origin https://github.com/${var.template_repository}.git && git -C /tmp/template fetch --quiet --no-tags origin \"+refs/tags/$TREF:refs/tags/$TREF\" '+refs/heads/main:refs/gate/main' && git -C /tmp/template -c advice.detachedHead=false checkout --quiet --detach \"refs/tags/$TREF^{commit}\" && { git -C /tmp/template merge-base --is-ancestor HEAD refs/gate/main || { echo \"template $TREF ($(git -C /tmp/template rev-parse HEAD)) is not on main: not building it\"; false; }; } && echo \"template ${var.template_repository}@$TREF ($(git -C /tmp/template rev-parse HEAD), on main)\""
  account_id        = data.aws_caller_identity.current.account_id
  # The account holds other projects too: this one's resources are named <project_name>-…
  project_glob = "${var.project_name}-*"

  dev_ops_bucket_name    = "${local.name_prefix}-dev-ops-${local.account_id}"
  dev_ops_lambda_name    = "${local.name_prefix}-dev-ops"
  tf_plan_project        = "${local.name_prefix}-tf-plan"
  tf_apply_project       = "${local.name_prefix}-tf-apply"
  image_build_project    = "${local.name_prefix}-image-build"
  image_publish_project  = "${local.name_prefix}-image-publish"
  telegram_setup_project = "${local.name_prefix}-telegram-setup"
  github_gate_project    = "${local.name_prefix}-github-gate"
  # A template update in one ✅ (template-apply, below): only in a project subscribed to template updates
  template_apply_enabled = var.template_update_enabled
  template_apply_project = "${local.name_prefix}-template-apply"
  # gh CLI of github-gate (attestation check of a release): version and the sha256 of its linux_amd64 tarball
  github_gate_gh_version = "2.104.0"
  github_gate_gh_sha256  = "98cb101ad87dbbd3f6b2f2bfcbd43197ccd07643140121d8a9cfaa91eadbc24e"
  # Secret of the gate GitHub App (filled by hand): app_id, installation_id, private_key
  gate_github_app_secret_name = var.gate_github_app_secret_name != "" ? var.gate_github_app_secret_name : "${var.project_name}-gate-github-app"
  boundary_policy_arn         = "arn:aws:iam::${local.account_id}:policy/${local.name_prefix}-permissions-boundary"
  # The two permissions boundaries: every role of the module carries one of them (modules/stack/tests/gate_boundary.tftest.hcl)
  gate_boundary_arn = "arn:aws:iam::${local.account_id}:policy/${local.name_prefix}-gate-boundary"
  boundary_arns     = [local.boundary_policy_arn, local.gate_boundary_arn]

  # Roles of the gate, by name prefix where every role of the prefix belongs to the gate (a new gate role takes one of
  # them): every dev-* role (dev-bot, dev-ops, the worker's task and execution roles; gate_deny_statements) and these
  # CodeBuild ones. Nothing the apply role creates may be given them (iam:PassRole) but the worker's task and execution
  # roles, which the gated apply passes to their task definitions: dev-ops and dev-bot by name
  gate_pass_role_arns = concat(
    [for prefix in ["tf-", "image-", "telegram-setup-", "github-gate-", "template-apply-"] : "arn:aws:iam::*:role/${local.name_prefix}-${prefix}*"],
    [for name in ["dev-ops-lambda-role", "dev-bot-role"] : "arn:aws:iam::*:role/${local.name_prefix}-${name}"],
  )
  # The gate's roles by exact name (<prefix>-<name>-role), grouped by the one service each is passed to (template-apply's
  # policy). Every one of them but tf-apply's is under gate-boundary; tf-apply keeps the project's boundary
  # The worker on Hetzner (hetzner_worker.tf): its host's and its own role, passed to the Roles Anywhere profile only
  gate_role_names = merge({
    "codebuild.amazonaws.com" = ["tf-plan", "tf-apply", "image-build", "image-publish", "image-candidate", "telegram-setup", "github-gate", "template-apply"]
    "lambda.amazonaws.com"    = ["dev-bot", "dev-ops-lambda"]
    "ecs-tasks.amazonaws.com" = ["dev-worker-task", "dev-worker-execution"]
    }, local.hetzner ? {
    "rolesanywhere.amazonaws.com" = ["dev-worker-host", "dev-worker-hetzner"]
  } : {})
  gate_role_arns = {
    for service, names in local.gate_role_names : service => [for name in names : "arn:aws:iam::${local.account_id}:role/${local.name_prefix}-${name}-role"]
  }
  # The only roles under gate-boundary: template-apply may create or give rights to a role with it only by these names
  gate_bounded_role_arns = [for arn in flatten(values(local.gate_role_arns)) : arn if arn != "arn:aws:iam::${local.account_id}:role/${local.tf_apply_project}-role"]
  gate_policy_arns = [
    for name in ["permissions-boundary", "gate-boundary", "project-read", "project-apply"] :
    "arn:aws:iam::*:policy/${local.name_prefix}-${name}"
  ]
  # This project's resources by name (<project_name>-…; the account holds other projects): what either boundary allows
  # everything on
  project_resource_arns = [
    "arn:aws:lambda:*:*:*:${local.project_glob}",
    "arn:aws:s3:::${local.project_glob}",
    "arn:aws:sqs:*:*:${local.project_glob}",
    "arn:aws:sns:*:*:${local.project_glob}",
    "arn:aws:states:*:*:*:${local.project_glob}",
    "arn:aws:dynamodb:*:*:table/${local.project_glob}",
    "arn:aws:ecr:*:*:repository/${local.project_glob}",
    "arn:aws:ecs:*:*:*/${local.project_glob}",
    "arn:aws:logs:*:*:log-group:/*/${local.project_glob}",
    "arn:aws:events:*:*:rule/${local.project_glob}",
    "arn:aws:scheduler:*:*:schedule/*/${local.project_glob}",
    "arn:aws:secretsmanager:*:*:secret:${local.project_glob}",
    "arn:aws:iam::*:role/${local.project_glob}",
    "arn:aws:iam::*:policy/${local.project_glob}",
    "arn:aws:budgets::*:budget/${local.project_glob}",
    "arn:aws:codebuild:*:*:project/${local.project_glob}",
    # Speech to text of voice messages (the fast lane's fallback after Gemini): jobs named <project_name>-*
    "arn:aws:transcribe:*:*:transcription-job/${local.project_glob}",
  ]
  # Secrets the module reads under names from its inputs, which need not be <project_name>-…: gate-boundary names those
  # by their exact ARNs (reads only; a shared secret stays the other projects' too)
  named_secret_arns = [
    for arn in distinct([
      data.aws_secretsmanager_secret.oncall.arn,
      data.aws_secretsmanager_secret.dev_worker.arn,
      data.aws_secretsmanager_secret.gate_github_app.arn,
      data.aws_secretsmanager_secret.project_budget_alert_email.arn,
      data.aws_secretsmanager_secret.github_app_private_key.arn,
    ]) : arn if !strcontains(arn, ":secret:${var.project_name}-")
  ]
  # The runner image repository (runner_ecr_repository_arn), when not <project_name>-…: image-publish pushes there
  named_repository_arns = [for arn in compact([var.runner_ecr_repository_arn]) : arn if !strcontains(arn, ":repository/${var.project_name}-")]
  gate_function_arns = flatten([
    for name in [local.dev_ops_lambda_name, "${local.name_prefix}-dev-bot"] : [
      "arn:aws:lambda:*:*:function:${name}",
      "arn:aws:lambda:*:*:function:${name}:*",
    ]
  ])
  # SNS topics of this stack (the alarm topic, alarms.tf): the only targets of alarm actions and subscriptions
  project_topic_arns = "arn:aws:sns:${var.aws_region}:${local.account_id}:${local.name_prefix}-*"
  # What changes a role (its policies, boundary, trust, tags; deleting it) or creates one
  role_change_actions = ["iam:Attach*", "iam:Detach*", "iam:Put*", "iam:Delete*", "iam:Update*", "iam:Tag*", "iam:Untag*", "iam:CreateRole"]
  # Reads that stay allowed on what the boundary otherwise closes (codebuild:, s3:, secretsmanager: each only ever
  # applies to its own service's resources, so one list serves all of them)
  gate_read_actions = [
    "codebuild:BatchGet*", "codebuild:List*", "codebuild:Describe*", "s3:Get*", "s3:List*",
    "secretsmanager:DescribeSecret", "secretsmanager:ListSecretVersionIds", "secretsmanager:GetResourcePolicy",
  ]

  # Part of the permissions boundary of every role a gated apply may change or create (and of the apply role itself).
  # Compact: IAM takes at most 6144 characters (modules/stack/tests/boundary_size.tftest.hcl checks a 30-character
  # project name), and the name is in almost every pattern. Unconditional denies share a statement where that denies
  # nothing more: an action only ever applies to resources of its own type (an iam: role action never to a function,
  # iam:PassRole only to roles), so listing the actions and resources of several groups in one statement adds only
  # pairs no request can have; what would add a real pair (iam:PassRole on every dev-* role) stays apart.
  gate_deny_statements = [
    {
      # Changing or passing the gate's roles (dev-* below), its policies (role_change_actions brings DeletePolicy,
      # DeletePolicyVersion, TagPolicy and UntagPolicy: no other action of those families applies to a policy), its
      # Lambdas (dev-ops, dev-bot), writing the worker's queue (only dev-bot writes it: a message there is the owner's word)
      Effect = "Deny"
      Action = concat(
        local.role_change_actions,
        ["iam:CreatePolicy", "iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:PassRole"],
        ["lambda:Update*", "lambda:Delete*", "lambda:Put*", "lambda:AddPermission", "lambda:RemovePermission", "lambda:CreateFunctionUrlConfig", "lambda:CreateAlias", "lambda:PublishVersion", "lambda:TagResource", "lambda:UntagResource"],
        ["sqs:SendMessage"],
      )
      Resource = concat(local.gate_pass_role_arns, local.gate_policy_arns, local.gate_function_arns, [aws_sqs_queue.dev_worker_inbox.arn])
    },
    {
      # Every dev-* role (dev-ops' and dev-bot's are in the statement above too); passing the worker's roles stays allowed
      Effect   = "Deny"
      Action   = local.role_change_actions
      Resource = "arn:aws:iam::*:role/${local.name_prefix}-dev-*"
    },
    {
      # Every role keeps its boundary. IAM users, groups, their keys and identity providers need no deny of their own: no
      # Allow above reaches them (modules/stack/tests/boundary_size.tftest.hcl keeps it so)
      Effect   = "Deny"
      Action   = "iam:DeleteRolePermissionsBoundary"
      Resource = "*"
    },
    {
      # A role created or given rights by a bounded role has this boundary too
      Effect    = "Deny"
      Action    = ["iam:CreateRole", "iam:PutRolePermissionsBoundary", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DeleteRolePolicy", "iam:DetachRolePolicy"]
      Resource  = "*"
      Condition = { StringNotEquals = { "iam:PermissionsBoundary" = local.boundary_policy_arn } }
    },
    {
      # Reads only: every CodeBuild project of this project (part of the gate, a new one too), the ops bucket, the
      # worker's secret (its webhook secret would let anyone fake the owner's ✅; the GitHub token is the worker's) and
      # the gate App's (it may merge into main and tag releases); on Hetzner the Hetzner secret (the API token and the
      # CA's key: whoever reads it creates servers and certificates the worker's roles trust), which only dev-bot reads
      Effect    = "Deny"
      NotAction = local.gate_read_actions
      Resource = concat([
        "arn:aws:codebuild:*:*:project/${local.project_glob}",
        "arn:aws:s3:::${local.dev_ops_bucket_name}",
        "arn:aws:s3:::${local.dev_ops_bucket_name}/*",
        data.aws_secretsmanager_secret.dev_worker.arn,
        data.aws_secretsmanager_secret.gate_github_app.arn,
      ], data.aws_secretsmanager_secret.hetzner[*].arn)
    },
    local.alarm_actions_deny,
  ]
  # Alarm actions (alarm, OK, insufficient data; metric and composite alarms) only notify this project's topics
  # (project_apply ProjectAlarms): no EC2, Systems Manager or Lambda action on anyone's resources. Any region of the
  # account, to keep the boundaries short. Both boundaries
  alarm_actions_deny = {
    Effect    = "Deny"
    Action    = "cloudwatch:Put*Alarm"
    Resource  = "*"
    Condition = { "ForAnyValue:StringNotLike" = { "cloudwatch:AlarmActions" = "arn:aws:sns:*:${local.account_id}:${local.name_prefix}-*" } }
  }

  # The boundary of the gate's roles (aws_iam_policy.gate_boundary; gate_bounded_role_arns): the project's resources only,
  # and nothing that changes either boundary or which boundary a role is under (only the owner's local apply does). Its
  # Allows: everything on the project's resources (project_resource_arns, the project's alarms, the secrets and the
  # runner repository named by inputs), the global read-only actions, and the few actions without resource-level
  # permissions the gate uses (ECR login, ECS task definitions, Cloud Control); EC2 by the Project tag, as the project's
  # boundary. Unlike the project's boundary no cloudwatch:* or servicecatalog:* anywhere (reads only), and no Lambda
  # tagging outside the project
  gate_boundary_statements = concat(
    [
      {
        Effect   = "Allow"
        Action   = "*"
        Resource = concat(local.project_resource_arns, ["arn:aws:cloudwatch:*:*:alarm:${local.project_glob}"])
      },
      {
        Effect = "Allow"
        Action = [
          "ec2:Describe*", "ecs:Describe*", "ecs:List*", "ecs:RegisterTaskDefinition", "ecs:DeregisterTaskDefinition",
          "ecr:GetAuthorizationToken", "ecr:Describe*", "lambda:ListLayer*", "lambda:ListEventSourceMappings",
          "lambda:GetAccountSettings", "iam:Get*", "iam:List*", "sqs:ListQueues", "events:List*", "events:Describe*",
          "scheduler:List*", "logs:Describe*", "secretsmanager:ListSecrets", "budgets:ViewBudget", "servicecatalog:Get*",
          "servicecatalog:List*", "resource-groups:Get*", "resource-groups:List*", "tag:Get*", "codebuild:List*",
          "cloudwatch:Describe*", "cloudwatch:Get*", "cloudwatch:List*", "s3:ListAllMyBuckets", "states:List*",
          "sns:List*", "dynamodb:List*", "sts:GetCallerIdentity",
          # dev-bot's Function URL statement (dev_worker.tf, aws_cloudcontrolapi_resource): Cloud Control acts with the
          # caller's own Lambda rights (this project's functions)
          "cloudformation:CreateResource", "cloudformation:GetResource", "cloudformation:UpdateResource",
          "cloudformation:DeleteResource", "cloudformation:GetResourceRequestStatus",
        ]
        Resource = "*"
      },
      {
        Effect    = "Allow"
        Action    = "lambda:*EventSourceMapping"
        Resource  = "*"
        Condition = { ArnLikeIfExists = { "lambda:FunctionArn" = "arn:aws:lambda:*:*:function:${local.project_glob}" } }
      },
      {
        # An event source mapping's ARN has no project name (event-source-mapping:<uuid>): terraform reads its tags on
        # every refresh (lambda:ListTags; youtube-pip's template-apply plan was refused, 2026-12-06)
        Effect    = "Allow"
        Action    = "lambda:*Tag*"
        Resource  = "arn:aws:lambda:*:*:event-source-mapping:*"
        Condition = { ArnLikeIfExists = { "lambda:FunctionArn" = "arn:aws:lambda:*:*:function:${local.project_glob}" } }
      },
    ],
    # EC2 by the Project tag; on Hetzner (hetzner_worker.tf) Roles Anywhere too: its ARNs carry no name, so its trust
    # anchor, profile and CRL are the project's by the tag (template-apply applies them, dev-bot keeps the CRL)
    [for statement in [
      {
        Effect    = "Allow"
        Action    = "ec2:*"
        Resource  = "*"
        Condition = { StringEquals = { "aws:ResourceTag/Project" = var.project_name } }
      },
      {
        Effect    = "Allow"
        Action    = ["ec2:Create*", "ec2:RunInstances", "ec2:AllocateAddress"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestTag/Project" = var.project_name } }
      },
    ] : statement if !local.hetzner],
    [for statement in [
      {
        Effect    = "Allow"
        Action    = ["ec2:*", "rolesanywhere:*"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:ResourceTag/Project" = var.project_name } }
      },
      {
        Effect = "Allow"
        # Roles Anywhere: what carries the tag in its request (a create, an import, tagging)
        Action    = ["ec2:Create*", "ec2:RunInstances", "ec2:AllocateAddress", "rolesanywhere:*"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestTag/Project" = var.project_name } }
      },
    ] : statement if local.hetzner],
    [
      {
        Effect    = "Allow"
        Action    = "ec2:CreateTags"
        Resource  = "*"
        Condition = { Null = { "ec2:CreateAction" = "false" } }
      },
      {
        Effect    = "Allow"
        Action    = "iam:CreateServiceLinkedRole"
        Resource  = "*"
        Condition = { StringEquals = { "iam:AWSServiceName" = ["ecs.amazonaws.com", "appregistry.servicecatalog.amazonaws.com"] } }
      },
    ],
    length(local.named_secret_arns) == 0 ? [] : [{
      Effect   = "Allow"
      Action   = ["secretsmanager:Get*", "secretsmanager:Describe*", "secretsmanager:List*"]
      Resource = local.named_secret_arns
    }],
    # telegram-setup stores the webhook secret in the worker's secret
    contains(local.named_secret_arns, data.aws_secretsmanager_secret.dev_worker.arn) ? [{
      Effect   = "Allow"
      Action   = "secretsmanager:PutSecretValue"
      Resource = data.aws_secretsmanager_secret.dev_worker.arn
    }] : [],
    length(local.named_repository_arns) == 0 ? [] : [{
      Effect   = "Allow"
      Action   = ["ecr:*Layer*", "ecr:PutImage", "ecr:BatchGetImage", "ecr:DescribeImages"]
      Resource = local.named_repository_arns
    }],
    [
      {
        # Both boundaries stay as the owner's apply left them: read only, for every role under either
        Effect    = "Deny"
        NotAction = ["iam:Get*", "iam:List*"]
        Resource  = local.boundary_arns
      },
      {
        # Which boundary a role is under changes only by the owner's local apply
        Effect   = "Deny"
        Action   = ["iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary"]
        Resource = "*"
      },
      {
        # A role created or given rights by a role under this boundary has one of the two
        Effect    = "Deny"
        Action    = ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DeleteRolePolicy", "iam:DetachRolePolicy"]
        Resource  = "*"
        Condition = { StringNotEquals = { "iam:PermissionsBoundary" = local.boundary_arns } }
      },
      {
        # This one only on the gate's own role names (any account: shorter, CreateRole is this account's anyway). Not the
        # Hetzner roles (hetzner_worker.tf): they come with worker_backend = "hetzner", which changes this boundary, so
        # the owner's local apply creates them (and IAM's 6144 characters leave no room for their names)
        Effect      = "Deny"
        Action      = "iam:CreateRole"
        NotResource = [for arn in local.gate_bounded_role_arns : replace(arn, ":${local.account_id}:", ":*:") if !contains(flatten(values(local.hetzner_role_arns)), arn)]
        Condition   = { StringEquals = { "iam:PermissionsBoundary" = local.gate_boundary_arn } }
      },
      local.alarm_actions_deny,
    ],
  )

  # Roles Anywhere on this project's resources (by the Project tag: their ARNs are ids), for gate-boundary and
  # project_apply; only with worker_backend = "hetzner". The project's boundary allows none of it: tf-apply never
  # changes who may get the worker's credentials
  hetzner_rolesanywhere_statements = [for statement in [
    {
      Effect    = "Allow"
      Action    = "rolesanywhere:*"
      Resource  = "*"
      Condition = { StringEquals = { "aws:ResourceTag/Project" = var.project_name } }
    },
    {
      # What carries the tag in its request (a create, an import, tagging)
      Effect    = "Allow"
      Action    = "rolesanywhere:*"
      Resource  = "*"
      Condition = { StringEquals = { "aws:RequestTag/Project" = var.project_name } }
    },
  ] : statement if local.hetzner]
  hetzner_role_arns = { for service, arns in local.gate_role_arns : service => arns if service == "rolesanywhere.amazonaws.com" }

  # The worker on Hetzner (hetzner_worker.tf), gate addresses too (dev_worker_gate_addresses): who may get the worker's
  # and its host's credentials
  hetzner_gate_addresses = local.hetzner ? [
    "aws_rolesanywhere_trust_anchor.hetzner",
    "aws_rolesanywhere_profile.hetzner",
    "aws_iam_role.dev_worker_host",
    "aws_iam_role_policy.dev_worker_host",
    "aws_iam_role.dev_worker_hetzner",
    "aws_iam_role_policy.dev_worker_hetzner",
    "aws_iam_role_policy_attachment.dev_worker_hetzner_read",
  ] : []

  # Resources a gated apply never touches (IAM denies it): tf-plan offers no ✅ for a plan that changes one of them
  gate_addresses = [
    "aws_iam_policy.project_boundary",
    "aws_iam_policy.gate_boundary",
    "aws_iam_policy.project_read",
    "aws_iam_policy.project_apply",
    "aws_s3_bucket.dev_ops",
    "aws_s3_bucket_public_access_block.dev_ops",
    "aws_s3_bucket_server_side_encryption_configuration.dev_ops",
    "aws_s3_bucket_lifecycle_configuration.dev_ops",
    "aws_s3_object.gate_bundle",
    "aws_cloudwatch_log_group.dev_ops",
    "aws_iam_role.dev_ops_lambda",
    "aws_iam_role_policy_attachment.dev_ops_lambda_basic",
    "aws_iam_role_policy.dev_ops_lambda",
    "aws_lambda_function.dev_ops",
    "aws_iam_role.tf_plan",
    "aws_iam_role_policy_attachment.tf_plan_read",
    "aws_iam_role_policy.tf_plan",
    "aws_codebuild_project.tf_plan",
    "aws_iam_role.tf_apply",
    "aws_iam_role_policy_attachment.tf_apply_read",
    "aws_iam_role_policy_attachment.tf_apply_apply",
    "aws_iam_role_policy.tf_apply",
    "aws_codebuild_project.tf_apply",
    "aws_iam_role.image_build",
    "aws_iam_role_policy.image_build",
    "aws_codebuild_project.image_build",
    "aws_iam_role.image_publish",
    "aws_iam_role_policy.image_publish",
    "aws_codebuild_project.image_publish",
    "aws_iam_role.telegram_setup",
    "aws_iam_role_policy.telegram_setup",
    "aws_codebuild_project.telegram_setup",
    "aws_iam_role.github_gate",
    "aws_iam_role_policy.github_gate",
    "aws_codebuild_project.github_gate",
    # template-apply: outside the boundary, it merges and applies a template update on the owner's ✅
    "aws_iam_role.template_apply",
    "aws_iam_role_policy_attachment.template_apply_read",
    "aws_iam_role_policy_attachment.template_apply_apply",
    "aws_iam_role_policy.template_apply",
    "aws_codebuild_project.template_apply",
    "aws_iam_role.dev_worker_task",
    "aws_iam_role_policy.dev_worker_task",
    "aws_iam_role_policy_attachment.dev_worker_task_read",
    "aws_iam_role.dev_worker_execution",
    "aws_iam_role_policy.dev_worker_execution_secrets",
    "aws_iam_role_policy_attachment.dev_worker_execution_default",
    "aws_iam_role.dev_bot",
    "aws_iam_role_policy.dev_bot",
    "aws_iam_role_policy_attachment.dev_bot_basic",
    "aws_lambda_function.dev_bot",
    "aws_lambda_function_url.dev_bot",
    "aws_lambda_permission.dev_bot_function_url_invoke",
    "aws_cloudcontrolapi_resource.dev_bot_function_invoke_via_url",
    # Replaced by the resource above in 1.0.0: the plan that drops it is a gate plan too
    "aws_lambda_permission.dev_bot_function_invoke_via_url",
    "aws_lambda_permission.dev_bot_events",
    "aws_lambda_permission.dev_bot_idle_watch",
    # Alarms (alarms.tf): the alarm topic may invoke dev-bot
    "aws_lambda_permission.dev_bot_alarms",
    # The CI role (ci_oidc.tf): its trust decides which GitHub runs get its rights (invoking dev-ops among them)
    "aws_iam_role.ci",
    "aws_iam_role_policy.ci",
    # Candidate test path (candidate.tf): the executor that copies an approved candidate, the protected repository it
    # copies into (what the candidate task definition and function run) and who may pull from it
    "aws_iam_role.image_candidate",
    "aws_iam_role_policy.image_candidate",
    "aws_codebuild_project.image_candidate",
    "aws_ecr_repository.dev_worker_candidate",
    "aws_ecr_lifecycle_policy.dev_worker_candidate",
    "aws_ecr_repository_policy.dev_worker_candidate_lambda",
  ]

  codebuild_trust = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Effect    = "Allow"
        Principal = { Service = "codebuild.amazonaws.com" }
        Action    = "sts:AssumeRole"
        Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
      }],
      local.dev_ops_test_trust
    )
  })
  # Local check of a role (var.dev_ops_test_principal_arn): the owner assumes it and runs terraform plan / apply
  dev_ops_test_trust = var.dev_ops_test_principal_arn == "" ? [] : [{
    Effect    = "Allow"
    Principal = { AWS = var.dev_ops_test_principal_arn }
    Action    = "sts:AssumeRole"
  }]

  # The gate bundle (data.archive_file.gate_bundle: the gate's scripts, github_gate.py and the chat phrases) into
  # /tmp/gate: from the ops bucket under the key of its sha256, checked against the sha256 this apply computed (a
  # literal of the buildspec: neither the object nor the key can be swapped). Never embedded in the buildspecs
  # themselves (CodeBuild takes at most 25600 characters; modules/stack/tests/buildspec_size.tftest.hcl)
  gate_bundle_fetch = "rm -rf /tmp/gate /tmp/gate-bundle.zip && aws s3 cp --quiet 's3://${aws_s3_object.gate_bundle.bucket}/${aws_s3_object.gate_bundle.key}' /tmp/gate-bundle.zip && echo '${data.archive_file.gate_bundle.output_sha256}  /tmp/gate-bundle.zip' | sha256sum -c --quiet - && unzip -oq /tmp/gate-bundle.zip -d /tmp/gate"

  # The gate's scripts (gate/) go into the build from the module itself (the project repository only holds the root
  # configuration that calls the module); TERRAFORM_DIR: the root configuration in the project repository,
  # MODULE_DIR: this module relative to it (path.module), where lambda/build-layer.sh fills the dependencies layer
  gate_scripts = [
    local.gate_bundle_fetch,
    "export TERRAFORM_DIR='${var.terraform_dir}' MODULE_DIR='${path.module}'",
  ]

  # The gate's chat phrases (lambda/gate_messages.py: a catalogue per chat language) are in the bundle, next to the
  # gate's scripts in /tmp/gate (report.py and github_gate.py import it; the buildspecs' result lines run it as a
  # command). The language comes from whoever starts the build (GATE_LANGUAGE: dev-ops for tf-plan, dev-bot for the
  # others; English by default)
  # A result line of a buildspec: the phrase <key> (arguments name="value" …) in the build's language
  gate_message = "python3 /tmp/gate/gate_messages.py"
  # The record of what a successful image-publish of dev-worker / telegram-setup ran from (published/<step>.json in the
  # ops bucket: the template's tag and commit, or the project's commit without a template; gate/published.py), followed
  # by the step. A template update runs a step when the template changed its inputs since the recorded commit
  # (docs/TEMPLATE_UPDATES.md, "What a step last ran from"). Not written (logged): the next template update runs the
  # step again, so it never fails the build
  published_record = "python3 /tmp/gate/published.py '${aws_s3_bucket.dev_ops.bucket}' '${var.template_repository}'"

  install_terraform = [
    "curl -fsSLo /tmp/terraform.zip https://releases.hashicorp.com/terraform/${local.dev_ops_terraform_version}/terraform_${local.dev_ops_terraform_version}_linux_amd64.zip",
    "curl -fsSL https://releases.hashicorp.com/terraform/${local.dev_ops_terraform_version}/terraform_${local.dev_ops_terraform_version}_SHA256SUMS | grep ' terraform_${local.dev_ops_terraform_version}_linux_amd64.zip$' | awk '{print $1\"  /tmp/terraform.zip\"}' | sha256sum -c -",
    "unzip -oq /tmp/terraform.zip terraform -d /usr/local/bin",
  ]
  telegram_secrets = {
    TELEGRAM_BOT_TOKEN = "${data.aws_secretsmanager_secret.oncall.arn}:telegram_bot_token"
    TELEGRAM_CHAT_ID   = "${data.aws_secretsmanager_secret.oncall.arn}:telegram_chat_id"
  }
  # The builds that clone the project repository (it may be private: docs/SETUP.md, step 1) read with the fine-grained
  # github_read_token of the on-call secret (Contents: read on the project's repository), read by the build itself (not
  # the buildspec's secrets-manager map, which fails the build when a project's secret has no such key): empty when it
  # has none. The command shows in the log, its value never
  read_token_load = "GITHUB_READ_TOKEN=\"$(aws secretsmanager get-secret-value --secret-id '${data.aws_secretsmanager_secret.oncall.arn}' --query SecretString --output text 2>/dev/null | python3 -c 'import json, sys; print(json.load(sys.stdin).get(\"github_read_token\") or \"\")' 2>/dev/null)\" || GITHUB_READ_TOKEN=''"
  # project_clone <git clone arguments…> <directory>: with the read token as an HTTP header (GIT_CONFIG_* in git's own
  # environment: never in the URL, .git/config, the command line or the log), anonymously when there is none or the
  # clone with it fails (a public repository changes nothing); the token is unset after it, so nothing the build runs
  # later (the project's terraform, its build scripts) sees it. The public template's checkout stays anonymous
  project_clone = "project_clone() { local dir=\"$${@: -1}\"; if [ -n \"$${GITHUB_READ_TOKEN:-}\" ] && GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0=\"Authorization: Basic $(printf 'x-access-token:%s' \"$GITHUB_READ_TOKEN\" | base64 | tr -d '\\n')\" git clone --quiet \"$@\"; then echo 'cloned with the read token'; else rm -rf \"$dir\"; git clone --quiet \"$@\"; fi; local status=$?; unset GITHUB_READ_TOKEN; return $status; }"
}

output "dev_worker_gate_addresses" {
  description = "Resources of the dev worker's gate (dev_worker_ops.tf), as addresses of the root plan: applied by the owner locally, never through tf-apply. The root configuration re-exports this output under the same name (gate/report.py reads it from the plan)."
  value       = [for address in concat(local.gate_addresses, local.hetzner_gate_addresses) : "${local.address_prefix}${address}"]
}

output "dev_worker_permissions_boundary" {
  description = "Boundary every role changed by tf-apply must carry: tf-plan offers no Apply for a plan with a role without it."
  value       = local.boundary_policy_arn
}

# ------------------------------------------------------------------------------------------------ policies

# Every role a gated apply may change or create (and tf-apply itself) carries this boundary: the most such a role can
# ever do, whatever its own policies say. This project's resources only (the account holds other projects), and never
# the gate. Services the stack may grow into later (SNS, Step Functions, DynamoDB tables) are already inside, so
# extending project_apply for them needs no change here.
resource "aws_iam_policy" "project_boundary" {
  name        = "${local.name_prefix}-permissions-boundary"
  description = "Boundary of the project's roles: ${var.project_name} resources only, never the dev worker's gate (dev_worker_ops.tf)."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Effect   = "Allow"
          Action   = "*"
          Resource = local.project_resource_arns
        },
        {
          # Actions without resource-level permissions (reads, ECS task definitions, ECR login, AppRegistry)
          Effect = "Allow"
          Action = [
            "ec2:Describe*", "ecs:Describe*", "ecs:List*", "ecs:RegisterTaskDefinition", "ecs:DeregisterTaskDefinition",
            "ecr:GetAuthorizationToken", "ecr:Describe*", "lambda:ListLayer*",
            "lambda:ListEventSourceMappings", "lambda:GetAccountSettings", "iam:Get*", "iam:List*",
            "sqs:ListQueues", "events:List*", "events:Describe*", "scheduler:List*", "logs:Describe*",
            "secretsmanager:ListSecrets", "budgets:ViewBudget", "servicecatalog:*", "resource-groups:Get*",
            "resource-groups:List*", "tag:Get*", "codebuild:List*", "cloudwatch:*", "s3:ListAllMyBuckets",
            "states:List*", "sns:List*", "dynamodb:List*"
          ]
          Resource = "*"
        },
        {
          Effect    = "Allow"
          Action    = ["lambda:*EventSourceMapping", "lambda:ListTags", "lambda:TagResource", "lambda:UntagResource"]
          Resource  = "*"
          Condition = { ArnLikeIfExists = { "lambda:FunctionArn" = "arn:aws:lambda:*:*:function:${local.project_glob}" } }
        },
        {
          Effect    = "Allow"
          Action    = "ec2:*"
          Resource  = "*"
          Condition = { StringEquals = { "aws:ResourceTag/Project" = var.project_name } }
        },
        {
          Effect    = "Allow"
          Action    = ["ec2:Create*", "ec2:RunInstances", "ec2:AllocateAddress"]
          Resource  = "*"
          Condition = { StringEquals = { "aws:RequestTag/Project" = var.project_name } }
        },
        {
          Effect    = "Allow"
          Action    = "ec2:CreateTags"
          Resource  = "*"
          Condition = { Null = { "ec2:CreateAction" = "false" } }
        },
        {
          Effect    = "Allow"
          Action    = "iam:CreateServiceLinkedRole"
          Resource  = "*"
          Condition = { StringEquals = { "iam:AWSServiceName" = ["ecs.amazonaws.com", "appregistry.servicecatalog.amazonaws.com"] } }
        },
      ],
      local.gate_deny_statements
    )
  })
}

# The boundary of the gate's roles (local.gate_bounded_role_arns: dev-bot, dev-ops, the worker's task and execution roles,
# tf-plan, image-build, image-publish, image-candidate, telegram-setup, github-gate, template-apply): the most any of
# them can ever do, whatever its own policies say (template-apply rewrites those when it applies a template update).
# This project's resources only, so even a bad template release reaches nothing of the account's other projects; the
# gate itself is inside (template-apply applies it). Neither boundary, nor which role is under which, can be changed by
# a role under either of them: only by the owner's local apply (template-apply refuses a plan that would, before it
# applies anything). Compact like the project's boundary: modules/stack/tests/gate_boundary.tftest.hcl checks its size,
# its reach and that it covers what the gate's roles are given.
resource "aws_iam_policy" "gate_boundary" {
  name        = "${local.name_prefix}-gate-boundary"
  description = "Boundary of the dev worker's gate roles: ${var.project_name} resources only (dev_worker_ops.tf)."
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.gate_boundary_statements
  })
}

# What a terraform plan of this stack reads, limited to this project's resources (the account holds other projects):
# the worker, tf-plan and tf-apply. No secret values except the budget alert e-mail, which the plan reads (and which
# the state and the budget itself hold anyway).
resource "aws_iam_policy" "project_read" {
  name        = "${local.name_prefix}-project-read"
  description = "Reads of a terraform plan of the ${var.project_name} stack (dev worker, tf-plan, tf-apply)."
  policy = jsonencode({
    Version = "2012-10-17"
    # The worker on Hetzner (hetzner_worker.tf): its trust anchor and profile, read by a plan's refresh
    Statement = concat(local.hetzner ? [{
      Sid      = "RolesAnywhereRead"
      Effect   = "Allow"
      Action   = ["rolesanywhere:Get*", "rolesanywhere:ListTagsForResource"]
      Resource = "*"
      }] : [], [
      {
        # Metadata only (no data of other projects: no Lambda configurations, objects, items or log events)
        Sid    = "Describe"
        Effect = "Allow"
        Action = [
          "ec2:Describe*", "ecs:Describe*", "ecs:List*",
          "ecr:Describe*", "ecr:List*", "ecr:GetLifecyclePolicy", "ecr:GetRepositoryPolicy", "ecr:GetAuthorizationToken",
          "lambda:ListLayers", "lambda:ListLayerVersions", "lambda:ListEventSourceMappings", "lambda:GetAccountSettings",
          "iam:Get*", "iam:List*",
          "sqs:ListQueues", "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:ListQueueTags",
          "events:Describe*", "events:List*", "scheduler:List*",
          "logs:Describe*", "logs:ListTagsForResource", "logs:ListTagsLogGroup",
          "secretsmanager:ListSecrets",
          "budgets:ViewBudget", "budgets:ListTagsForResource",
          "servicecatalog:Get*", "servicecatalog:List*", "resource-groups:Get*", "resource-groups:List*", "tag:Get*",
          "codebuild:BatchGet*", "codebuild:List*",
          "cloudwatch:Describe*", "cloudwatch:Get*", "cloudwatch:List*",
          "s3:ListAllMyBuckets",
        ]
        Resource = "*"
      },
      {
        # dev-bot's Function URL statement (dev_worker.tf, aws_cloudcontrolapi_resource): Cloud Control reads it with
        # the caller's own permissions (lambda:GetPolicy below), so this reads nothing else
        Sid      = "CloudControlRead"
        Effect   = "Allow"
        Action   = "cloudformation:GetResource"
        Resource = "*"
      },
      {
        Sid    = "ProjectLambdas"
        Effect = "Allow"
        Action = ["lambda:Get*", "lambda:List*"]
        Resource = [
          "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:${local.project_glob}",
          "arn:aws:lambda:${var.aws_region}:${local.account_id}:layer:${local.project_glob}",
          "arn:aws:lambda:${var.aws_region}:${local.account_id}:event-source-mapping:*",
        ]
      },
      {
        Sid      = "ProjectSchedules"
        Effect   = "Allow"
        Action   = ["scheduler:Get*"]
        Resource = ["arn:aws:scheduler:${var.aws_region}:${local.account_id}:schedule/*/${local.project_glob}", "arn:aws:scheduler:${var.aws_region}:${local.account_id}:schedule-group/*"]
      },
      {
        Sid      = "ProjectBuckets"
        Effect   = "Allow"
        Action   = ["s3:Get*", "s3:List*"]
        Resource = ["arn:aws:s3:::${local.project_glob}", "arn:aws:s3:::${local.project_glob}/*"]
      },
      {
        # Logs of the project's Lambdas, ECS tasks and CodeBuild builds (debugging, dev-ops status)
        Sid      = "ProjectLogs"
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents", "logs:FilterLogEvents", "logs:StartLiveTail"]
        Resource = [for group in ["/aws/lambda/", "/ecs/", "/aws/codebuild/"] : "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:${group}${local.project_glob}"]
      },
      {
        Sid      = "ProjectSecretsMetadata"
        Effect   = "Allow"
        Action   = ["secretsmanager:DescribeSecret", "secretsmanager:GetResourcePolicy", "secretsmanager:ListSecretVersionIds"]
        Resource = "arn:aws:secretsmanager:${var.aws_region}:${local.account_id}:secret:${local.project_glob}"
      },
      {
        Sid      = "BudgetAlertEmail"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.project_budget_alert_email.arn
      },
      {
        # terraform plan locks the state
        Sid      = "StateLock"
        Effect   = "Allow"
        Action   = ["dynamodb:DescribeTable", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"]
        Resource = "arn:aws:dynamodb:${var.aws_region}:${local.account_id}:table/${var.project_name}-terraform-locks"
      },
      {
        Sid      = "ProjectImages"
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource = "arn:aws:ecr:${var.aws_region}:${local.account_id}:repository/${local.project_glob}"
      },
      {
        # The alarm topic (alarms.tf) and its subscription; the alarms themselves: cloudwatch:Describe* / List* above
        Sid      = "ProjectAlarmTopics"
        Effect   = "Allow"
        Action   = ["sns:GetTopicAttributes", "sns:ListTagsForResource", "sns:GetSubscriptionAttributes", "sns:ListSubscriptionsByTopic"]
        Resource = "arn:aws:sns:${var.aws_region}:${local.account_id}:${local.name_prefix}-*"
      },
      {
        # User data of other projects' instances and launch templates can hold their secrets
        Sid       = "OtherInstancesUserData"
        Effect    = "Deny"
        Action    = ["ec2:DescribeInstanceAttribute", "ec2:DescribeLaunchTemplateVersions"]
        Resource  = "*"
        Condition = { StringNotEquals = { "aws:ResourceTag/Project" = var.project_name } }
      },
    ])
  })
}

# Changes a gated apply may make: this project's resources (by name, or by the Project tag for EC2). With
# project_read and under the permissions boundary (attached to tf-apply).
resource "aws_iam_policy" "project_apply" {
  name        = "${local.name_prefix}-project-apply"
  description = "Changes of a gated terraform apply of the ${var.project_name} stack (tf-apply)."
  policy = jsonencode({
    Version = "2012-10-17"
    # The worker on Hetzner (hetzner_worker.tf): its trust anchor and profile by the Project tag. Effective only for
    # template-apply (under gate-boundary, which allows them); the project's boundary of tf-apply allows none of it
    Statement = concat(local.hetzner_rolesanywhere_statements, [
      {
        Sid    = "ProjectLambdas"
        Effect = "Allow"
        Action = "lambda:*"
        Resource = [
          "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:${local.project_glob}",
          "arn:aws:lambda:${var.aws_region}:${local.account_id}:layer:${local.project_glob}",
        ]
      },
      {
        Sid       = "ProjectEventSourceMappings"
        Effect    = "Allow"
        Action    = ["lambda:CreateEventSourceMapping", "lambda:UpdateEventSourceMapping", "lambda:DeleteEventSourceMapping", "lambda:GetEventSourceMapping", "lambda:ListTags", "lambda:TagResource", "lambda:UntagResource"]
        Resource  = "*"
        Condition = { ArnLikeIfExists = { "lambda:FunctionArn" = "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:${local.project_glob}" } }
      },
      {
        Sid      = "ProjectBuckets"
        Effect   = "Allow"
        Action   = "s3:*"
        Resource = ["arn:aws:s3:::${local.project_glob}", "arn:aws:s3:::${local.project_glob}/*"]
      },
      {
        Sid      = "ProjectQueues"
        Effect   = "Allow"
        Action   = "sqs:*"
        Resource = "arn:aws:sqs:${var.aws_region}:${local.account_id}:${local.project_glob}"
      },
      {
        Sid      = "ProjectRepositories"
        Effect   = "Allow"
        Action   = "ecr:*"
        Resource = "arn:aws:ecr:${var.aws_region}:${local.account_id}:repository/${local.project_glob}"
      },
      {
        Sid    = "ProjectEcs"
        Effect = "Allow"
        Action = "ecs:*"
        Resource = [
          "arn:aws:ecs:${var.aws_region}:${local.account_id}:cluster/${local.project_glob}",
          "arn:aws:ecs:${var.aws_region}:${local.account_id}:task-definition/${local.project_glob}",
          "arn:aws:ecs:${var.aws_region}:${local.account_id}:service/${local.project_glob}",
          "arn:aws:ecs:${var.aws_region}:${local.account_id}:capacity-provider/*",
        ]
      },
      {
        # ECS actions without resource-level permissions
        Sid      = "EcsTaskDefinitions"
        Effect   = "Allow"
        Action   = ["ecs:RegisterTaskDefinition", "ecs:DeregisterTaskDefinition", "ecs:CreateCluster", "ecs:TagResource"]
        Resource = "*"
      },
      {
        Sid      = "ProjectLogGroups"
        Effect   = "Allow"
        Action   = "logs:*"
        Resource = [for group in ["/aws/lambda/", "/ecs/", "/aws/codebuild/"] : "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:${group}${local.project_glob}"]
      },
      {
        Sid      = "ProjectRules"
        Effect   = "Allow"
        Action   = "events:*"
        Resource = "arn:aws:events:${var.aws_region}:${local.account_id}:rule/${local.project_glob}"
      },
      {
        Sid      = "ProjectSchedules"
        Effect   = "Allow"
        Action   = "scheduler:*"
        Resource = ["arn:aws:scheduler:${var.aws_region}:${local.account_id}:schedule/*/${local.project_glob}", "arn:aws:scheduler:${var.aws_region}:${local.account_id}:schedule-group/default"]
      },
      {
        Sid      = "ProjectBudgets"
        Effect   = "Allow"
        Action   = "budgets:*"
        Resource = "arn:aws:budgets::${local.account_id}:budget/${local.project_glob}"
      },
      {
        # AppRegistry application (by id) and its association by the Project tag (null_resource with the aws CLI)
        Sid      = "AppRegistry"
        Effect   = "Allow"
        Action   = ["servicecatalog:*"]
        Resource = "*"
      },
      {
        Sid       = "ProjectEc2"
        Effect    = "Allow"
        Action    = "ec2:*"
        Resource  = "*"
        Condition = { StringEquals = { "aws:ResourceTag/Project" = var.project_name } }
      },
      {
        # New EC2 resources carry the Project tag (provider default_tags)
        Sid       = "NewProjectEc2"
        Effect    = "Allow"
        Action    = ["ec2:Create*", "ec2:RunInstances", "ec2:AllocateAddress"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestTag/Project" = var.project_name } }
      },
      {
        Sid       = "TagsOnCreate"
        Effect    = "Allow"
        Action    = "ec2:CreateTags"
        Resource  = "*"
        Condition = { Null = { "ec2:CreateAction" = "false" } }
      },
      {
        # Rights of a role only with the permissions boundary (so no role it creates or changes can reach the gate)
        Sid       = "ProjectRoleRights"
        Effect    = "Allow"
        Action    = ["iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePermissionsBoundary"]
        Resource  = "arn:aws:iam::${local.account_id}:role/${local.project_glob}"
        Condition = { StringEquals = { "iam:PermissionsBoundary" = local.boundary_policy_arn } }
      },
      {
        Sid      = "ProjectRoles"
        Effect   = "Allow"
        Action   = ["iam:DeleteRole", "iam:UpdateRole", "iam:UpdateRoleDescription", "iam:UpdateAssumeRolePolicy", "iam:TagRole", "iam:UntagRole", "iam:PassRole"]
        Resource = "arn:aws:iam::${local.account_id}:role/${local.project_glob}"
      },
      {
        Sid      = "ProjectPolicies"
        Effect   = "Allow"
        Action   = ["iam:CreatePolicy", "iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy", "iam:UntagPolicy"]
        Resource = "arn:aws:iam::${local.account_id}:policy/${local.project_glob}"
      },
      {
        Sid       = "ServiceLinkedRoles"
        Effect    = "Allow"
        Action    = "iam:CreateServiceLinkedRole"
        Resource  = "*"
        Condition = { StringEquals = { "iam:AWSServiceName" = ["ecs.amazonaws.com", "appregistry.servicecatalog.amazonaws.com"] } }
      },
      {
        # Alarms (alarms.tf): this stack's metric alarms, by name; their actions (alarm, OK and insufficient data: the
        # cloudwatch:AlarmActions key) only notify this project's topics (no EC2, Systems Manager or Lambda action, no
        # topic of another project or account). The boundary denies the rest too.
        Sid       = "ProjectAlarms"
        Effect    = "Allow"
        Action    = ["cloudwatch:PutMetricAlarm"]
        Resource  = "arn:aws:cloudwatch:${var.aws_region}:${local.account_id}:alarm:${local.name_prefix}-*"
        Condition = { "ForAllValues:StringLike" = { "cloudwatch:AlarmActions" = local.project_topic_arns } }
      },
      {
        Sid      = "ProjectAlarmsManage"
        Effect   = "Allow"
        Action   = ["cloudwatch:DeleteAlarms", "cloudwatch:DescribeAlarms", "cloudwatch:ListTagsForResource", "cloudwatch:TagResource", "cloudwatch:UntagResource"]
        Resource = "arn:aws:cloudwatch:${var.aws_region}:${local.account_id}:alarm:${local.name_prefix}-*"
      },
      {
        # The alarm topic (alarms.tf) and its subscriptions (their ARNs extend the topic's). Its policy is set only on
        # this project's topics (SNS has no condition key for the policy's content)
        Sid    = "ProjectAlarmTopics"
        Effect = "Allow"
        Action = [
          "sns:CreateTopic", "sns:DeleteTopic", "sns:GetTopicAttributes", "sns:SetTopicAttributes", "sns:TagResource",
          "sns:UntagResource", "sns:ListTagsForResource", "sns:Unsubscribe", "sns:GetSubscriptionAttributes",
          "sns:SetSubscriptionAttributes", "sns:ListSubscriptionsByTopic"
        ]
        Resource = local.project_topic_arns
      },
      {
        # Subscriptions deliver only to this project's Lambdas (dev-bot for the alarms): no e-mail, HTTP(S), SMS or
        # queue of anyone else
        Sid       = "ProjectAlarmSubscriptions"
        Effect    = "Allow"
        Action    = "sns:Subscribe"
        Resource  = local.project_topic_arns
        Condition = { StringEquals = { "sns:Protocol" = "lambda" }, StringLike = { "sns:Endpoint" = "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:${local.name_prefix}-*" } }
      },
    ])
  })
}

# ------------------------------------------------------------------------------------------------ ops bucket

# tf-runs/<run>/: the saved plan with the files it was made with (bundle.tgz) and its text; gate/<id>.json: what the
# owner is asked to approve (written by tf-plan / dev-ops), gate/<id>.decision.json: the answer (dev-bot, once);
# gate-bundle/<sha256>.zip: the gate bundle (the owner's apply only); published/dev-worker.json, published/telegram.json:
# what the worker image and the bot last ran from (image-publish and telegram-setup, each its own key; never expire).
resource "aws_s3_bucket" "dev_ops" {
  bucket = local.dev_ops_bucket_name
}

resource "aws_s3_bucket_public_access_block" "dev_ops" {
  bucket                  = aws_s3_bucket.dev_ops.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dev_ops" {
  bucket = aws_s3_bucket.dev_ops.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# One rule per prefix (S3 lifecycle filters cannot exclude a prefix): the runs, the gate records and the candidates'
# commits (with the candidate feature) expire after two weeks; the gate bundle (gate-bundle/) never does, Terraform
# replaces it
resource "aws_s3_bucket_lifecycle_configuration" "dev_ops" {
  bucket = aws_s3_bucket.dev_ops.id

  dynamic "rule" {
    for_each = concat(["tf-runs", "gate"], local.worker_built_here ? ["candidates"] : [])
    content {
      id     = "${rule.value}-expire-after-two-weeks"
      status = "Enabled"
      filter {
        prefix = "${rule.value}/"
      }
      expiration {
        days = 14
      }
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# The gate bundle: the files the gate's builds run (local.gate_bundle_fetch), never embedded in a buildspec. Same zip on
# every machine (contents only, fixed file mode): a plan in CodeBuild matches one made locally
data "archive_file" "gate_bundle" {
  type             = "zip"
  output_path      = "${path.module}/lambda/gate_bundle.zip"
  output_file_mode = "0666"

  dynamic "source" {
    for_each = {
      "plan.sh"           = "gate/plan.sh"
      "apply.sh"          = "gate/apply.sh"
      "module-on-main.sh" = "gate/module-on-main.sh"
      "report.py"         = "gate/report.py"
      "github_gate.py"    = "codebuild/github_gate.py"
      "gate_messages.py"  = "lambda/gate_messages.py"
      "template_apply.py" = "gate/template_apply.py"
      "template_pins.py"  = "lambda/template_pins.py"
      "github_checks.py"  = "lambda/github_checks.py"
      "published.py"      = "gate/published.py"
    }
    content {
      content  = file("${path.module}/${source.value}")
      filename = source.key
    }
  }
}

# Under the key of its sha256, in the bucket only the owner's apply writes (the boundary denies tf-apply, the worker's
# role denies the worker; no other role may write gate-bundle/). A new bundle is a new key: created before the projects
# move to it, the old one deleted after
resource "aws_s3_object" "gate_bundle" {
  bucket      = aws_s3_bucket.dev_ops.id
  key         = "gate-bundle/${data.archive_file.gate_bundle.output_sha256}.zip"
  source      = data.archive_file.gate_bundle.output_path
  source_hash = data.archive_file.gate_bundle.output_base64sha256

  lifecycle {
    create_before_destroy = true
  }
}

# Images built from branches (image-build): checked, never run by CI or the worker. With the candidate feature only
resource "aws_ecr_repository" "image_candidates" {
  count = local.worker_built_here ? 1 : 0

  name                 = "${local.name_prefix}-image-candidates"
  image_tag_mutability = "MUTABLE"
  force_delete         = true
}

resource "aws_ecr_lifecycle_policy" "image_candidates" {
  count = local.worker_built_here ? 1 : 0

  repository = aws_ecr_repository.image_candidates[0].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Expire a week after the push"
      selection = {
        tagStatus   = "any"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 7
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_cloudwatch_log_group" "dev_ops" {
  for_each = toset(concat(
    [local.tf_plan_project, local.tf_apply_project, local.image_publish_project, local.telegram_setup_project, local.github_gate_project],
    local.worker_built_here ? [local.image_build_project, local.image_candidate_project] : [],
    local.template_apply_enabled ? [local.template_apply_project] : [],
  ))
  name              = "/aws/codebuild/${each.value}"
  retention_in_days = 30
}

# ------------------------------------------------------------------------------------------------ dev-ops Lambda

resource "aws_iam_role" "dev_ops_lambda" {
  name = "${local.name_prefix}-dev-ops-lambda-role"
  # The gate's boundary (aws_iam_policy.gate_boundary): this project's resources only
  permissions_boundary = aws_iam_policy.gate_boundary.arn
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "dev_ops_lambda_basic" {
  role       = aws_iam_role.dev_ops_lambda.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "dev_ops_lambda" {
  name = "${local.name_prefix}-dev-ops-lambda-policy"
  role = aws_iam_role.dev_ops_lambda.id
  policy = jsonencode({
    Version = "2012-10-17"
    # The candidate feature's statements (build and test requests: image-build, the candidates repository and their
    # records) only where the worker is built from this repository (local.worker_built_here, candidate.tf)
    Statement = concat(
      [
        {
          Effect   = "Allow"
          Action   = "codebuild:StartBuild"
          Resource = concat([aws_codebuild_project.tf_plan.arn], aws_codebuild_project.image_build[*].arn)
        },
      ],
      [for project in aws_codebuild_project.image_build : {
        # Test requests: the candidate's build succeeded and pushed its images while it ran
        Effect   = "Allow"
        Action   = "codebuild:BatchGetBuilds"
        Resource = project.arn
      }],
      [
        {
          # Publish requests (the message the owner answers)
          Effect   = "Allow"
          Action   = "s3:PutObject"
          Resource = "${aws_s3_bucket.dev_ops.arn}/gate/*"
        },
      ],
      local.worker_built_here ? [{
        # The commit each candidate was built from (build writes it, test reads it); nobody else writes the ops bucket
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject"]
        Resource = "${aws_s3_bucket.dev_ops.arn}/candidates/*"
      }] : [],
      [
        {
          # Template update requests: what the worker image and the bot last ran from (published/*.json, written by
          # image-publish and telegram-setup)
          Effect   = "Allow"
          Action   = "s3:GetObject"
          Resource = "${aws_s3_bucket.dev_ops.arn}/published/*"
        },
        {
          # Bot token and chat for the requests; github_read_token for the GitHub API (dev_ops.py)
          Effect   = "Allow"
          Action   = "secretsmanager:GetSecretValue"
          Resource = data.aws_secretsmanager_secret.oncall.arn
        },
      ],
      [for repository in aws_ecr_repository.image_candidates : {
        # Test requests (candidate.tf): the candidate's digests, shown to the owner and recorded with the request
        Effect   = "Allow"
        Action   = "ecr:DescribeImages"
        Resource = repository.arn
      }],
      [
        {
          # The owner's chat language (/language: the worker's settings file), for the requests and tf-plan's report
          Effect   = "Allow"
          Action   = "s3:GetObject"
          Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/settings.json"
        },
      ],
    )
  })
}

# The handler and the gate Lambdas' shared modules (lambda/gate_common.py, lambda/gate_messages.py: the chat phrases)
data "archive_file" "dev_ops" {
  type             = "zip"
  output_path      = "${path.module}/lambda/dev_ops.zip"
  output_file_mode = "0666"

  source {
    content  = file("${path.module}/lambda/dev_ops.py")
    filename = "dev_ops.py"
  }

  source {
    content  = file("${path.module}/lambda/gate_common.py")
    filename = "gate_common.py"
  }

  source {
    content  = file("${path.module}/lambda/gate_messages.py")
    filename = "gate_messages.py"
  }

  # The template update request (action template_merge): the pins and the pure pin bump check
  source {
    content  = file("${path.module}/lambda/template_pins.py")
    filename = "template_pins.py"
  }

  # The checks of a commit, also where the check-runs API is closed (a private repository)
  source {
    content  = file("${path.module}/lambda/github_checks.py")
    filename = "github_checks.py"
  }
}

resource "aws_lambda_function" "dev_ops" {
  function_name    = local.dev_ops_lambda_name
  role             = aws_iam_role.dev_ops_lambda.arn
  runtime          = "python3.12"
  architectures    = ["x86_64"]
  handler          = "dev_ops.handler"
  filename         = data.archive_file.dev_ops.output_path
  source_code_hash = data.archive_file.dev_ops.output_base64sha256
  timeout          = 30

  environment {
    variables = merge({
      TF_PLAN_PROJECT   = aws_codebuild_project.tf_plan.name
      OPS_BUCKET        = aws_s3_bucket.dev_ops.bucket
      ONCALL_SECRET_ARN = data.aws_secretsmanager_secret.oncall.arn
      GITHUB_REPO       = "${var.github_owner}/${var.github_repo}"
      # The project's own ⚠️ paths of a merge request, next to the template's defaults (dev_ops.py)
      MERGE_SENSITIVE_PATHS = join(",", var.merge_sensitive_paths)
      # The menu of a telegram request: from the template at the pinned version when the project is on it
      TEMPLATE_REPOSITORY  = var.template_repository
      TEMPLATE_SOURCE_FILE = var.template_source_file
      # false: a project without CI may go on without check runs (variables.tf)
      CI_CHECKS_REQUIRED = var.ci_checks_required ? "true" : "false"
      # The owner's chat language: state/settings.json of this bucket (the only object read there)
      STATE_BUCKET = aws_s3_bucket.dev_worker_state.bucket
      # The template update request (template_merge): the files whose pins its PR moves; empty without template
      # updates (template_merge refuses then)
      TEMPLATE_UPDATE_FILES = local.template_apply_enabled ? join(",", local.template_update_files) : ""
      },
      # Build and test requests (the candidate feature, candidate.tf): unset without it, and dev-ops answers that
      # candidates are off here
      local.worker_built_here ? {
        IMAGE_BUILD_PROJECT = aws_codebuild_project.image_build[0].name
        CANDIDATES_REPO_URL = aws_ecr_repository.image_candidates[0].repository_url
        CANDIDATES_REPO     = aws_ecr_repository.image_candidates[0].name
      } : {}
    )
  }
}

# ------------------------------------------------------------------------------------------------ tf-plan

resource "aws_iam_role" "tf_plan" {
  name                 = "${local.name_prefix}-tf-plan-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy_attachment" "tf_plan_read" {
  role       = aws_iam_role.tf_plan.name
  policy_arn = aws_iam_policy.project_read.arn
}

resource "aws_iam_role_policy" "tf_plan" {
  name = "${local.name_prefix}-tf-plan-policy"
  role = aws_iam_role.tf_plan.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The gate bundle (local.gate_bundle_fetch)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.tf_plan_project].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = ["${aws_s3_bucket.dev_ops.arn}/tf-runs/*", "${aws_s3_bucket.dev_ops.arn}/gate/*"]
      },
      {
        # The plan goes to the owner's chat
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      }
    ]
  })
}

resource "aws_codebuild_project" "tf_plan" {
  name                   = local.tf_plan_project
  description            = "Dev worker: terraform plan of main, sent to the owner with an Apply button (dev_worker_ops.tf)."
  service_role           = aws_iam_role.tf_plan.arn
  build_timeout          = 20
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"

    environment_variable {
      name  = "OPS_BUCKET"
      value = aws_s3_bucket.dev_ops.bucket
    }
    # Set by dev-ops: the owner's chat language (gate/report.py), the main commit whose checks it saw green
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
    environment_variable {
      name  = "COMMIT"
      value = ""
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.tf_plan_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    # Always main: the plan the owner approves is of merged code only, and of the commit whose checks dev-ops saw green
    # (main moved on since: no plan; the newer commit is asked for once its checks are green)
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash", "secrets-manager" = local.telegram_secrets }
      phases = {
        install = {
          "runtime-versions" = { python = "3.12" }
          commands           = local.install_terraform
        }
        build = {
          commands = concat(local.gate_scripts, [
            # One command: CodeBuild runs each command of a phase in a new script, which keeps variables but not
            # shell functions (project_clone of a command of its own is "command not found"); the token lives only
            # in this command's shell, so nothing after it sees it
            "${local.read_token_load}; ${local.project_clone}; project_clone --depth 1 --branch main ${local.dev_ops_repo_url} /tmp/repo",
            "[[ \"$COMMIT\" =~ ^[0-9a-f]{40}$ ]] && [ \"$(git -C /tmp/repo rev-parse HEAD)\" = \"$COMMIT\" ] || { echo \"main is $(git -C /tmp/repo rev-parse HEAD), not the commit dev-ops saw green ($COMMIT): not planning it\"; false; }",
            "bash /tmp/gate/plan.sh",
          ])
        }
      }
    })
  }
}

# ------------------------------------------------------------------------------------------------ tf-apply

resource "aws_iam_role" "tf_apply" {
  name                 = "${local.name_prefix}-tf-apply-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.project_boundary.arn
}

resource "aws_iam_role_policy_attachment" "tf_apply_read" {
  role       = aws_iam_role.tf_apply.name
  policy_arn = aws_iam_policy.project_read.arn
}

resource "aws_iam_role_policy_attachment" "tf_apply_apply" {
  role       = aws_iam_role.tf_apply.name
  policy_arn = aws_iam_policy.project_apply.arn
}

resource "aws_iam_role_policy" "tf_apply" {
  name = "${local.name_prefix}-tf-apply-policy"
  role = aws_iam_role.tf_apply.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The gate bundle (local.gate_bundle_fetch)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.tf_apply_project].arn}:*"
      },
      {
        # The result goes to the owner's chat
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      }
    ]
  })
}

resource "aws_codebuild_project" "tf_apply" {
  name                   = local.tf_apply_project
  description            = "Dev worker: applies a plan of tf-plan the owner approved (started by dev-bot only, dev_worker_ops.tf)."
  service_role           = aws_iam_role.tf_apply.arn
  build_timeout          = 60
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"

    environment_variable {
      name  = "OPS_BUCKET"
      value = aws_s3_bucket.dev_ops.bucket
    }
    # Set by dev-bot: the approved run of tf-plan, the owner's chat language (gate/report.py)
    environment_variable {
      name  = "RUN_ID"
      value = ""
    }
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.tf_apply_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash", "secrets-manager" = local.telegram_secrets }
      phases = {
        install = { commands = local.install_terraform }
        build = {
          commands = concat(local.gate_scripts, [
            "[[ \"$RUN_ID\" =~ ^[0-9a-f-]{36}$ ]]",
            "mkdir -p \"/tmp/repo/$TERRAFORM_DIR\"",
            "aws s3 cp --quiet \"s3://$OPS_BUCKET/tf-runs/$RUN_ID/bundle.tgz\" /tmp/bundle.tgz",
            "tar xzf /tmp/bundle.tgz -C \"/tmp/repo/$TERRAFORM_DIR\"",
            "bash /tmp/gate/apply.sh",
          ])
        }
      }
    })
  }
}

# ------------------------------------------------------------------------------------------------ images

resource "aws_iam_role" "image_build" {
  count = local.worker_built_here ? 1 : 0

  name                 = "${local.name_prefix}-image-build-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy" "image_build" {
  count = local.worker_built_here ? 1 : 0

  name = "${local.name_prefix}-image-build-policy"
  role = aws_iam_role.image_build[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.image_build_project].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        # The candidates repository only
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload",
          "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:DescribeImages"
        ]
        Resource = aws_ecr_repository.image_candidates[0].arn
      }
    ]
  })
}

resource "aws_codebuild_project" "image_build" {
  count = local.worker_built_here ? 1 : 0

  name          = local.image_build_project
  description   = "Dev worker: builds an image from a branch / commit into the candidates repository (dev_worker_ops.tf)."
  service_role  = aws_iam_role.image_build[0].arn
  build_timeout = 60
  # One build at a time (a second StartBuild is refused: dev-ops answers "a build is already running")
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type            = "LINUX_CONTAINER"
    compute_type    = "BUILD_GENERAL1_MEDIUM"
    image           = "aws/codebuild/amazonlinux-x86_64-standard:5.0"
    privileged_mode = true

    environment_variable {
      name  = "ECR_REPO"
      value = aws_ecr_repository.image_candidates[0].name
    }
    # Set by the dev-ops Lambda (REF: the commit it resolved and recorded)
    environment_variable {
      name  = "IMAGE"
      value = ""
    }
    environment_variable {
      name  = "REF"
      value = ""
    }
    environment_variable {
      name  = "TAG"
      value = ""
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.image_build_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash" }
      phases = {
        build = {
          commands = [
            "[[ \"$IMAGE\" == runner || \"$IMAGE\" == dev-worker ]] && [[ \"$REF\" =~ ^[0-9a-f]{40}$ ]] && [[ \"$TAG\" =~ ^[A-Za-z0-9._-]+$ ]]",
            "git clone --quiet ${local.dev_ops_repo_url} /tmp/repo",
            # Exactly the recorded commit (a full object name: never a branch or tag of that name)
            "cd /tmp/repo && git checkout --quiet --detach \"$REF\" && test \"$(git rev-parse HEAD)\" = \"$REF\" && git log -1 --format='%H %s'",
            var.template_repository == "" ? "cd /tmp/repo && bash \"scripts/build-$IMAGE-image.sh\" \"$IMAGE-$TAG\"" : "cd /tmp/repo && if [ \"$IMAGE\" = dev-worker ]; then ${local.template_checkout} && cd /tmp/template; fi && bash \"scripts/build-$IMAGE-image.sh\" \"$IMAGE-$TAG\"",
          ]
        }
      }
    })
  }
}

resource "aws_iam_role" "image_publish" {
  name                 = "${local.name_prefix}-image-publish-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy" "image_publish" {
  name = "${local.name_prefix}-image-publish-policy"
  role = aws_iam_role.image_publish.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The gate bundle (local.gate_bundle_fetch)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.image_publish_project].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload",
          "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:DescribeImages"
        ]
        Resource = compact([var.runner_ecr_repository_arn, aws_ecr_repository.dev_worker.arn])
      },
      {
        # The record of what the published dev-worker images were built from (gate/published.py): its own key only
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/published/dev-worker.json"
      },
      {
        # The result goes to the owner's chat
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      },
      {
        # After a published dev-worker image: the plan that moves the fast lane to it (dev-ops {"action": "plan"}: a
        # tf-plan of main with the owner's ✅ Apply; never an apply)
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.dev_ops.arn
      }
    ]
  })
}

resource "aws_codebuild_project" "image_publish" {
  name          = local.image_publish_project
  description   = "Dev worker: builds an image from a main commit and pushes it as :latest (started by dev-bot only, dev_worker_ops.tf)."
  service_role  = aws_iam_role.image_publish.arn
  build_timeout = 60

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type            = "LINUX_CONTAINER"
    compute_type    = "BUILD_GENERAL1_MEDIUM"
    image           = "aws/codebuild/amazonlinux-x86_64-standard:5.0"
    privileged_mode = true

    environment_variable {
      name  = "RUNNER_REPO"
      value = var.runner_ecr_repository_name
    }
    environment_variable {
      name  = "DEV_WORKER_REPO"
      value = aws_ecr_repository.dev_worker.name
    }
    environment_variable {
      name  = "DEV_OPS_FUNCTION"
      value = local.dev_ops_lambda_name
    }
    # Set by dev-bot: what the owner approved, the owner's chat language (the result line); by template-apply also
    # QUIET=true: no result line and no plan request (it applies and reports itself)
    environment_variable {
      name  = "IMAGE"
      value = ""
    }
    environment_variable {
      name  = "REF"
      value = ""
    }
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
    environment_variable {
      name  = "QUIET"
      value = "false"
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.image_publish_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash", "secrets-manager" = local.telegram_secrets }
      phases = {
        build = {
          commands = [
            "[[ \"$IMAGE\" == runner || \"$IMAGE\" == dev-worker ]] && [[ \"$REF\" =~ ^[0-9a-f]{40}$ ]]",
            # One command: CodeBuild runs each command of a phase in a new script, which keeps variables but not
            # shell functions (project_clone of a command of its own is "command not found"); the token lives only
            # in this command's shell, so nothing after it sees it
            "${local.read_token_load}; ${local.project_clone}; project_clone ${local.dev_ops_repo_url} /tmp/repo",
            # Only a commit of main is ever published
            "cd /tmp/repo && git merge-base --is-ancestor \"$REF\" origin/main && git checkout --quiet --detach \"$REF\"",
            var.template_repository == "" ? "cd /tmp/repo && if [ \"$IMAGE\" = runner ]; then export ECR_REPO=$RUNNER_REPO; else export ECR_REPO=$DEV_WORKER_REPO; fi && bash \"scripts/build-$IMAGE-image.sh\" latest" : "cd /tmp/repo && if [ \"$IMAGE\" = runner ]; then export ECR_REPO=$RUNNER_REPO; else export ECR_REPO=$DEV_WORKER_REPO && ${local.template_checkout} && cd /tmp/template; fi && bash \"scripts/build-$IMAGE-image.sh\" latest",
          ]
        }
        post_build = {
          commands = [
            local.gate_bundle_fetch,
            # What the published dev-worker images were built from (published/dev-worker.json; gate/published.py)
            "if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ] && [ \"$IMAGE\" = dev-worker ]; then ${local.published_record} dev-worker || true; fi",
            "[ \"$QUIET\" = true ] || { if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ]; then TEXT=\"$(${local.gate_message} publish.done image=\"$IMAGE\" ref=\"$${REF:0:7}\")\"; else TEXT=\"$(${local.gate_message} publish.failed image=\"$IMAGE\" ref=\"$${REF:0:7}\" build=\"$CODEBUILD_BUILD_ID\")\"; fi; curl -fsS -o /dev/null \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage\" --data-urlencode \"chat_id=$TELEGRAM_CHAT_ID\" --data-urlencode \"text=$TEXT\" || true; }",
            # A published dev-worker image: the fast lane runs it only after a plan (its image is the published
            # digest), so the owner gets that plan with ✅ Apply now (dev-ops "plan"; the apply still waits for the button).
            # dev-ops plans main only once its head's checks are green: while they run (a newer merge), asked again
            # every 30 s for 15 minutes; refused in the end, the chat hears why
            "if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ] && [ \"$IMAGE\" = dev-worker ] && [ \"$QUIET\" != true ]; then for _ in $(seq 1 30); do aws lambda invoke --function-name \"$DEV_OPS_FUNCTION\" --cli-binary-format raw-in-base64-out --payload '{\"action\":\"plan\"}' /tmp/plan-request.json >/dev/null || echo '{\"error\":\"dev-ops could not be invoked\"}' > /tmp/plan-request.json; cat /tmp/plan-request.json; echo; case \"$(jq -r '.checks // empty' /tmp/plan-request.json)\" in pending | none) sleep 30 ;; *) break ;; esac; done; if ! jq -e '.build_id' /tmp/plan-request.json >/dev/null; then TEXT=\"$(${local.gate_message} publish.plan_refused reason=\"$(jq -r '.error // \"?\"' /tmp/plan-request.json)\")\"; curl -fsS -o /dev/null \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage\" --data-urlencode \"chat_id=$TELEGRAM_CHAT_ID\" --data-urlencode \"text=$TEXT\" || true; fi; fi",
          ]
        }
      }
    })
  }
}

# ------------------------------------------------------------------------------------------------ Telegram setup

resource "aws_iam_role" "telegram_setup" {
  name                 = "${local.name_prefix}-telegram-setup-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy" "telegram_setup" {
  name = "${local.name_prefix}-telegram-setup-policy"
  role = aws_iam_role.telegram_setup.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The gate bundle (local.gate_bundle_fetch)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.telegram_setup_project].arn}:*"
      },
      {
        # The bot token, and the webhook secret (generated and stored on the first run)
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [data.aws_secretsmanager_secret.oncall.arn, data.aws_secretsmanager_secret.dev_worker.arn]
      },
      {
        Effect   = "Allow"
        Action   = "secretsmanager:PutSecretValue"
        Resource = data.aws_secretsmanager_secret.dev_worker.arn
      },
      {
        # The record of what the bot was set up from (gate/published.py): its own key only
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/published/telegram.json"
      },
      {
        # The owner chat's menu after a deploy: the fast lane invoked with {"action": "refresh_menu"} (it sets the menu
        # only when it changed). The live fast lane only: the candidate one runs a branch image the owner is trying,
        # and sets its own menu at its cold start anyway
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.fast_lane.arn
      }
    ]
  })
}

resource "aws_codebuild_project" "telegram_setup" {
  name                   = local.telegram_setup_project
  description            = "Dev worker: Telegram bot webhook and the chat menu's refresh from a main commit (started by dev-bot only, dev_worker_ops.tf)."
  service_role           = aws_iam_role.telegram_setup.arn
  build_timeout          = 10
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"

    environment_variable {
      name  = "WEBHOOK_URL"
      value = aws_lambda_function_url.dev_bot.function_url
    }
    # The fast lane the setup asks to set the owner chat's menu (setup-telegram, FAST_LANE_FUNCTION)
    environment_variable {
      name  = "FAST_LANE_FUNCTION"
      value = aws_lambda_function.fast_lane.function_name
    }
    # Set by dev-bot: the main commit the owner approved, the owner's chat language (the result line); by
    # template-apply also QUIET=true: no result line (it reports itself)
    environment_variable {
      name  = "REF"
      value = ""
    }
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
    environment_variable {
      name  = "QUIET"
      value = "false"
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.telegram_setup_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash", "secrets-manager" = local.telegram_secrets }
      phases = {
        install = { "runtime-versions" = { nodejs = "22" } }
        build = {
          commands = [
            "[[ \"$REF\" =~ ^[0-9a-f]{40}$ ]]",
            # One command: CodeBuild runs each command of a phase in a new script, which keeps variables but not
            # shell functions (project_clone of a command of its own is "command not found"); the token lives only
            # in this command's shell, so nothing after it sees it
            "${local.read_token_load}; ${local.project_clone}; project_clone ${local.dev_ops_repo_url} /tmp/repo",
            # Only a commit of main is ever run with the bot's secrets
            "cd /tmp/repo && git merge-base --is-ancestor \"$REF\" origin/main && git checkout --quiet --detach \"$REF\"",
            # Run the committed bundle of the CLI (scripts/dev-worker/release/setup-telegram.mjs: every dependency
            # inlined, `npm run build:setup`, CI checks it is the build of src/) with plain node: no npm tree is installed
            # or run next to the secrets. The module's secret names; it prints statuses only (never the token or the
            # secret), a failure fails the build
            var.template_repository == "" ? "cd /tmp/repo && set -o pipefail && ONCALL_SECRET_NAME=${local.oncall_secret_name} DEV_WORKER_SECRET_NAME=${local.dev_worker_secret_name} node scripts/dev-worker/release/setup-telegram.mjs \"$WEBHOOK_URL\" 2>&1 | tee /tmp/setup.log" : "cd /tmp/repo && ${local.template_checkout} && cd /tmp/template && set -o pipefail && ONCALL_SECRET_NAME=${local.oncall_secret_name} DEV_WORKER_SECRET_NAME=${local.dev_worker_secret_name} node scripts/dev-worker/release/setup-telegram.mjs \"$WEBHOOK_URL\" 2>&1 | tee /tmp/setup.log",
          ]
        }
        post_build = {
          commands = [
            local.gate_bundle_fetch,
            # What the bot was set up from (published/telegram.json; gate/published.py)
            "if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ]; then ${local.published_record} telegram || true; fi",
            "[ \"$QUIET\" = true ] || { if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 1 ]; then TEXT=\"$(${local.gate_message} telegram.done ref=\"$${REF:0:7}\")\"$'\\n'\"$(cat /tmp/setup.log)\"; else TEXT=\"$(${local.gate_message} telegram.failed ref=\"$${REF:0:7}\")\"$'\\n'\"$(tail -5 /tmp/setup.log 2>/dev/null)\"; fi; curl -fsS -o /dev/null \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage\" --data-urlencode \"chat_id=$TELEGRAM_CHAT_ID\" --data-urlencode \"text=$TEXT\" || true; }",
          ]
        }
      }
    })
  }
}

# ------------------------------------------------------------------------------------------------ GitHub gate

data "aws_secretsmanager_secret" "gate_github_app" {
  name = local.gate_github_app_secret_name
}

resource "aws_iam_role" "github_gate" {
  name                 = "${local.name_prefix}-github-gate-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy" "github_gate" {
  name = "${local.name_prefix}-github-gate-policy"
  role = aws_iam_role.github_gate.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The gate bundle (local.gate_bundle_fetch)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.github_gate_project].arn}:*"
      },
      {
        # The gate App's key, and the bot token for the result message
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [data.aws_secretsmanager_secret.gate_github_app.arn, data.aws_secretsmanager_secret.oncall.arn]
      }
    ]
  })
}

resource "aws_codebuild_project" "github_gate" {
  name                   = local.github_gate_project
  description            = "Dev worker: merge a PR / tag a release with the gate GitHub App after the owner's ✅ (started by dev-bot only, dev_worker_ops.tf)."
  service_role           = aws_iam_role.github_gate.arn
  build_timeout          = 30
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"

    environment_variable {
      name  = "GITHUB_REPO"
      value = "${var.github_owner}/${var.github_repo}"
    }
    # Optional: a release asset the gate publishes to a protected branch after the tag (github_gate.py)
    dynamic "environment_variable" {
      for_each = var.release_asset_name == "" ? {} : { RELEASE_ASSET = var.release_asset_name, RELEASE_BRANCH = var.release_branch }
      content {
        name  = environment_variable.key
        value = environment_variable.value
      }
    }
    # Set by dev-bot from the gate record the owner approved
    dynamic "environment_variable" {
      for_each = ["ACTION", "SHA", "PR", "VERSION"]
      content {
        name  = environment_variable.value
        value = ""
      }
    }
    # false: a PR head without check runs may be merged (variables.tf, ci_checks_required)
    environment_variable {
      name  = "CI_CHECKS_REQUIRED"
      value = var.ci_checks_required ? "true" : "false"
    }
    # Set by dev-bot: the owner's chat language (github_gate.py's lines); by template-apply also QUIET=true: its
    # lines stay in the log (template-apply reports itself)
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
    environment_variable {
      name  = "QUIET"
      value = "false"
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.github_gate_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    buildspec = yamlencode({
      version = "0.2"
      env = {
        shell = "bash"
        "secrets-manager" = merge(local.telegram_secrets, {
          GATE_APP_ID              = "${data.aws_secretsmanager_secret.gate_github_app.arn}:app_id"
          GATE_APP_INSTALLATION_ID = "${data.aws_secretsmanager_secret.gate_github_app.arn}:installation_id"
          GATE_APP_PRIVATE_KEY     = "${data.aws_secretsmanager_secret.gate_github_app.arn}:private_key"
        })
      }
      phases = {
        install = {
          commands = [
            # gh for the build attestation check of a release (pinned, checksum verified)
            "curl -fsSLo /tmp/gh.tar.gz https://github.com/cli/cli/releases/download/v${local.github_gate_gh_version}/gh_${local.github_gate_gh_version}_linux_amd64.tar.gz",
            "echo '${local.github_gate_gh_sha256}  /tmp/gh.tar.gz' | sha256sum -c -",
            "tar -xzf /tmp/gh.tar.gz -C /tmp && install /tmp/gh_${local.github_gate_gh_version}_linux_amd64/bin/gh /usr/local/bin/gh",
          ]
        }
        build = {
          commands = [
            # The script and its phrases come from the gate bundle (this file's apply, the owner's), never from the
            # repository
            local.gate_bundle_fetch,
            # GITHUB_READ_TOKEN: the commit's workflow runs where the App may not read its check runs (a private
            # repository; codebuild/github_gate.py read_checks), read in the gate's own command
            "${local.read_token_load}; export GITHUB_READ_TOKEN; python3 /tmp/gate/github_gate.py > /tmp/gate.log 2>&1; status=$?; cat /tmp/gate.log; exit $status",
          ]
        }
        post_build = {
          commands = [
            "[ \"$QUIET\" = true ] || { TEXT=\"$(tail -5 /tmp/gate.log 2>/dev/null)\"; [ -n \"$TEXT\" ] || TEXT=\"$(${local.gate_message} github.no_output action=\"$ACTION\" log_group=${aws_cloudwatch_log_group.dev_ops[local.github_gate_project].name})\"; curl -fsS -o /dev/null \"https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage\" --data-urlencode \"chat_id=$TELEGRAM_CHAT_ID\" --data-urlencode \"text=$TEXT\" || true; }",
          ]
        }
      }
    })
  }
}

# ------------------------------------------------------------------------------------------------ template-apply

# A template update in one ✅ (docs/TEMPLATE_UPDATES.md; gate/template_apply.py from the gate bundle): checks the update
# PR again, merges it through github-gate, applies the merge commit, publishes the images and sets the bot up through
# image-publish and telegram-setup, and sends one message. It applies the gate too, so its role is under gate-boundary,
# not the project's boundary (which denies the gate): its policies (project_read and project_apply, as tf-apply, and
# below what only the gate's resources need) can never reach beyond this project's resources, whatever a template
# release writes into them, and neither boundary nor which role is under which can change but by the owner's local
# apply (template_apply.py also refuses such a plan before applying anything). Nothing but dev-bot starts it: dev-bot's
# policy is the only Allow of codebuild:StartBuild on it, and the project's boundary denies every role under it anything
# but reads on the project's CodeBuild projects (modules/stack/tests/boundary_size.tftest.hcl asserts it for
# template-apply).

resource "aws_iam_role" "template_apply" {
  count                = local.template_apply_enabled ? 1 : 0
  name                 = "${local.name_prefix}-template-apply-role"
  assume_role_policy   = local.codebuild_trust
  permissions_boundary = aws_iam_policy.gate_boundary.arn
}

resource "aws_iam_role_policy_attachment" "template_apply_read" {
  count      = local.template_apply_enabled ? 1 : 0
  role       = aws_iam_role.template_apply[0].name
  policy_arn = aws_iam_policy.project_read.arn
}

resource "aws_iam_role_policy_attachment" "template_apply_apply" {
  count      = local.template_apply_enabled ? 1 : 0
  role       = aws_iam_role.template_apply[0].name
  policy_arn = aws_iam_policy.project_apply.arn
}

resource "aws_iam_role_policy" "template_apply" {
  count = local.template_apply_enabled ? 1 : 0
  name  = "${local.name_prefix}-template-apply-policy"
  role  = aws_iam_role.template_apply[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        # The gate bundle (local.gate_bundle_fetch); project_apply allows the rest of the ops bucket (its gate bundle
        # object is one of the resources it applies)
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/gate-bundle/*"
      },
      {
        # What the worker image and the bot last ran from (published/*.json): whether the update runs those steps
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_ops.arn}/published/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.dev_ops[local.template_apply_project].arn}:*"
      },
      {
        # The bot token and the chat (the one message), github_read_token (GitHub reads and the clone: read-only). Never
        # the gate App's key: github-gate merges
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      },
      {
        # The gate's roles are under gate-boundary (project_apply allows role rights only with the project's boundary):
        # with it, and only by the gate's role names (local.gate_bounded_role_arns); every other role of the project only
        # with the project's boundary (project_apply)
        Sid       = "GateRoleRights"
        Effect    = "Allow"
        Action    = ["iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy"]
        Resource  = local.gate_bounded_role_arns
        Condition = { StringEquals = { "iam:PermissionsBoundary" = local.gate_boundary_arn } }
      },
      {
        # Managed policies on the gate's roles: this stack's own and the two AWS managed ones it attaches
        Sid      = "GateRolePolicies"
        Effect   = "Allow"
        Action   = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
        Resource = local.gate_bounded_role_arns
        Condition = {
          StringEquals = { "iam:PermissionsBoundary" = local.gate_boundary_arn }
          ArnLike      = { "iam:PolicyARN" = ["arn:aws:iam::${local.account_id}:policy/${local.name_prefix}-*", "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole", "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"] }
        }
      },
      {
        # Every role: created, given rights or a boundary only with one of the two boundaries, whatever another policy
        # allows (gate-boundary denies the same, and any change of a role's boundary at all)
        Sid       = "RolesBounded"
        Effect    = "Deny"
        Action    = ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:PutRolePermissionsBoundary"]
        Resource  = "*"
        Condition = { StringNotEquals = { "iam:PermissionsBoundary" = local.boundary_arns } }
      },
      {
        # A gate role only to the service it is for (project_apply allows passing the project's roles): the builds' to
        # CodeBuild, dev-bot's and dev-ops' to Lambda, the worker's to ECS tasks; never to a new kind of resource
        Sid       = "GateBuildRolesToCodeBuild"
        Effect    = "Deny"
        Action    = "iam:PassRole"
        Resource  = local.gate_role_arns["codebuild.amazonaws.com"]
        Condition = { StringNotEquals = { "iam:PassedToService" = "codebuild.amazonaws.com" } }
      },
      {
        Sid       = "GateLambdaRolesToLambda"
        Effect    = "Deny"
        Action    = "iam:PassRole"
        Resource  = local.gate_role_arns["lambda.amazonaws.com"]
        Condition = { StringNotEquals = { "iam:PassedToService" = "lambda.amazonaws.com" } }
      },
      {
        Sid       = "WorkerRolesToEcs"
        Effect    = "Deny"
        Action    = "iam:PassRole"
        Resource  = local.gate_role_arns["ecs-tasks.amazonaws.com"]
        Condition = { StringNotEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      ], local.hetzner ? [{
        # The worker on Hetzner (hetzner_worker.tf): its host's and its own role only to the Roles Anywhere profile
        Sid       = "WorkerRolesToRolesAnywhere"
        Effect    = "Deny"
        Action    = "iam:PassRole"
        Resource  = local.gate_role_arns["rolesanywhere.amazonaws.com"]
        Condition = { StringNotEquals = { "iam:PassedToService" = "rolesanywhere.amazonaws.com" } }
      }] : [], [
      {
        # A boundary is never removed
        Sid      = "BoundaryNotRemoved"
        Effect   = "Deny"
        Action   = "iam:DeleteRolePermissionsBoundary"
        Resource = "*"
      },
      {
        # The gate's CodeBuild projects by name (this one included): no other project can be made to run with a gate
        # role (a new gate build comes with a local apply)
        Sid    = "GateBuilds"
        Effect = "Allow"
        Action = ["codebuild:CreateProject", "codebuild:UpdateProject", "codebuild:DeleteProject", "codebuild:BatchGetProjects"]
        Resource = [
          for name in [local.tf_plan_project, local.tf_apply_project, local.image_build_project, local.image_publish_project, local.telegram_setup_project, local.github_gate_project, local.template_apply_project, local.image_candidate_project] :
          "arn:aws:codebuild:${var.aws_region}:${local.account_id}:project/${name}"
        ]
      },
      {
        # The update's other steps: the merge (github-gate holds the App's key), the images, the bot's setup
        Sid      = "GateSteps"
        Effect   = "Allow"
        Action   = ["codebuild:StartBuild", "codebuild:BatchGetBuilds"]
        Resource = [aws_codebuild_project.github_gate.arn, aws_codebuild_project.image_publish.arn, aws_codebuild_project.telegram_setup.arn]
      },
      {
        # dev-bot's Function URL statement (dev_worker.tf, aws_cloudcontrolapi_resource): Cloud Control changes it with
        # the caller's own Lambda rights (project_apply: this project's functions); it has no resource-level permissions
        Sid      = "CloudControl"
        Effect   = "Allow"
        Action   = ["cloudformation:CreateResource", "cloudformation:UpdateResource", "cloudformation:DeleteResource", "cloudformation:GetResourceRequestStatus"]
        Resource = "*"
      },
    ])
  })
}

resource "aws_codebuild_project" "template_apply" {
  count                  = local.template_apply_enabled ? 1 : 0
  name                   = local.template_apply_project
  description            = "Dev worker: a template update in one ✅: checks, merge, apply, images, bot (started by dev-bot only, dev_worker_ops.tf)."
  service_role           = aws_iam_role.template_apply[0].arn
  build_timeout          = 120
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    type         = "LINUX_CONTAINER"
    compute_type = "BUILD_GENERAL1_SMALL"
    image        = "aws/codebuild/amazonlinux-x86_64-standard:5.0"

    dynamic "environment_variable" {
      for_each = {
        GITHUB_REPO            = "${var.github_owner}/${var.github_repo}"
        TEMPLATE_REPOSITORY    = var.template_repository
        TEMPLATE_UPDATE_FILES  = join(",", local.template_update_files)
        CI_CHECKS_REQUIRED     = var.ci_checks_required ? "true" : "false"
        MODULE_ADDRESS         = var.module_address
        ONCALL_SECRET_ARN      = data.aws_secretsmanager_secret.oncall.arn
        GITHUB_GATE_PROJECT    = local.github_gate_project
        IMAGE_PUBLISH_PROJECT  = local.image_publish_project
        TELEGRAM_SETUP_PROJECT = local.telegram_setup_project
        OPS_BUCKET             = aws_s3_bucket.dev_ops.bucket
      }
      content {
        name  = environment_variable.key
        value = environment_variable.value
      }
    }
    # Set by dev-bot from the gate record the owner approved (template-apply checks them again), and the owner's chat
    # language
    dynamic "environment_variable" {
      for_each = ["PR", "SHA", "VERSION", "TAG_SHA"]
      content {
        name  = environment_variable.value
        value = ""
      }
    }
    environment_variable {
      name  = "GATE_LANGUAGE"
      value = "en"
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.dev_ops[local.template_apply_project].name
    }
  }

  source {
    type = "NO_SOURCE"
    # The script and its phrases come from the gate bundle (the owner's apply, or the previous template-apply), never
    # from the repository
    buildspec = yamlencode({
      version = "0.2"
      env     = { shell = "bash" }
      phases = {
        install = {
          "runtime-versions" = { python = "3.12" }
          commands           = local.install_terraform
        }
        build = {
          commands = concat(local.gate_scripts, ["python3 /tmp/gate/template_apply.py"])
        }
      }
    })
  }

  lifecycle {
    precondition {
      condition     = var.template_repository != "" && var.module_address != ""
      error_message = "template-apply (template_update_enabled) needs template_repository and module_address."
    }
  }
}
