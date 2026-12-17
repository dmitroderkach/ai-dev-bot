# hetzner-test: the live check of the worker on Hetzner

A second, throwaway stack of this repository (`main.tf` beside this file): the module at this commit with `project_name = "hetzner-test"`, `github_repo = "ai-dev-bot"` and `worker_backend = "hetzner"` ([docs/DEV_WORKER.md](../../docs/DEV_WORKER.md), "Backends"), with its own Telegram bot and chat. It is checked live, then destroyed. Everything below runs on the owner's machine with administrator credentials (`AWS_REGION=eu-central-1`), from the repository's root, on the branch or tag being checked.

Two gates guard the same repository while it exists: this stack's dev-ops, github-gate and template-apply hold copies of ai-dev-bot's App keys. **Approve nothing in the test chat but the test's own requests** (no merge, no release), and destroy the stack after the check (step 8). Its state is the key `hetzner-test/terraform.tfstate` of ai-dev-bot's state bucket, which this stack's gate builds cannot read (their rights are `hetzner-test-*` only): every apply is the owner's local one, there is no `dev-ops plan` for it.

## 1. A second Telegram bot and its chat

1. BotFather → `/newbot`, e.g. `ai-dev-bot hetzner test` / `@<you>_hetzner_test_bot`: note the token (a bot has one webhook, so the test needs its own bot).
2. Send the new bot any message, then `curl -s "https://api.telegram.org/bot<token>/getUpdates" | jq '.result[].message.chat.id'`: the chat id.

## 2. The Hetzner Cloud project and the CA

1. Hetzner Cloud console → a new project (e.g. `hetzner-test`; one per stack: its token can create and delete any server of the project) → Security → API tokens → **Read & Write**: the token (`hcloud_token`).
2. The project's own CA (EC P-256, ten years; its key never leaves the secret below):

   ```sh
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
     -subj "/CN=hetzner-test dev worker CA" \
     -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
     -keyout /tmp/hetzner-test-ca.key -out terraform/hetzner-test/hetzner-ca.crt
   ```

   `hetzner-ca.crt` is public (the trust anchor's certificate, read by `main.tf`): commit it with the check's branch or keep it local for the check. The key goes into the secret in step 3 and is then deleted (`shred -u /tmp/hetzner-test-ca.key`).

## 3. The stack's secrets (Secrets Manager, eu-central-1)

Every key must exist (an empty string where optional). The values of ai-dev-bot's own secrets are reused where they are the same: `aws secretsmanager get-secret-value --secret-id ai-dev-bot-<name> --query SecretString --output text`.

| Secret                                | Keys                                                                                                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hetzner-test-oncall`                 | `claude_code_oauth_token` (ai-dev-bot's), `telegram_bot_token` and `telegram_chat_id` (**the new bot's**, step 1), `github_read_token` (ai-dev-bot's), `google_tts_api_key` `""`                                        |
| `hetzner-test-dev-worker`             | `github_app_id`, `github_app_installation_id`, `github_app_private_key`: **ai-dev-bot's worker App** (`ai-dev-bot-dev-worker`, reused); `google_tts_api_key` `""` (no voice). `telegram_webhook_secret` comes in step 5 |
| `hetzner-test-gate-github-app`        | `app_id`, `installation_id`, `private_key`: ai-dev-bot's gate App (`ai-dev-bot-gate`, reused)                                                                                                                           |
| `hetzner-test-github-app-private-key` | ai-dev-bot's automation App key, a plain string (the ids are in `main.tf`)                                                                                                                                              |
| `hetzner-test-budget-alert-email`     | any e-mail, a plain string (`budget_enabled = false`, but the secret must exist)                                                                                                                                        |
| `hetzner-test-hetzner`                | `hcloud_token` (step 2.1), `ca_private_key` (the PEM of step 2.2). Only dev-bot reads it                                                                                                                                |

```sh
copy() { aws secretsmanager create-secret --name "hetzner-test-$1" \
  --secret-string "$(aws secretsmanager get-secret-value --secret-id "ai-dev-bot-$1" --query SecretString --output text)"; }
copy gate-github-app
copy github-app-private-key
aws secretsmanager create-secret --name hetzner-test-budget-alert-email --secret-string "<your e-mail>"

aws secretsmanager create-secret --name hetzner-test-dev-worker --secret-string "$(
  aws secretsmanager get-secret-value --secret-id ai-dev-bot-dev-worker --query SecretString --output text |
  jq '{github_app_id, github_app_installation_id, github_app_private_key, google_tts_api_key: ""}')"

aws secretsmanager create-secret --name hetzner-test-oncall --secret-string "$(
  aws secretsmanager get-secret-value --secret-id ai-dev-bot-oncall --query SecretString --output text |
  jq --arg token "<new bot token>" --arg chat "<new chat id>" \
    '{claude_code_oauth_token, github_read_token, telegram_bot_token: $token, telegram_chat_id: $chat, google_tts_api_key: ""}')"

aws secretsmanager create-secret --name hetzner-test-hetzner --secret-string "$(
  jq -n --arg token "<Hetzner API token>" --rawfile key /tmp/hetzner-test-ca.key '{hcloud_token: $token, ca_private_key: $key}')"
shred -u /tmp/hetzner-test-ca.key
```

The GitHub Apps are ai-dev-bot's (installed on this repository already): nothing to create on GitHub.

## 4. The first local apply and the image

```sh
terraform -chdir=terraform/hetzner-test init
bash modules/stack/lambda/build-layer.sh
terraform -chdir=terraform/hetzner-test apply -target=module.stack.aws_ecr_repository.dev_worker
AWS_REGION=eu-central-1 ECR_REPO=hetzner-test-prod-dev-worker scripts/build-dev-worker-image.sh latest
terraform -chdir=terraform/hetzner-test apply
```

On a Mac (or any host but Linux x86-64) the script pushes the image without a SOCI index and says so: the SOCI tools run on Linux x86-64 only. The Hetzner server pulls the image whole either way; Fargate (not used here) would only start a little slower, and the gate's image-publish (CodeBuild) adds the index with the next publish.

The full apply creates the gate too (both boundaries with the Roles Anywhere statements, the trust anchor of `hetzner-ca.crt`, the profile, the host's and the worker's roles). The worker image is this checkout's: the Hetzner server pulls `:latest` at each start.

IAM takes a few minutes to propagate new rights: the first minute ticks after the first apply may fail with `AccessDenied` (the state bucket's `ListBucket`, the Hetzner secret) and raise the dev-bot alarm once in the test chat. It clears by itself; nothing to do.

## 5. Telegram

```sh
AWS_REGION=eu-central-1 PROJECT_NAME=hetzner-test FAST_LANE_FUNCTION=hetzner-test-prod-fast-lane \
  node scripts/dev-worker/release/setup-telegram.mjs "$(terraform -chdir=terraform/hetzner-test output -raw dev_bot_webhook_url)"
```

## 6. The live check

In the test chat (the times are what to expect, not limits):

1. `/up`: `🛠 Starting the worker…`; a server `hetzner-test-prod-<run id>` (CPX42, nbg1, label `dev-worker=hetzner-test-prod`) in the Hetzner console; `🛠 The worker is ready` in about 2–3 minutes.
2. A task that needs AWS (e.g. "list the objects under state/ of your state bucket") and one that needs GitHub: both work (the worker's role through the credentials sidecar; the worker App).
3. `/down`: `😴 Stopping the worker… Its server stays until hh:mm`, the worker's own stop line with the same time; the server stays in the console (parked, [DEV_WORKER.md](../../docs/DEV_WORKER.md), "Parked on its server"), the pinned status says `💤 asleep since …, its server stays until hh:mm`.
4. A message (or `/up`: `🛠 Waking the worker on its server…`) before that time: the worker is back on the same server in seconds, no new server in the console. `/down` again while asleep: only the time, nothing deleted.
5. Let it fall asleep (10 minutes idle) and send nothing: at hh:mm the server powers off and is deleted within about a minute, before its billed hour ends (the console's creation time + whole hours), without a chat line.
6. A crash: during a run, `hcloud server poweroff <id>` (or Power off in the console): within a minute one `🔴 The worker stopped unexpectedly… Starting it again on the same server`; the server is powered on (no new server in the console) and the worker is back in about 2 minutes; a message sent meanwhile is answered then. Power it off three more times (a run gets 3 attempts): after that one more `🔴 The worker did not come back…`, the server stays until the time it names (3 minutes before its billed hour ends) and is deleted then; a message before that tries once more on it.

What the owner reads in the logs meanwhile (log group `/ecs/hetzner-test-prod-dev-worker`): streams `hetzner/<run id>/host` (the bootstrap: the metadata block, the image pull and its time), `…/credentials` (the sidecar), `…/dev-worker` (the worker).

## 7. Checks only the live run can make

- The metadata block on the real server: the bootstrap's probes pass (the `host` stream reaches "bootstrap done"); none of the containers runs on the host network.
- Roles Anywhere: both certificates get sessions (the host pulls the image and reads the secrets; the worker's role works for the worker and for Claude Code's user); the CRL import at the end of a run (`aws rolesanywhere list-crls`: `hetzner-test-prod-dev-worker`) and that a revoked certificate gets no session.
- The Docker `awslogs` driver keeps delivering past the first hour (its credential_process session renewed).
- The image pull time and the time to "ready".
- The park: the server deleted before its billed hour's end (the console's creation time); a message while parked wakes the worker on it; a message in the park's last minute starts a new run after the deletion.

## 8. Destroying the stack

```sh
# No server left (the console, or): the stack's firewall too
hcloud server list -l dev-worker=hetzner-test-prod
hcloud firewall delete hetzner-test-prod-dev-worker
# The CRL dev-bot imported (not in the Terraform state)
aws rolesanywhere list-crls --query 'crls[?name==`hetzner-test-prod-dev-worker`].crlId' --output text |
  xargs -r -n1 -I{} aws rolesanywhere delete-crl --crl-id {}
# Buckets and repositories with content: emptied first (versioned buckets: every version)
for bucket in $(aws s3api list-buckets --query 'Buckets[?starts_with(Name, `hetzner-test-prod-`)].Name' --output text); do
  aws s3api list-object-versions --bucket "$bucket" --output json \
    --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}}' > /tmp/versions.json
  [ "$(jq '.Objects | length' /tmp/versions.json)" -gt 0 ] && aws s3api delete-objects --bucket "$bucket" --delete file:///tmp/versions.json
done
for repository in $(aws ecr describe-repositories --query 'repositories[?starts_with(repositoryName, `hetzner-test-prod-`)].repositoryName' --output text); do
  aws ecr delete-repository --repository-name "$repository" --force
done
terraform -chdir=terraform/hetzner-test destroy
# The secrets, the state key, the bot
for name in oncall dev-worker gate-github-app github-app-private-key budget-alert-email hetzner; do
  aws secretsmanager delete-secret --secret-id "hetzner-test-$name" --force-delete-without-recovery
done
aws s3 rm s3://ai-dev-bot-tf-state-387568562943/hetzner-test/terraform.tfstate
```

Then the Hetzner Cloud project (its token goes with it) and the test bot (BotFather → `/deletebot`). A bucket with more than 1000 versions needs the version loop run again until it is empty.
