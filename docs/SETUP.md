# Setting up a project on the template

The owner's checklist, in order. Names below use `<project>` = `project_name` and `<prefix>` = `<project_name>-<environment>` (e.g. `myapp` and `myapp-prod`). Everything that is not a secret value or a setting outside AWS is created by Terraform.

## 1. Accounts and tools

- An AWS account (or one shared with other projects: everything is named `<project>-*` and the gate is confined to that), the AWS CLI with administrator credentials **on the owner's machine only** (the first apply and every gate change are applied from there).
- Terraform ≥ 1.5, Docker (the first image build), Node 22.
- A Claude subscription: `claude setup-token` gives the long-lived token the worker, the fast lane and the on-call use.
- A Telegram bot (BotFather) and the owner's chat id with it.

## 2. GitHub Apps

Three Apps per project, each installed on the project repository only, each key kept by exactly one component:

| App                    | Repository permissions                                                                     | Used by                                                                                                                                                  | Its key lives in                                        |
| ---------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `<project>-dev-worker` | Contents, Pull requests, Workflows, Actions: read and write; Checks, Commit statuses: read | the dev worker (branches, PRs, CI); no Administration; **not** a ruleset bypass actor                                                                    | the worker task only (`<project>-dev-worker` secret)    |
| `<project>-gate`       | Contents, Pull requests: read and write                                                    | github-gate only: merges and version tags after the owner's ✅; the rulesets' bypass actor                                                               | github-gate only (`<project>-gate-github-app` secret)   |
| `<project>-automation` | Actions, Contents, Pull requests, Workflows: read and write                                | the scheduler Lambda: dispatches the on-call, the Claude Code update and the template update, and opens their PRs (token through its `app_token` action) | the scheduler only (`<project>-github-app-private-key`) |

The worker and the fast lane take GitHub text (PR titles and bodies, workflow runs) as the project's own only from the repository owner and these Apps, by exact login. By default the logins are `<project>-dev-worker[bot]`, `<project>-automation[bot]` and `<project>-gate[bot]`; when your Apps have other names, list the real logins in the module input `trusted_github_logins`, so no name that nobody registered is trusted.

The worker's App is deliberately not used for scheduled jobs (its key stays with the worker alone), and the gate App stays merge / tag only. `github_read_token` (step 3) is not an App and gives no repository access: it is only a public read-only token for the fast lane's GitHub reads (code search needs it) and against rate limits.

## 3. Secrets (Secrets Manager, filled by hand before the first apply)

The module reads these by name (inputs `*_secret_name` override the defaults); all must exist, as JSON objects unless noted:

- `<project>-oncall`: `claude_code_oauth_token`, `telegram_bot_token`, `telegram_chat_id`, `github_read_token` (below); `google_tts_api_key` (the same key as in `<project>-dev-worker`, or `""` without voice): the fast lane reads its voice key from this secret, not from the worker's.
- `<project>-dev-worker`: `github_app_id`, `github_app_installation_id`, `github_app_private_key` (PEM) of the worker App; `google_tts_api_key` (a JSON key for voice, or `""` without voice). The Telegram webhook secret is added by step 6.
- `<project>-gate-github-app`: `app_id`, `installation_id`, `private_key` (PEM) of the gate App. Read only by github-gate.
- `<project>-github-app-private-key`: the automation App's PEM key as a plain string (its ids are the module inputs `automation_github_app_id` / `automation_github_app_installation_id`).
- `<project>-budget-alert-email`: the e-mail address for the budget alert, as a plain string (`budget_enabled = false` still needs the secret to exist; any value).

`github_read_token`: a fine-grained token with "Public repositories (read-only)" access and no permissions, for the GitHub API reads of the dev-ops Lambda and the fast lane. Without it they are anonymous: the fast lane's `search_code` fails (GitHub's code search refuses anonymous calls with 401), and the other reads share 60 an hour per IP with every Lambda on that IP and get 429. It can neither write nor read anything private. It is never a substitute for the gate App's key, which stays with github-gate.

## 4. Terraform state and the root configuration

1. Create the state bucket and lock table once (by hand or a tiny bootstrap configuration): an S3 bucket named `<project>-…` (e.g. `<project>-tf-state-<account id>`, versioned, encrypted) and a DynamoDB table `<project>-terraform-locks` (key `LockID`). The gate's read-only plan role reaches them through these names.
2. Copy `examples/project/main.tf` to `terraform/main.tf` of the project repository: uncomment the backend, point `source` at this repository with a tag (`git::https://github.com/<owner>/ai-dev-bot.git//modules/stack?ref=vX.Y.Z`), and fill the inputs (`modules/stack/variables.tf` documents each). Keep the root outputs `dev_worker_gate_addresses` and `dev_worker_permissions_boundary` under these names: the gate's plan report reads them. A root directory other than `terraform/` needs `terraform_dir`; a module name other than `stack` needs `module_address`.
3. Template updates (docs/TEMPLATE_UPDATES.md): `template_repository = "<owner>/ai-dev-bot"` makes the gate build the worker image and run telegram-setup from the template at the version the module source pins (otherwise from the project repository); with it, `template_update_enabled = true` subscribes the project: its scheduler Lambda checks hourly (`template_update_schedule`) for a newer published release of the template and opens a PR with the automation App, which needs Contents and Pull requests: write. No workflow to copy.
4. Optional parts: `create_network = false` with `worker_subnet_ids` / `worker_security_group_ids` (an existing public subnet and a security group with outbound access) instead of the module's VPC; `oncall_enabled` (default false: turn it on once `scripts/oncall/project-checks.sh` exists); `claude_code_update_enabled`; `budget_enabled`; `ci_oidc_enabled` and `create_github_oidc_provider = false` when the account already has GitHub's OIDC provider.
5. The OIDC subject (with `ci_oidc_enabled`): `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`. With `"use_immutable_subject": true` the tokens' subject starts with `sub_claim_prefix` (`repo:<owner>@<owner id>/<repo>@<repo id>`), not `repo:<owner>/<repo>`: set `github_oidc_subject_prefix` to that exact value, or every OIDC job fails at `AssumeRoleWithWebIdentity`. With it set the CI role trusts exactly that subject and no longer the legacy `repo:<owner>/<repo>` one (`StringEquals`, no wildcards: a repository recreated under the same name has other ids). A 404 or `"use_default": true` without the immutable subject: leave it empty (the legacy subject only). The CI role and its policy are part of the gate (tf-plan offers no ✅ Apply for a plan that changes them): a later change of this input is applied by the owner locally.

## 5. First apply and image (from the owner's machine)

1. `bash .terraform/modules/stack/modules/stack/lambda/build-layer.sh` (after `terraform -chdir=terraform init`; the Lambda layer is not in git), then `terraform -chdir=terraform apply -target=module.stack.aws_ecr_repository.dev_worker`.
2. In a checkout of this repository at the same tag: `AWS_REGION=<region> ECR_REPO=<prefix>-dev-worker scripts/build-dev-worker-image.sh latest` builds and pushes `:latest` and `latest-lambda` (the fast lane's function needs that tag before it is created).
3. `terraform -chdir=terraform apply`: the whole stack, including the gate and the OIDC provider / CI role.

## 6. Telegram

`node scripts/dev-worker/release/setup-telegram.mjs "$(terraform -chdir=terraform output -raw dev_bot_webhook_url)"` (the committed self-contained bundle: no `npm ci` or build) (with `ONCALL_SECRET_NAME` / `DEV_WORKER_SECRET_NAME` when the names differ from the defaults): generates the webhook secret (stored in the secret, never printed), sets the webhook and the command menu (English by default, plus a Ukrainian one for Telegram users whose app is in Ukrainian). Later changes of the menu go through `dev-ops telegram` and the owner's ✅.

**Chat language**: English by default; `/language` in the chat switches to another supported language (today Ukrainian) and back (kept in `state/settings.json` `shared.language`). A new language is its catalogues and one registry entry ([DEV_WORKER.md](DEV_WORKER.md), "Adding a chat language"). Both lanes and the gate's own lines (dev-bot, dev-ops, the scheduler, the gate's builds) follow it. The workflows that post to the chat cannot read that file: they follow the repository variable `CHAT_LANGUAGE` (step 7).

**Upgrading an existing deployment**: its `settings.json` has no `shared.language`, so the chat (the gate's lines too) switches to English with the new version. `/language uk` in the chat brings Ukrainian back, and `gh variable set CHAT_LANGUAGE --body uk` does the same for the on-call and the Claude Code update.

## 7. Repository variables (Settings → Secrets and variables → Actions → Variables)

| Variable             | Value                                                                                                                                                                                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AWS_CI_ROLE_ARN`    | `terraform output -raw ci_role_arn`                                                                                                                                                                                                                                                      |
| `AWS_REGION`         | the stack's region                                                                                                                                                                                                                                                                       |
| `ONCALL_SECRET_NAME` | `<project>-oncall` (or the input's value)                                                                                                                                                                                                                                                |
| `NAME_PREFIX`        | `<prefix>` (module output `name_prefix`)                                                                                                                                                                                                                                                 |
| `STATE_BUCKET`       | module output `state_bucket` (on-call transcripts)                                                                                                                                                                                                                                       |
| `CHAT_LANGUAGE`      | optional: a chat language code (`en`, `uk`, …; unset or unknown = English), the language of the on-call report and the Claude Code update's lines in the chat; set it to match `/language` (`gh variable set CHAT_LANGUAGE --body uk`), since a workflow cannot read the owner's setting |

No AWS keys or tokens go into repository secrets: the scheduled workflows get AWS credentials from GitHub OIDC (`<prefix>-ci-role`, trusted only for runs of `main`) and read their secrets from Secrets Manager.

## 8. The template repository itself (before it has its own stack)

Until the template has its own bot, stack and Apps, its weekly Claude Code update (`claude-code-update.yml`, GitHub's weekly schedule; no `AWS_CI_ROLE_ARN` variable) runs with repository **secrets** instead:

| Secret                                   | Value                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAUDE_CODE_OAUTH_TOKEN`                | `claude setup-token` (the smoke tests run the real Claude)                                                                                                                                                                                             |
| `UPDATE_PR_TOKEN`                        | opens the update PR so that its checks run (a PR opened with `GITHUB_TOKEN` starts none): a fine-grained PAT for this repository only (Contents, Pull requests, Workflows: read and write), or the template's automation App token once it has a stack |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | optional: where the report goes (in the language of the repository variable `CHAT_LANGUAGE`, step 7); without them the run log is the report                                                                                                           |

The owner merges the PR and then **publishes a release** (docs/TEMPLATE_UPDATES.md): only a published release reaches the projects. GitHub disables a public repository's schedule after 60 days without activity; re-enable it in the Actions tab, or let the template's own stack dispatch the job later.

## 8. Rulesets (last)

Once CI has run at least once (so the check names exist):

- **main**: require a pull request, squash only; required status checks: `lint`, `node-tests`, `python-tests`, `terraform` (plus the project's own); block force pushes and deletion; bypass: the gate App only.
- **Tags `v*`**: restrict creation, update and deletion; bypass: the gate App only.
- With `release_asset_name`: the `release_branch` restricted the same way.

From now on the worker merges and releases only through `dev-ops merge` / `dev-ops release` and the owner's ✅, and infrastructure changes go through `dev-ops plan`. Gate changes (`dev_worker_ops.tf`, the gate's roles and Lambdas, the permissions boundary) get no button: the owner applies them locally.
