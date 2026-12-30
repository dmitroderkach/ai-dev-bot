# Inputs of the stack module (docs/SETUP.md). Defaults suit a new project; a project that adopts the module over
# existing resources passes the values its resources were created with (names stay the same: moved blocks suffice).

# ------------------------------------------------------------------------------------------------ project

variable "project_name" {
  description = "Project prefix of every resource (the permissions boundary allows `<project_name>-*` only)."
  type        = string
}

variable "environment" {
  description = "Environment suffix: resources are named `<project_name>-<environment>-…`."
  type        = string
  default     = "prod"
}

variable "aws_region" {
  description = "AWS region of all resources."
  type        = string
}

variable "github_owner" {
  description = "GitHub owner (user or organization) of the project repository."
  type        = string
}

variable "github_repo" {
  description = "GitHub repository name of the project (the gate plans / builds its main)."
  type        = string
}

variable "module_address" {
  description = "Address of this module in the root configuration (e.g. `module.stack`): the gate compares a plan's resource addresses with it to refuse buttons for gate changes. Empty when the files are used as a root module."
  type        = string
  default     = "module.stack"
}

variable "terraform_dir" {
  description = "Directory of the root configuration inside the project repository (tf-plan / tf-apply run there)."
  type        = string
  default     = "terraform"
}

# ------------------------------------------------------------------------------------------------ secrets (filled by hand)

variable "oncall_secret_name" {
  description = "Secrets Manager secret (JSON: claude_code_oauth_token, telegram_bot_token, telegram_chat_id, github_read_token (the fast lane's code search needs it), google_tts_api_key (the fast lane's voice; \"\" without voice)). Empty: `<project_name>-oncall`."
  type        = string
  default     = ""
}

variable "dev_worker_secret_name" {
  description = "Secrets Manager secret of the worker (JSON: github_app_id, github_app_installation_id, github_app_private_key, google_tts_api_key; telegram_webhook_secret is added by the Telegram setup). Empty: `<project_name>-dev-worker`."
  type        = string
  default     = ""
}

variable "gate_github_app_secret_name" {
  description = "Secrets Manager secret of the gate GitHub App (JSON: app_id, installation_id, private_key). Empty: `<project_name>-gate-github-app`."
  type        = string
  default     = ""
}

variable "budget_alert_email_secret_name" {
  description = "Secrets Manager secret holding the budget alert e-mail address (plain string). Empty: `<project_name>-budget-alert-email`."
  type        = string
  default     = ""
}

# ------------------------------------------------------------------------------------------------ network

variable "create_network" {
  description = "Create a small VPC with one public subnet and an egress-only security group for the worker's tasks. False: pass existing ids (worker_subnet_ids, worker_security_group_ids)."
  type        = bool
  default     = true
}

variable "vpc_cidr" {
  description = "CIDR of the VPC the module creates (create_network)."
  type        = string
  default     = "10.90.0.0/16"
}

variable "public_subnet_cidr" {
  description = "CIDR of the public subnet the module creates (create_network)."
  type        = string
  default     = "10.90.1.0/24"
}

variable "worker_subnet_ids" {
  description = "Existing subnets (with a route to the internet and public IPs) of the worker's tasks, when create_network is false."
  type        = list(string)
  default     = []
}

variable "worker_security_group_ids" {
  description = "Existing egress-only security groups of the worker's tasks, when create_network is false."
  type        = list(string)
  default     = []
}

# ------------------------------------------------------------------------------------------------ dev worker

variable "dev_worker_cpu" {
  description = "Fargate CPU units of the dev worker task."
  type        = number
  default     = 2048
}

variable "dev_worker_memory" {
  description = "Fargate memory in MB of the dev worker task."
  type        = number
  default     = 4096
}

variable "dev_worker_model" {
  description = "Claude model alias of the worker (CLAUDE_MODEL)."
  type        = string
  default     = "opus"
}

variable "transcribe_language" {
  description = "A regional variant of a chat language for AWS Transcribe, the fallback after Gemini (e.g. en-GB in place of en-US; ignored for another language). Empty: each chat language's own code (scripts/dev-worker/src/constants/i18n.ts)."
  type        = string
  default     = ""
}

variable "trusted_github_logins" {
  description = "GitHub logins whose PR text and workflow runs the worker and the fast lane take as the project's own (scripts/dev-worker/src/lanes/fast-lane/AssistantTools.ts trustedGithubUser): the owner and the project's Apps, exact logins (an App as `<slug>[bot]`). Empty: the code's default, the repository owner and the Apps `<project_name>-dev-worker`, `-automation` and `-gate`; set it when the project's Apps have other names, so no name that nobody registered is trusted."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for login in var.trusted_github_logins : can(regex("^[A-Za-z0-9][A-Za-z0-9-]*(\\[bot\\])?$", login))])
    error_message = "trusted_github_logins: GitHub logins only (letters, digits, hyphens; an App as <slug>[bot])."
  }
}

variable "dev_worker_extra_environment" {
  description = "Project-specific environment variables of the worker's container (e.g. SKIP_AUTH_E2E_ON_CI), placed after GIT_USER_EMAIL."
  type        = list(object({ name = string, value = string }))
  default     = []
}

variable "dev_worker_tts_monthly_budget_usd" {
  description = "Off switch of the worker's Gemini speech: 0 = off (Chirp 3 HD only); any other value = on. The limit itself is Google's budget, read through Pub/Sub (docs/DEV_WORKER.md)."
  type        = number
  default     = 10
}

variable "dev_worker_tts_budget_subscription" {
  description = "The Pub/Sub pull subscription (an id, in the Google service account's project) the worker and the fast lane read the Gemini speech budget from, on the `tts-budget` topic. Bots sharing one GCP project each need their own subscription on that topic: on a shared one each budget message reaches only one of them (docs/SETUP.md, step 4)."
  type        = string
  default     = "tts-budget-worker"

  validation {
    # Pub/Sub's rules for a subscription id
    condition     = can(regex("^[A-Za-z][A-Za-z0-9._~+%-]{2,254}$", var.dev_worker_tts_budget_subscription)) && !startswith(var.dev_worker_tts_budget_subscription, "goog")
    error_message = "dev_worker_tts_budget_subscription must be a Pub/Sub subscription id: 3-255 characters, starting with a letter, only letters, digits and - _ . ~ + %, not starting with \"goog\"."
  }
}

variable "dev_worker_idle_alert_minutes" {
  description = "The dev-bot warns when the worker is still up this long after its last answer with no turn running (above the idle stop)."
  type        = number
  default     = 15
}

variable "dev_worker_idle_timeout_seconds" {
  description = "The dev worker stops after this long without a message or work in progress."
  type        = number
  default     = 600
}

variable "dev_worker_state_retention_days" {
  description = "Temporary files of the state bucket (claude/, inbox/) not written for this many days expire."
  type        = number
  default     = 7
}

variable "dev_worker_state_noncurrent_days" {
  description = "State bucket (versioned): days a previous version of an object is kept, per prefix."
  type        = map(number)
  default = {
    memory      = 365
    plans       = 365
    transcripts = 30
    projects    = 30
    state       = 1
    claude      = 1
    inbox       = 1
    oncall      = 1
    fast-lane   = 1
  }
}

# ------------------------------------------------------------------------------------------------ worker backend

variable "worker_backend" {
  description = "Where the dev worker runs (docs/DEV_WORKER.md, \"Backends\"): `ecs` (an on-demand Fargate task, the default) or `hetzner` (an on-demand Hetzner Cloud server that dev-bot creates per run and deletes after it, with AWS access through IAM Roles Anywhere: hetzner_worker.tf). A per-project choice, not a fallback. `hetzner` adds the Roles Anywhere trust anchor and profile, two gate roles and their rights in both permissions boundaries: a gate change, applied locally; it needs hetzner_ca_certificate and the secret hetzner_secret_name."
  type        = string
  default     = "ecs"

  validation {
    condition     = contains(["ecs", "hetzner"], var.worker_backend)
    error_message = "worker_backend is \"ecs\" or \"hetzner\"."
  }
}

variable "hetzner_ca_certificate" {
  description = "worker_backend = \"hetzner\": the PEM certificate of the project's own CA (docs/SETUP.md, \"Optional: the worker on Hetzner\"), the trust anchor of IAM Roles Anywhere. Public; its private key never reaches Terraform: it is only in the secret hetzner_secret_name, which dev-bot alone reads."
  type        = string
  default     = ""

  validation {
    condition     = var.hetzner_ca_certificate == "" || can(regex("^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\\s]+-----END CERTIFICATE-----\\s*$", var.hetzner_ca_certificate))
    error_message = "hetzner_ca_certificate is one PEM certificate (-----BEGIN CERTIFICATE----- … -----END CERTIFICATE-----)."
  }
}

variable "hetzner_secret_name" {
  description = "worker_backend = \"hetzner\": the Secrets Manager secret (JSON: hcloud_token, the Hetzner Cloud project's API token, read & write; ca_certificate, the same PEM as hetzner_ca_certificate; ca_private_key, the CA's PEM key), read by dev-bot only. Empty: `<project_name>-hetzner`."
  type        = string
  default     = ""
}

variable "hetzner_server_type" {
  description = "worker_backend = \"hetzner\": the Hetzner Cloud server type of the worker (cpx42: 8 shared AMD vCPUs, 16 GB, ≈ €0.10 an hour). x86 only: the worker image is amd64."
  type        = string
  default     = "cpx42"
}

variable "hetzner_locations" {
  description = "worker_backend = \"hetzner\": Hetzner Cloud locations to create the worker's server in, in order: the next one is tried when a location has no capacity for the server type."
  type        = list(string)
  default     = ["nbg1", "fsn1", "hel1"]

  validation {
    condition     = length(var.hetzner_locations) > 0 && alltrue([for location in var.hetzner_locations : can(regex("^[a-z]+[0-9]+$", location))])
    error_message = "hetzner_locations: at least one Hetzner location name (e.g. nbg1)."
  }
}

variable "hetzner_max_run_hours" {
  description = "worker_backend = \"hetzner\": the longest a worker server lives. Its certificates (IAM Roles Anywhere) are valid this long plus a margin and are not renewed; the AWS sessions they give (an hour each) are renewed all along. dev-bot shuts a run down at the last billed-hour edge within this age (the worker saves its session) and deletes the server there; the next message starts a new run that continues the session. 1 to 168 hours."
  type        = number
  default     = 72

  validation {
    condition     = var.hetzner_max_run_hours >= 1 && var.hetzner_max_run_hours <= 168 && floor(var.hetzner_max_run_hours) == var.hetzner_max_run_hours
    error_message = "hetzner_max_run_hours is a whole number of hours from 1 to 168."
  }
}

variable "dev_worker_git_user_name" {
  description = "Git author name of the worker's commits."
  type        = string
}

variable "dev_worker_git_user_email" {
  description = "Git author e-mail of the worker's commits (a GitHub no-reply address)."
  type        = string
}

variable "dev_ops_test_principal_arn" {
  description = "Temporarily lets this principal assume the worker's task role, tf-plan and tf-apply to check their rights locally. Empty: no one but their services."
  type        = string
  default     = ""
}

variable "runner_ecr_repository_name" {
  description = "Optional ECR repository of a self-hosted runner image the gate may also build and publish (`IMAGE=runner`, scripts/build-runner-image.sh in the project). Empty: dev-worker images only."
  type        = string
  default     = ""
}

variable "runner_ecr_repository_arn" {
  description = "ARN of runner_ecr_repository_name."
  type        = string
  default     = ""
}

# ------------------------------------------------------------------------------------------------ on-call and Claude Code updates

variable "automation_github_app_id" {
  description = "GitHub App whose installation token the scheduler Lambda uses to dispatch the on-call / Claude Code update workflows and to open the update PR (Actions, Contents, Pull requests, Workflows: write)."
  type        = string
  default     = ""
}

variable "automation_github_app_installation_id" {
  description = "Installation id of automation_github_app_id on the project repository."
  type        = string
  default     = ""
}

variable "automation_github_app_private_key_secret_name" {
  description = "Secrets Manager secret holding the PEM key of automation_github_app_id (plain string). Empty: `<project_name>-github-app-private-key`."
  type        = string
  default     = ""
}

variable "oncall_enabled" {
  description = "Daily on-call: the scheduler dispatches oncall_workflow at oncall_schedule."
  type        = bool
  default     = false
}

variable "oncall_workflow" {
  description = "Workflow file the daily on-call schedule dispatches."
  type        = string
  default     = "oncall.yml"
}

variable "oncall_branch" {
  description = "Branch the scheduled workflows run on."
  type        = string
  default     = "main"
}

variable "oncall_schedule" {
  description = "EventBridge Scheduler expression of the daily on-call run, in oncall_schedule_timezone."
  type        = string
  default     = "cron(0 18 * * ? *)"
}

variable "claude_code_update_paused" {
  description = "Keep the Claude Code update schedule but do not fire it (state DISABLED): for a project that gets Claude Code updates from the template's releases and moved its schedule into this module (switching claude_code_update_enabled off would destroy it)."
  type        = bool
  default     = false
}

variable "claude_code_update_enabled" {
  description = "Weekly Claude Code update check: the scheduler dispatches claude-code-update.yml. Internal to the template repository (the workflow skips anywhere else): a project gets new Claude Code pins with the template update."
  type        = bool
  default     = false
}

variable "claude_code_update_schedule" {
  description = "EventBridge Scheduler expression of the weekly Claude Code update check, in oncall_schedule_timezone."
  type        = string
  default     = "cron(0 21 ? * MON *)"
}

variable "ci_checks_required" {
  description = "Gate requests (dev-ops merge, publish, plan, telegram, release, test) and the gate's merge need at least one CI check run, all finished green, on the commit (or on the PR merged as it, with the same tree). false: for a project without CI, a commit with no check runs anywhere passes and each request says there were no CI checks; checks that ran and failed or still run still block. With it off, a PR whose head skips CI ([skip ci] in the message) is offered for merge without any test: read the diff before the ✅. A gate change: applied locally."
  type        = bool
  default     = true
}

variable "merge_sensitive_paths" {
  description = "The project's own paths that a merge request (dev-ops merge) marks ⚠️, in addition to the template's (.github/, modules/, terraform/, scripts/dev-worker/, scripts/oncall/, scripts/claude-update/, .cursor/, CLAUDE.md, package*.json): e.g. the build config of what users get. A trailing / marks a directory. A gate change: applied locally."
  type        = list(string)
  default     = []
}

variable "template_update_enabled" {
  description = "Template updates (docs/TEMPLATE_UPDATES.md): the scheduler Lambda checks the template's published releases, opens a PR moving the module to the newest one, with the automation App (Contents, Pull requests: write), and asks the owner for the one update request once its checks are green; on ✅ the gate build template-apply (created with this input; its role is under the gate's permissions boundary, gate_boundary, not the project's) merges, applies, publishes and reports. Needs template_repository. The project subscribes here; the template keeps no list of projects. A gate change: applied locally."
  type        = bool
  default     = false
}

variable "template_update_schedule" {
  description = "EventBridge Scheduler expression of the template update flow: every minute (the default) the update request follows the PR's green checks within a minute. An idle run is a few GitHub API calls with the App token (reused within the Lambda container); overlapping runs claim each request and message in the record first, so nothing is sent twice."
  type        = string
  default     = "rate(1 minute)"
}

variable "template_update_files" {
  description = "Files of the project repository whose template pins the update PR moves (the module source `?ref=vX.Y.Z`, links to the template at `tree|blob/vX.Y.Z`, the template's reusable workflows `<template>/.github/workflows/<file>@vX.Y.Z`). Empty: template_source_file. With oncall_enabled the on-call workflow (`.github/workflows/<oncall_workflow>`, which calls the template's agent run) is always one of them, listed or not."
  type        = list(string)
  default     = []
}

variable "template_repository" {
  description = "owner/name of the template. When set, the gate builds the dev worker image (image-build / image-publish) and runs telegram-setup from the template at the version the project's module source pins (template_source_file), not from the project repository. Empty: from the project repository (the template itself, or a project keeping its own copy)."
  type        = string
  default     = ""
}

variable "template_source_file" {
  description = "File of the project repository holding the module source `git::https://github.com/<template_repository>.git//modules/stack?ref=vX.Y.Z` (read at the commit being built)."
  type        = string
  default     = "terraform/main.tf"
}

variable "oncall_schedule_timezone" {
  description = "Time zone of the schedules (follows daylight saving time)."
  type        = string
  default     = "Europe/Warsaw"
}

variable "oncall_transcript_retention_days" {
  description = "Transcripts of the on-call agent (state bucket, oncall/<run id>/) expire after this many days."
  type        = number
  default     = 14
}

variable "ci_oidc_enabled" {
  description = "GitHub OIDC provider (see create_github_oidc_provider) and the `<prefix>-ci-role` for the project's workflows on GitHub-hosted runners (the template's agent run and chat language, the publish request; main / schedule / workflow_dispatch of the project repository only). False: no CI role, no policy, no OIDC provider; the project gives those workflows AWS rights its own way (e.g. a self-hosted runner's credentials: the agent run's `aws-credentials: runner`, docs/ONCALL.md)."
  type        = bool
  default     = true
}

variable "create_github_oidc_provider" {
  description = "Create the account's GitHub OIDC provider (token.actions.githubusercontent.com: one per AWS account, shared by its projects) in this stack: the first project of an account, at its first local apply. False when the account already has one (another project's stack or anything else made it): the stack reads it. Only the owner's local apply creates or removes it (no permissions boundary allows it)."
  type        = bool
  default     = true
}

# ------------------------------------------------------------------------------------------------ budget

variable "budget_enabled" {
  description = "Monthly AWS budget of the project's tag with an e-mail alert."
  type        = bool
  default     = true
}

variable "project_monthly_budget_usd" {
  description = "Monthly budget (USD) of the resources tagged Project = project_name."
  type        = number
  default     = 10
}

variable "project_budget_alert_threshold_percent" {
  description = "Budget alert threshold percent (actual spend)."
  type        = number
  default     = 80
}

variable "release_asset_name" {
  description = "Optional release asset (e.g. `myapp.user.js`) that github-gate copies, after `dev-ops release` tagged vX.Y.Z, from the GitHub release built and attested by release.yml on that tag to release_branch. Empty: a release is only the tag."
  type        = string
  default     = ""
}

variable "release_branch" {
  description = "Protected branch that serves release_asset_name (only the gate App and the owner may update it)."
  type        = string
  default     = "release"
}

variable "alarms_enabled" {
  description = "CloudWatch alarms on the dev worker's failures (DevWorker/Errors of the worker and the fast lane) and on crashes of dev-bot, dev-ops and the fast lane, delivered through an SNS topic to dev-bot, which says one plain-words line in the owner's chat (alarms.tf). The permission for the topic to invoke dev-bot is part of the gate: applied by the owner locally."
  type        = bool
  default     = true
}

variable "github_oidc_subject_prefix" {
  description = "The repository's GitHub OIDC subject prefix when its OIDC customization uses the immutable subject (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub`, field sub_claim_prefix, e.g. `repo:<owner>@<owner id>/<repo>@<repo id>`). When set, the CI role trusts exactly this prefix with `:ref:refs/heads/<oncall_branch>` and no longer the legacy `repo:<owner>/<repo>` subject. Empty: the legacy subject only. The CI role and its policy are part of the gate (tf-plan offers no Apply for a plan that changes them): a change here is applied by the owner locally."
  type        = string
  default     = ""

  validation {
    # An exact subject, never a pattern: a wildcard would let other repositories' tokens assume the role
    condition     = var.github_oidc_subject_prefix == "" || can(regex("^repo:[A-Za-z0-9._-]+(@[0-9]+)?/[A-Za-z0-9._-]+(@[0-9]+)?$", var.github_oidc_subject_prefix))
    error_message = "github_oidc_subject_prefix is empty or the exact sub_claim_prefix (repo:<owner>[@<id>]/<repo>[@<id>]), without wildcards."
  }
}

variable "template_update_prereleases" {
  description = "Template updates (docs/TEMPLATE_UPDATES.md) also take the template's pre-releases (tags vX.Y.Z-rc.N, GitHub releases marked pre-release): for a project that tries a release candidate before the final release (rc.1 < rc.2 < vX.Y.Z). Default false: published final releases only (a project pinned to an rc still moves to the final release)."
  type        = bool
  default     = false
}
