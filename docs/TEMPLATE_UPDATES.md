# Template updates: how a new version reaches the projects

Projects consume `modules/stack` pinned to a version tag. Claude Code (and anything else in the template) is updated only here; a project gets the new version through one PR in its own repository, through its own checks and gate.

## 1. In the template: change, merge, **publish**

1. Changes land on `main` of the template as usual (the weekly Claude Code update opens its PR by itself: docs/ONCALL.md, "Claude Code updates"; in the template without a stack it runs with repository secrets: docs/SETUP.md, step 8).
2. **Publishing a release = notifying every subscribed project.** A new version reaches projects only through this explicit step, never because something was merged or a tag exists:
   - a GitHub Release on a `vX.Y.Z` tag, **published** (not a draft, not a pre-release), with release notes (they go into the projects' PRs);
   - who publishes: `dev-ops release` through the template's own gate (after the owner's ✅ the gate App creates the tag `vX.Y.Z` on main; `.github/workflows/release.yml` then publishes the release with that version's CHANGELOG section as its notes), or the owner by hand (GitHub "Draft a new release" → "Publish release"; release.yml leaves an existing release alone);
   - version tags are protected by the rulesets (only the owner and the gate App create them): no workflow creates tags with `GITHUB_TOKEN`;
   - pre-releases (`vX.Y.Z-rc.N`) and drafts are for testing: no project sees them.

## 2. In a project: subscribe

There is no list of subscribers in the template, so the template holds no keys or tokens of other projects: each project pulls with its own credentials.

- Module inputs `template_repository = "<owner>/ai-dev-bot"` and `template_update_enabled = true` (default false). The project's scheduler Lambda (`<prefix>-oncall-schedule`, the one that dispatches the on-call) then checks on `template_update_schedule` (default hourly, so a published release arrives within the hour; the check is a few API calls).
- The PR is opened with the project's automation App, whose key only that Lambda holds; the App needs **Contents** and **Pull requests: write** on the project. No workflow, runner, OIDC role or extra token: a PR opened by the App starts the project's checks.
- The files it moves: `template_update_files`, by default `template_source_file` (default `terraform/main.tf`). With `template_repository` set, the gate also builds the worker image (image-build / image-publish) and runs telegram-setup from the template at the version that file pins, read at the commit being built.

## 3. What happens in the project

1. The Lambda (`modules/stack/lambda/oncall_schedule.py`, action `template_update`) reads those files on the project's default branch, finds the template pins (the module source `git::https://github.com/<template>.git//modules/stack?ref=vX.Y.Z`, links to the template's docs at `tree/vX.Y.Z` or `blob/vX.Y.Z`), lists the template's **published releases** (GitHub Releases API; drafts, pre-releases and anything not a strict `vX.Y.Z` are skipped; a tag without a published release does not exist for it) and takes the newest one above the project's version (the lowest pin when they differ).
2. It opens **one** PR from the branch `template-update` that changes only the pins, with the release notes of every version in between and a compare link. If the template changed gate files between the versions (`dev_worker_ops.tf`, `dev_worker.tf`, `ci_oidc.tf`, the gate scripts, `dev_bot.py`, `dev_ops.py`), the PR says so: the owner applies that locally.
   - An open update PR is updated in place (never a second one); a newer release while it is open moves it to that release. While it already shows the newest release nothing is pushed, so its checks are not restarted every hour.
   - A PR the owner closed without merging is not reopened for that release; the next published release opens a new one.
3. The PR goes through the project's normal flow: its CI, then the merge through its gate (`dev-ops merge`, ✅), then what the change needs: the plan / apply of the module change (`dev-ops plan`, or the owner's local apply for a gate change) and a new worker image from the new template version (`dev-ops publish dev-worker`; with `template_repository` set it is built from the template at the new tag).

Nothing is applied or published without the owner: the Lambda only opens the PR. Its log (`/aws/lambda/<prefix>-oncall-schedule`) says what each run found: no pins, up to date, already open, declined, opened or updated.
