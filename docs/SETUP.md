# Setting up a project on the template

The owner's checklist, in order. Names below use `<project>` = `project_name` and `<prefix>` = `<project_name>-<environment>` (e.g. `myapp` and `myapp-prod`). Everything that is not a secret value or a setting outside AWS is created by Terraform.

## 1. Accounts and tools

- An AWS account (or one shared with other projects: everything is named `<project>-*` and the gate is confined to that), the AWS CLI with administrator credentials **on the owner's machine only** (the first apply and every gate change are applied from there).
- Terraform ≥ 1.5, Docker (the first image build), Node 22.
- A Claude subscription: `claude setup-token` gives the long-lived token the worker, the fast lane and the on-call use.
- A Telegram bot (BotFather) and the owner's chat id with it.

## 2. GitHub Apps

Three Apps, each installed on the project repository only:

| App                    | Repository permissions                                                                     | Used by                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `<project>-dev-worker` | Contents, Pull requests, Workflows, Actions: read and write; Checks, Commit statuses: read | the dev worker (branches, PRs, CI); **not** a ruleset bypass actor                                       |
| `<project>-gate`       | Contents, Pull requests: read and write                                                    | github-gate only (merges and version tags after the owner's ✅); the bypass actor                        |
| `<project>-automation` | Actions, Contents, Pull requests, Workflows: read and write                                | the scheduler Lambda (dispatches `oncall.yml` / `claude-code-update.yml`) and the Claude Code update PRs |

## 3. Secrets (Secrets Manager, filled by hand before the first apply)

The module reads these by name (inputs `*_secret_name` override the defaults); all must exist, as JSON objects unless noted:

- `<project>-oncall`: `claude_code_oauth_token`, `telegram_bot_token`, `telegram_chat_id`; optional `github_read_token` (below).
- `<project>-dev-worker`: `github_app_id`, `github_app_installation_id`, `github_app_private_key` (PEM) of the worker App; `google_tts_api_key` (a JSON key for voice, or `""` without voice). The Telegram webhook secret is added by step 6.
- `<project>-gate-github-app`: `app_id`, `installation_id`, `private_key` (PEM) of the gate App. Read only by github-gate.
- `<project>-github-app-private-key`: the automation App's PEM key as a plain string (its ids are the module inputs `automation_github_app_id` / `automation_github_app_installation_id`).
- `<project>-budget-alert-email`: the e-mail address for the budget alert, as a plain string (`budget_enabled = false` still needs the secret to exist; any value).

`github_read_token` is **optional**: a fine-grained token with "Public repositories (read-only)" access and no permissions, only so that the GitHub API reads of the dev-ops Lambda and the fast lane are not rate-limited (anonymous calls share 60 an hour per IP with every Lambda on that IP and get 429). It can neither write nor read anything private; without it the reads are anonymous. It is never a substitute for the gate App's key, which stays with github-gate.

## 4. Terraform state and the root configuration

1. Create the state bucket and lock table once (by hand or a tiny bootstrap configuration): an S3 bucket named `<project>-…` (e.g. `<project>-tf-state-<account id>`, versioned, encrypted) and a DynamoDB table `<project>-terraform-locks` (key `LockID`). The gate's read-only plan role reaches them through these names.
2. Copy `examples/project/main.tf` to `terraform/main.tf` of the project repository: uncomment the backend, point `source` at this repository with a tag (`git::https://github.com/<owner>/ai-dev-bot.git//modules/stack?ref=vX.Y.Z`), and fill the inputs (`modules/stack/variables.tf` documents each). Keep the root outputs `dev_worker_gate_addresses` and `dev_worker_permissions_boundary` under these names: the gate's plan report reads them. A root directory other than `terraform/` needs `terraform_dir`; a module name other than `stack` needs `module_address`.
3. Optional parts: `create_network = false` with `worker_subnet_ids` / `worker_security_group_ids` (an existing public subnet and a security group with outbound access) instead of the module's VPC; `oncall_enabled` (default false: turn it on once `scripts/oncall/project-checks.sh` exists); `claude_code_update_enabled`; `budget_enabled`; `ci_oidc_enabled` and `create_github_oidc_provider = false` when the account already has GitHub's OIDC provider.

## 5. First apply and image (from the owner's machine)

1. `bash .terraform/modules/stack/modules/stack/lambda/build-layer.sh` (after `terraform -chdir=terraform init`; the Lambda layer is not in git), then `terraform -chdir=terraform apply -target=module.stack.aws_ecr_repository.dev_worker`.
2. In a checkout of this repository at the same tag: `AWS_REGION=<region> ECR_REPO=<prefix>-dev-worker scripts/build-dev-worker-image.sh latest` builds and pushes `:latest` and `latest-lambda` (the fast lane's function needs that tag before it is created).
3. `terraform -chdir=terraform apply`: the whole stack, including the gate and the OIDC provider / CI role.

## 6. Telegram

`node scripts/dev-worker/setup-telegram.mjs "$(terraform -chdir=terraform output -raw dev_bot_webhook_url)"` (with `ONCALL_SECRET_NAME` / `DEV_WORKER_SECRET_NAME` when the names differ from the defaults): generates the webhook secret (stored in the secret, never printed), sets the webhook and the command menu. Later changes of the menu go through `dev-ops telegram` and the owner's ✅.

## 7. Repository variables (Settings → Secrets and variables → Actions → Variables)

| Variable             | Value                                              |
| -------------------- | -------------------------------------------------- |
| `AWS_CI_ROLE_ARN`    | `terraform output -raw ci_role_arn`                |
| `AWS_REGION`         | the stack's region                                 |
| `ONCALL_SECRET_NAME` | `<project>-oncall` (or the input's value)          |
| `NAME_PREFIX`        | `<prefix>` (module output `name_prefix`)           |
| `STATE_BUCKET`       | module output `state_bucket` (on-call transcripts) |

No AWS keys or tokens go into repository secrets: the scheduled workflows get AWS credentials from GitHub OIDC (`<prefix>-ci-role`, trusted only for runs of `main`) and read their secrets from Secrets Manager.

## 8. Rulesets (last)

Once CI has run at least once (so the check names exist):

- **main**: require a pull request, squash only; required status checks: `lint`, `node-tests`, `python-tests`, `terraform` (plus the project's own); block force pushes and deletion; bypass: the gate App only.
- **Tags `v*`**: restrict creation, update and deletion; bypass: the gate App only.
- With `release_asset_name`: the `release_branch` restricted the same way.

From now on the worker merges and releases only through `dev-ops merge` / `dev-ops release` and the owner's ✅, and infrastructure changes go through `dev-ops plan`. Gate changes (`dev_worker_ops.tf`, the gate's roles and Lambdas, the permissions boundary) get no button: the owner applies them locally.
