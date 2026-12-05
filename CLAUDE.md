# CLAUDE.md

Project rules live in `.cursor/` and are shared with Cursor. They are imported here so Claude Code follows the same flows; edit the `.mdc` files, not this file, to change a flow. A project created from this template keeps this file and adds its own sections (its tests, its on-call checks).

## Workflows (Cursor rules)

| User says                                                    | Follow                                                      |
| ------------------------------------------------------------ | ----------------------------------------------------------- |
| "бамп версії" [мінор / мажор], "bump version"                | **Bump Version Flow** — @.cursor/rules/bump-version.mdc     |
| "реліз флов", "залий зміни і створи реліз", "create release" | **Release Flow** — @.cursor/rules/release-flow.mdc          |
| "предреліз", "pre-release"                                   | **Release Flow**, step 3a — @.cursor/rules/release-flow.mdc |
| Writing or changing unit tests                               | **Test rules** — @.cursor/rules/tests.mdc                   |

Run the flows step by step in the order the rule gives; when a step fails (e.g. PR checks), stop and handle it as the rule says before continuing.

## Language

- Talk to the owner in Ukrainian (this chat, Telegram messages).
- Everything in the repository and on GitHub is in English: code, comments, docs, commit messages, branch names, PR titles and descriptions, PR / issue comments, CHANGELOG.

## Commit and PR conventions

- Commit message for a release = the first line of `PR_DESCRIPTION.md` (after `# `). `PR_DESCRIPTION.md` is git-ignored and never committed.
- Squash-merge PRs; the version tag points at the merge commit on `main` (the gate creates it: `dev-ops release`).

## Checks before a push

Run what the change touches (CI runs all of them: `.github/workflows/ci.yml`, jobs `lint`, `node-tests`, `python-tests`, `terraform`):

- `npm ci && npm run lint && npm run prettier`
- `npm test` (the worker, fast lane and on-call unit tests; it clears the worker's own environment so tests see the example project)
- `cd modules/stack/lambda && python3 -m unittest discover -s tests` (Python 3.12, boto3, PyJWT, tzdata), `python3 -m py_compile modules/stack/lambda/*.py modules/stack/codebuild/*.py modules/stack/gate/*.py`
- `terraform fmt -check -recursive`, `terraform -chdir=examples/project init -backend=false && terraform -chdir=examples/project validate`
- The worker image (`modules/stack/dev-worker/`, `scripts/dev-worker/`): `dev-worker-image.yml` builds it and runs the isolation check on the PR.

## Module compatibility

`modules/stack` is consumed by projects pinned to a tag. A change that renames a resource needs a `moved` block in the module; a new input needs a default or a CHANGELOG note; anything that changes the gate (`dev_worker_ops.tf`, the gate's roles, Lambdas and scripts, the permissions boundary) means every consumer applies it locally: say so in the PR and the CHANGELOG.

## On-call

- "Розбери онкол-прогін <run URL>": download the run's artifacts (`gh run download <id> -n oncall` and the project's own) and the agent's transcript from the private state bucket (`aws s3 cp s3://$STATE_BUCKET/oncall/<id>/claude-transcript.jsonl .`), read `report.txt` and `claude-transcript.jsonl` first, then continue the investigation. How it works: `docs/ONCALL.md`.
