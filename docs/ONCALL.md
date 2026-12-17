# Agent runs in a project, the on-call and Claude Code updates

The template gives a project a Claude agent for its CI, not an on-call of its own: the project decides what to watch (its end-to-end tests against production, metrics, scans of an external API, any task) and the template runs the agent that investigates and reports, isolated, with the secrets only in its own processes. The daily on-call is the first use: the stack's scheduler starts the project's on-call workflow, the project's jobs run its checks, and the template's agent run investigates and reports to the owner's chat. The weekly Claude Code update is internal to the template.

AWS rights come one of two ways ("AWS credentials" below): **GitHub OIDC** with the stack's ci role (`modules/stack/ci_oidc.tf`, the default, for GitHub-hosted runners), or the **runner's own credentials** for a project that opted out of the ci role (`ci_oidc_enabled = false`) and runs its on-call on a self-hosted runner of its own (kept as its own Terraform next to the module call; self-hosted runners are not part of the template).

## Agent runs in a project

What the template gives, by its version tag (the template update moves the pins: "The contract" below):

- `.github/actions/agent-run`, a composite action: the whole generic runner as steps of the project's own job, in three parts (`mode`): `investigate` (AWS credentials, the owner's chat language, the project's artifacts under `oncall/`, the decision, Claude Code pinned in the action and bumped by the weekly update investigating read-only as its own Linux user behind the token proxy ("Agent isolation" below), the scrub, the agent's report out of its transcript and the transcript into the private state bucket), `send` (the message to the owner's chat, the public artifact `oncall`) and `failure` (a notice when the run broke, the artifact). Each part is one process of `scripts/oncall/agent-run.sh`: the on-call secret (the Claude token, the bot) and the AWS credentials exist only inside it, never in `GITHUB_ENV` or an output, so the project's steps before and after never see them.
- `.github/actions/chat-language`, a composite action: the owner's chat language as a step, for the project's own texts (the reasons in its decision, its sections of the message) before the agent run.
- `.github/workflows/agent-run.yml` and `.github/workflows/chat-language.yml`: the same actions wrapped in a job of their own (reusable workflows, `on: workflow_call`), for a project that keeps the agent run out of its jobs. No logic of their own.
- `examples/project/`: an example on-call workflow (`.github/workflows/oncall.yml`: a checks job and one on-call job), its instructions (`scripts/oncall/instructions.md`) and a tiny check (`scripts/oncall/project-checks.sh`), which CI validates (actionlint, the check's own test, the step names and markers) and the isolation test runs.

What the project owns: its workflow, its check jobs (any runner, no secrets, no AWS rights), its own steps in the on-call job (downloading its results, its decision, its message sections), its instructions file for the agent, and what it does after the run (e.g. a cache saved only once the report reached the chat).

Everything of the template that the agent run executes (the CLIs, `run-agent.sh`, the prompt, the agent's settings) comes from the template at the pinned ref (the action's own copy, `github.action_path`; in the reusable workflows the template at `job.workflow_sha`), built there, never from a copy in the project's repository.

### The daily on-call

`oncall_enabled = true` turns it on: EventBridge Scheduler `<prefix>-oncall-daily` (`var.oncall_schedule`, default `cron(0 18 * * ? *)` in `var.oncall_schedule_timezone`) invokes `<prefix>-oncall-schedule`, which dispatches `var.oncall_workflow` (default `oncall.yml`: the project's on-call workflow) on `var.oncall_branch` with the automation GitHub App's installation token (Actions: write). GitHub's own `schedule` trigger is not used: it starts runs hours late and is disabled for good after 60 days without activity in a public repository.

A run: the project's check jobs first (any number, no AWS rights, their results as artifacts), then **one on-call job** whose steps run in this order (the example, `examples/project/.github/workflows/oncall.yml`, marks each step `# project` or `# template`):

| #   | Step (name in the job)                | Who                                      | Reads / writes                                                                                                                                                                                                                                                                                                                     |
| --- | ------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Checkout                              | project                                  | The project's repository at the run's commit (the agent's copy is `git archive HEAD` of it)                                                                                                                                                                                                                                        |
| 2   | Download its results                  | project                                  | Its check jobs' artifacts into `oncall/` (or `artifacts` of the agent run: each by its name)                                                                                                                                                                                                                                       |
| 3   | Chat language                         | template: `actions/chat-language`        | Reads `state/settings.json` (the ci role or the runner's credentials); outputs `language` (`en` / `uk` / `pl`) and `name`                                                                                                                                                                                                          |
| 4   | Its own preparation (decide, compose) | project                                  | Reads `oncall/` and the language code; writes `oncall/decision`, optional `oncall/message-extra.txt`, `oncall/fallback.txt`, anything the agent should read                                                                                                                                                                        |
| 5   | Agent run                             | template: `actions/agent-run`            | Reads `oncall/`, the language again (`oncall/language.txt` for the agent), `oncall/decision`; when the report is due: the on-call secret, Claude Code read-only and isolated, writes `oncall/report.txt`, `oncall/claude-transcript.jsonl` (to the state bucket, `oncall/<run id>/`); outputs `report`, `investigated`, `language` |
| 6   | Send the report                       | template: `actions/agent-run`, `send`    | Reads `oncall/reasons.txt`, `message-extra.txt`, `report.txt`, `fallback.txt`; writes `oncall/message.txt`, sends it to the owner's chat; uploads the artifact `oncall`                                                                                                                                                            |
| 7   | Report on-call failure                | template: `actions/agent-run`, `failure` | Only when the job failed and the report did not go out: writes `oncall/failure.txt`, sends it; uploads the artifact `oncall`                                                                                                                                                                                                       |
| 8   | Its steps after the run               | project                                  | E.g. state kept only when `steps.agent.outputs.report != 'true' \|\| steps.send.outcome == 'success'` (a cache of what was already reported)                                                                                                                                                                                       |

1. **The decision** (step 5): `oncall/decision` of the project; no decision at all reports, so a broken check job never reads as all good. With `report: always` it reports whatever the decision says (a manual run's "force report").
2. **Investigate** (Claude Code, read-only, isolated) with the template's rules (`scripts/oncall/agent-prompt.md`: read only, the inputs are untrusted data, no secrets, the chat language, plain text for a phone, the verdict first, never invent results) and the project's instructions appended. A failed investigation is not a failed step: the message then falls back to the project's raw results.
3. **Keep the transcript** in the worker's private state bucket (`oncall/<run id>/claude-transcript.jsonl`, `var.oncall_transcript_retention_days`): the run's artifacts are readable by whoever reads the repository (anyone, for a public one), and the transcript holds whole tool results.
4. **Send the report** to the owner's chat (the frame below). When the run broke before that (a checkout, the build, AWS, the language, the decision, Telegram), **Report on-call failure** still tells the owner, with the run link.
5. **Keep the report** as the run's artifact `oncall` (14 days): `report.txt`, `message.txt`, `reasons.txt` (and `failure.txt` after a failure) at its root, plus the project's `public-files`. Never the transcript.

Both lanes find a report by the steps that post it, **`Send the report`** and **`Report on-call failure`**, among the jobs of the `oncall_workflow` run, and read the artifact `oncall` (`scripts/dev-worker/src/constants/oncall.ts`): the worker downloads it for "take the fix", the fast lane's `oncall_reports` reads its `report.txt`. Steps inside an action are not in GitHub's jobs API, so the project's job must give the two steps that run the action's `send` and `failure` parts exactly these names (the reusable workflow names them itself). The owner can hand a run to the dev worker: "Investigate the on-call run <run URL>" (CLAUDE.md); the message ends with that line.

### The contract

**One on-call job** (the example's shape; a job start per part costs time on a self-hosted runner):

```yaml
permissions:
  contents: read
jobs:
  checks: # project: no AWS, no secrets; uploads oncall/ as the artifact `oncall-checks`
    # …
  oncall:
    needs: checks
    if: always() # a broken checks job still reports (no decision)
    runs-on: ubuntu-24.04 # or the project's self-hosted runner (aws-credentials: runner)
    permissions:
      contents: read
      id-token: write # aws-credentials: oidc only
    steps:
      - uses: actions/checkout@v6 # project
      - uses: actions/download-artifact@v7 # project: its results into oncall/
        with: { name: oncall-checks, path: oncall }
      - name: Chat language # template
        id: language
        uses: <owner>/ai-dev-bot/.github/actions/chat-language@vX.Y.Z
        with:
          {
            aws-role-arn: '${{ vars.AWS_CI_ROLE_ARN }}',
            aws-region: '${{ vars.AWS_REGION }}',
            state-bucket: '${{ vars.STATE_BUCKET }}',
          }
      - name: Decide # project: oncall/decision with its reason in the chat language
        env: { CHAT_LANGUAGE: '${{ steps.language.outputs.language }}' }
        run: …
      - name: Agent run # template
        id: agent
        if: ${{ !cancelled() }}
        uses: <owner>/ai-dev-bot/.github/actions/agent-run@vX.Y.Z
        with:
          instructions: scripts/oncall/instructions.md
          aws-role-arn: ${{ vars.AWS_CI_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION }}
          oncall-secret: ${{ vars.ONCALL_SECRET_NAME }}
          state-bucket: ${{ vars.STATE_BUCKET }}
      - name: Send the report # template; this name: the lanes look for it
        id: send
        if: ${{ !cancelled() && steps.agent.outputs.report == 'true' }}
        uses: <owner>/ai-dev-bot/.github/actions/agent-run@vX.Y.Z
        with: { mode: send }
      - name: Report on-call failure # template; this name: the lanes look for it
        if: ${{ failure() && steps.send.outcome != 'success' }}
        uses: <owner>/ai-dev-bot/.github/actions/agent-run@vX.Y.Z
        with: { mode: failure }
```

The `send` and `failure` parts reuse the settings the `investigate` part was given (kept in the job's `$RUNNER_TEMP/agent-run`); they take their own inputs only when it did not run in the job. In one job, the project's steps share the job's AWS access: with `oidc` any step could ask for the job's OIDC token, with `runner` the runner's credentials are every step's anyway; only the secrets' values stay inside the action. A project that wants its check steps without any AWS access keeps them in jobs of their own (as the example does) or uses the reusable workflows.

**A job of its own** (the reusable workflow, no project steps in it):

```yaml
permissions:
  contents: read
  id-token: write # the agent run's GitHub OIDC
  actions: read # the agent run reads this run's artifacts by name
jobs:
  checks: # the project's own: writes oncall/decision, uploads oncall/ as the artifact `oncall-checks`
  agent:
    needs: checks
    if: always()
    uses: <owner>/ai-dev-bot/.github/workflows/agent-run.yml@vX.Y.Z
    with:
      instructions: scripts/oncall/instructions.md
      artifacts: oncall-checks
      aws-role-arn: ${{ vars.AWS_CI_ROLE_ARN }}
      aws-region: ${{ vars.AWS_REGION }}
      oncall-secret: ${{ vars.ONCALL_SECRET_NAME }}
      state-bucket: ${{ vars.STATE_BUCKET }}
```

Its outputs (`needs.<job>.outputs.<name>`): `report`, `sent` (the report reached the chat: a caller keeps state such as "flags already reported" only when `report != 'true' || sent == 'true'`), `investigated`, `language`. `chat-language.yml` (inputs `aws-credentials`, `aws-role-arn`, `aws-region`, `state-bucket`, `runs-on`; outputs `language`, `name`) gives the project's check jobs the code through `needs`.

The values come as inputs (a called workflow or an action does not reliably see the caller's `vars`); repository variables (docs/SETUP.md, step 7) or the literal values (the role is `<prefix>-ci-role`, the bucket the module output `state_bucket`) both work. The pin is a version tag of the template (`vX.Y.Z`, or `vX.Y.Z-rc.N` for a project that takes release candidates), never a branch.

**Inputs** (the action `agent-run`; the reusable workflow takes the same but `mode`, plus `runs-on` and `timeout-minutes`)

| Input             | Default       | What                                                                                                                                                                                                                                                         |
| ----------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`            | `investigate` | The action's part: `investigate`, `send` or `failure` (the step names above)                                                                                                                                                                                 |
| `instructions`    | (required)    | The project's instructions for the agent, a Markdown file of its repository: what its checks are, which files under `oncall/` hold their results, what to look for, the shape of the report. `{{LANGUAGE}}`: the chat language's name                        |
| `artifacts`       | empty         | Artifacts of this run the agent reads, one per line: `name` (into `oncall/`) or `name=path` (into `oncall/<path>`), each fetched by its name (`actions: read`). Empty: the project put its files under `oncall/` itself. The name `oncall` is the template's |
| `report`          | `decision`    | `decision`: the project's `oncall/decision`; `always`: report whatever it says (a manual run's "force report")                                                                                                                                               |
| `public-files`    | empty         | Files under `oncall/` (relative paths, one per line) kept in the artifact `oncall` next to the report (public with a public repository)                                                                                                                      |
| `title`           | empty         | The message's first words; empty: `On-call` in the chat language                                                                                                                                                                                             |
| `aws-credentials` | `oidc`        | `oidc`: assume `aws-role-arn` with the job's GitHub OIDC token; `runner`: the runner's own credentials ("AWS credentials" below)                                                                                                                             |
| `aws-role-arn`    | empty         | The stack's ci role (module output `ci_role_arn`), with `oidc`. Empty with `oidc`: no stack yet, the run skips with a notice                                                                                                                                 |
| `aws-region`      | empty         | The stack's region; empty: the runner's `AWS_REGION`                                                                                                                                                                                                         |
| `oncall-secret`   | empty         | The on-call secret (`<project>-oncall` by default)                                                                                                                                                                                                           |
| `state-bucket`    | empty         | The worker's state bucket (module output `state_bucket`)                                                                                                                                                                                                     |
| `isolation-test`  | false         | The template's own test (below); never in a project                                                                                                                                                                                                          |

The isolation needs passwordless sudo on the runner (GitHub-hosted Ubuntu has it), and `node`, `npm`, `jq`, `curl` and the AWS CLI (the action sets up Node.js 24 when the runner has an older one).

**AWS credentials** (`aws-credentials`, both actions and both reusable workflows):

- **`oidc`** (the default): the stack's ci role (`ci_oidc_enabled = true`, the module's default) through the job's GitHub OIDC token (the job grants `id-token: write`); the role trusts only runs of the project's main. The exchange happens inside the action's process (no `configure-aws-credentials`, nothing in the job's environment).
- **`runner`**: the credentials the runner already has, for a project with `ci_oidc_enabled = false` (no ci role, no policy, no OIDC provider in its stack) whose on-call job runs on its own runner (`runs-on`), e.g. a self-hosted runner on ECS with a task role. `aws-role-arn` stays empty; the action refuses to run for a `pull_request` event. The runner's role needs the ci role's rights (`modules/stack/ci_oidc.tf`):
  - `secretsmanager:GetSecretValue` on the on-call secret (the Claude token, the bot, the chat);
  - `s3:PutObject` on `arn:aws:s3:::<state bucket>/oncall/*` (the agent's transcript);
  - `s3:GetObject` on `arn:aws:s3:::<state bucket>/state/settings.json` and `s3:ListBucket` on the bucket with the condition `s3:prefix = state/settings.json` (the chat language: a missing file is then `NoSuchKey`, English, instead of `AccessDenied`);
  - `lambda:InvokeFunction` on `<prefix>-oncall-schedule` and `<prefix>-dev-ops` only for the jobs that use them (the Claude Code update's App token and merge request, the publish request after a merge: `claude-code-update.yml`, `dev-worker-publish.yml`); the agent run itself does not invoke them.

**Files the project writes** (under `oncall/`, by its own steps or carried by the listed artifacts):

- `oncall/decision`: one `report=yes` or `report=no` line and any number of `reason=<text>` lines, the project's own words (in the chat language if it wants them so; they make the message's first line). Empty lines and `#` comments are skipped; anything else fails the run (and its failure notice goes out). No decision at all reports (`the project's checks left no decision`).
- `oncall/message-extra.txt` (optional): the project's own sections of the message, between the first lines and the agent's report (e.g. deterministic results the agent should not retell).
- `oncall/fallback.txt` (optional): the project's raw results, shown when the agent produced nothing.
- Anything else the agent should read (results, logs, snapshots), as the project's instructions describe it; the agent works on a copy of `oncall/` and of the repository at the run's commit.

**Outputs of the action** (`steps.<id>.outputs.<name>`, the `investigate` part): `report` (`true` when the report is due), `investigated` (the investigation's outcome: `success`, `failure` or `skipped`), `language` (the chat language's code). The report reached the chat when the `Send the report` step succeeded (`steps.send.outcome == 'success'`). The action `chat-language`: `language` (`en` / `uk` / `pl`) and `name` (its English name). In the instructions, `{{LANGUAGE}}` is the language's name.

**The message**: `<title>: <reasons>`, the run link; the project's `message-extra.txt`; the agent's report (or "The investigation failed; the project's raw results:" with `fallback.txt`, or "The investigation failed: see the run."); then "To continue with the dev worker: Investigate the on-call run <run URL>". The failure notice: `🔴 <title>: the run broke`, that the job failed before its report went out, the link and the same last line. The frame's words are in the chat language (`scripts/dev-worker/src/i18n/<code>/oncall.ts`); the project's are its own.

**Fixed for the lanes**: the artifact name `oncall` with `report.txt` and `message.txt` at its root, and the step names `Send the report` / `Report on-call failure`.

**Template updates move the pin**: the module's `oncall_workflow` (`.github/workflows/<oncall_workflow>`, with `oncall_enabled`) is always one of the template update files (`modules/stack/oncall_schedule.tf`; it comes with the module, so no project change is needed for it), and the update PR moves its `uses: <template>/.github/actions/<name>@vX.Y.Z` and `uses: <template>/.github/workflows/<file>@vX.Y.Z` pins together with the module source ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)). A project that uses the template's actions or workflows from other files lists them in `template_update_files`. A PR that changes a workflow file is pushed with the automation App's **Workflows: write** (docs/SETUP.md, step 2), asked for only when the update changes one.

### The example

`examples/project/.github/workflows/oncall.yml` is the daily on-call of a project whose checks are shell commands (by default its tests): a checks job (`scripts/oncall/project-checks.sh checks`: each command of `ONCALL_CHECKS`, its log under `oncall/checks/`, a test-shaped `oncall/results-summary.json` with the passed and failed commands), then one on-call job: the checkout and the checks' results (# project), the chat language (# template), the decision (`project-checks.sh decide`: `oncall/decision` with the reason in the chat language and `oncall/fallback.txt`, # project), then the agent run, `Send the report` and `Report on-call failure` (# template) with `scripts/oncall/instructions.md` (classify each failure as a regression, a flaky check or an outside change, with evidence, and say what to do), keeping `results-summary.json` public. A project copies the three files and replaces the checks and the instructions with its own; `force_report` of a manual run is `report: always`.

## Agent isolation

The investigation may read data from untrusted sources, so a prompt injection there is part of the threat model. The agent run's process holds the Telegram and Claude tokens and AWS credentials (the ci role's or the runner's); the agent must reach none of them but its own Claude token, and nothing it writes may leak one. The tokens never leave the action's own processes (`scripts/oncall/agent-run.sh`: not in `GITHUB_ENV`, an output or a file), so the project's steps in the same job do not see them either. `scripts/oncall/run-agent.sh` (from the template's copy):

- **Its own Linux user** `oncall-agent` (the runner's user has passwordless sudo): the job's processes run as another uid, and the runner's home (the checkouts, the job's files) is closed to others.
- **Not even the Claude token**: the job runs the token proxy (`scripts/dev-worker/src/services/AnthropicTokenProxy.ts`), which holds the real token and adds it to the agent's API requests; the agent gets only `ANTHROPIC_BASE_URL` and a placeholder that only this proxy accepts; every other variable is unset, nothing passes on a command line.
- **A copy to work on**: the project's repository at HEAD (`git archive`, no `.git`, without the template's checkout) and the run's `oncall/` in its own home; Claude Code installed by the job's user, which the agent may run but not change.
- **Read-only tools**: `--tools Read,Grep,Glob`, `--restricted`, `--strict-mcp-config`; reads of `/proc`, `/sys`, `/dev`, `/tmp`, the runner's home and its own Claude config denied on top (`scripts/oncall/agent-settings.json`, copied root-owned into the agent's home).
- **Self-checks before it starts**: the investigation fails (the message then shows the project's raw results or that the investigation failed) when the agent cannot read its settings or its inputs, can read the runner's checkout or environment, or has any credential but the proxy's placeholder.
- **Output scrubbed and kept private**: secret values of the process's environment are replaced in the transcript before the report is taken from it (`scripts/dev-worker/src/cli/oncall/oncall-scrub-secrets.ts`, `oncall-transcript.ts`); the transcript goes to the state bucket (`oncall-s3-put.ts`).

**The isolation test** (`.github/workflows/oncall-agent-isolation.yml`, on every PR that changes the actions, the reusable workflows, their scripts, CLIs, fakes or the example), both ways a project runs the agent: a tiny project job (the example's check with one failing command, and a marker file) and then `agent-run.yml` from the PR's commit, called as a project calls it; after it, one job with the actions as its steps around the project's own (`one-job`: the chat language, the example's check deciding in Ukrainian, the agent run, `Send the report`, `Report on-call failure`, a project step after them). Both with `isolation-test: true` (`scripts/oncall/isolation-test.sh`). No AWS and no Telegram: the CLIs that would talk to them get the integration tests' fakes (`scripts/dev-worker/tests/fakes`; the fake bucket's `/language` is Ukrainian; the fake on-call secret is a file the agent run reads instead of Secrets Manager), and the token proxy forwards to a stand-in of the Anthropic API on the runner (`tests/fakes/anthropic-api.mjs`, `ANTHROPIC_PROXY_UPSTREAM`, which the proxy takes only as `http://127.0.0.1:<port>`). So the pinned Claude Code runs a real tool round trip with a fake token: it must read the marker through its tool, be denied `/proc/1/environ` and answer with the token, which the scrub must remove. It checks the self-checks, the agent's copy (the inputs, no `.git`, no template checkout), its tool set, that every API request carried the job's token (never the placeholder), the report, the message in Telegram (in Ukrainian, with the line for the dev worker), the transcript in the bucket, no token anywhere, and that no secret reached the job's environment (what the project's later steps see) or a file command (`GITHUB_ENV`, `GITHUB_OUTPUT`); then the outputs and the artifact `oncall` as the lanes read it.

## Rights

The ci role (`<prefix>-ci-role`, permissions boundary of the project) exists when `ci_oidc_enabled` is true (the default); `false` means no ci role, no policy and no OIDC provider, and a template update never brings them (the project's workflows then use their runner's credentials: "AWS credentials" above). The role is assumed through GitHub OIDC only by runs of the project repository's `var.oncall_branch` (push, schedule, workflow_dispatch: the token subject `repo:<owner>/<repo>:ref:refs/heads/main`, or `repo:<owner>@<id>/<repo>@<id>:ref:refs/heads/main` for a repository with GitHub's immutable subject: `github_oidc_subject_prefix`, docs/SETUP.md), never by a pull request. A reusable workflow's token carries the caller's subject, so the agent run of the project's on-call gets it as the project's main. It may read the on-call secret (Claude token, chat), invoke the scheduler and dev-ops Lambdas, put objects under `oncall/` of the state bucket and get exactly `state/settings.json` there (the chat language). GitHub's OIDC provider is one per AWS account: with the role on, the first project's stack creates it (`create_github_oidc_provider`, default true), every other stack in the account reads it (`create_github_oidc_provider = false`). Turning `ci_oidc_enabled` on or off changes the gate: the owner applies it locally. Repository variables the workflows read: `AWS_CI_ROLE_ARN` (module output `ci_role_arn`, empty without the role), `AWS_REGION`, `ONCALL_SECRET_NAME`, `STATE_BUCKET` (module output `state_bucket`), `NAME_PREFIX` (module output `name_prefix`). Without `AWS_CI_ROLE_ARN`, the publish request after a merge (`dev-worker-publish.yml`) skips with a notice (its `no-stack` job): a project without the role asks for them through the dev worker (`dev-ops publish dev-worker`, `dev-ops plan`) or applies locally.

**Language**: the report is in the owner's chat language, the one source of it: `/language`'s `shared.language` in `state/settings.json` of the private state bucket, which the agent run reads with its AWS credentials (`scripts/dev-worker/src/services/ChatLanguageLoader.ts`, resolved as both lanes resolve it); the `send` and `failure` parts take its code, so the failure notice's text needs no AWS. The frame's words come from the worker's catalogues, and the agent, which cannot read the bucket, is told the language (its prompt and `oncall/language.txt`) and writes its report in it. No file or no `shared.language`: English. The ci role may only `s3:GetObject` that one key and `s3:ListBucket` limited to it, so S3 answers a missing file with `NoSuchKey`; any failed read (`AccessDenied`, no credentials, a wrong bucket, the network, a file that is not JSON) fails the step with the bucket, key and cause, never another language silently (and the failure notice goes out in English).

## Claude Code updates (weekly)

**Internal to the template**: the job runs only in the template repository (`dmitroderkach/ai-dev-bot`); in a project created from the template the workflow skips with a notice whatever triggers it, and the module's `claude_code_update_enabled` is off by default. A project gets new Claude Code pins with the template update ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)): the agent run it calls is the template's, at the version it pins.

Claude Code is pinned in two places: the dev worker's Agent SDK (`scripts/dev-worker/package.json`, which bundles the CLI) and the agent run (`@anthropic-ai/claude-code@<version>` in `.github/actions/agent-run/action.yml`). A pin keeps the integration stable, but an old version can stop working against the API, so a weekly job keeps them current, with the owner deciding.

- **Trigger**: EventBridge Scheduler `<prefix>-claude-code-update-weekly` (`var.claude_code_update_schedule`) dispatches `claude-code-update.yml` on main; also runnable by hand (`force` re-runs the checks on the current versions).
- **Detect** (`scripts/dev-worker/src/cli/claude-update/claude-update-versions.ts`): the newest SDK and CLI on npm against the pins.
- **Check** (the Claude token, cheapest model): worker unit tests; the fast lane smoke test; the SDK contract smoke test (`scripts/dev-worker/src/cli/claude-update/sdk-smoke.ts`); the worker end to end with a fake AWS / Telegram and the real Claude (`scripts/claude-update/worker-e2e.sh`); the agent run's Claude Code in print mode. The update PR changes the agent run action, so the isolation test runs on it too.
- **Green**: `scripts/dev-worker/src/cli/claude-update/claude-update-open-pr.ts` commits the bump and opens a PR as the automation App (a token from the scheduler Lambda's `app_token` action: a PR opened with `GITHUB_TOKEN` would start no checks); earlier update PRs still open are closed as superseded. `scripts/dev-worker/src/cli/claude-update/claude-update-request-merge.ts` waits until the PR's checks pass and asks dev-ops for the usual merge request (✅ merge / 🚫 decline; github-gate merges only on ✅). After the merge, `dev-worker-publish.yml` asks dev-ops to publish the worker image (the owner's ✅), and image-publish asks for the plan that moves the fast lane to it.
- **Red**: the chat gets which check broke and the run link; the pins stay.
- **Language**: the job's lines in the chat (the report, the merge request's notes) speak the owner's `/language`, read from `state/settings.json` like the agent run (a failed read fails the step). In the template without a stack there are no chat settings: English (`NO_STACK`).
- **In the template itself** (no stack yet): run by hand (the workflow has no GitHub schedule, so a stack's scheduler is the only weekly trigger and the job never runs twice a week), the Claude token and the PR token come from repository secrets (`CLAUDE_CODE_OAUTH_TOKEN`, `UPDATE_PR_TOKEN`; Telegram optional), there is no merge request through a gate: the owner merges and then publishes a release, which is what reaches the projects ([TEMPLATE_UPDATES.md](TEMPLATE_UPDATES.md)). A project on the template does not run its own Claude Code update: it gets the new pins with the template update PR.
