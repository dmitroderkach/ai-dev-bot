# Changelog

All notable changes to this template are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html): for consumers of `modules/stack`, a major version means a change they must act on (a new required input, a renamed resource without a `moved` block, a gate change that needs a local apply).

## [Unreleased]

## [1.0.0] - 2026-12-05

The first major version: the dev worker and the fast lane rewritten in TypeScript with dependency injection and one client per external service, with the behaviour kept (proved by process-level integration tests recorded from the old code). No gate change.

### What a project on the module does

1. Move the module source to `?ref=v1.0.0` (with template updates on, the bump PR does it).
2. `dev-ops publish dev-worker` → ✅: the worker image from the template at v1.0.0 (with `template_repository` set it is built from the template); image-publish then sends the plan request itself.
3. `dev-ops plan` → ✅: the new metric filter `<prefix>-dev-worker-errors` is added (`error_metric_filter_enabled`, default true) and the fast lane moves to the new image.

Nothing else: no input removed or renamed, no resource replaced, the image keeps its entry points (`/entrypoint.sh`, the fast lane's `/opt/dev-worker/fast-lane.mjs`, `/usr/local/bin/{schedule,dev-ops,github-app-token,github-token,gh}`), state in the bucket keeps its format.

### Changed

- **`scripts/dev-worker` is a TypeScript project** (strict, `moduleResolution: bundler`, esbuild bundles per process root in `dist/`; the image carries the compiled JavaScript only): `src/core/` (Config, Logger, HttpClient, FailureReporter, BestEffort, Metrics), `src/clients/` (one class per external service: Telegram, the state bucket, SQS, Lambda, Secrets Manager, Transcribe, CloudWatch Logs, Google auth / Gemini speech / TTS / Pub/Sub, GitHub with App tokens, `gh`, dev-ops, geocoding, the Claude SDK), `src/services/` and `src/commands/` (the chat both lanes share), `src/lanes/worker/`, `src/lanes/fast-lane/`, `src/cli/`. A small DI container (the userscript's) with one composition root per process. docs/DEV_WORKER.md, "Code layout"; docs/ARCHITECTURE_DECISIONS.md, decision 5.
- **Failures are never quiet**: a client retries what is retryable and throws a typed error after the last attempt (`telegram.mjs` never threw before); each call is critical (one folded `⚠️ Не вдалося: …` line in the chat, an ERROR log line, the `DevWorker/Errors` metric) or best effort (log and metric; one "degraded" line when it keeps failing: 5 times in 10 minutes). ESLint forbids swallowed errors in every script; CI forbids copy-paste in `src/` (jscpd).
- Small behaviour changes that came with it (the integration test fixtures are unchanged): the pinned status is not redrawn while a button press or a voice transcription is handled (a race the tests exposed); an asynchronous Lambda invoke counts as sent only on HTTP 202; a control message that stops a background task must carry a valid task id; a failure while handling one message of the Claude stream is reported and the session goes on (it restarted the session before); `/context` shows what it has when the usage call fails; the worker reads and writes its own state through the AWS SDK (Claude's files still through the AWS CLI as Claude's user); logs are JSON lines.
- The on-call and Claude Code update jobs build the scripts first and send through the bundled CLIs (`dist/cli/oncall-telegram-send.js`, `claude-update-report.js`, `claude-update-request-merge.js`, `anthropic-proxy.js`, `fast-lane-smoke.js`); the Claude Code update's worker end to end (`worker-e2e.sh`) runs the bundled worker on the integration test fakes with the real Claude.
- README: for people new to the template (what it is, who it is for, what to use it for, how it works in short, getting started), with a short workflow diagram (`docs/images/workflow.png`) in place of the trust tiers diagram, which stays in the workflow overview and DEV_WORKER.md.
- The workflows that use the CI role (`oncall.yml`, `dev-worker-publish.yml`) skip with a notice when the repository variable `AWS_CI_ROLE_ARN` is not set (a copy of the template without a stack) instead of failing.

### Added

- Integration tests (`scripts/dev-worker/tests/`, `npm run test:integration`): each lane as a real process against fakes of Telegram, AWS, Google, GitHub and a scripted Claude; 23 scenarios recorded from the code before the refactor and replayed against it.
- `error_metric_filter_enabled` (default true): a log metric filter that turns the ECS worker's failure lines into `DevWorker/Errors` (the fast lane's Lambda extracts the same metric by itself). Alarms on it need `cloudwatch:PutMetricAlarm` and SNS in the gated apply's policy: a gate change, in a later release.

### Removed

- The JavaScript modules of the worker and the fast lane (`worker.mjs`, `fast-lane-*.mjs`, `telegram.mjs`, `voice.mjs`, …) and their `node:test` suites (ported to Vitest with their expectations); `scripts/oncall/telegram-send.mjs`, `scripts/claude-update/report.mjs` and `request-merge.mjs` (now bundled CLIs). `fast-lane.mjs` stays as the Lambda's one-line entry shim; `setup-telegram.mjs` stays plain JavaScript (the gate's telegram-setup runs it from a clone without a build).

### Fixed

- `/agents` lists a subagent resumed with SendMessage after it finished (it said "Субагентів зараз немає" while the subagent ran, before the refactor too). The resumed run's start carries SendMessage's tool call, whose result comes at once and was taken as the subagent's end; a late notice of the earlier run ended it as well. Now only a first start in the foreground ends with its tool result, notices of an earlier run are ignored, and the SDK's live background tasks (`background_tasks_changed`) list a running subagent even without its start event. Integration test `agents-resumed`.
- No raw technical text in the chat: every worker line that carried an error's text (a failed turn, a failed `/compact`, a session restart or crash, a failed start, the per-message boundary, a refused mode / model / effort, a background task stop, an attachment download) now gives a short cause in plain words (`ownerReason`, `scripts/dev-worker/src/utils/OwnerErrorText.ts`: timeout, connection, rate limit, overloaded, unavailable, access, not found, disk, context; otherwise an internal error) with a pointer to the logs, and logs the raw error. dev-bot's own lines (a gate file) follow in the next gate release.
- A turn stopped with `/stop` ends with `⏹ Зупинено за …` on its progress line and nothing else. It ended as an error before (`⚠️ Завершено з помилкою` and the SDK's internal error text in the chat: `(error_during_execution)`, now `[ede_diagnostic] result_type=user …`), before the refactor too. The integration fake's interrupted turn carries that error, as Claude Code's does.
- One chat line per hand-over: `/stop` and the worker's `/compact` sent from the fast lane showed the hand-over twice (the fast lane's "⏹ / 🗜 Передав робочому воркеру" and dev-bot's "🛠 Передано робочому воркеру"; "🗜 Піднімаю робочий воркер" with dev-bot's "🛠 Довга задача: піднімаю робочий воркер…"), as before the refactor. The fast lane no longer sends its own line; dev-bot's stays (a failed hand-over is still reported). The `/background` stop button keeps the fast lane's line: dev-bot says nothing for a control message.
- On-call reports: both lanes looked for them in youtube-pip's `e2e-manual.yml` (hard-coded since the move), which a project on the template does not have; the lookup failed with 404, silently before and as a "degraded" chat line under the new failure policy. They now read `ONCALL_WORKFLOW`, which the module sets from `oncall_workflow` (empty when `oncall_enabled` is off: no lookups, and the fast lane's on-call tool says there is no on-call). The worker's task definition and the fast lane's environment get the variable (a gated plan, no local apply).

## [0.2.0] - 2026-12-05

### Added

- **Candidate test path** (`modules/stack/candidate.tf`, docs/DEV_WORKER.md "Candidate test"): `dev-ops test dev-worker <tag>` asks the owner to try a candidate image (`dev-ops build dev-worker <branch>`) on the worker and the fast lane before the merge.
  - On ✅ dev-bot starts the new executor **image-candidate** (CodeBuild, started by dev-bot only). It copies exactly the approved digests into the new protected repository `<prefix>-dev-worker-candidate`, checks the copies, moves the new candidate fast lane function (`<prefix>-fast-lane-candidate`, with its own queue) to the approved Lambda digest and writes the candidate mode record into the ops bucket (`gate/candidate.json`).
  - While it is on, worker starts use the new candidate task definition (`<prefix>-dev-worker-candidate`), after dev-bot checks that the protected `candidate` tag still has the recorded digest; the fast lane's messages go to the candidate function; the pinned status shows 🧪. It ends on `/down` or after an hour without a worker.
  - Nothing a role outside the gate can write decides what runs: not the record (ops bucket), not a tag in the candidates repository (image-build runs branch code and can push any tag there).

### Changed

- **Gate change** (every consumer applies it locally):
  - dev-bot may run the candidate task definition, start image-candidate, invoke the candidate fast lane and send to its queue, read / write / delete `gate/candidate.json` in the ops bucket and describe images in the protected repository. It has no rights on the candidates repository.
  - dev-ops may describe images in the candidates repository.
  - The worker's task role explicitly denies writing the ops bucket and `state/candidate.json`.
  - The fast lane's role also covers the candidate function's log group and queue.
  - The permissions boundary denies passing the new image-candidate role, like the other gate roles.
- The worker's container definition moved into a local (`local.dev_worker_container_definition`) shared with the candidate task definition; the worker's task definition does not change.
- `modules/stack/candidate.tf` counts as a gate file in template update PRs.

## [0.1.5] - 2026-12-05

### Changed

- **Gate change** (every consumer applies it locally: `dev_ops.py` and the dev-ops Lambda's environment): a merge request marks `modules/` ⚠️ (the stack, the gate and its Lambdas: the template's own code was not marked) and no longer marks youtube-pip's `vite.config.ts` by default. A project that wants it back sets `merge_sensitive_paths = ["vite.config.ts"]`.
- Docs: the trust tiers and Claude token diagrams show the template (the scheduler Lambda, the automation App and GitHub-hosted runners with OIDC instead of youtube-pip's runner App and Fargate runners; the release branch only with a release asset) and are re-rendered from their sources; the `dev-ops release` row is generic (the release asset and its branch are optional).

### Fixed

- Docs (`docs/SETUP.md`, the `oncall_secret_name` description): `<project>-oncall` also needs `google_tts_api_key` (the fast lane reads its voice key there, not from `<project>-dev-worker`) and `github_read_token` (without it the fast lane's code search gets 401). Found by the template's own first setup.
- **Gate change**: a gated apply of a root configuration whose module is a local path outside it (the template's own stack, `source = "../modules/stack"`) failed with "Unreadable module directory": the plan bundle held only the root directory. tf-plan now carries such a module in the bundle (`.gate-module`) and tf-apply puts it back at its path; a module fetched by `terraform init` (every project pinned to a tag) is bundled as before.

### Added

- `merge_sensitive_paths`: the project's own paths a merge request marks ⚠️, in addition to the template's defaults.

## [0.1.4] - 2026-12-05

### Changed

- **Template updates are opened by the project's scheduler Lambda** (docs/TEMPLATE_UPDATES.md): with `template_update_enabled = true` the Lambda that already holds the automation App's key checks the template's published releases and opens or updates the bump PR through the GitHub API (one PR from `template-update`; nothing pushed while it already shows the newest release; a PR closed without a merge is not reopened for that release). No workflow, GitHub-hosted runner, OIDC role or extra token. Needs `template_repository`; the automation App needs Contents and Pull requests: write.
- The scheduler Lambda's timeout is 60 s (was 30) and it gets `TEMPLATE_REPOSITORY` / `TEMPLATE_UPDATE_FILES`. No gate change: a gated plan applies it.

### Added

- `.github/workflows/release.yml` (the template repository itself): a version tag (from `dev-ops release` or the owner) gets its published GitHub Release with the CHANGELOG section as notes, so the gated release is the publish step that reaches the subscribed projects.
- `template_update_files`: the project files whose template pins the PR moves (default: `template_source_file`); links to the template's docs at `tree|blob/vX.Y.Z` move with the module source.

### Removed

- The reusable workflow `.github/workflows/template-update.yml`, `scripts/template-update/` and the example caller `examples/project/.github/workflows/template-update.yml`, and the input `template_update_workflow`: a project that set it removes it, and deletes its copy of the caller workflow (it would call a workflow the next versions no longer have).

## [0.1.3] - 2026-12-05

### Fixed

- The worker's security group (`create_network = true`) could not be created: EC2 rejects the apostrophe its description had.

## [0.1.2] - 2026-12-05

### Added

- `trusted_github_logins`: the exact GitHub logins (the owner and the project's Apps, `<slug>[bot]`) whose PR text and workflow runs the worker and the fast lane take as the project's own (`TRUSTED_GITHUB_LOGINS` of both). Set it when the project's Apps are not named `<project_name>-dev-worker`, `-automation` and `-gate`: the default list would otherwise trust a name that nobody registered and miss the real App. No gate change: the worker's task definition and the fast lane's environment only.

## [0.1.1] - 2026-12-05

### Fixed

- The Lambda deps layer is no longer replaced when only the zip's path changes (a project consuming the module keeps it under `.terraform/modules`): `ignore_changes = [filename]`, a new version only when the content changes.

### Added

- `claude_code_update_paused`: keep the weekly Claude Code update schedule without firing it (state `DISABLED`), for a project that now gets Claude Code updates from the template's releases.

## [0.1.0] - 2026-12-05

### Added

- The Terraform module `modules/stack`: the dev worker (ECS Fargate task, image repository, state bucket), dev-bot, the fast lane, the gate (dev-ops, github-gate, the plan / apply CodeBuild projects with their scripts embedded), the scheduler Lambda for the on-call and Claude Code updates, the GitHub OIDC CI role, the project permissions boundary and budget; seams for an existing network and existing resources.
- `examples/project`: a root configuration that calls the module.
- The dev worker and fast lane code (`scripts/dev-worker`), the Claude Code update job (`scripts/claude-update`) and the generic on-call frame (`scripts/oncall`, `oncall.yml`), with project names taken from the environment.
- Docs: setup, the dev worker, the AI development workflow, the on-call, architecture decisions.
- CI on GitHub-hosted runners: `lint`, `node-tests`, `python-tests`, `terraform`; the worker image build and the on-call isolation check.
- Template updates (`docs/TEMPLATE_UPDATES.md`): publishing a release of the template notifies the subscribed projects. The reusable workflow `template-update.yml` and `scripts/template-update/` open one PR in a project that moves its template pins to the newest published release (drafts, pre-releases and bare tags are ignored; gate changes are flagged); module inputs `template_update_enabled` (default false), `template_update_schedule` (default hourly), `template_update_workflow`; `template_repository` / `template_source_file` make the gate build the worker image and run telegram-setup from the template at the pinned version.
- The Claude Code update runs in the template itself without a stack (GitHub's weekly schedule, repository secrets `CLAUDE_CODE_OAUTH_TOKEN`, `UPDATE_PR_TOKEN`, optional Telegram); with a stack it keeps the OIDC path and the merge request through the gate.

[Unreleased]: https://github.com/dmitroderkach/ai-dev-bot/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.2.0...v1.0.0
[0.2.0]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.5...v0.2.0
[0.1.5]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dmitroderkach/ai-dev-bot/releases/tag/v0.1.0
