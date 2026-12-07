# Changelog

All notable changes to this template are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html): for consumers of `modules/stack`, a major version means a change they must act on (a new required input, a renamed resource without a `moved` block, a gate change that needs a local apply).

## [Unreleased]

## [1.0.0] - 2026-12-07

The first major version: the dev worker and the fast lane rewritten in TypeScript (dependency injection, one client per external service, the behaviour kept and proved by integration tests), the chat in English, Ukrainian or Polish, template updates in one ✅ with the gate under its own permissions boundary, alarms in the chat, and gate requests only after green checks. **Gate change: the owner applies it locally, once** (below).

### Upgrading to 1.0.0

From 0.2.0, in this order:

1. **Pin** the module source to `?ref=v1.0.0`. With template updates on, the scheduler's update PR does it: merge it as before (0.2.0 has no template-apply yet, so this one update is applied by hand, step 4).
2. **Inputs**: nothing to set for most projects. New, with defaults: `alarms_enabled` (true), `ci_checks_required` (true; step 8), `dev_worker_tts_budget_subscription` (`tts-budget-worker`, the subscription 0.2.0 pulled), `github_oidc_subject_prefix` (empty; step 3), `template_update_prereleases` (false). Changed defaults: `claude_code_update_enabled` is false (was true: the weekly Claude Code update is the template's own now, a project gets new Claude Code with the template update, and the apply removes its schedule); `transcribe_language` is empty (was `uk-UA`: each chat language's own code, so a Ukrainian chat transcribes as before; set it only for a regional variant such as `en-GB`); `template_update_schedule` is every minute (was hourly). No input removed or renamed. New output: `gate_boundary_arn`.
3. **OIDC subject**: when `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` shows `use_immutable_subject: true`, set `github_oidc_subject_prefix` to its `sub_claim_prefix` (docs/SETUP.md, step 4), or every workflow that uses the CI role fails at `AssumeRoleWithWebIdentity`. The CI role then trusts only that subject.
4. **Local apply** from the project repository's root, with Terraform and any Python 3 with pip (`build-layer.sh` downloads the layer's hash-pinned wheels, `pip download --require-hashes`, and extracts them: the same layer on every host): `git checkout main && git pull`, `terraform -chdir=terraform init`, `bash terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh`, `terraform -chdir=terraform plan -out=tfplan`, `terraform -chdir=terraform apply tfplan`. It changes the gate (dev-bot, dev-ops, the scheduler, the gate's CodeBuild projects and their bundle, telegram-setup's role, which may now invoke the fast lane, the CI role when the project has it), puts every gate role under the new gate boundary and compacts the project's boundary, adds the alarms and their topic, creates template-apply (with `template_update_enabled`) and replaces the worker's task definitions and the Lambdas' dependencies layer once. dev-bot's public invoke statement is replaced through Cloud Control: the applying identity needs `cloudformation:CreateResource` / `GetResource` / `DeleteResource` / `GetResourceRequestStatus` (an administrator has them).
5. **`dev-ops publish dev-worker`** → ✅: the worker and fast lane images from v1.0.0; image-publish then asks for the plan that moves the fast lane to its image. Candidates built before 1.0.0 cannot be tested: build them again.
6. **`dev-ops telegram`** → ✅: the webhook from the new setup bundle; it removes the default (English) menu earlier versions set and asks the fast lane to set the chat's menu in the chat language. Steps 5 and 6 also write the first records of what the image and the bot setup last ran from (`published/*.json` in the ops bucket); a project that skips them gets both run once by its first template update. With template updates on, the scheduler asks for both by itself after the apply (the bot setup first, then the publish: "After a local apply" in docs/TEMPLATE_UPDATES.md): approve its requests instead of asking.
7. **Chat language**: the chat is English after the upgrade (no `shared.language` yet); `/language uk` (or `pl`) brings Ukrainian back, with the chat's menu, the gate's lines and the on-call reports.
8. **CI**: gate requests now wait for green CI checks of the exact commit (Changed). CI only on pull requests: nothing to do, but merge PRs only when they are up to date with main (a PR merged behind main leaves main untested and `publish`, `plan`, `telegram`, `release` refuse until the next one), or add a `push` trigger on main. No CI at all: `ci_checks_required = false`.
9. **Rulesets** (optional, docs/SETUP.md step 9): with release candidates, exclude `refs/tags/v*-rc.*` from the version tag ruleset and give them their own (update and deletion blocked); block creating `refs/heads/v*`.

From then on, with template updates on, each later release is one request in the chat whose ✅ merges, applies (the gate included), publishes the images and sets the bot up (docs/TEMPLATE_UPDATES.md). Only a release that changes a permissions boundary, or which boundary a role is under, still needs the owner's local apply: template-apply merges it and sends the commands, and after that apply the scheduler asks for the image publish and the bot setup by itself where they are needed. A project that turns template updates on later applies that change locally once.

The update PR moves only the pins (with `oncall_enabled`, also the `uses: …/actions/<name>@vX.Y.Z` and `uses: …/workflows/<file>@vX.Y.Z` pins of the project's on-call workflow: the automation App needs Workflows: write). A project keeps its own copies of the template's other workflows and scripts. A copied 0.x on-call (`oncall.yml`, `scripts/oncall/`) keeps working, but should run the template's actions in its on-call job (Added; `examples/project/`, docs/SETUP.md step 7a) and drop its copies. Its `dev-worker-publish.yml`: take v1.0.0's by hand when wanted (Changed). The image keeps its entry points and the state bucket its format.

A project on a 1.0.0 release candidate: rc.1 to rc.4 had the input `error_metric_filter_enabled`, now gone (delete it). The gate changed after rc.12 (telegram-setup's role, the dependencies layer) without a boundary change: the template update applies it; without template updates, the local apply of step 4. `ci_oidc_enabled` works as in rc.12: rc.13 alone created the CI role in every stack (at `aws_iam_role.ci` without an index) and deprecated the input; that is undone, so a project with `ci_oidc_enabled = false` gets no CI role, no policy and no OIDC provider, and one that has the role keeps it at `aws_iam_role.ci[0]` with no change (a stack applied at rc.13 moves it back: Terraform does so for a resource that gets `count`, and the template's own stack has a `moved` block for it in `terraform/main.tf`). An on-call that calls rc.13's `agent-run.yml` keeps working; the template's actions (Added) are the new way.

### Added

- **Claude agent runs for a project's CI** (docs/ONCALL.md, "Agent runs in a project"): the composite actions `.github/actions/agent-run` and `.github/actions/chat-language`, which a project runs by the template's tag as steps of its one on-call job, between its own steps (a job start per part costs time on a self-hosted runner). They hold the whole generic runner: AWS credentials, the on-call secret read inside the action's own process only (never in `GITHUB_ENV` or an output: the project's steps do not see it), Claude Code pinned in the action, the isolated read-only agent behind the token proxy, the scrub, the transcript in the state bucket, the chat language, the template's prompt rules with the project's instructions, the report (the step named `Send the report`, `mode: send`) and the failure notice (`Report on-call failure`, `mode: failure`: the lanes find a report by these step names) with the "Investigate the on-call run <url>" line, and the artifact `oncall`. AWS credentials two ways: the stack's CI role through GitHub OIDC (`aws-credentials: oidc`, the default) or, for a project with `ci_oidc_enabled = false`, the credentials its own runner has (`aws-credentials: runner`; the rights that runner's role needs are listed in docs/ONCALL.md). The project decides what to check and writes `oncall/decision` (report or not, with reasons), optionally `message-extra.txt` and `fallback.txt`. `.github/workflows/agent-run.yml` and `chat-language.yml` wrap the same actions in a job of their own (outputs `report`, `sent`, `investigated`, `language`). The template has no on-call of its own: `examples/project/` holds an example (a checks job and one on-call job, each step marked template or project, instructions, a test-shaped check), validated by CI, which also runs actionlint over every workflow; the isolation test runs the agent end to end both ways, with a fake token and a local stand-in of the Anthropic API, and checks that no secret reaches the job's environment. Template updates move `<template>/.github/actions/<name>@vX.Y.Z[-rc.N]` and `<template>/.github/workflows/<file>@vX.Y.Z[-rc.N]` pins; with `oncall_enabled` the on-call workflow is a template update file; the weekly Claude Code update bumps the pin in the agent run action.
- **Chat language** (`/language`: English by default, Ukrainian, Polish; docs/DEV_WORKER.md, "Chat language"): every chat text of the worker, the fast lane, dev-bot, dev-ops, the scheduler, the gate's builds and the on-call and Claude Code update jobs comes from message catalogues (`scripts/dev-worker/src/i18n/<code>/`, `modules/stack/lambda/gate_messages.py`); a new language is its two catalogues and a registry entry (`scripts/dev-worker/src/constants/i18n.ts`; "Adding a chat language"). One setting, `shared.language` in `state/settings.json`, no repository variable (the CI role may read exactly that key; no file: English). A change takes effect at once in both lanes: Claude gets a note in its live session, the chat's command menu switches (a chat-scoped menu; the bot has no default menu any more, and the fast lane sets the chat's menu again when a release changed it, at a cold start or when telegram-setup asks after a deploy), the pinned status starts with the language's flag (🇬🇧 / 🇺🇦 / 🇵🇱). Voice replies and the texts of the fast lane's tools follow it; a voice message may be in any of the languages.
- **Template updates in one ✅** (gate; docs/TEMPLATE_UPDATES.md): the scheduler keeps the pins-only update PR and, once its checks are green, asks for one request (`🧩 Update the platform: … vA → vB?`, with which steps run and why). On ✅ the new gate build **template-apply** (`<prefix>-template-apply`, started only by dev-bot for a request dev-ops issued) checks the PR, the tag and the checks again, merges through github-gate, applies the merge commit (the gate included), publishes the images and sets the bot up when the template changed their inputs since they last ran (`published/*.json`), and sends one message. A running worker is never stopped: its next start runs the new image. dev-ops `merge` refuses the update PR. A release that changes a permissions boundary or a role's boundary is merged but not applied: the message gives the local apply commands and says what follows them. After an apply that published nothing (the owner's local apply, a template-apply that stopped before its publish step), the scheduler asks dev-ops itself for the bot setup and then the image publish, each where the template changed its inputs since what it last ran from (the same rule), at most once per version, one request at a time, never while template-apply runs or the update request is open (`state/template-followups.json`; docs/TEMPLATE_UPDATES.md, "After a local apply").
- **Gate boundary** (`<prefix>-gate-boundary`, output `gate_boundary_arn`): a second permissions boundary for the gate's eleven roles (dev-bot, dev-ops, the worker's task and execution roles, tf-plan, image-build, image-publish, image-candidate, telegram-setup, github-gate, template-apply), which had none; tf-apply, the fast lane, the scheduler and the CI role stay under the project's. It allows only the project's resources and the few global actions the gate uses, and both boundaries deny changing either boundary or any role's boundary: a template release changes anything within the project and nothing outside it, and the boundaries change only by the owner's local apply. `modules/stack/tests/` checks it (`gate_boundary`, `template_apply_iam`, `boundary_size`: both under IAM's 6144 characters with a 30-character project name).
- **Pre-releases**: the template tags `vX.Y.Z-rc.N` on main and `release.yml` publishes them as GitHub pre-releases; a project opts in with `template_update_prereleases`, and an rc counts only when its tag's commit is on the template's main (recorded when offered, checked again by dev-ops and template-apply).
- **Alarms** (`alarms.tf`, `alarms_enabled`): the worker's and the fast lane's failures (`DevWorker/Errors`, one count per failure) and the Lambda errors of dev-bot, dev-ops and the fast lane reach dev-bot through an SNS topic; it checks the alarm itself and says one plain-words line per state change ("passed" only after an ALARM; a replayed notification says nothing). The gated apply may manage the project's alarms, notifying only the project's topics.
- **Versions in the pinned status**: its last line `🧩 Platform v1.0.0 · worker v1.0.0` (the template version the stack is applied from; the version the worker's image was built from, with `→ next start <version>` when a newer one is published). After an apply the scheduler asks the fast lane to redraw it every minute until it shows the applied version.
- **The owner's task continues by itself after Claude's plan limit** (docs/DEV_WORKER.md, "Claude plan limits"): Claude Code ends a refused turn and never resumes it; now the limit line says how far the task got, with `✖️ Don't continue` (once per limit episode), and the task continues with the session's context after the reset: a running worker continues it itself (`▶️ Limit reset: continuing the interrupted task`), a worker that stops first leaves a one-off scheduled task a minute after the reset (in `/scheduled`). The owner's messages meanwhile are queued (`📥 Queued: it goes to Claude at hh:mm`, by either lane, without waking a sleeping worker) and go to Claude after the note, in one turn. A message the limit refuses while no task was interrupted starts the same continuation with the queue alone; the lane the limit refused first answers it after the reset. A turn Claude Code starts for a background task's notification continues too. The limit belongs to the Claude token it refused (a hash in the record): a replaced token ends it. Under the limit background tasks no longer keep the worker up until the reset: it stops 10 minutes after the refused turn or the owner's last message.
- **Limit simulation in the template's own stack** (`/simlimit 5h|week [minutes]`, `/simlimit off`; docs/DEV_WORKER.md, "Testing the limit handling"): a test tool of the platform's developers. Until the simulated reset the token proxy of both lanes refuses Claude Code's model requests as the real plan limit does, so the limit handling runs live without spending the plan. It exists only where the lanes serve the template's own repository (`GITHUB_REPO`), with `/simlimit` in that chat's menu: projects on the template never get it (no command, no menu entry, no state read).
- **Integration tests** (`scripts/dev-worker/tests/`, `npm run test:integration`): each lane as a real process against fakes of Telegram, AWS, Google, GitHub, the geocoder and a scripted Claude; the scenarios recorded from the 0.2.0 code replay against the new one, plus the paths once tested only live (the Transcribe fallback, on-call notes, the plan limit, an API 429, a Telegram outage and its flood control). They run at a pinned clock, not the wall clock (the same at any time of day, on any date, in summer or winter time); the plan-limit scenarios replay at a late-evening one too (`npm run test:time-of-day`, part of `npm test`).
- **The Gemini speech budget's subscription is an input**: `dev_worker_tts_budget_subscription` (default `tts-budget-worker`, the subscription 0.2.0 pulled; env `TTS_BUDGET_SUBSCRIPTION` of both lanes), the Pub/Sub pull subscription on the `tts-budget` topic. Bots sharing one GCP project each set their own (docs/SETUP.md, step 4).
- **Guards for the code**: an ESLint layer rule for `scripts/dev-worker/src` (`eslint/dev-worker-layers.js`: core → clients → services / commands → the lanes and the CLIs; the lanes never import each other; the DI container only in a composition root; tested on fixtures), Vitest coverage thresholds (lines 74 %, branches 71 %, functions 73 %, statements 73 %), no copy-paste in `src/` (jscpd) and no swallowed errors (ESLint).

### Changed

- **The plan request after a merge**: `dev-worker-publish.yml` also asks for `dev-ops plan` after a merge that changes the infrastructure (`terraform/`, `modules/stack/`) but not the image; a merge that changes the image gets the publish request (whose image-publish asks for the plan); a template update's merge gets neither.
- **`scripts/dev-worker` is a TypeScript project**: strict, bundled by esbuild (the image carries the compiled JavaScript only), dependency injection with one composition root per process, one client per external service, in layers (`core/`, `clients/`, `services/`, `commands/`, `lanes/worker/`, `lanes/fast-lane/`, `cli/`) grouped into folders by domain (docs/DEV_WORKER.md, "Code layout"; docs/ARCHITECTURE_DECISIONS.md, decision 5). The behaviour is kept; small differences: logs are JSON lines, a failure while handling one message of the Claude stream is reported and the session goes on (it restarted), `/context` shows what it has when the usage call fails, the pinned status is not redrawn while a button press or a voice message is handled.
- **Every script is TypeScript**: the on-call, the Claude Code update, `sdk-smoke` and `setup-telegram` are bundled CLIs (`scripts/dev-worker/dist/cli/`) on the shared clients. telegram-setup (gate) runs the committed, self-contained bundle `scripts/dev-worker/release/setup-telegram.mjs` with plain `node`: no npm install next to the bot's secrets (CI checks it is the build of `src/`).
- **Failures are never quiet**: a client retries what is retryable and throws a typed error after the last attempt; each call is critical (one plain-words line in the chat, an ERROR log line, the `DevWorker/Errors` metric) or best effort (log and metric; one "degraded" line when it keeps failing). docs/DEV_WORKER.md, "Failures".
- **Gate requests only after green checks** (gate): dev-ops `publish`, `release`, `plan`, `telegram` and `test` refuse, sending nothing, until every check run of the exact commit finished green (`merge` already did): main's head, or for `test` the commit the candidate was built from. A main commit without check runs of its own counts those of the PR merged as it when that PR was up to date with main; with `ci_checks_required = false` a commit with no check runs anywhere passes (the request says so), while failed or running checks still block. Scheduled and dispatched runs do not count. tf-plan plans only the commit dev-ops judged.
- **The gate's scripts are one checked bundle** (gate): the gate's files go to the ops bucket as one zip under its sha256, which each gate build downloads and checks against the owner's apply before running anything; every buildspec stays far under CodeBuild's limit (`terraform test` keeps each under 12000 characters). tf-plan's report of a plan that touches the gate names the local apply commands. The worker's task definitions are replaced create-before-destroy, so a failed apply keeps the previous revision.
- **The project's permissions boundary is compact** (gate): the same allows and denies in 13 statements instead of 20 (4877 characters for `ai-dev-bot`, was 5895), kept under IAM's limit by `modules/stack/tests/boundary_size.tftest.hcl`.
- **One gate build at a time**: image-build has `concurrent_build_limit = 1` (`dev-ops build` while one runs says so in plain words and starts nothing); a ✅ while the same gate build runs waits up to 8 s, or says nothing was started and the request has to be sent again.
- **The Claude Code update is internal to the template**: `claude-code-update.yml` runs only in the template repository and `claude_code_update_enabled` defaults to false; projects get new Claude Code with the template update. The workflows that use the CI role skip with a notice without the repository variable `AWS_CI_ROLE_ARN` (a project with `ci_oidc_enabled = false` has none: its publish and plan requests go through the dev worker).
- **Dependencies**: Claude Agent SDK 0.3.337 (Claude Code 2.1.337, also the on-call's pin), AWS SDK 3.1185, TypeScript 6, ESLint 10, Vitest 5, esbuild 0.28; `npm audit` is clean in both packages. The Lambdas' layer (`modules/stack/lambda/requirements.txt`): PyJWT 2.15.1 (was 2.9.0), cryptography 51.0.1 (was 47.0.0), cffi 2.1.1, pycparser 3.12, tzdata 2026.6; the GitHub App's RS256 JWT is signed as before. Each package is pinned to one wheel file by its sha256, and `build-layer.sh` only downloads those files (`pip download --require-hashes`) and extracts them as stored, installing nothing: the layer is the same on every host (any Python 3 and pip), so the owner's local apply and tf-plan build the same layer and gate plans keep it.
- **Publish request after any change of the worker image**: `dev-worker-publish.yml` asks dev-ops for `publish dev-worker` after every merge into main that changes the image's inputs (the gate's `IMAGE_PATHS` without its test exclusions), not only after a change of `scripts/dev-worker/package*.json`; a test keeps the two lists in sync.
- README for people new to the template, with a workflow diagram and a mock of the chat.

### Security

From an independent security review of this release (gate changes, in the local apply):

- **dev-bot can no longer be invoked by other AWS accounts**: the public `lambda:InvokeFunction` grant of its Function URL holds only for calls through the URL (`lambda:InvokedViaFunctionUrl`; `aws_cloudcontrolapi_resource.dev_bot_function_invoke_via_url`, since the AWS provider 5.x cannot set that condition).
- dev-bot trusts no event text: what it says about a stopped task comes from ECS's `DescribeTasks`, and an alarm notification is said only when it matches the alarm's own state and its once-only marker (`state/alarms/*`) was written.
- The gate runs nothing from a module commit that is not on its repository's main: tf-plan and tf-apply check the module `terraform init` fetched, and the image and telegram-setup builds fetch the template's tag explicitly and build it only when the template's main contains it.
- The gated apply's alarms may only notify the project's SNS topics, and its SNS subscriptions only deliver to the project's Lambdas.
- The CI role and its policy are gate addresses (no ✅ Apply for a plan that changes them).
- Template updates: an open update PR is reused only when its head is the scheduler's pins-only commit on the default branch (otherwise rebuilt in the same PR); release notes in it are quoted as data, HTML escaped, at most 3000 characters per release.
- The candidate record is rewritten conditionally (a record removed meanwhile stays removed).
- The gate Lambdas share one Telegram client (`gate_common.py`): it refuses a token not in the Bot API format, and its errors never carry the URL or the token.

### Removed

- The template's own on-call: `.github/workflows/oncall.yml`, `scripts/oncall/investigate-prompt.md` and the test-shaped decide step (`results-summary.json`, the failed / flaky reasons); now in `examples/project/`.
- The JavaScript modules of the worker and the fast lane (`worker.mjs`, `fast-lane-*.mjs`, `telegram.mjs`, `voice.mjs`, `setup-telegram.mjs`, …) and their `node:test` suites (ported to Vitest); the scripts of `scripts/oncall/` (`telegram-send.mjs`, `s3-put.mjs`, `scrub-secrets.mjs`) and `scripts/claude-update/` (all but `worker-e2e.sh`), now bundled CLIs. `fast-lane.mjs` stays as the Lambda's entry shim.

### Fixed

- **Claude's plan limit** (the 5-hour, the weekly or another window) gives one line in the chat language, in both lanes: the window, the reset in the owner's time zone with the time left, and that the bot's commands still work. The worker sent two lines (`⛔ … in 0 s, steps: 0` above it), and the fast lane passed Claude Code's English text on. The reset is the exact one of the refused request's message, and a turn Claude Code starts by itself and the limit refuses shows no `⏳ Working…`. What happens to the task: Added.
- **Telegram's flood control and outages**: every Telegram call waits out Telegram's `retry_after` and goes again (at most 5 minutes) instead of failing; redraws (the pinned status, "⏳ Working…", `/agents`) are skipped meanwhile and the next one shows the newest text; the pinned status is sent anew only when its message is gone, never on a 429, a 5xx or a timeout. An outage is told once, when Telegram answers again, with the count of what failed, and a final answer Telegram did not take is sent after that line (it was lost). No unhandled rejections.
- **The worker's turn status**: with Telegram slow or failing, a step edit of `⏳ Working…` (or its retry) could land after the turn's final `✅ Done in N s, steps: N` and leave the finished turn at `⏳ Working… step 1`; the final status is now always the last edit.
- `/stop` ends only the running turn, with `⏹ Stopped in …` (it ended as an error with the SDK's internal text, and killed the background subagents and workflows).
- `/agents` lists a subagent resumed with SendMessage (it said there were none while it ran), and on a subagent with a long history no longer floods the chat: its brief, then its last 10 messages packed into at most 8 messages (`… K earlier messages`), new ones at most every 3 s, replayed in the background so the next `/agents` and the switch back are answered under Telegram's flood control too (one message per history entry got a 429 with a 263 s wait, and the worker answered nothing meanwhile).
- One chat line per hand-over: `/stop` and `/compact` handed over from the fast lane showed it twice.
- No raw technical text in the chat: the worker's and dev-bot's error lines give a short cause in plain words (timeout, connection, rate limit, …) with a pointer to the logs, which keep the raw error.
- On-call reports: both lanes looked for them in youtube-pip's `e2e-manual.yml`; they read `ONCALL_WORKFLOW` (the module's `oncall_workflow`; none when `oncall_enabled` is off). They also missed the template's own reports: the lanes now know `oncall.yml`'s step `Send the report`, and `oncall.yml` uploads the `oncall` artifact the lanes read (the report, the message, the checks' outputs; the agent's transcript stays in the state bucket).
- Candidate mode: `/down` ended it before a candidate worker had started (✅ → `/down` → `/up` lost it); it now ends only once a candidate ran.
- Telegram message types: pasted formatted text (`rich_message`), a checklist, a poll, a venue or location, a contact or dice (and a reply to one) reach the worker as text instead of "unsupported type"; commands are read only from a message's own text, and the reply to what dev-bot cannot read names the type and what it reads.
- Voice messages are transcribed word for word in the language spoken, without Gemini's time codes or filler sounds: an English one no longer falls back to AWS Transcribe (the runaway check took 10 Latin-script words in a row for one), AWS Transcribe identifies the language among the supported ones, and a spoken instruction is transcribed instead of answered (a transcript longer than the audio can hold falls back to Transcribe).
- The fast lane gets the worker's voice settings (`TTS_MONTHLY_BUDGET_USD`, `TRANSCRIBE_LANGUAGE`).
- No zombie processes in the worker's container: the image runs `tini` as PID 1, which forwards ECS's SIGTERM to the worker and reaps orphans (14 zombies on a long-running worker).
- The worker's permission prompt names a file once.
- A change of the worker's environment no longer touches dev-bot (its task definition ARNs are built from names), so it stays a gated plan with ✅ Apply.
- github-gate refused a merge with "checks are not green (none)" when GitHub's check runs list briefly answered an error or nothing; it reads it again (4 reads) and names the HTTP status of an answer GitHub keeps refusing.
- `dev-ops telegram` in a project on the template failed with HTTP 404 reading the menu from the project; it reads it from the template at the pinned version, and an unreadable menu no longer stops the request.
- telegram-setup failed silently (`| tee` hid the exit code) and looked the on-call secret up under a wrong name.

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
