# Changelog

All notable changes to this template are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html): for consumers of `modules/stack`, a major version means a change they must act on (a new required input, a renamed resource without a `moved` block, a gate change that needs a local apply).

## [Unreleased]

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

[Unreleased]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/dmitroderkach/ai-dev-bot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dmitroderkach/ai-dev-bot/releases/tag/v0.1.0
