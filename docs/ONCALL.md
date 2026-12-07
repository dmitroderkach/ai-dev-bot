# On-call and Claude Code updates

Two scheduled jobs of the template, both started by the stack's scheduler Lambda (`modules/stack/oncall_schedule.tf`) through `workflow_dispatch` and run on **GitHub-hosted runners** with AWS rights from **GitHub OIDC** (`modules/stack/ci_oidc.tf`). Self-hosted runners are not part of the template (a project that needs them, e.g. for heavy end-to-end tests, keeps them as its own Terraform next to the module call).

## On-call (daily)

`oncall_enabled = true` turns it on: EventBridge Scheduler `<prefix>-oncall-daily` (`var.oncall_schedule`, default `cron(0 18 * * ? *)` in `var.oncall_schedule_timezone`) invokes `<prefix>-oncall-schedule`, which dispatches `var.oncall_workflow` (default `oncall.yml`) on `var.oncall_branch` with the automation GitHub App's installation token (Actions: write). GitHub's own `schedule` trigger is not used: it starts runs hours late and is disabled for good after 60 days without activity in a public repository.

`oncall.yml` is the frame; the project plugs its checks in:

1. **Project checks** (`scripts/oncall/project-checks.sh`, optional, the project's own): run whatever the project watches (its test suite against production, scans of an external API, …) and write `oncall/results-summary.json` (`found`, `failed`, `flaky`, optional `reasons`) plus any files the agent should read under `oncall/`. Without the script the run only reports that it has no checks.
2. **Decide**: failures, flaky checks, `reasons` or `force_report` → investigate and report; all green → no message.
3. **Investigate** (Claude Code, read-only, isolated: "Agent isolation" below) with `scripts/oncall/investigate-prompt.md`: classify each finding (regression / flaky / outside change) with evidence and say what to do.
4. **Keep the transcript** in the worker's private state bucket (`oncall/<run id>/claude-transcript.jsonl`, `var.oncall_transcript_retention_days`): the repository is public, the transcript holds whole tool results.
5. **Send the report** to the owner's chat (`scripts/dev-worker/src/cli/oncall/oncall-report.ts` writes it, `oncall-telegram-send.ts` sends it with the shared Telegram client): the first line `On-call: <reasons>` (`the project checks failed`, `<n> failed`, `<n> flaky`, the project's own `reasons`, `run by hand with force_report`), the run link, then the agent's report, or `The investigation failed: see the run.` when it produced nothing; the owner can hand it to the dev worker ("Investigate the on-call run <run URL>", CLAUDE.md).

**Language**: the report is in the owner's chat language, the one source of it: `/language`'s `shared.language` in `state/settings.json` of the private state bucket, which the job's CLI reads with the ci role (`scripts/dev-worker/src/services/ChatLanguageLoader.ts`, resolved as both lanes resolve it): the reasons line and the fallback come from the worker's catalogues, and the agent, which cannot read the bucket, is told the language (`oncall/language.txt`, written by the Decide step) and writes its report in it. No file or no `shared.language`: English. The ci role may only `s3:GetObject` that one key and `s3:ListBucket` limited to it, so S3 answers a missing file with `NoSuchKey`; any failed read (`AccessDenied`, no credentials, a wrong bucket, the network, a file that is not JSON) fails the step with the bucket, key and cause, never another language silently.

## Agent isolation

The investigation may read data from untrusted sources, so a prompt injection there is part of the threat model. The job holds the Telegram and Claude tokens and AWS credentials of the ci role; the agent must reach none of them but its own Claude token, and nothing it writes may leak one. `scripts/oncall/run-agent.sh`:

- **Its own Linux user** `oncall-agent` (the runner's user has passwordless sudo): the job's processes run as another uid, and the runner's home (the checkout with the job token) is closed to others.
- **Not even the Claude token**: the job runs the token proxy (`scripts/dev-worker/src/services/AnthropicTokenProxy.ts`), which holds the real token and adds it to the agent's API requests; the agent gets only `ANTHROPIC_BASE_URL` and a placeholder that only this proxy accepts; every other variable is unset, nothing passes on a command line.
- **A copy to work on**: the repository at HEAD (`git archive`, no `.git`) and the on-call inputs in its own home; Claude Code installed by the job's user, which the agent may run but not change.
- **Read-only tools**: `--tools Read,Grep,Glob`, `--restricted`, `--strict-mcp-config`; reads of `/proc`, `/sys`, `/dev`, `/tmp` and its own Claude config denied on top (`scripts/oncall/agent-settings.json`).
- **Self-checks before it starts**: the step fails (the report then falls back to the raw results) when the agent can read the runner's checkout or environment, or has any credential but the proxy's placeholder.
- **Output scrubbed and kept private**: secret values of the job's environment are replaced in the transcript and the report (`scripts/dev-worker/src/cli/oncall/oncall-scrub-secrets.ts`; the transcript goes to the state bucket through `oncall-s3-put.ts` beside it); `oncall-agent-isolation.yml` tests all of this on every PR that changes it.

## Rights

The ci role (`<prefix>-ci-role`, permissions boundary of the project) is assumed through GitHub OIDC only by runs of the project repository's `var.oncall_branch` (push, schedule, workflow_dispatch: the token subject `repo:<owner>/<repo>:ref:refs/heads/main`, or `repo:<owner>@<id>/<repo>@<id>:ref:refs/heads/main` for a repository with GitHub's immutable subject: `github_oidc_subject_prefix`, docs/SETUP.md), never by a pull request. It may read the on-call secret (Claude token, chat), invoke the scheduler and dev-ops Lambdas, put objects under `oncall/` of the state bucket and get exactly `state/settings.json` there (the chat language). Repository variables the workflows read: `AWS_CI_ROLE_ARN` (module output `ci_role_arn`), `AWS_REGION`, `ONCALL_SECRET_NAME`, `STATE_BUCKET` (module output `state_bucket`), `NAME_PREFIX` (module output `name_prefix`).

## Claude Code updates (weekly)

**Internal to the template**: the job runs only in the template repository (`dmitroderkach/ai-dev-bot`); in a project created from the template the workflow skips with a notice whatever triggers it, and the module's `claude_code_update_enabled` is off by default. A project gets new Claude Code pins with the template update ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)).

Claude Code is pinned in two places: the dev worker's Agent SDK (`scripts/dev-worker/package.json`, which bundles the CLI) and the on-call investigation (`@anthropic-ai/claude-code@<version>` in `oncall.yml`). A pin keeps the integration stable, but an old version can stop working against the API, so a weekly job keeps them current, with the owner deciding.

- **Trigger**: EventBridge Scheduler `<prefix>-claude-code-update-weekly` (`var.claude_code_update_schedule`) dispatches `claude-code-update.yml` on main; also runnable by hand (`force` re-runs the checks on the current versions).
- **Detect** (`scripts/dev-worker/src/cli/claude-update/claude-update-versions.ts`): the newest SDK and CLI on npm against the pins.
- **Check** (the Claude token, cheapest model): worker unit tests; the fast lane smoke test; the SDK contract smoke test (`scripts/dev-worker/src/cli/claude-update/sdk-smoke.ts`); the worker end to end with a fake AWS / Telegram and the real Claude (`scripts/claude-update/worker-e2e.sh`); the on-call CLI in print mode.
- **Green**: `scripts/dev-worker/src/cli/claude-update/claude-update-open-pr.ts` commits the bump and opens a PR as the automation App (a token from the scheduler Lambda's `app_token` action: a PR opened with `GITHUB_TOKEN` would start no checks); earlier update PRs still open are closed as superseded. `scripts/dev-worker/src/cli/claude-update/claude-update-request-merge.ts` waits until the PR's checks pass and asks dev-ops for the usual merge request (✅ merge / 🚫 decline; github-gate merges only on ✅). After the merge, `dev-worker-publish.yml` asks dev-ops to publish the worker image (the owner's ✅), and image-publish asks for the plan that moves the fast lane to it.
- **Red**: the chat gets which check broke and the run link; the pins stay.
- **Language**: the job's lines in the chat (the report, the merge request's notes) speak the owner's `/language`, read from `state/settings.json` like the on-call (a failed read fails the step). In the template without a stack there are no chat settings: English (`NO_STACK`).
- **In the template itself** (no stack yet): GitHub's weekly schedule triggers it, the Claude token and the PR token come from repository secrets (`CLAUDE_CODE_OAUTH_TOKEN`, `UPDATE_PR_TOKEN`; Telegram optional), there is no merge request through a gate: the owner merges and then publishes a release, which is what reaches the projects ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)). A project on the template does not run its own Claude Code update: it gets the new pins with the template update PR.
