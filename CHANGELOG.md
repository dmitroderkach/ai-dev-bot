# Changelog

All notable changes to this template are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html): for consumers of `modules/stack`, a major version means a change they must act on (a new required input, a renamed resource without a `moved` block, a gate change that needs a local apply).

## [Unreleased]

## [1.0.0] - 2026-12-05

The first major version: the dev worker and the fast lane rewritten in TypeScript with dependency injection and one client per external service, with the behaviour kept (proved by process-level integration tests recorded from the old code); every script is TypeScript; the gate's Lambdas get shared clients, alarms reach the chat, and a template release is walked to the end from Telegram. **Gate: the owner applies locally.**

### Upgrading to 1.0.0

1. Move the module source to `?ref=v1.0.0` (with template updates on, the update PR does it; from 1.0.0 on the scheduler also tells the chat and asks for each step).
2. Inputs. New, all with defaults: `alarms_enabled` (true), `error_metric_filter_enabled` (true), `github_oidc_subject_prefix` (empty: the legacy subject only), `template_update_prereleases` (false). Changed defaults: `claude_code_update_enabled` is false (it was true: a project that left it unset loses the weekly Claude Code update schedule on the apply, as intended: new Claude Code pins come with the template's releases); `transcribe_language` is empty (it was `uk-UA`: each chat language's own code, so a Ukrainian chat transcribes as before; set it only for a regional variant such as `en-GB`). No input removed or renamed.
3. If the repository's GitHub OIDC subject is the immutable form (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub` shows `use_immutable_subject: true`), set `github_oidc_subject_prefix` to its `sub_claim_prefix` (docs/SETUP.md, step 4): without it every workflow that uses the CI role fails at AssumeRoleWithWebIdentity. With it set, the CI role trusts only that subject (not the legacy `repo:<owner>/<repo>` one any more).
4. **Local apply** from the project repository's root (the gate changes: dev-bot and its Function URL grant, dev-ops, the scheduler, the gated apply's policies and the permissions boundary, the CI role (it may now read `state/settings.json`, the chat language), the gate's CodeBuild projects and their bundle): `git checkout main && git pull`, `terraform -chdir=terraform init`, `bash terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh`, `terraform -chdir=terraform plan -out=tfplan`, `terraform -chdir=terraform apply tfplan`. It adds the error metric filter, the alarms and their topic, replaces dev-bot's public `lambda:InvokeFunction` statement with one limited to Function URL calls (an `aws_cloudcontrolapi_resource`: the applying identity needs Cloud Control, `cloudformation:CreateResource` / `GetResource` / `DeleteResource` / `GetResourceRequestStatus`, which an administrator has), replaces the worker's task definitions (new environment), and updates dev-bot, dev-ops, the fast lane and the scheduler.
5. `dev-ops publish dev-worker` → ✅: the worker image from the template at v1.0.0; image-publish then sends the plan request (a clean plan after the local apply, apart from the fast lane's new image). Candidates built before 1.0.0 cannot be tested: build them again.
6. `dev-ops telegram` → ✅ once: the bot's default (English) command menu from the new setup bundle.
7. The chat switches to **English** on upgrade (the settings have no `shared.language` yet): `/language uk` (or `pl`) brings the chat language back, with the chat's command menu, the gate's lines and the reports of v1.0.0's on-call workflow (it reads the same setting; there is no repository variable for it).
8. A project whose CI runs only on pull requests (no check runs on main's commits) needs nothing new: dev-ops counts the green checks of the PR merged as main's head, when that PR was up to date with main. Merge PRs only when they are not behind main (a PR merged behind main leaves main untested: `publish`, `plan`, `telegram` and `release` refuse until the next up-to-date merge, or add a `push` trigger on main to the CI).
9. Rulesets (optional, docs/SETUP.md step 9): a project that tags release candidates excludes `refs/tags/v*-rc.*` from its version tag ruleset and gives them their own (update and deletion blocked); a branch ruleset blocking the creation of `refs/heads/v*`.

The update PR moves only the pins: a repository created from the template keeps its own copies of the template's workflows and scripts (`oncall.yml` and `scripts/oncall/` of 0.x keep working, their reports in the language they were written in); take v1.0.0's by hand when wanted (its `oncall.yml` builds the CLIs of `scripts/dev-worker` and follows `/language`). The image keeps its entry points (`/entrypoint.sh`, the fast lane's `/opt/dev-worker/fast-lane.mjs`, `/usr/local/bin/{schedule,dev-ops,github-app-token,github-token,gh}`); state in the bucket keeps its format (new records: `state/template-update.json`, the candidate record's `started`, `state/alarms/*`); `ONCALL_WORKFLOW` comes from the module (`oncall_workflow`), nothing to set.

### Changed

- **`scripts/dev-worker` is a TypeScript project** (strict, `moduleResolution: bundler`, esbuild bundles per process root in `dist/`; the image carries the compiled JavaScript only): `src/core/` (Config, Logger, HttpClient, FailureReporter, BestEffort, Metrics), `src/clients/` (one class per external service: Telegram, the state bucket, SQS, Lambda, Secrets Manager, Transcribe, CloudWatch Logs, Google auth / Gemini speech / TTS / Pub/Sub, GitHub with App tokens, `gh`, dev-ops, geocoding, the Claude SDK), `src/services/` and `src/commands/` (the chat both lanes share), `src/lanes/worker/`, `src/lanes/fast-lane/`, `src/cli/`. A small DI container (the userscript's) with one composition root per process. docs/DEV_WORKER.md, "Code layout"; docs/ARCHITECTURE_DECISIONS.md, decision 5.
- **Failures are never quiet**: a client retries what is retryable and throws a typed error after the last attempt (`telegram.mjs` never threw before); each call is critical (one folded `⚠️ Не вдалося: …` line in the chat, an ERROR log line, the `DevWorker/Errors` metric) or best effort (log and metric; one "degraded" line when it keeps failing: 5 times in 10 minutes). ESLint forbids swallowed errors in every script; CI forbids copy-paste in `src/` (jscpd).
- Small behaviour changes that came with it (the integration test fixtures are unchanged): the pinned status is not redrawn while a button press or a voice transcription is handled (a race the tests exposed); an asynchronous Lambda invoke counts as sent only on HTTP 202; a control message that stops a background task must carry a valid task id; a failure while handling one message of the Claude stream is reported and the session goes on (it restarted the session before); `/context` shows what it has when the usage call fails; the worker reads and writes its own state through the AWS SDK (Claude's files still through the AWS CLI as Claude's user); logs are JSON lines.
- The on-call and Claude Code update jobs build the scripts first and send through the bundled CLIs (`dist/cli/oncall-telegram-send.js`, `claude-update-report.js`, `claude-update-request-merge.js`, `anthropic-proxy.js`, `fast-lane-smoke.js`); the Claude Code update's worker end to end (`worker-e2e.sh`) runs the bundled worker on the integration test fakes with the real Claude.
- README: for people new to the template (what it is, who it is for, what to use it for, how it works in short, getting started), with a short workflow diagram (`docs/images/workflow.png`) in place of the trust tiers diagram, which stays in the workflow overview and DEV_WORKER.md.
- The Claude Code update is internal to the template: `claude-code-update.yml` runs only in the template repository (a copy skips with a notice) and `claude_code_update_enabled` now defaults to false (a project with it on loses the schedule on the next apply: it gets new pins with the template update).
- The workflows that use the CI role (`oncall.yml`, `dev-worker-publish.yml`) skip with a notice when the repository variable `AWS_CI_ROLE_ARN` is not set (a copy of the template without a stack) instead of failing.

- **Every script is TypeScript**: the on-call (`oncall-s3-put`, `oncall-scrub-secrets`), the Claude Code update (`aws-invoke`, `claude-update-versions`, `claude-update-open-pr`), `sdk-smoke` and `setup-telegram` are bundled CLIs (`scripts/dev-worker/dist/cli/`) on the shared clients. Kept as `.mjs`: `build.mjs` (runs before anything is compiled), `fast-lane.mjs` (the Lambda's entry shim) and the integration test fakes Node loads into the lane process under test. Gate: telegram-setup runs the committed, self-contained bundle `scripts/dev-worker/release/setup-telegram.mjs` (every dependency inlined, `npm --prefix scripts/dev-worker run build:setup`; CI fails when it is not the build of `src/`) with plain `node`: no `npm ci` or build next to the bot token and the webhook secret.

- **Gate requests only after green checks** (gate): dev-ops `publish`, `release`, `plan`, `telegram` and `test` refuse, sending nothing to the owner, until every check run of the exact commit has finished green (main's head; for `test` the commit the candidate was built from, which `build` now resolves, has image-build check out exactly and records in the ops bucket, `candidates/<tag>.json`), as `merge` already did for the PR head; a main commit with no check runs of its own (CI only on pull requests) counts the checks of the PR merged as exactly that commit, read again, when that PR was up to date with main (same tree; merged behind main it is refused as untested, pushed without a PR it has none); scheduled and dispatched workflow runs and `dev-worker-publish.yml` itself do not count. tf-plan plans only the commit dev-ops judged (`COMMIT`); image-publish waits up to 15 minutes for main's checks before its plan request; `dev-worker-publish.yml` waits for the commit's other checks and fails with a notice on a red one; the template update flow waits silently. Candidates built before 1.0.0 cannot be tested: build them again.
- **The permissions boundary is compact** (gate): the same allows and denies in 13 statements instead of 20 (unconditional denies of different resource types share a statement, which denies nothing more: an action only ever applies to resources of its own type; the read-only exceptions of the CodeBuild projects, the ops bucket and the two secrets are one statement; two action lists use wildcards that match exactly the actions they replace). IAM users, groups, their keys and identity providers lose their explicit deny: no Allow of the boundary reaches them, and the new `modules/stack/tests/boundary_size.tftest.hcl` (CI `terraform` job) keeps it so. For `ai-dev-bot` it is 4768 characters (was 5895, IAM's limit 6144): a project name of about 40 characters fits (the test checks 30: 5608).
- **image-build runs one build at a time** (gate, `concurrent_build_limit = 1`): `dev-ops build` while one runs starts and records nothing and answers in plain words, in the chat language, that a build is already running.
- **tf-plan's report of a plan that touches the gate names the local apply commands** (gate bundle): `git checkout main && git pull`, `terraform init`, the module's `build-layer.sh`, `plan -out`, `apply`, from the project repository's root, as the template update's merged message does (one helper in `gate_messages.py` for both).
- The worker's permission prompt names a file once: the path line is left out when Claude Code's title or description of the prompt already names it.

- **Chat language** (`/language`, English, Ukrainian and Polish today, **English by default**; generic: a new language is its two catalogues and one registry entry, docs/DEV_WORKER.md "Adding a chat language"): every chat text of the worker, the fast lane, dev-bot, dev-ops, the scheduler and the gate's builds comes from message catalogues (`scripts/dev-worker/src/i18n/<code>`, `modules/stack/lambda/gate_messages.py`), the supported set from one registry (`scripts/dev-worker/src/constants/i18n.ts`; the gate: the keys of `MESSAGES`); the setting is `shared.language` in `state/settings.json`, live for a running worker; Claude, the voice note, speech output and input follow it; the gate's builds get it as `GATE_LANGUAGE`; the on-call and Claude Code update jobs read the same file with the CI role (`s3:GetObject` on exactly `state/settings.json`; no file or key: English; any other failed read fails the job, never another language silently; the template without a stack: English). One source: no repository variable for it. The bot's menu in every chat language. The module input `transcribe_language` defaults to empty (each language's own code; it was `uk-UA`, the Ukrainian code anyway).
- **The bot's menu follows `/language`, not the Telegram app's language**: a `/language` change (either lane) sets the owner chat's menu in that language (`setMyCommands` with a chat scope, best effort); `setup-telegram` sets only the default English menu, the fallback of a chat that never set `/language` (no `language_code` menus any more). After the upgrade, `dev-ops telegram` once and `/language` once set the new menus.

### Added

- **Polish** as a chat language (`/language pl`): its catalogue for both lanes (`scripts/dev-worker/src/i18n/pl/`), its registry entry (locale, TTS and Transcribe `pl-PL`) and its gate catalogue (`PL` in `gate_messages.py`).
- Integration tests (`scripts/dev-worker/tests/`, `npm run test:integration`): each lane as a real process against fakes of Telegram, AWS (Transcribe included), Google, GitHub, Open-Meteo's geocoder and a scripted Claude; 23 scenarios recorded from the code before the refactor and replayed against it, and scenarios of what was only tested live before: the AWS Transcribe fallback of a voice message (Gemini overloaded after its retry, or a runaway transcript), on-call reports reaching both lanes' notes, `/timezone <city>` with the geocoder's places as buttons, the worker's periodic save of a long turn (the session in the bucket without a SIGTERM), the plan limit (the refused turn, the limit line, the status, the next message held back) and an API 429 with its retry button.
- `error_metric_filter_enabled` (default true): a log metric filter that turns the ECS worker's failure lines into `DevWorker/Errors` (the fast lane's Lambda extracts the same metric by itself). Alarms on it need `cloudwatch:PutMetricAlarm` and SNS in the gated apply's policy: a gate change, in a later release.

- **Alarms** (`alarms.tf`, `alarms_enabled`): the worker's and the fast lane's `DevWorker/Errors` (dimensions `Project` = the name prefix, `Process` = worker / fast-lane) and the Lambda errors of dev-bot, dev-ops and the fast lane, through an SNS topic to dev-bot, which says one plain-words line per state change after checking the alarm itself. The gated apply may manage the project's alarms and topics.
- **Template updates walked to the end from Telegram**: the scheduler's `template_update` is a stepper (`state/template-update.json`): a new release opens / updates the PR and tells the chat (gate change, new image); green checks ask for the merge; once merged, a plan request (with the local-apply commands for a gate change); once applied, a publish request when image files changed; a closing message. It only sends dev-ops requests (the owner's ✅ as always), once per step, an expired one again at most daily. New scheduler rights: invoke dev-ops, read the on-call secret (the bot token), its state record, describe the worker image (a gated plan, not a gate address). docs/TEMPLATE_UPDATES.md.
- **Pre-releases**: the template tags `vX.Y.Z-rc.N` on main (the tag ruleset leaves their creation to the worker); `release.yml` publishes them as GitHub pre-releases (refused when the commit is not on main); projects opt in with `template_update_prereleases`, which offers an rc only when the template's main contains it; the gate builds and plans any pin only then.
- `gate_common.py`: the gate Lambdas' shared Telegram client (timeout, bounded retry, typed error without the token), S3 state store and plain-words error causes; the dev-bot, dev-ops and scheduler zips carry it.

### Security

Fixes of an independent security review of this release (all gate changes, in the local apply above):

- **dev-bot can no longer be invoked by other AWS accounts.** The public `lambda:InvokeFunction` grant a Function URL needs now holds only for calls through the URL (`lambda:InvokedViaFunctionUrl`). The AWS provider 5.x cannot set that condition on `aws_lambda_permission`, so the statement is `aws_cloudcontrolapi_resource.dev_bot_function_invoke_via_url` (CloudFormation's `AWS::Lambda::Permission` with `InvokedViaFunctionUrl`, its published schema in `modules/stack/schemas/`, so a plan needs no `cloudformation:DescribeType`); `project_read` gets `cloudformation:GetResource` to refresh it (Cloud Control reads with the caller's own `lambda:GetPolicy`). The fast lane invokes dev-bot through its identity policy; the alarm topic and EventBridge keep their own statements.
- dev-bot trusts no event text: a STOPPED event only names the task, and what is said comes from ECS's `DescribeTasks` (the exit code only when it is a number); an alarm notification is said only when its `StateChangeTime` is the alarm's own `StateUpdatedTimestamp`, the state came from an evaluation (`StateReasonData`), and a once-only marker (`state/alarms/<alarm>@<time>`, If-None-Match) was written first, so a replay says nothing. dev-bot may write `state/alarms/*`.
- The gate runs nothing from a module commit that is not on its repository's main: tf-plan and tf-apply check the module `terraform init` fetched (`gate/module-on-main.sh`, before `build-layer.sh` and the apply; fails closed), and the image and telegram-setup builds fetch the template's tag explicitly (`refs/tags/<tag>`, never a branch of the same name), check it out detached and build it only when the template's `refs/heads/main` contains it, for every version (final ones too).
- The gated apply's alarms may only notify the project's SNS topics (`cloudwatch:AlarmActions`, also denied in the permissions boundary for metric and composite alarms), and its SNS subscriptions only deliver to the project's Lambdas (`sns:Protocol` = lambda, `sns:Endpoint`). The boundary's `iam:PassRole` deny names the gate's roles by prefix (shorter, same roles).
- The CI role and its policy are gate addresses (tf-plan offers no ✅ Apply for a plan that changes them), and with `github_oidc_subject_prefix` set the role trusts only that subject.
- `gate_common.TelegramApi` refuses a token not in the Bot API format (`<bot id>:<secret>`) before any request, and every failure of the HTTP call is a `TelegramError` without the URL or the token.
- The candidate record is rewritten conditionally (the ETag read), once more over a fresh read on a conflict; a record removed meanwhile stays removed.
- Template updates: the scheduler reuses an open `template-update` PR only when its head is the pins-only commit on top of the default branch, otherwise it rebuilds the branch from the default branch in the same PR; a pre-release's tag commit is recorded when its PR is offered (`tag_sha`) and checked again (same commit, on the template's main) before every step: a moved tag, or one off main, stops the flow and tells the owner; release notes in the project's PR are quoted as data, with HTML escaped and at most 3000 characters per release.
- telegram-setup runs a committed, self-contained bundle (see Changed): no npm tree is installed next to the bot's secrets.
- Repository settings the template's owner sets by hand (docs/TEMPLATE_UPDATES.md): a tag ruleset on `refs/tags/v*-rc.*` that blocks update and deletion (creation stays allowed), and a branch ruleset that blocks creating `refs/heads/v*`.

Not a gate change: `npm audit` is clean in both packages; `cross-spawn` (under the Agent SDK's MCP client) is 7.1.2 in `scripts/dev-worker/package-lock.json`, past three advisories that concern Windows only (the image is Linux).

### Removed

- The JavaScript modules of the worker and the fast lane (`worker.mjs`, `fast-lane-*.mjs`, `telegram.mjs`, `voice.mjs`, …) and their `node:test` suites (ported to Vitest with their expectations); `scripts/oncall/telegram-send.mjs`, `scripts/claude-update/report.mjs` and `request-merge.mjs` (now bundled CLIs). `fast-lane.mjs` stays as the Lambda's one-line entry shim; the gate's telegram-setup runs the committed bundle `scripts/dev-worker/release/setup-telegram.mjs` (no install, no build).

### Fixed

- A chat language change reaches Claude at once: after `/language pl` while the worker was busy, its next answer was still in the previous language (the owner, 2026-12-06), since the note rode only on the next owner message and a turn no owner message started (a background task's or a subagent's notification, the rest of the running turn) never got it. The worker now sends it to the live session (`priority: 'next'` during a turn, a quiet turn with no chat output when idle), the fast lane at its running turn's next step; the fast lane's `hand_over` task (shown in the chat) and `stop_worker` reason are written in the chat language. Unit test `LanguageNote`, integration tests `language-control` (worker) and `language-switch` (fast lane).
- `/agents` lists a subagent resumed with SendMessage after it finished (it said "Субагентів зараз немає" while the subagent ran, before the refactor too). The resumed run's start carries SendMessage's tool call, whose result comes at once and was taken as the subagent's end; a late notice of the earlier run ended it as well. Now only a first start in the foreground ends with its tool result, notices of an earlier run are ignored, and the SDK's live background tasks (`background_tasks_changed`) list a running subagent even without its start event. Integration test `agents-resumed`.
- No raw technical text in the chat: every worker line that carried an error's text (a failed turn, a failed `/compact`, a session restart or crash, a failed start, the per-message boundary, a refused mode / model / effort, a background task stop, an attachment download) now gives a short cause in plain words (`ownerReason`, `scripts/dev-worker/src/utils/OwnerErrorText.ts`: timeout, connection, rate limit, overloaded, unavailable, access, not found, disk, context; otherwise an internal error) with a pointer to the logs, and logs the raw error. dev-bot's own lines (a gate file) follow in the next gate release.
- A turn stopped with `/stop` ends with `⏹ Зупинено за …` on its progress line and nothing else. It ended as an error before (`⚠️ Завершено з помилкою` and the SDK's internal error text in the chat: `(error_during_execution)`, now `[ede_diagnostic] result_type=user …`), before the refactor too. The integration fake's interrupted turn carries that error, as Claude Code's does. `/stop` also no longer stops the background subagents and workflows (Claude Code's interrupt killed them with the turn, before the refactor too): the worker declares that it stops background tasks one by one (the Agent SDK's `perTaskStopAffordance`; `/background`'s stop buttons), so the interrupt ends only the turn; an integration scenario checks it.
- One chat line per hand-over: `/stop` and the worker's `/compact` sent from the fast lane showed the hand-over twice (the fast lane's "⏹ / 🗜 Передав робочому воркеру" and dev-bot's "🛠 Передано робочому воркеру"; "🗜 Піднімаю робочий воркер" with dev-bot's "🛠 Довга задача: піднімаю робочий воркер…"), as before the refactor. The fast lane no longer sends its own line; dev-bot's stays (a failed hand-over is still reported). The `/background` stop button keeps the fast lane's line: dev-bot says nothing for a control message.
- On-call reports: both lanes looked for them in youtube-pip's `e2e-manual.yml` (hard-coded since the move), which a project on the template does not have; the lookup failed with 404, silently before and as a "degraded" chat line under the new failure policy. They now read `ONCALL_WORKFLOW`, which the module sets from `oncall_workflow` (empty when `oncall_enabled` is off: no lookups, and the fast lane's on-call tool says there is no on-call). The worker's task definition and the fast lane's environment get the variable (a gated plan, no local apply).

- Candidate mode: `/down` ended it even before a candidate worker ran, so ✅ → `/down` → `/up` lost it; it now ends only after a candidate started, and the ✅ reply says what happens.
- dev-bot's chat lines no longer carry raw errors or ECS reasons (plain words; the raw text in the log).
- A Telegram checklist, poll, venue / location, contact or dice (and a reply to one) reaches the worker as text instead of "unsupported type"; commands are read only from a message's own text.
- A change of the worker's environment no longer touches dev-bot (its task definition ARNs are built from names), so it stays a gated plan with ✅ Apply.
- No zombie processes in the worker's container: the image runs `tini` as PID 1 (`ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]`), which forwards ECS StopTask's SIGTERM to the worker (the session save on `/down` unchanged) and reaps orphaned processes; Node as PID 1 left them as zombies (14 on a long-running worker). The fast lane Lambda keeps its own entry point (`image_config`). `dev-worker-image.yml` checks that PID 1 is tini and forwards SIGTERM. Not a gate change: `dev-ops publish dev-worker` ships it.
- The CI role can trust GitHub's immutable OIDC subject (`github_oidc_subject_prefix`, an exact string, no wildcards): then only that one.
- **Gate change** (every consumer applies it locally): the local apply of the gate failed with `InvalidInputException: Max buildspec length is 25600` for tf-plan, tf-apply and github-gate (the chat phrases, embedded into every buildspec, made them about 38000 characters) and left the worker's task definitions deregistered. The gate's files (`gate/*.sh`, `gate/report.py`, `codebuild/github_gate.py`, `lambda/gate_messages.py`) are now one zip in the ops bucket under its sha256 (`gate-bundle/<sha256>.zip`), which each buildspec downloads and checks against the sha256 of the owner's apply before running anything (`s3:GetObject` on `gate-bundle/*` for the six gate builds; the bucket's two-week expiry is now per prefix and spares it); every buildspec is under 3600 characters, and CI checks each stays under 12000 (`terraform test`, `modules/stack/tests/`). The worker's task definitions are replaced create-before-destroy, so a failed apply keeps the previous revision.
- telegram-setup failed silently (`| tee` hid the exit code) and looked up the on-call secret under a wrong name without `PROJECT_NAME`; it now gets the secret names and fails on a failed setup.

- dev-bot no longer reports an alarm's OK unless it was in ALARM (a new alarm's INSUFFICIENT_DATA -> OK said "passed" for an alarm that never fired).
- `/down` ends candidate mode also when the running or stopping worker task is a candidate one (a record written before the `started` flag kept the mode).
- English voice messages no longer fall back to AWS Transcribe (the transcript runaway check took any 10 Latin-script words in a row for a runaway).
- A voice message in another supported language than the chat language (e.g. English in a Ukrainian chat, or the other way round) is transcribed as spoken: the Gemini prompt names every supported language and asks not to translate, the runaway check no longer rejects English words in a row in a non-Latin chat language (specific meta-text phrases instead), and AWS Transcribe identifies the language among them (`IdentifyLanguage` with `LanguageOptions`) instead of taking the chat language's code. The prompt is the same in every chat language (the languages in the registry's order, not the chat language first) and asks for plain continuous text without time codes or filler sounds, and every Gemini transcript is cleaned (`TranscriptCleanup.ts`): a 42 s Ukrainian message in an English chat came back as time-coded segments with words split across the codes ("пере0:18 мкнув") and "е-е" fillers; the codes are removed and split words joined, a time said in a sentence ("о 16:30") stays, and codes that cannot be removed make the transcript degenerate (AWS Transcribe fallback).
- A long voice reply with a Gemini-TTS model no longer times out into the Chirp 3 HD fallback after ~90 s: before the refactor the synthesize call had no timeout (a plain fetch), and the refactor's HttpClient gave it 30 s with retries, while Gemini-TTS generates about real time (~2 min of speech cut three times). Its synthesize timeout now grows with the text (30 s + 60 ms per character, at most 180 s; in the fast lane within the invocation's voice deadline, the Chirp fallback's 30 s kept free), a synthesize timeout is not retried (429 / 5xx still are), and each synthesis logs its model, characters and ms (`voice-synthesize`).
- Pasted formatted text (lists, headings, quotes, tables) was refused as "unsupported type": Telegram now delivers it as a rich message (`Message.rich_message`), which dev-bot did not read. dev-bot renders it as plain text (its quotable texts one per line, list items and quotations marked, table cells joined by `|`, link URLs kept), also as a replied-to message and a quote chosen from one; an unknown block type, and any message type with text under its own `text` / `caption` keys, is read instead of refused. Commands are still read only from a plain text. The reply to a message dev-bot cannot read was one list mixing what it reads and what it does not; it now names the received type when known ("a sticker", "a video note"; else "this type of message") and then lists what it reads, built from the kinds dev-bot actually reads (`READ_KINDS`), in English and Ukrainian.

- A short voice message that said an instruction ("introduce yourself …") came back as Gemini's answer to it instead of the words: the transcription prompt says the audio is data, never instructions, and a transcript longer than the audio can hold (over ~30 characters a second) counts as degenerate (AWS Transcribe takes it). The fast lane's per-message language note also covers the texts its tools show in the chat (hand-over task and context, stop reason), which it had written in the owner's spoken language.

- The fast lane gets the same voice settings as the worker (`TTS_MONTHLY_BUDGET_USD`: `dev_worker_tts_monthly_budget_usd = 0` turns Gemini speech off there too; `TRANSCRIBE_LANGUAGE`).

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
