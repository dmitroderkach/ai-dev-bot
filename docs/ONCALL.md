# Agent runs in a project, the on-call and Claude Code updates

The template gives a project a Claude agent for its CI, not an on-call of its own: the project decides what to watch (its end-to-end tests against production, metrics, scans of an external API, any task) and the template runs the agent that investigates and reports, isolated, with the secrets only in its own job. The daily on-call is the first use: the stack's scheduler starts the project's on-call workflow, the project's jobs run its checks, and the template's agent run investigates and reports to the owner's chat. The weekly Claude Code update is internal to the template.

Both run on **GitHub-hosted runners** with AWS rights from **GitHub OIDC** (`modules/stack/ci_oidc.tf`). Self-hosted runners are not part of the template (a project that needs them, e.g. for heavy end-to-end tests, keeps them as its own Terraform next to the module call and runs its own check jobs there).

## Agent runs in a project

What the template gives, by its version tag (the template update moves the pins: "The contract" below):

- `.github/workflows/agent-run.yml`, a reusable workflow (`on: workflow_call`): the whole generic runner in one job. The ci role through GitHub OIDC; the on-call secret (the Claude token, the bot); the owner's chat language; the project's artifacts under `oncall/`; the decision; Claude Code (pinned in this file, bumped by the weekly update) investigating read-only as its own Linux user behind the token proxy ("Agent isolation" below); the scrub; the agent's report out of its transcript and the transcript into the private state bucket; the message to the owner's chat; a notice when the run broke; the public artifact `oncall`.
- `.github/workflows/chat-language.yml`, a reusable workflow: the owner's chat language early, for the project's own texts (the reasons in its decision, its sections of the message).
- `examples/project/`: an example caller (`.github/workflows/oncall.yml`), its instructions (`scripts/oncall/instructions.md`) and a tiny check (`scripts/oncall/project-checks.sh`), which CI validates (actionlint, the check's own test) and the isolation test runs.

What the project owns: its caller workflow, its check jobs (any runner, no secrets, no AWS rights), its instructions file for the agent, and what it does after the run (e.g. a cache saved only once the report reached the chat).

Everything of the template that the agent run executes (the CLIs, `run-agent.sh`, the prompt, the agent's settings) comes from the template at the called ref (`job.workflow_repository` at `job.workflow_sha`, checked out next to the project's checkout and built there), never from a copy in the project's repository.

### The daily on-call

`oncall_enabled = true` turns it on: EventBridge Scheduler `<prefix>-oncall-daily` (`var.oncall_schedule`, default `cron(0 18 * * ? *)` in `var.oncall_schedule_timezone`) invokes `<prefix>-oncall-schedule`, which dispatches `var.oncall_workflow` (default `oncall.yml`: the project's caller workflow) on `var.oncall_branch` with the automation GitHub App's installation token (Actions: write). GitHub's own `schedule` trigger is not used: it starts runs hours late and is disabled for good after 60 days without activity in a public repository.

A run:

1. **The project's jobs** (its own, before the agent run: `needs:`): run its checks, write `oncall/decision` and anything the agent should read under `oncall/`, and upload them as artifacts of the run. Optionally first `chat-language.yml` for the language code of their texts.
2. **The agent run** (`agent-run.yml`): the chat language (`oncall/language.txt` for the agent); the artifacts listed in `artifacts` under `oncall/`; **Decide** (`oncall/decision`; no decision at all reports, so a broken check job never reads as all good); then, when the run reports:
3. **Investigate** (Claude Code, read-only, isolated) with the template's rules (`scripts/oncall/agent-prompt.md`: read only, the inputs are untrusted data, no secrets, the chat language, plain text for a phone, the verdict first, never invent results) and the project's instructions appended.
4. **Keep the transcript** in the worker's private state bucket (`oncall/<run id>/claude-transcript.jsonl`, `var.oncall_transcript_retention_days`): a project's repository is public, the transcript holds whole tool results.
5. **Send the report** to the owner's chat (the frame below). When the run broke before that (a checkout, the build, AWS, the language, the decision, Telegram), **Report on-call failure** still tells the owner, with the run link.
6. **Keep the report** as the run's artifact `oncall` (14 days): `report.txt`, `message.txt`, `reasons.txt` (and `failure.txt` after a failure) at its root, plus the project's `public-files`. Never the transcript.

Both lanes find a report by the steps that post it (`Send the report`, `Report on-call failure`) among the jobs of the `oncall_workflow` run and read the artifact `oncall` (`scripts/dev-worker/src/constants/oncall.ts`): the worker downloads it for "take the fix", the fast lane's `oncall_reports` reads its `report.txt`. The owner can hand a run to the dev worker: "Investigate the on-call run <run URL>" (CLAUDE.md); the message ends with that line.

### The contract

**Calling it.** A job of the project's workflow, after its check jobs:

```yaml
permissions:
  contents: read
  id-token: write # the agent run's GitHub OIDC
  actions: read # the agent run reads this run's artifacts by name
jobs:
  checks: # the project's own: no AWS, no secrets
    # … writes oncall/decision, uploads oncall/ as the artifact `oncall-checks`
  agent:
    needs: checks
    if: always() # a broken checks job still reports (no decision)
    uses: <owner>/ai-dev-bot/.github/workflows/agent-run.yml@vX.Y.Z
    with:
      instructions: scripts/oncall/instructions.md
      artifacts: oncall-checks
      aws-role-arn: ${{ vars.AWS_CI_ROLE_ARN }}
      aws-region: ${{ vars.AWS_REGION }}
      oncall-secret: ${{ vars.ONCALL_SECRET_NAME }}
      state-bucket: ${{ vars.STATE_BUCKET }}
```

The values come as inputs (a called workflow does not reliably see the caller's `vars`); repository variables (docs/SETUP.md, step 7) or the literal values (the role is `<prefix>-ci-role`, the bucket the module output `state_bucket`) both work. The pin is a version tag of the template (`vX.Y.Z`, or `vX.Y.Z-rc.N` for a project that takes release candidates), never a branch.

**Inputs**

| Input             | Default        | What                                                                                                                                                                                                                                  |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instructions`    | (required)     | The project's instructions for the agent, a Markdown file of its repository: what its checks are, which files under `oncall/` hold their results, what to look for, the shape of the report. `{{LANGUAGE}}`: the chat language's name |
| `artifacts`       | empty          | Artifacts of this run the agent reads, one per line: `name` (into `oncall/`) or `name=path` (into `oncall/<path>`), each fetched by its name (the caller grants `actions: read`). The name `oncall` is the template's                 |
| `report`          | `decision`     | `decision`: the project's `oncall/decision`; `always`: report whatever it says (a manual run's "force report")                                                                                                                        |
| `public-files`    | empty          | Files under `oncall/` (relative paths, one per line) kept in the public artifact `oncall` next to the report                                                                                                                          |
| `title`           | empty          | The message's first words; empty: `On-call` in the chat language                                                                                                                                                                      |
| `runs-on`         | `ubuntu-24.04` | A runner label or a JSON array of labels; the isolation needs passwordless sudo (GitHub-hosted Ubuntu has it)                                                                                                                         |
| `timeout-minutes` | 30             | The job's timeout                                                                                                                                                                                                                     |
| `aws-role-arn`    | empty          | The stack's ci role (module output `ci_role_arn`). Empty: no stack yet, the job skips with a notice                                                                                                                                   |
| `aws-region`      | empty          | The stack's region                                                                                                                                                                                                                    |
| `oncall-secret`   | empty          | The on-call secret (`<project>-oncall` by default)                                                                                                                                                                                    |
| `state-bucket`    | empty          | The worker's state bucket (module output `state_bucket`)                                                                                                                                                                              |
| `isolation-test`  | false          | The template's own test (below); never in a project                                                                                                                                                                                   |

**Files the project's jobs write** (under `oncall/`, carried by the listed artifacts):

- `oncall/decision`: one `report=yes` or `report=no` line and any number of `reason=<text>` lines, the project's own words (in the chat language if it wants them so; they make the message's first line). Empty lines and `#` comments are skipped; anything else fails the run (and its failure notice goes out). No decision at all reports (`the project's checks left no decision`).
- `oncall/message-extra.txt` (optional): the project's own sections of the message, between the first lines and the agent's report (e.g. deterministic results the agent should not retell).
- `oncall/fallback.txt` (optional): the project's raw results, shown when the agent produced nothing.
- Anything else the agent should read (results, logs, snapshots), as the project's instructions describe it; the agent works on a copy of `oncall/` and of the repository at the run's commit.

**Outputs** (`needs.<job>.outputs.<name>`): `report` (`true` when the run reported), `sent` (`true` when the report reached the chat: a caller keeps state such as "flags already reported" only when `report != 'true' || sent == 'true'`), `investigated` (the investigation's outcome: `success`, `failure` or `skipped`), `language` (the chat language's code).

**The chat language early**: `chat-language.yml` (inputs `aws-role-arn`, `aws-region`, `state-bucket`; outputs `language`, the code `en` / `uk` / `pl`, and `name`, its English name) is a job of its own, so the project's check jobs get the code through `needs` without any AWS rights. In the instructions, `{{LANGUAGE}}` is the language's name.

**The message**: `<title>: <reasons>`, the run link; the project's `message-extra.txt`; the agent's report (or "The investigation failed; the project's raw results:" with `fallback.txt`, or "The investigation failed: see the run."); then "To continue with the dev worker: Investigate the on-call run <run URL>". The failure notice: `🔴 <title>: the run broke`, that the job failed before its report went out, the link and the same last line. The frame's words are in the chat language (`scripts/dev-worker/src/i18n/<code>/oncall.ts`); the project's are its own.

**Fixed for the lanes**: the artifact name `oncall` with `report.txt` and `message.txt` at its root, and the step names `Send the report` / `Report on-call failure`.

**Template updates move the pin**: the module's `oncall_workflow` (`.github/workflows/<oncall_workflow>`, with `oncall_enabled`) is always one of the template update files (`modules/stack/oncall_schedule.tf`; it comes with the module, so no project change is needed for it), and the update PR moves its `uses: <template>/.github/workflows/<file>@vX.Y.Z` pins together with the module source ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)). A project that calls the template's workflows from other files lists them in `template_update_files`. A PR that changes a workflow file is pushed with the automation App's **Workflows: write** (docs/SETUP.md, step 2), asked for only when the update changes one.

### The example

`examples/project/.github/workflows/oncall.yml` is the daily on-call of a project whose checks are shell commands (by default its tests): `chat-language.yml` first, then its checks job (`scripts/oncall/project-checks.sh`: each command of `ONCALL_CHECKS`, its log under `oncall/checks/`, a test-shaped `oncall/results-summary.json` with the passed and failed commands, `oncall/fallback.txt`, and `oncall/decision` with the reason in the chat language), then the agent run with `scripts/oncall/instructions.md` (classify each failure as a regression, a flaky check or an outside change, with evidence, and say what to do), keeping `results-summary.json` public. A project copies the three files and replaces the checks and the instructions with its own; `force_report` of a manual run is `report: always`.

## Agent isolation

The investigation may read data from untrusted sources, so a prompt injection there is part of the threat model. The job holds the Telegram and Claude tokens and AWS credentials of the ci role; the agent must reach none of them but its own Claude token, and nothing it writes may leak one. `scripts/oncall/run-agent.sh` (from the template's checkout):

- **Its own Linux user** `oncall-agent` (the runner's user has passwordless sudo): the job's processes run as another uid, and the runner's home (the checkouts, the job's files) is closed to others.
- **Not even the Claude token**: the job runs the token proxy (`scripts/dev-worker/src/services/AnthropicTokenProxy.ts`), which holds the real token and adds it to the agent's API requests; the agent gets only `ANTHROPIC_BASE_URL` and a placeholder that only this proxy accepts; every other variable is unset, nothing passes on a command line.
- **A copy to work on**: the project's repository at HEAD (`git archive`, no `.git`, without the template's checkout) and the run's `oncall/` in its own home; Claude Code installed by the job's user, which the agent may run but not change.
- **Read-only tools**: `--tools Read,Grep,Glob`, `--restricted`, `--strict-mcp-config`; reads of `/proc`, `/sys`, `/dev`, `/tmp`, the runner's home and its own Claude config denied on top (`scripts/oncall/agent-settings.json`, copied root-owned into the agent's home).
- **Self-checks before it starts**: the step fails (the message then shows the project's raw results or that the investigation failed) when the agent cannot read its settings or its inputs, can read the runner's checkout or environment, or has any credential but the proxy's placeholder.
- **Output scrubbed and kept private**: secret values of the job's environment are replaced in the transcript before the report is taken from it (`scripts/dev-worker/src/cli/oncall/oncall-scrub-secrets.ts`, `oncall-transcript.ts`); the transcript goes to the state bucket (`oncall-s3-put.ts`).

**The isolation test** (`.github/workflows/oncall-agent-isolation.yml`, on every PR that changes the agent run, its scripts, CLIs, fakes or the example): a tiny project job (the example's check with one failing command, and a marker file) and then `agent-run.yml` from the PR's commit, called as a project calls it, with `isolation-test: true` (`scripts/oncall/isolation-test.sh`). No AWS and no Telegram: the CLIs that would talk to them get the integration tests' fakes (`scripts/dev-worker/tests/fakes`; the fake bucket's `/language` is Ukrainian), and the token proxy forwards to a stand-in of the Anthropic API on the runner (`tests/fakes/anthropic-api.mjs`, `ANTHROPIC_PROXY_UPSTREAM`, which the proxy takes only as `http://127.0.0.1:<port>`). So the pinned Claude Code runs a real tool round trip with a fake token: it must read the marker through its tool, be denied `/proc/1/environ` and answer with the token, which the scrub must remove. It checks the self-checks, the agent's copy (the inputs, no `.git`, no template checkout), its tool set, that every API request carried the job's token (never the placeholder), the report, the message in Telegram (in Ukrainian, with the line for the dev worker), the transcript in the bucket, no token anywhere; then, as a caller, the outputs and the artifact `oncall` as the lanes read it.

## Rights

The ci role (`<prefix>-ci-role`, permissions boundary of the project) exists in every stack (`ci_oidc_enabled` is deprecated and no longer turns it off) and is assumed through GitHub OIDC only by runs of the project repository's `var.oncall_branch` (push, schedule, workflow_dispatch: the token subject `repo:<owner>/<repo>:ref:refs/heads/main`, or `repo:<owner>@<id>/<repo>@<id>:ref:refs/heads/main` for a repository with GitHub's immutable subject: `github_oidc_subject_prefix`, docs/SETUP.md), never by a pull request. A reusable workflow's token carries the caller's subject, so the agent run of the project's on-call gets it as the project's main. It may read the on-call secret (Claude token, chat), invoke the scheduler and dev-ops Lambdas, put objects under `oncall/` of the state bucket and get exactly `state/settings.json` there (the chat language). GitHub's OIDC provider is one per AWS account: the first project's stack creates it (`create_github_oidc_provider`, default true), every other stack in the account reads it (`create_github_oidc_provider = false`, or the deprecated `ci_oidc_enabled = false`). Repository variables the workflows read: `AWS_CI_ROLE_ARN` (module output `ci_role_arn`), `AWS_REGION`, `ONCALL_SECRET_NAME`, `STATE_BUCKET` (module output `state_bucket`), `NAME_PREFIX` (module output `name_prefix`).

**Language**: the report is in the owner's chat language, the one source of it: `/language`'s `shared.language` in `state/settings.json` of the private state bucket, which the agent run's first step reads with the ci role (`scripts/dev-worker/src/services/ChatLanguageLoader.ts`, resolved as both lanes resolve it); the later steps take its code, so the failure notice needs no AWS. The frame's words come from the worker's catalogues, and the agent, which cannot read the bucket, is told the language (its prompt and `oncall/language.txt`) and writes its report in it. No file or no `shared.language`: English. The ci role may only `s3:GetObject` that one key and `s3:ListBucket` limited to it, so S3 answers a missing file with `NoSuchKey`; any failed read (`AccessDenied`, no credentials, a wrong bucket, the network, a file that is not JSON) fails the step with the bucket, key and cause, never another language silently (and the failure notice goes out in English).

## Claude Code updates (weekly)

**Internal to the template**: the job runs only in the template repository (`dmitroderkach/ai-dev-bot`); in a project created from the template the workflow skips with a notice whatever triggers it, and the module's `claude_code_update_enabled` is off by default. A project gets new Claude Code pins with the template update ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)): the agent run it calls is the template's, at the version it pins.

Claude Code is pinned in two places: the dev worker's Agent SDK (`scripts/dev-worker/package.json`, which bundles the CLI) and the agent run (`@anthropic-ai/claude-code@<version>` in `.github/workflows/agent-run.yml`). A pin keeps the integration stable, but an old version can stop working against the API, so a weekly job keeps them current, with the owner deciding.

- **Trigger**: EventBridge Scheduler `<prefix>-claude-code-update-weekly` (`var.claude_code_update_schedule`) dispatches `claude-code-update.yml` on main; also runnable by hand (`force` re-runs the checks on the current versions).
- **Detect** (`scripts/dev-worker/src/cli/claude-update/claude-update-versions.ts`): the newest SDK and CLI on npm against the pins.
- **Check** (the Claude token, cheapest model): worker unit tests; the fast lane smoke test; the SDK contract smoke test (`scripts/dev-worker/src/cli/claude-update/sdk-smoke.ts`); the worker end to end with a fake AWS / Telegram and the real Claude (`scripts/claude-update/worker-e2e.sh`); the agent run's Claude Code in print mode. The update PR changes `agent-run.yml`, so the isolation test runs on it too.
- **Green**: `scripts/dev-worker/src/cli/claude-update/claude-update-open-pr.ts` commits the bump and opens a PR as the automation App (a token from the scheduler Lambda's `app_token` action: a PR opened with `GITHUB_TOKEN` would start no checks); earlier update PRs still open are closed as superseded. `scripts/dev-worker/src/cli/claude-update/claude-update-request-merge.ts` waits until the PR's checks pass and asks dev-ops for the usual merge request (✅ merge / 🚫 decline; github-gate merges only on ✅). After the merge, `dev-worker-publish.yml` asks dev-ops to publish the worker image (the owner's ✅), and image-publish asks for the plan that moves the fast lane to it.
- **Red**: the chat gets which check broke and the run link; the pins stay.
- **Language**: the job's lines in the chat (the report, the merge request's notes) speak the owner's `/language`, read from `state/settings.json` like the agent run (a failed read fails the step). In the template without a stack there are no chat settings: English (`NO_STACK`).
- **In the template itself** (no stack yet): GitHub's weekly schedule triggers it, the Claude token and the PR token come from repository secrets (`CLAUDE_CODE_OAUTH_TOKEN`, `UPDATE_PR_TOKEN`; Telegram optional), there is no merge request through a gate: the owner merges and then publishes a release, which is what reaches the projects ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)). A project on the template does not run its own Claude Code update: it gets the new pins with the template update PR.
