# Setting up a project on the template

The owner's checklist, in order. Names below use `<project>` = `project_name` and `<prefix>` = `<project_name>-<environment>` (e.g. `myapp` and `myapp-prod`). Everything that is not a secret value or a setting outside AWS is created by Terraform.

## 1. Accounts and tools

- An AWS account (or one shared with other projects: everything is named `<project>-*` and the gate is confined to that), the AWS CLI v2 with administrator credentials **on the owner's machine only** (the first apply and every gate change are applied from there).
- On that machine: Terraform ≥ 1.5, Docker with buildx (the first image build), Node 22 or newer, Python 3 with pip (`build-layer.sh` downloads the Lambda layer's pinned wheels), `jq`, `git`.
- The project repository on GitHub, **public or private**. Public: the gate's builds clone it over anonymous HTTPS, and dev-ops, the scheduler and the fast lane read it with a public-only token (`github_read_token`, step 3). Private: the same token, given read access to the repository (step 3), clones it and reads its PRs, files and workflow runs. A fine-grained token cannot read check runs (GitHub has no Checks permission for it), so on a private repository the green-checks rule reads the commit's workflow jobs instead (GitHub Actions only: check runs of other apps are not seen; [DEV_WORKER.md](DEV_WORKER.md), "Requests only after green checks"). A private repository needs a paid GitHub plan for the rulesets the gate relies on (step 9: rulesets are available in public repositories with GitHub Free, in private ones with GitHub Pro, Team or Enterprise Cloud). On GitHub Free a private project still runs, but without the rulesets nothing stops the worker's App (Contents and Workflows: read and write) from pushing to `main`, merging its own PRs or creating version tags: unreviewed code, workflows included, could reach `main`, where the CI role reads the on-call secret. Its GitHub-hosted Actions runs draw from the plan's included usage and are billed beyond it. The template itself stays public (the gate checks it out anonymously). A project needs no copy of the template's scripts: the gate builds the worker image and sets the bot up from the template at the pinned version (`template_repository`, step 4), and the on-call calls the template's agent run by its tag; the project copies only its on-call caller workflow, its instructions and its checks (step 7a). A repository created from this template ("Use this template") carries the template's own files too; they are not used by the project.
- A Claude subscription: `claude setup-token` gives the long-lived token the worker, the fast lane and the on-call use.
- A Telegram bot (BotFather) and the owner's chat id with it: send the bot any message, then `curl -s "https://api.telegram.org/bot<token>/getUpdates" | jq '.result[].message.chat.id'` (before step 6: with a webhook set, `getUpdates` refuses).
- Optional, for voice: a Google Cloud project (step 3, "Voice: Google Cloud").

## 2. GitHub Apps

Three Apps per project (GitHub → Settings → Developer settings → GitHub Apps; no webhook: untick "Active"), each installed on the project repository only, each key kept by exactly one component. Note each App's id (its settings page) and installation id (the number at the end of the installation's settings URL), and generate a private key (PEM):

| App                    | Repository permissions                                                                     | Used by                                                                                                                                                  | Its key lives in                                        |
| ---------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `<project>-dev-worker` | Contents, Pull requests, Workflows, Actions: read and write; Checks, Commit statuses: read | the dev worker (branches, PRs, CI); no Administration; **not** a ruleset bypass actor                                                                    | the worker task only (`<project>-dev-worker` secret)    |
| `<project>-gate`       | Contents, Pull requests: read and write                                                    | github-gate only: merges and version tags after the owner's ✅; the rulesets' bypass actor                                                               | github-gate only (`<project>-gate-github-app` secret)   |
| `<project>-automation` | Actions, Contents, Pull requests, Workflows: read and write                                | the scheduler Lambda: dispatches the on-call, the Claude Code update and the template update, and opens their PRs (token through its `app_token` action) | the scheduler only (`<project>-github-app-private-key`) |

The worker and the fast lane take GitHub text (PR titles and bodies, workflow runs) as the project's own only from the repository owner and these Apps, by exact login. By default the logins are `<project>-dev-worker[bot]`, `<project>-automation[bot]` and `<project>-gate[bot]`; when your Apps have other names, list the real logins in the module input `trusted_github_logins`, so no name that nobody registered is trusted.

The worker's App is deliberately not used for scheduled jobs (its key stays with the worker alone), and the gate App stays merge / tag only. `github_read_token` (step 3) is not an App and writes nothing: a read-only token for the GitHub reads of dev-ops, the scheduler and the fast lane (code search needs it) and against rate limits, and for a private project the read access the gate's clones and reads need.

## 3. Secrets (Secrets Manager, filled by hand before the first apply)

The module reads these by name (inputs `*_secret_name` override the defaults); all must exist, as JSON objects unless noted, with every key listed (an empty string where a value is optional: the worker's task definition reads each key, and ECS does not start the task when one is missing):

- `<project>-oncall`: `claude_code_oauth_token`, `telegram_bot_token`, `telegram_chat_id`, `github_read_token` (below); `google_tts_api_key` (the same key as in `<project>-dev-worker`, or `""` without voice): the fast lane reads its voice key from this secret, not from the worker's.
- `<project>-dev-worker`: `github_app_id`, `github_app_installation_id`, `github_app_private_key` (PEM) of the worker App; `google_tts_api_key` (the Google service account's JSON key as one string, or `""` without voice: "Voice: Google Cloud" below). The Telegram webhook secret is added by step 6.
- `<project>-gate-github-app`: `app_id`, `installation_id`, `private_key` (PEM) of the gate App. Read only by github-gate.
- `<project>-github-app-private-key`: the automation App's PEM key as a plain string (its ids are the module inputs `automation_github_app_id` / `automation_github_app_installation_id`).
- `<project>-budget-alert-email`: the e-mail address for the budget alert, as a plain string (`budget_enabled = false` still needs the secret to exist; any value).

PEM and JSON key files go in as strings; `jq --rawfile` escapes them, e.g.:

```sh
aws secretsmanager create-secret --name <project>-dev-worker --secret-string "$(jq -n \
  --arg id <worker App id> --arg inst <installation id> --rawfile pem worker-app.pem --rawfile g tts-worker.json \
  '{github_app_id: $id, github_app_installation_id: $inst, github_app_private_key: $pem, google_tts_api_key: $g}')"
```

(without voice: `--arg g ""` in place of `--rawfile g tts-worker.json`; the same pattern for `<project>-oncall` and `<project>-gate-github-app`; `aws secretsmanager create-secret --name <project>-github-app-private-key --secret-string file://automation-app.pem` for the plain one).

`github_read_token`: a fine-grained token of the owner, read-only, for the GitHub reads of the dev-ops Lambda, the scheduler, the fast lane and the gate's builds. **A public project**: "Public repositories (read-only)" access and no permissions; it can read nothing private. **A private project**: "Only select repositories" with the project repository, and the repository permissions Contents, Pull requests, Actions and Metadata: read (nothing else, no write); it can then read the project's code, PRs and workflow runs, so a leak (a prompt injection through the fast lane, which holds it) could expose the private code: the fast lane's guards stay ([DEV_WORKER.md](DEV_WORKER.md), "Credentials and isolation"). It cannot read check runs (fine-grained tokens have no Checks permission): the gate reads workflow jobs in their place. Without it the reads are anonymous (a private project then fails them): the fast lane's `search_code` fails (GitHub's code search refuses anonymous calls with 401), and the other reads share 60 an hour per IP with every Lambda on that IP and get 429. It is never a substitute for the gate App's key, which stays with github-gate.

### Voice: Google Cloud (optional)

What it gives: voice messages transcribed by Gemini 3.5 Flash on Vertex AI (`gemini-3.5-flash`, location `global`; AWS Transcribe is the fallback and, without a Google key, the only path), and voice replies: Chirp 3 HD on Cloud Text-to-Speech by default, the Gemini 3.8 TTS models on Vertex AI (`gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`, location `global`) when chosen in `/voice`, with a monthly limit on Gemini speech read from a Cloud Billing budget through Pub/Sub. Both lanes use the same key (`scripts/dev-worker/src/clients/google/GoogleAuth.ts`, `GeminiSpeechClient.ts`, `TtsClient.ts`, `PubSubClient.ts`; docs/DEV_WORKER.md, "Voice replies").

1. **A Google Cloud project** with billing enabled (one per bot or shared; the key's `project_id` is the project every call bills and the budget subscription is looked up in).
2. **APIs to enable** in it: Vertex AI (`aiplatform.googleapis.com`: Gemini transcription and Gemini speech), Cloud Text-to-Speech (`texttospeech.googleapis.com`: Chirp 3 HD), Cloud Pub/Sub (`pubsub.googleapis.com`: the budget figure):
   ```sh
   gcloud services enable aiplatform.googleapis.com texttospeech.googleapis.com pubsub.googleapis.com --project <gcp project>
   ```
3. **A service account** (e.g. `tts-worker`; the code reads only the key, not the name) with the project roles **Vertex AI User** (`roles/aiplatform.user`: `generateContent`) and **Service Usage Consumer** (`roles/serviceusage.serviceUsageConsumer`: the calls bill the key's project through `x-goog-user-project`), and a **JSON key** for it:
   ```sh
   gcloud iam service-accounts create tts-worker --project <gcp project>
   SA=tts-worker@<gcp project>.iam.gserviceaccount.com
   gcloud projects add-iam-policy-binding <gcp project> --member "serviceAccount:$SA" --role roles/aiplatform.user
   gcloud projects add-iam-policy-binding <gcp project> --member "serviceAccount:$SA" --role roles/serviceusage.serviceUsageConsumer
   gcloud iam service-accounts keys create tts-worker.json --iam-account "$SA"
   ```
   The key file goes, as one string, into `google_tts_api_key` of **both** `<project>-dev-worker` and `<project>-oncall` (step 3 above). The worker reads it at the task's start, the fast lane at a cold start. A plain API key in its place gives Chirp 3 HD replies only (Gemini transcription, Gemini speech and the budget need the service account).
4. **The Gemini speech budget** (Gemini speech is billed by the token, which Google's spend caps do not cover): a Pub/Sub topic `tts-budget` (no default subscription), a pull subscription on it in the key's project named as the module input **`dev_worker_tts_budget_subscription`** (default `tts-budget-worker`; env `TTS_BUDGET_SUBSCRIPTION` of the worker and the fast lane: the code pulls `projects/<project_id>/subscriptions/<subscription>`), Pub/Sub Subscriber on that subscription for the service account, and a Cloud Billing budget named exactly **`tts-voice-monthly`** (scope: the project and the services Cloud Text-to-Speech and Vertex AI, below; the amount is the limit, e.g. $10) connected to the topic (Billing → Budgets & alerts → the budget → Manage notifications → Connect a Pub/Sub topic → `tts-budget`). **Which service bills Gemini 3.8 TTS is not settled by Google's pages**: the models are called on Vertex AI (`aiplatform.googleapis.com`), where their usage most likely shows as the Vertex AI service (as the Gemini transcription's does), yet Google's Text-to-Speech pricing page lists them too (SKUs `4CB8-5200-1246` / `5FD7-DAE7-9FBA` for Flash, `6D6B-51EE-87C4` / `676E-5101-0A30` for Flash-Lite). A budget scoped to the Cloud Text-to-Speech service alone may then not count them: scope `tts-voice-monthly` to both services, Cloud Text-to-Speech and Vertex AI (the Gemini transcription then counts too: about $0.005 a minute of audio), or to those SKUs, and check in Billing → Reports (filter by SKU) after a Gemini voice reply which service it billed. Vertex AI has a Google spend cap (Billing → the project → spend cap; Cloud Text-to-Speech has none): when Gemini speech bills as Vertex AI, a cap on it is the hard stop, but it also stops the Gemini transcription (voice messages then go to AWS Transcribe). Keep `tts-voice-monthly` a little below the cap (e.g. a $8 budget under a $10 cap), so the worker warns at 80% and switches to Chirp 3 HD at 100% before the cap stops both. A budget made for 1.0 (the Cloud Text-to-Speech service only) needs the Vertex AI service added:
   ```sh
   SUB=tts-budget-worker   # the value of dev_worker_tts_budget_subscription
   gcloud pubsub topics create tts-budget --project <gcp project>
   gcloud pubsub subscriptions create "$SUB" --topic tts-budget --ack-deadline 60 \
     --message-retention-duration 7d --expiration-period never --project <gcp project>
   gcloud pubsub subscriptions add-iam-policy-binding "$SUB" --project <gcp project> \
     --member "serviceAccount:$SA" --role roles/pubsub.subscriber
   ```
   **Two bots in one GCP project** (one service account's project, one budget and topic): give each its own subscription on the same `tts-budget` topic and set `dev_worker_tts_budget_subscription` of each stack to its own (e.g. `tts-budget-worker` and `tts-budget-<second project>`). Pub/Sub delivers every message to each subscription, but on one shared subscription each message reaches only one of the bots, so the other's figure goes stale. For the second bot skip `topics create` and run the other two commands with its `SUB`.
   Both lanes pull it (the worker at start and every 15 minutes, the fast lane with an invocation when the last pull is older) and keep only notifications of the budget `tts-voice-monthly`. At 80% of the amount one silent `🟡`, at 100% one `🔇` and Chirp 3 HD until the month ends; no figure over 48 h of regular pulls while a Gemini model is chosen: one `🟡` naming the topic, the subscription and the role to check. Without the budget Gemini speech still works, with no limit (and that one `🟡`).
5. **Module input** `dev_worker_tts_monthly_budget_usd` (default 10, `TTS_MONTHLY_BUDGET_USD` of the worker and the fast lane) is only an off switch, not the limit: `0` turns Gemini speech off in both (Chirp 3 HD only); the limit is the budget's amount.

**Without voice**: `google_tts_api_key` is `""` in both secrets: voice messages are transcribed by AWS Transcribe, replies stay text.

**Costs** (Google's prices, not from the code): Chirp 3 HD $30 per 1M characters with 1M free a month (a spoken summary is ~300–500 characters); Gemini transcription ~$0.005 per minute of audio; Gemini 3.8 TTS by the token (Google's pricing: $1 per 1M text tokens and $18 (Flash) or $12 (Flash-Lite) per 1M audio tokens from 2027, 25 audio tokens a second, half that until 2026-12-31; a 30 s reply is about 1–1.5 cents), under the budget above; Pub/Sub and the budget itself cost next to nothing.

## 4. Terraform state and the root configuration

1. Create the state bucket and lock table once (by hand or a tiny bootstrap configuration): an S3 bucket named `<project>-…` (e.g. `<project>-tf-state-<account id>`, versioned, encrypted) and a DynamoDB table `<project>-terraform-locks` (key `LockID`). The gate's read-only plan role reaches them through these names.
2. Copy `examples/project/main.tf` to `terraform/main.tf` of the project repository: uncomment the backend, point `source` at this repository with a tag (`git::https://github.com/<owner>/ai-dev-bot.git//modules/stack?ref=vX.Y.Z`; the gate reads the pin in exactly this form), and fill the inputs (`modules/stack/variables.tf` documents each). Required (no default): `project_name`, `aws_region`, `github_owner`, `github_repo`, `dev_worker_git_user_name`, `dev_worker_git_user_email`; in practice also the automation App's `automation_github_app_id` and `automation_github_app_installation_id` (default empty: no scheduled job can be dispatched without them). Keep the root outputs `dev_worker_gate_addresses` and `dev_worker_permissions_boundary` under these names: the gate's plan report reads them; the example's other outputs serve steps 6 and 7. A root directory other than `terraform/` needs `terraform_dir`; a module name other than `stack` needs `module_address`.
3. Template updates (docs/TEMPLATE_UPDATES.md): `template_repository = "<owner>/ai-dev-bot"` makes the gate build the worker image and run telegram-setup from the template at the version the module source pins (otherwise from the project repository); with it, `template_update_enabled = true` subscribes the project: its scheduler Lambda checks every minute (`template_update_schedule`) for a newer published release of the template, opens a PR with the automation App that moves only the pins and, once its checks are green, sends one request to the chat; its ✅ starts the gate build template-apply, which merges, applies (the gate included), publishes the images and sets the bot up when the release changed them, and reports once. A release that changes a permissions boundary is merged but applied by the owner locally. `template_update_prereleases = true` also offers the template's release candidates (`vX.Y.Z-rc.N`). No workflow to copy.
4. Optional parts: `create_network = false` with `worker_subnet_ids` / `worker_security_group_ids` (an existing public subnet and a security group with outbound access) instead of the module's VPC; `oncall_enabled` (default false: the daily on-call dispatches `oncall_workflow`, the project's caller workflow of step 7a, which is then also a template update file: docs/ONCALL.md); `budget_enabled` (default true) with `project_monthly_budget_usd`; `alarms_enabled` (default true: the worker's and the fast lane's failures and the Lambda errors of dev-bot, dev-ops and the fast lane, one line each in the chat); `merge_sensitive_paths` (the project's own paths a merge request marks ⚠️); `ci_checks_required` (default true: gate requests need green CI check runs on the commit; false only for a project without CI); `release_asset_name` / `release_branch`; `transcribe_language` (a regional variant for AWS Transcribe, e.g. `en-GB`); `dev_worker_tts_monthly_budget_usd` (step 3); `create_github_oidc_provider = false` when the account already has GitHub's OIDC provider (one per account: another project's stack made it; `ci_oidc_enabled` is deprecated, the CI role is always created). `claude_code_update_enabled` stays false outside the template (default false: a project gets new Claude Code pins with the template update).
5. The OIDC subject: `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`. With `"use_immutable_subject": true` the tokens' subject starts with `sub_claim_prefix` (`repo:<owner>@<owner id>/<repo>@<repo id>`), not `repo:<owner>/<repo>`: set `github_oidc_subject_prefix` to that exact value, or every OIDC job fails at `AssumeRoleWithWebIdentity`. With it set the CI role trusts exactly that subject and no longer the legacy `repo:<owner>/<repo>` one (`StringEquals`, no wildcards: a repository recreated under the same name has other ids). A 404 or `"use_default": true` without the immutable subject: leave it empty (the legacy subject only). The CI role and its policy are part of the gate (tf-plan offers no ✅ Apply for a plan that changes them): a later change of this input is applied by the owner locally.

## 5. First apply and image (from the owner's machine)

From the project repository's root:

1. `terraform -chdir=terraform init`, then `bash terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh` (the Lambda layer is not in git), then `terraform -chdir=terraform apply -target=module.stack.aws_ecr_repository.dev_worker`.
2. In a checkout of this repository at the same tag: `AWS_REGION=<region> ECR_REPO=<prefix>-dev-worker scripts/build-dev-worker-image.sh latest` builds and pushes `:latest` and `latest-lambda` (the fast lane's function needs that tag before it is created). On a Mac (any host but Linux x86-64) it pushes them without the SOCI index and says so (its tools are Linux x86-64 builds): Fargate pulls that first image whole (a slower start); the gate's image-publish adds the index with the next publish.
3. `terraform -chdir=terraform apply`: the whole stack, including the gate, the alarms and the OIDC provider / CI role.

Later changes go through the gate (`dev-ops plan` → ✅ Apply). A plan that touches the gate (tf-plan's report says so and offers no button: `dev_worker_ops.tf`, the gate's roles, Lambdas and CodeBuild projects, the two permissions boundaries, the CI role) is applied by the owner the same way: `git checkout main && git pull`, `terraform -chdir=terraform init`, `bash terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh`, `terraform -chdir=terraform plan -out=tfplan`, `terraform -chdir=terraform apply tfplan`.

### Optional: the worker on Hetzner

`worker_backend = "hetzner"` runs the worker on an on-demand Hetzner Cloud server per run instead of a Fargate task ([HETZNER_WORKER.md](HETZNER_WORKER.md); [DEV_WORKER.md](DEV_WORKER.md), "Backends"): for a worker that runs long, where Fargate of 8 vCPU / 16 GB costs several times a CPX42. Chosen per project; the default `ecs` needs none of this. Before the apply that sets it (a gate change: the owner's local apply):

1. **A Hetzner Cloud project** of its own (its API token can create and delete any server of the project) → Security → API tokens → Read & Write.
2. **The project's own CA** (no AWS Private CA): `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj "/CN=<project> dev worker CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout ca.key -out terraform/hetzner-ca.crt`. The certificate is public: the module input `hetzner_ca_certificate = file("${path.module}/hetzner-ca.crt")`. The key never goes to Terraform.
3. **The secret `<project>-hetzner`** (`hetzner_secret_name`), read by dev-bot only: `aws secretsmanager create-secret --name <project>-hetzner --secret-string "$(jq -n --arg token "<API token>" --rawfile key ca.key '{hcloud_token: $token, ca_private_key: $key}')"`, then `shred -u ca.key`.
4. **Inputs** (defaults in parentheses): `worker_backend = "hetzner"`, `hetzner_ca_certificate`, `hetzner_server_type` (`cpx42`), `hetzner_locations` (`["nbg1", "fsn1", "hel1"]`), `hetzner_max_run_hours` (72, at most 168: a run is shut down and its server deleted at that age, the next message starts a new one). The worker's image, environment and secrets stay those of its ECS task definition (the same steps 3 and 5).
5. The apply (step 5's last command). Afterwards: in the Hetzner console a server `<prefix>-<run id>` appears with the first `/up` and goes after the run; the worker's log group has the streams `hetzner/<run id>/…`.

`terraform/hetzner-test/README.md` is the same setup for a throwaway stack of the template's own repository.

## 6. Telegram

From a checkout at the same tag (the committed self-contained bundle: no `npm ci` or build):

```sh
AWS_REGION=<region> PROJECT_NAME=<project> \
  node scripts/dev-worker/release/setup-telegram.mjs "$(terraform -chdir=<project checkout>/terraform output -raw dev_bot_webhook_url)"
```

(`PROJECT_NAME` names the secrets `<project>-oncall` / `<project>-dev-worker`; outside the stack the CLI cannot derive it. `ONCALL_SECRET_NAME` / `DEV_WORKER_SECRET_NAME` when the names differ from the defaults; `AWS_REGION` defaults to `eu-central-1`.) It generates the webhook secret (stored in the secret, never printed), sets the webhook and removes the bot's default command menu (earlier versions set one in English). The owner chat's menu is its own, in the chat language: the fast lane sets it at its first start (or right away with `FAST_LANE_FUNCTION=<prefix>-fast-lane` in the command above: the CLI then asks it to). Later runs (after an upgrade) go through `dev-ops telegram` and the owner's ✅; telegram-setup then asks the fast lane to set the chat menu when it changed.

Say hello to the bot: the fast lane answers, and a longer task starts the worker.

**Chat language**: English by default; `/language` in the chat switches to another supported language (today Ukrainian and Polish) and back (kept in `state/settings.json` `shared.language`), and sets the chat's command menu in that language. A new language is its catalogues and one registry entry ([DEV_WORKER.md](DEV_WORKER.md), "Adding a chat language"). Both lanes, the gate's own lines (dev-bot, dev-ops, the scheduler, the gate's builds) and the workflows that post to the chat (the on-call, the Claude Code update: the CI role reads that one file) follow it; there is no other setting of the chat language.

## 7. Repository variables (Settings → Secrets and variables → Actions → Variables)

| Variable             | Value                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `AWS_CI_ROLE_ARN`    | `terraform output -raw ci_role_arn`                                                                       |
| `AWS_REGION`         | the stack's region                                                                                        |
| `ONCALL_SECRET_NAME` | `<project>-oncall` (or the input's value)                                                                 |
| `NAME_PREFIX`        | `<prefix>` (`terraform output -raw name_prefix`)                                                          |
| `STATE_BUCKET`       | `terraform output -raw state_bucket` (on-call transcripts; the chat language, from `state/settings.json`) |

No AWS keys or tokens go into repository secrets: the scheduled workflows get AWS credentials from GitHub OIDC (`<prefix>-ci-role`, trusted only for runs of `main`) and read their secrets from Secrets Manager. Without `AWS_CI_ROLE_ARN` the workflows that need the stack skip with a notice. A project with `ci_oidc_enabled = false` has no ci role (`ci_role_arn` is empty): its on-call job runs on its own runner with that runner's credentials (`aws-credentials: runner`, [ONCALL.md](ONCALL.md), "AWS credentials", which lists the rights that runner's role needs), and the publish request after a merge (`dev-worker-publish.yml`) skips: ask through the dev worker (`dev-ops publish dev-worker`, `dev-ops plan`).

## 7a. The on-call (optional, with `oncall_enabled`)

Copy from `examples/project/` of the template ([ONCALL.md](ONCALL.md), "Agent runs in a project"):

- `.github/workflows/oncall.yml` (the module's `oncall_workflow`): the project's checks job, then one on-call job whose steps are the project's own and the template's actions, called by the template's tag (`uses: <owner>/ai-dev-bot/.github/actions/agent-run@vX.Y.Z` and `…/actions/chat-language@vX.Y.Z`, the same version as the module source; the template update moves them all). It passes the variables above to the actions as inputs; keep the step names `Send the report` and `Report on-call failure` (the lanes look for them).
- `scripts/oncall/project-checks.sh`: replace the checks with what the project watches; whatever it is, its results reach the on-call job as an artifact and its decision step leaves `oncall/decision` (`report=yes|no`, `reason=…`).
- `scripts/oncall/instructions.md`: what the agent should read and look for; the template adds the rules (read only, untrusted inputs, the chat language, the report's shape).

Nothing else of the template: the agent run, its isolation, the prompt's rules, Claude Code's pin and the delivery stay in the template. Try it with a manual run (`force_report`): the report comes to the chat, the transcript lands in the state bucket (`oncall/<run id>/`).

## 8. The template repository itself (before it has its own stack)

Until the template has its own bot, stack and Apps, its Claude Code update (`claude-code-update.yml`; no `AWS_CI_ROLE_ARN` variable) runs by hand (Actions → Run workflow; the workflow has no GitHub schedule: the stack's scheduler is its weekly trigger) with repository **secrets** instead:

| Secret                                   | Value                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLAUDE_CODE_OAUTH_TOKEN`                | `claude setup-token` (the smoke tests run the real Claude)                                                                                                                                                                                             |
| `UPDATE_PR_TOKEN`                        | opens the update PR so that its checks run (a PR opened with `GITHUB_TOKEN` starts none): a fine-grained PAT for this repository only (Contents, Pull requests, Workflows: read and write), or the template's automation App token once it has a stack |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | optional: where the report goes (in English: without a stack there are no chat settings to read); without them the run log is the report                                                                                                               |

The owner merges the PR and then **publishes a release** (docs/TEMPLATE_UPDATES.md): only a published release reaches the projects. Once the template has its stack, the stack's scheduler dispatches the job weekly.

## 9. Rulesets (last)

Settings → Rules → Rulesets, once CI has run at least once (so the check names exist):

- **main**: require a pull request, squash only; required status checks: `lint`, `node-tests`, `python-tests`, `terraform` (plus the project's own); block force pushes and deletion; bypass: the gate App only.
- **Version tags** `refs/tags/v*`, excluding `refs/tags/v*-rc.*`: restrict creation, update and deletion; bypass: the gate App only.
- **Pre-release tags** `refs/tags/v*-rc.*`: block update and deletion, creation allowed (the worker tags release candidates on main commits; `release.yml` refuses one whose commit is not on main). A project that publishes no release candidates may instead protect all `v*` tags in the ruleset above.
- **No version-named branches** `refs/heads/v*`: restrict creation, so no branch can stand in for a version tag.
- With `release_asset_name`: the `release_branch` restricted the same way as main.

From now on the worker merges and releases only through `dev-ops merge` / `dev-ops release` and the owner's ✅, and infrastructure changes go through `dev-ops plan`. Gate changes (`dev_worker_ops.tf`, the gate's roles and Lambdas, the permissions boundaries) get no button: the owner applies them locally (step 5).
