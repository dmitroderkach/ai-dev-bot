# AWS rights of the project's own workflows on GitHub-hosted runners (docs/ONCALL.md): the template's agent run (the
# daily on-call) and its chat language, the weekly Claude Code update and the publish request after a merge assume
# `<prefix>-ci-role` through GitHub OIDC. Only runs of the project repository's main (push, schedule,
# workflow_dispatch) get it, never a pull request: a PR's workflow has the subject repo:<owner>/<repo>:pull_request
# (with the immutable subject, github_oidc_subject_prefix, the prefix is repo:<owner>@<id>/<repo>@<id>, and the role
# trusts only that form). A reusable workflow's token carries its caller's subject, so the agent run of the project's
# on-call gets it as the project's main. The rights are the narrow ones these jobs need: the on-call secret (the
# Claude token and the chat), invoking the scheduler (an App token for the update PR) and dev-ops (it posts the owner's
# ✅ requests), writing the agent's transcript into the state bucket, and reading the owner's chat settings
# (state/settings.json: the chat language of the jobs' lines, the one source of it).
#
# The role exists in every stack: the template's agent run (.github/workflows/agent-run.yml, the projects' on-call)
# needs it, so it comes with the module, never with a project input (a project's own PR that creates it would change
# the gate and need the owner's local apply; with the module, a template update brings it and template-apply applies
# it: a new role under the project's boundary, named <prefix>-*, which project_apply may create).
#
# GitHub's OIDC provider is one per AWS account (token.actions.githubusercontent.com), shared by every project there,
# and creating it widens IAM: only the owner's local apply can (no boundary allows iam:CreateOpenIDConnectProvider).
# A stack creates it with create_github_oidc_provider (the default, the first project of an account) and otherwise
# reads the account's existing one. ci_oidc_enabled = false (deprecated: it no longer turns the role off) means the
# same as create_github_oidc_provider = false: such a stack never created the provider, so it reads it too and its
# role arrives with the template update. The CI role and its policy are part of the gate (dev_worker_ops.tf
# gate_addresses: tf-plan offers no ✅ Apply for a plan that changes them): a change of its trust or rights in a
# project's own PR is applied by the owner locally.

locals {
  create_github_oidc_provider = var.ci_oidc_enabled && var.create_github_oidc_provider
}

data "aws_iam_openid_connect_provider" "github" {
  count = local.create_github_oidc_provider ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}

resource "aws_iam_openid_connect_provider" "github" {
  count           = local.create_github_oidc_provider ? 1 : 0
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1"]
}

# The role and its policy had count = ci_oidc_enabled ? 1 : 0 before 1.0.0
moved {
  from = aws_iam_role.ci[0]
  to   = aws_iam_role.ci
}

moved {
  from = aws_iam_role_policy.ci[0]
  to   = aws_iam_role_policy.ci
}

locals {
  # The subject of main's runs the CI role trusts, exactly (StringEquals, never a wildcard: an owner-name prefix would
  # match other accounts' repositories): the repository's immutable subject (repo:<owner>@<id>/<repo>@<id>) when its OIDC
  # customization uses one (github_oidc_subject_prefix), and then only that one (a repository of the same name created
  # after a rename or deletion has other ids); else the legacy repo:<owner>/<repo>
  ci_oidc_subjects = [
    "${var.github_oidc_subject_prefix != "" ? var.github_oidc_subject_prefix : "repo:${var.github_owner}/${var.github_repo}"}:ref:refs/heads/${var.oncall_branch}"
  ]
  github_oidc_provider_arn = local.create_github_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.github[0].arn
}

resource "aws_iam_role" "ci" {
  name                 = "${local.name_prefix}-ci-role"
  permissions_boundary = aws_iam_policy.project_boundary.arn

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = local.github_oidc_provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          # main only: push, schedule and workflow_dispatch runs of main share this subject; pull requests never do
          "token.actions.githubusercontent.com:sub" = local.ci_oidc_subjects
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "ci" {
  name = "${local.name_prefix}-ci-policy"
  role = aws_iam_role.ci.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Claude token and the owner's chat of the on-call / update jobs
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = data.aws_secretsmanager_secret.oncall.arn
      },
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = [aws_lambda_function.oncall_schedule.arn, aws_lambda_function.dev_ops.arn]
      },
      {
        # The on-call agent's transcript (docs/ONCALL.md, "Agent isolation"): write-only, its own prefix
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/oncall/*"
      },
      {
        # The owner's chat language (/language: shared.language), for the on-call report and the Claude Code update's
        # lines (scripts/dev-worker/src/services/ChatLanguageLoader.ts). This one key only
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.dev_worker_state.arn}/state/settings.json"
      },
      {
        # Listing limited to that key: S3 answers a missing key with NoSuchKey (the default language) instead of
        # AccessDenied, so a real permission problem fails the job instead of passing for "no settings"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = aws_s3_bucket.dev_worker_state.arn
        Condition = { StringEquals = { "s3:prefix" = "state/settings.json" } }
      }
    ]
  })
}
