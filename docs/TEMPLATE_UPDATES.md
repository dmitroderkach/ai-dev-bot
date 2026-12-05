# Template updates: how a new version reaches the projects

Projects consume `modules/stack` pinned to a version tag. Claude Code (and anything else in the template) is updated only here; a project gets the new version through one PR in its own repository, through its own checks and gate.

## 1. In the template: change, merge, **publish**

1. Changes land on `main` of the template as usual (the weekly Claude Code update opens its PR by itself: docs/ONCALL.md, "Claude Code updates"; in the template without a stack it runs with repository secrets: docs/SETUP.md, step 8).
2. **Publishing a release = notifying every subscribed project.** A new version reaches projects only through this explicit step, never because something was merged or a tag exists:
   - a GitHub Release on a `vX.Y.Z` tag, **published** (not a draft, not a pre-release), with release notes (they go into the projects' PRs);
   - who publishes: the owner (GitHub "Draft a new release" → "Publish release"), or `dev-ops release` through the template's own gate once it has its own bot (the gate App creates the tag and the release, as for any project with the release module);
   - version tags are protected by the rulesets (only the owner and the gate App create them): no workflow creates tags with `GITHUB_TOKEN`;
   - pre-releases (`vX.Y.Z-rc.N`) and drafts are for testing: no project sees them.

## 2. In a project: subscribe

There is no list of subscribers in the template, so the template holds no keys or tokens of other projects: each project pulls with its own credentials.

- Module input `template_update_enabled = true` (default false). The project's scheduler Lambda then dispatches the project's `template-update.yml` on `template_update_schedule` (default hourly, so a published release arrives within the hour; the check is a few API calls).
- Copy `examples/project/.github/workflows/template-update.yml` into the project's `.github/workflows/`. It calls the template's reusable workflow pinned to the project's current template version (`uses: …/template-update.yml@vX.Y.Z` and `template_version: vX.Y.Z`, the same as the module source `?ref=vX.Y.Z`). The PR token comes from the project's automation App through its scheduler Lambda (GitHub OIDC, the project's ci role), or from a `pr_token` secret.
- Optional: `template_repository = "<owner>/ai-dev-bot"` makes the gate build the worker image (image-build / image-publish) and run telegram-setup from the template at the version the project's module source pins in `template_source_file` (default `terraform/main.tf`), read at the commit being built. Without it they use the project repository.

## 3. What happens in the project

1. The job (`scripts/template-update/update.mjs`) reads the template pins in the project (module source, workflow pins), lists the template's **published releases** (GitHub Releases API; drafts, pre-releases and anything not a strict `vX.Y.Z` are skipped; a tag without a published release does not exist for it) and takes the newest one above the project's version.
2. It opens **one** PR from the branch `template-update` that changes only the pins, with the release notes of every version in between and a compare link. If the template changed gate files between the versions (`dev_worker_ops.tf`, `dev_worker.tf`, `ci_oidc.tf`, the gate scripts, `dev_bot.py`, `dev_ops.py`), the PR says so: the owner applies that locally. An open update PR is updated in place (never a second one); a newer release while it is open moves it to that release.
3. The PR goes through the project's normal flow: its CI, then the merge through its gate (`dev-ops merge`, ✅), then what the change needs: the plan / apply of the module change (`dev-ops plan`, or the owner's local apply for a gate change) and a new worker image from the new template version (`dev-ops publish dev-worker`; with `template_repository` set it is built from the template at the new tag).

Nothing is applied or published without the owner: the job only opens the PR.
