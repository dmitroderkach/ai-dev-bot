# ai-dev-bot

A template for running a software project from a Telegram chat with Claude Code doing the hands-on work, on the owner's own AWS account, with the owner's button in front of every step that changes something outside a branch.

- **Dev worker**: Claude Code (Agent SDK) on an on-demand ECS Fargate task. `/up` in Telegram (or just a task) starts it; it restores the conversation, the working copy and its memory from S3, works in the repository (branches, PRs, CI) and stops itself after 10 idle minutes. Voice in and out, photos and files both ways, questions and plans as buttons, scheduled tasks.
- **Fast lane**: a small Lambda assistant in the same chat that takes every message first, answers quick questions in seconds without waking the worker, and hands real work over to it.
- **Gate**: the worker cannot merge, tag or change AWS. `dev-ops merge`, `dev-ops release`, `dev-ops plan` and `dev-ops publish` send the owner a request built from GitHub / AWS facts with ✅; only then does a separate GitHub App merge or tag, or CodeBuild apply exactly the plan the owner saw. IAM, not the bot, is the barrier: a permissions boundary keeps every gated apply inside the project.
- **On-call**: a daily job runs the project's checks on a GitHub-hosted runner, has Claude investigate failures in an isolated, read-only session and posts the report to the chat; the worker continues from it on request.
- **Claude Code updates**: a weekly job tries the newest Claude Code against the worker's tests and opens a PR for the owner's ✅.

![Trust tiers](docs/images/dev-worker-trust-tiers.png)

## Layout

| Path                     | What                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `modules/stack/`         | the Terraform module: worker, dev-bot, fast lane, gate, scheduler, CI role (GitHub OIDC), boundary, budget |
| `examples/project/`      | a root configuration that calls the module                                                                 |
| `scripts/dev-worker/`    | the worker and the fast lane (Node), their prompts and tests                                               |
| `scripts/claude-update/` | the weekly Claude Code update job                                                                          |
| `scripts/oncall/`        | the on-call frame: the isolated agent, secret scrubbing, report delivery                                   |
| `.github/workflows/`     | CI, the worker image, the on-call and update jobs (GitHub-hosted runners)                                  |
| `docs/`                  | setup, the worker, the workflow overview, the on-call, architecture decisions                              |

## Docs

- [SETUP.md](docs/SETUP.md): the owner's checklist for a new project.
- [AI_DEV_WORKFLOW.md](docs/AI_DEV_WORKFLOW.md): the overview and the safety model.
- [DEV_WORKER.md](docs/DEV_WORKER.md): the worker, the fast lane and the gate in detail.
- [ONCALL.md](docs/ONCALL.md): the on-call and the Claude Code update jobs.
- [TEMPLATE_UPDATES.md](docs/TEMPLATE_UPDATES.md): how a new template version reaches the projects (publish a release; projects subscribe and get a PR).
- [ARCHITECTURE_DECISIONS.md](docs/ARCHITECTURE_DECISIONS.md): why it is built this way.

## Status

Extracted from its first project ([youtube-pip](https://github.com/dmitroderkach/youtube-pip)), where it runs in production; the docs still use that project's names and figures in examples. Self-hosted CI runners stay in projects that need them; they are not part of the template.

## License

[MIT](LICENSE)
