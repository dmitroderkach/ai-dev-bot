# Template updates: how a new version reaches the projects

Projects consume `modules/stack` pinned to a version tag. Claude Code (and anything else in the template) is updated only here; a project gets the new version through one PR in its own repository, through its own checks and gate, walked through step by step in the owner's Telegram chat.

## 1. In the template: change, merge, **publish**

1. Changes land on `main` of the template as usual (the weekly Claude Code update opens its PR by itself: docs/ONCALL.md, "Claude Code updates"; in the template without a stack it runs with repository secrets: docs/SETUP.md, step 8).
2. **Publishing a release = notifying every subscribed project.** A new version reaches projects only through this explicit step, never because something was merged or a tag exists:
   - a GitHub Release on a `vX.Y.Z` tag, **published** (not a draft, not a pre-release), with release notes (they go into the projects' PRs);
   - who publishes: `dev-ops release` through the template's own gate (after the owner's ✅ the gate App creates the tag `vX.Y.Z` on main; `.github/workflows/release.yml` then publishes the release with that version's CHANGELOG section as its notes), or the owner by hand (GitHub "Draft a new release" → "Publish release"; release.yml leaves an existing release alone);
   - version tags are protected by the rulesets (only the owner and the gate App create them): no workflow creates tags with `GITHUB_TOKEN`;
   - pre-releases (`vX.Y.Z-rc.N`, GitHub releases marked pre-release) are for testing: only a project with `template_update_prereleases = true` sees them; drafts no project sees.

## 2. In a project: subscribe

There is no list of subscribers in the template, so the template holds no keys or tokens of other projects: each project pulls with its own credentials.

- Module inputs `template_repository = "<owner>/ai-dev-bot"` and `template_update_enabled = true` (default false). The project's scheduler Lambda (`<prefix>-oncall-schedule`, the one that dispatches the on-call) then runs on `template_update_schedule` (default hourly, so a published release arrives within the hour; a run is a few API calls).
- Release candidates: `template_update_prereleases = true` (default false) also takes pre-releases (`vX.Y.Z-rc.N`), ordered `rc.1 < rc.2 < … < vX.Y.Z`: final → rc, rc → rc and rc → final. Without it a project only moves to final releases (a project pinned to an rc still moves to that version's final release). rc tags are not protected by the template's rulesets (anyone with Contents: write can create one, on any commit), so a pre-release counts only when its tag's commit is on the template's main: the tag is resolved to its commit (through the tag object of an annotated tag, so a branch of the same name cannot stand in) and `GET /repos/<template>/compare/<commit>...main` must say `identical` or `ahead`; any other rc is skipped (the log says why), and its notes stay out of the PR. Final releases keep their rules.
- The PR is opened with the project's automation App, whose key only that Lambda holds; the App needs **Contents** and **Pull requests: write** on the project. No workflow, runner, OIDC role or extra token: a PR opened by the App starts the project's checks.
- The chat: the Lambda posts with the bot of the on-call secret (`telegram_bot_token`, `telegram_chat_id`; `github_read_token` for the check runs, as dev-ops reads them) and asks dev-ops for the requests. With the default secret name `<project>-oncall` this is inside the permissions boundary; a renamed on-call secret outside `<project>-*` would be denied.
- The files it moves: `template_update_files`, by default `template_source_file` (default `terraform/main.tf`). With `template_repository` set, the gate also builds the worker image (image-build / image-publish) and runs telegram-setup from the template at the version that file pins, read at the commit being built.

## 3. What happens in the project: the flow in the chat

The Lambda (`modules/stack/lambda/oncall_schedule.py`, action `template_update`) is a small stepper: each run advances the update by at most one step. It **never merges, applies or publishes**: it invokes dev-ops for the same requests the worker can ask for (`merge`, `plan`, `publish dev-worker`), and the gate acts only on the owner's ✅ under them.

The step is derived on every run, not stored: from the pins on the project's default branch, the template's releases and the open PR on GitHub, and from the template version this Lambda itself was applied from (its environment `MODULE_VERSION`: the module source's `?ref=` in the root configuration's `.terraform/modules/modules.json`; it changes with every apply of a new module version, tf-apply's or the owner's local one). The record `state/template-update.json` in the worker's state bucket only keeps the PR's facts and what was already sent: the version, the version it moves from, the PR number and link, the gate and image files changed between the versions, when the merge was first seen, and per step the request sent (`key`: the PR head or the version, `sent_at`, `count`, the request / run id) and the messages sent (`notices`: kind → key).

1. **New release → PR + one message.** The Lambda reads the pin files, finds the template pins (the module source `git::https://github.com/<template>.git//modules/stack?ref=vX.Y.Z[-rc.N]`, links to the template's docs at `tree/…` or `blob/…`) and takes the newest published release above the project's version (the lowest pin when they differ; drafts and anything other than `vX.Y.Z` / `vX.Y.Z-rc.N` are skipped). It opens **one** PR from the branch `template-update` that changes only the pins, with the release notes of every version in between and a compare link; an open update PR is updated in place (never a second one; a newer release moves it there; while it already shows the newest release nothing is pushed, so its checks are not restarted). A PR the owner closed without merging is not reopened for that release (the record is dropped; the next release opens a new one). Then, once per version (again only if the target version changes): `🧩 Шаблон ai-dev-bot v1.3.0 (зараз v1.2.0) → PR #N: <link>`, whether the gate changes (`так`: the owner's local apply after the merge; `ні`: ✅ Apply; `невідомо` when the compare could not be read) and whether a new image is needed.
2. **CI green → merge request.** The PR head's check runs, judged as dev-ops `merge` judges them (all completed as success / neutral / skipped): green → dev-ops `merge` for the PR (dev-ops' own message with the facts and ✅ Змерджити); red → one message with the checks link per head commit (`🔴 … перевірки впали на <sha> (<names>)`), no request. A new head (the PR moved to a newer release) restarts this step.
3. **Merged → plan request.** When the default branch pins a version above `MODULE_VERSION`: dev-ops `plan` (tf-plan's report decides: ✅ Apply, or 🔒 the plan touches gate addresses and the owner applies locally), and one message `✅ Шаблон v1.3.0 у main (PR #N). Запросив terraform plan…`. For a gate change it spells out the local apply, the only step that leaves Telegram, from the project repository's root (paths from `terraform_dir` and the module's directory):

   ```sh
   git checkout main && git pull
   terraform -chdir=terraform init
   bash terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh
   terraform -chdir=terraform plan -out=tfplan
   terraform -chdir=terraform apply tfplan
   ```

   It also says whether the image will be published after the apply or did not change (`Образ не змінився, публікувати не треба`). A merged version waiting for its apply holds the flow: no newer PR is advanced until it is applied.

4. **Applied → image publish.** When `MODULE_VERSION` reaches the recorded version (the infrastructure of the new version is applied, by ✅ or locally: the same signal for both, nothing for the owner to report) and the template's compare between the two versions touched image files (`IMAGE_PATHS` next to `GATE_PATHS` in `oncall_schedule.py`: `modules/stack/dev-worker/`, `scripts/dev-worker/`, `scripts/build-dev-worker-image.sh`, without tests, `__tests__`, `*.test.*`, `test-utils` and `vitest.config.ts`; an unreadable or cut compare counts as changed): dev-ops `publish dev-worker`. Published = `dev-worker:latest` in ECR pushed after the merge was first seen. image-publish then sends a plan request of its own (the fast lane runs the new image only after an apply).
5. **Done.** One closing message (`🏁 Шаблон v1.3.0 готовий: PR #N змерджено, інфраструктуру застосовано, образ dev-worker опубліковано` or `Образ не змінювався`), and the record is deleted.

Rules:

- **One request per step.** A dev-ops request expires after an hour (the gate's TTL) and the schedule is hourly, so a request may expire unseen: the same request (same PR head / version) is sent again at most once a day (24 h after the last one). For the next step at once, the owner asks the worker in the chat (it runs the same `dev-ops merge <pr>` / `dev-ops plan` / `dev-ops publish dev-worker`); there is no extra button, and the gate needs no change.
- **Failures**: a refused or failed dev-ops call is told once per step and key in plain words (`⚠️ … не вдалося надіслати запит …: <reason>`; the raw error is in the Lambda's log) and tried again silently on the next run. A message that did not arrive is not marked sent: the next run sends it.
- **Lost or stale record**: the steps come from GitHub and `MODULE_VERSION`, so a lost record costs at most a repeated message or request (a merged, unapplied version is found again; only the image step needs the record). Writes are conditional (ETags), so two runs never both send. The worker can write the state bucket too: a record it writes could at most cause a superfluous request, which the owner's ✅ still gates.
- **Without `MODULE_VERSION`** (a local module source, such as the template's own stack, or no module manifest): the apply cannot be seen; after the plan request the message says so (with `dev-ops publish dev-worker` when the image changed) and the flow lets the release go.
- Its log (`/aws/lambda/<prefix>-oncall-schedule`) says what each run found and did.

Rights of the scheduler role for it (`modules/stack/oncall_schedule.tf`): `lambda:InvokeFunction` on dev-ops, `secretsmanager:GetSecretValue` on the on-call secret, get / put / delete of `state/template-update.json` (no list: a missing record reads as AccessDenied, and the first write is `If-None-Match`), `ecr:DescribeImages` on the `dev-worker` repository. All inside the permissions boundary and none of them gate addresses: a project gets them through a gated plan with ✅ Apply.
