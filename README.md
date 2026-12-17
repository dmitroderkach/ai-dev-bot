# ai-dev-bot

**Run a software project from a Telegram chat.** You write or say what you need; Claude Code does the hands-on work in the cloud (code, tests, pull requests, releases, investigating failures) and asks for your button before anything leaves a branch. It runs in your own AWS account and GitHub repository, and costs nothing while nobody works.

This repository is a template: create your project from it, follow the setup checklist, and your project gets its own bot.

<p align="center"><img src="docs/images/chat-demo.png" width="320" alt="The bot in a Telegram chat: a status line, a pull request link, a merge request with buttons, a reminder and a voice reply"><br><sub>A demo illustration, not a real screenshot: a mock of the chat with a made-up project.</sub></p>

![How a day with the template looks](docs/images/workflow.png)

## Who it is for

- **A solo developer or a small team owner** who wants to keep a project moving from the phone: between meetings, on the road, in the evening, without opening a laptop.
- **Someone who wants an AI developer with real access, but on a leash**: it can work in the repository on its own, yet merges, releases and infrastructure changes happen only after you press ✅, and AWS permissions (not the bot's good behaviour) are what enforce it.
- **Projects with a live product to look after**: a daily on-call checks it and tells you what broke and why.

## What you can use it for

- **Build features and fix bugs by message or voice.** "Add a dark theme to the settings page", a screenshot of a bug, a voice note on the way home: the worker makes the change on a branch, runs the tests, opens a PR and sends you the link, screenshots or a built file.
- **Ask about the project any time.** "Is CI green?", "what did the worker do today?", "show yesterday's errors from the logs": the fast lane answers in seconds without starting anything.
- **Release safely.** Version bumps, changelogs, pre-releases and releases follow the project's flow; the merge and the version tag are done by a separate component after your ✅.
- **Change infrastructure by button.** Terraform plans and image builds run in CodeBuild; you see the plan in the chat and approve exactly that plan.
- **Wake up to a report, not to a broken site.** Every morning the project's checks run; when something fails, Claude investigates it in an isolated session and posts what it found. "Fix it" hands it to the worker.
- **Plan and schedule.** Plans you can approve or revise with buttons, decisions as buttons, one-off and recurring tasks ("every Monday, summarise the week's PRs").

## How it works, in short

- **One chat, two helpers.** The **fast lane** (a small Lambda assistant) reads every message first and answers quick questions in seconds. The **dev worker** (Claude Code on an on-demand ECS task) gets the real work: it starts on demand, restores its conversation, working copy and memory, and stops itself after 10 idle minutes.
- **A button before every outward step.** The worker can push branches and open PRs, and it can read the project's AWS resources, but it holds no credentials to merge, tag or change AWS. It asks; you approve in Telegram; a separate gate does exactly what you approved.
- **Your accounts, your data.** Everything runs in your AWS account, against your repository, with your Claude subscription. A new template release arrives as one request in the chat: its ✅ merges, applies and publishes it.
- **Chat language.** The bot speaks English by default; `/language` in the chat switches it, voice included, to Ukrainian or Polish and back; another language is its catalogues and a registry entry.

Details: [the workflow overview and the safety model](docs/AI_DEV_WORKFLOW.md), with the trust tiers diagram (who holds which credential).

## Getting started

1. Create a repository from this template (or add the Terraform module to an existing project).
2. Follow [SETUP.md](docs/SETUP.md): an AWS account, a Telegram bot, a Claude subscription, three GitHub Apps, a few secrets and a `terraform apply`.
3. Say hello to your bot.

## Layout

| Path                     | What                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `modules/stack/`         | the Terraform module: worker, dev-bot, fast lane, gate, scheduler, CI role (GitHub OIDC), boundaries, budget    |
| `examples/project/`      | a root configuration that calls the module, and an example on-call (its caller workflow, instructions, a check) |
| `scripts/dev-worker/`    | the worker and the fast lane (TypeScript, DI, one client per service), their prompts and tests                  |
| `scripts/claude-update/` | the weekly Claude Code update job's end-to-end check (its CLIs are in `scripts/dev-worker/src/cli/`)            |
| `scripts/oncall/`        | the agent run's isolated agent, its rules and its isolation test (CLIs: `scripts/dev-worker/src/cli/oncall/`)   |
| `.github/`               | CI, the worker image, the update job, and the agent run projects use (`actions/agent-run`, `agent-run.yml`)     |
| `docs/`                  | setup, the worker, the workflow overview, the on-call, architecture decisions                                   |

## Docs

- [SETUP.md](docs/SETUP.md): the owner's checklist for a new project.
- [AI_DEV_WORKFLOW.md](docs/AI_DEV_WORKFLOW.md): the overview and the safety model.
- [DEV_WORKER.md](docs/DEV_WORKER.md): the worker, the fast lane and the gate in detail.
- [HETZNER_WORKER.md](docs/HETZNER_WORKER.md): the optional worker on a Hetzner Cloud server (`worker_backend = "hetzner"`): IAM Roles Anywhere, the metadata block, the parked server and its billed hour, the costs.
- [ONCALL.md](docs/ONCALL.md): agent runs in a project (the on-call: the template's actions `agent-run` and `chat-language`, the reusable workflows around them, and the contract) and the Claude Code update job.
- [TEMPLATE_UPDATES.md](docs/TEMPLATE_UPDATES.md): how a new template version reaches the projects (publish a release; a subscribed project gets one request in the chat and its ✅ does the rest).
- [ARCHITECTURE_DECISIONS.md](docs/ARCHITECTURE_DECISIONS.md): why it is built this way.

## Status

Extracted from its first project ([youtube-pip](https://github.com/dmitroderkach/youtube-pip)), where it runs in production; the timings and costs in the docs were measured there. Self-hosted CI runners stay in projects that need them; they are not part of the template.

## License

[MIT](LICENSE)
