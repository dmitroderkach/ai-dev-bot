"""Template updates (docs/TEMPLATE_UPDATES.md): what the scheduler, dev-ops and template-apply share about a project's
template pins and its update PR.

- The pins: the template versions a project's files pin (the module source `?ref=vX.Y.Z`, links to the template's docs
  at `tree|blob/vX.Y.Z`, the template's reusable workflows `<template>/.github/workflows/<file>@vX.Y.Z` that a project's
  workflow calls and its composite actions `<template>/.github/actions/<name>@vX.Y.Z` that a project's job runs), found and rewritten the same way everywhere (find_pins, rewrite_pins).
- The pure pin bump: a PR that changes only the template update files, each to exactly its text on main with every pin
  set to one newer version (pin_bump, re-computed byte for byte), one commit on top of main's head (update_pr).
- The template's tag of that version: its commit, and whether the template's main contains it (tag_commit).
- Whether the template changed files of the gate between two versions (gate_change).
- The steps that run template code outside terraform (the worker image, the bot's setup): whether an update runs them,
  by the records of what they last ran from (published_steps).

Used by the scheduler (oncall_schedule.py), dev-ops (dev_ops.py, action template_merge) and template-apply
(gate/template_apply.py, in the gate bundle). Standard library only; GitHub is read through the caller's `get(path)`
(the JSON of `https://api.github.com<path>`; an HTTP error raises an exception with the status in `status` or `code`).
"""

import base64
import re
import urllib.parse

# The branch of the template update PR (the scheduler's own: rebuilt from the default branch on every change)
TEMPLATE_UPDATE_BRANCH = "template-update"
# A template version: a release vX.Y.Z or a release candidate vX.Y.Z-rc.N (a pre-release: prerelease.yml of the
# template)
VERSION_PATTERN = r"v\d+\.\d+\.\d+(?:-rc\.\d+)?"
_SEMVER = re.compile(r"^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$")
# A pin ends where the version does (not inside v1.2.0-beta or v1.2.0.1; a sentence's full stop may follow)
_PIN_END = r"(?![\w-]|\.\d)"
SHA = re.compile(r"^[0-9a-f]{40}$")

# Template paths whose change can touch the gate (the update's request says so; template-apply applies them)
GATE_PATHS = (
    "modules/stack/dev_worker_ops.tf",
    "modules/stack/dev_worker.tf",
    "modules/stack/ci_oidc.tf",
    "modules/stack/candidate.tf",
    "modules/stack/gate/",
    "modules/stack/codebuild/",
    "modules/stack/lambda/dev_bot.py",
    "modules/stack/lambda/dev_ops.py",
    "modules/stack/lambda/gate_common.py",
    "modules/stack/lambda/gate_messages.py",
    "modules/stack/lambda/template_pins.py",
    "modules/stack/alarms.tf",
    # The schema of dev-bot's Function URL statement (dev_worker.tf, aws_cloudcontrolapi_resource)
    "modules/stack/schemas/",
)
# The steps of a template update that run template code outside terraform (dev_worker_ops.tf): the dev worker image
# (image-publish of dev-worker: the worker's :latest and the fast lane's :latest-lambda, one build) and the bot's setup
# (telegram-setup: webhook, the chat menu's refresh by the fast lane). Each build that succeeded records in the ops
# bucket what it ran from (gate/published.py: the template's tag and commit). An update runs a step when the template's
# compare from the recorded commit to the new tag's commit (one compare over the whole span, however the pins reached
# main) touches one of the step's inputs below; no record, an unreadable one or an unreadable compare runs it
# (published_steps)
PUBLISHED_KEYS = {"image": "published/dev-worker.json", "telegram": "published/telegram.json"}
# The image's inputs: what modules/stack/dev-worker/Dockerfile copies and the script that builds and pushes it (the
# build context is the template's root). Tests and their helpers are not in the image.
IMAGE_PATHS = (
    "modules/stack/dev-worker/",
    "scripts/dev-worker/",
    "scripts/build-dev-worker-image.sh",
)
IMAGE_EXCLUDED_PATHS = (
    "scripts/dev-worker/tests/",
    "scripts/dev-worker/src/test-utils/",
    "scripts/dev-worker/vitest.config.ts",
)
IMAGE_EXCLUDED_PARTS = ("/__tests__/",)
IMAGE_EXCLUDED_SUFFIXES = (".test.ts", ".test.mjs", ".test.js")
# telegram-setup's inputs: the committed bundle it runs (every dependency inlined; CI checks it is the build of
# src/cli/setup-telegram.ts), its buildspec (dev_worker_ops.tf: the template checkout, the command, the fast lane it
# invokes), the webhook it sets (dev-bot's function URL, dev_worker.tf) and the secrets' names it reads and writes
# (main.tf, dev_worker.tf); and the owner chat's menu, which the fast lane it invokes sets when it changed: the commands
# (botCommands.ts), their texts in each language (i18n/<language>/menu.ts), how the menu is built (ChatMenu.ts) and what
# puts /simlimit in it (LimitSimulationScope.ts, constants/limits.ts). A `*` stands for one path segment.
TELEGRAM_PATHS = (
    "scripts/dev-worker/release/setup-telegram.mjs",
    "scripts/dev-worker/src/constants/botCommands.ts",
    "scripts/dev-worker/src/i18n/*/menu.ts",
    "scripts/dev-worker/src/services/chat/ChatMenu.ts",
    "scripts/dev-worker/src/services/limits/LimitSimulationScope.ts",
    "scripts/dev-worker/src/constants/limits.ts",
    "modules/stack/dev_worker_ops.tf",
    "modules/stack/dev_worker.tf",
    "modules/stack/main.tf",
)
# The compare API lists at most 300 files: a longer list may hide a gate file or a step's input
COMPARE_FILES_MAX = 300


class NotPinBump(ValueError):
    """The PR is not the template update PR or not a pure pin bump; the message says why (for the log)."""


class EmptyPinBump(NotPinBump):
    """The update PR changes no files: main already has what it would bring (a PR opened from a read of main from
    before a merge). Nothing to update; the owner closes it."""


def semver(tag):
    """A sortable key of vX.Y.Z or vX.Y.Z-rc.N (every rc of a version before the version itself: rc.1 < rc.2 < final),
    or None for anything else."""
    match = _SEMVER.match(str(tag or ""))
    if not match:
        return None
    major, minor, patch, rc = match.groups()
    return (int(major), int(minor), int(patch)) + ((0, int(rc)) if rc is not None else (1, 0))


def is_prerelease_version(tag):
    return semver(tag) is not None and "-rc." in str(tag)


def _pin_patterns(template):
    repo = re.escape(template)
    return (
        # The module source: git::https://github.com/<template>.git//modules/stack?ref=vX.Y.Z
        re.compile(r"(github\.com/" + repo + r"\.git//[^\"'\s?]*\?ref=)(" + VERSION_PATTERN + ")" + _PIN_END),
        # Links to the template's docs at the pinned version: github.com/<template>/tree|blob/vX.Y.Z
        re.compile(r"(github\.com/" + repo + r"/(?:tree|blob)/)(" + VERSION_PATTERN + ")" + _PIN_END),
        # A reusable workflow of the template a project's workflow calls (`uses:`, docs/ONCALL.md):
        # <template>/.github/workflows/<file>.yml@vX.Y.Z, the template's own name only (not inside another owner's path
        # or name: nothing of a name character or / before it)
        re.compile(r"((?<![\w./-])" + repo + r"/\.github/workflows/[\w.-]+\.ya?ml@)(" + VERSION_PATTERN + ")" + _PIN_END),
        # A composite action of the template a project's job runs as its steps (`uses:`, docs/ONCALL.md):
        # <template>/.github/actions/<name>@vX.Y.Z, by the same rule
        re.compile(r"((?<![\w./-])" + repo + r"/\.github/actions/[\w.-]+@)(" + VERSION_PATTERN + ")" + _PIN_END),
    )


def find_pins(text, template):
    """Every template version pinned in `text`."""
    return [match.group(2) for pattern in _pin_patterns(template) for match in pattern.finditer(text)]


def module_pins(text, template):
    """The versions of the template's module sources in `text` (not the docs links)."""
    return [match.group(2) for match in _pin_patterns(template)[0].finditer(text)]


def rewrite_pins(text, template, version):
    """`text` with every template pin set to `version`."""
    for pattern in _pin_patterns(template):
        text = pattern.sub(lambda match: match.group(1) + version, text)
    return text


def module_source(template, version):
    """The module source a project pins (terraform init records it so in .terraform/modules/modules.json)."""
    return f"git::https://github.com/{template}.git//modules/stack?ref={version}"


def pin_bump(template, files, changed, base, head):
    """(current, version) when the change is a pure pin bump of the template, else NotPinBump.

    files: the template update files; changed: the changed files ({"filename", "status"}, as GitHub lists them);
    base / head: {file: its text, None when missing} of every update file on main / at the PR head. Pure: it changes
    only update files, each modified (not added, removed or renamed) to exactly its text on main with every template pin
    set to one version above main's (the lowest pin there), at least one of them a module source; and no update file
    whose pins would move is left out."""
    names = [entry.get("filename") for entry in changed or []]
    if not names:
        raise EmptyPinBump("it changes no files")
    outside = sorted({name for name in names if name not in files})
    if outside:
        raise NotPinBump(f"it changes files other than the template update files: {', '.join(outside[:5])}")
    statuses = sorted({f"{e.get('filename')} ({e.get('status')})" for e in changed if e.get("status") != "modified"})
    if statuses:
        raise NotPinBump(f"it does not only modify files: {', '.join(statuses[:5])}")
    pins = sorted({pin for name in files if base.get(name) for pin in find_pins(base[name], template)}, key=semver)
    if not pins:
        raise NotPinBump(f"main pins no version of {template}")
    current = pins[0]
    targets = {pin for name in names for pin in find_pins(head.get(name) or "", template)}
    if len(targets) != 1:
        raise NotPinBump(f"its pins are not one version: {sorted(targets)}")
    version = targets.pop()
    if not semver(version) or semver(version) <= semver(current):
        raise NotPinBump(f"{version} is not above {current}")
    for name in files:
        original = base.get(name)
        expected = None if original is None else rewrite_pins(original, template, version)
        if name in names:
            if original is None or head.get(name) != expected or expected == original:
                raise NotPinBump(f"{name} is not exactly main's text with the pins moved to {version}")
        elif expected != original:
            raise NotPinBump(f"{name} pins the template too but is left out")
    if not any(version in module_pins(head.get(name) or "", template) for name in names):
        raise NotPinBump(f"no module source of {template} moves to {version}")
    return current, version


def _status(error):
    return getattr(error, "status", None) or getattr(error, "code", None)


def read_text(get, repo, path, ref):
    """A file of `repo` at `ref` (contents API), None when it does not exist there."""
    try:
        entry = get(f"/repos/{repo}/contents/{urllib.parse.quote(path)}?ref={urllib.parse.quote(ref)}")
    except Exception as error:
        if _status(error) == 404:
            return None
        raise
    return base64.b64decode(entry["content"]).decode("utf-8")


def update_pr(get, repo, template, files, number):
    """The template update PR `number` of `repo` as GitHub shows it now, checked: open, into main, from the update
    branch of `repo` itself (no fork), one commit on top of main's head and a pure pin bump (pin_bump). A dict with
    pr, head (its head commit), main (main's head), current, version; NotPinBump otherwise."""
    pr = get(f"/repos/{repo}/pulls/{int(number)}")
    head = pr.get("head") or {}
    if pr.get("state") != "open" or pr.get("merged"):
        raise NotPinBump(f"PR #{number} is not open")
    if (pr.get("base") or {}).get("ref") != "main":
        raise NotPinBump(f"PR #{number} does not target main")
    if (head.get("repo") or {}).get("full_name") != repo or head.get("ref") != TEMPLATE_UPDATE_BRANCH:
        raise NotPinBump(f"PR #{number} is not from the branch {TEMPLATE_UPDATE_BRANCH} of {repo}")
    sha = head.get("sha") or ""
    main = get(f"/repos/{repo}/git/ref/heads/main")["object"]["sha"]
    compare = get(f"/repos/{repo}/compare/{main}...{sha}")
    commits = compare.get("commits") or []
    parents = [parent.get("sha") for parent in (commits[0].get("parents") or [])] if len(commits) == 1 else []
    if compare.get("status") != "ahead" or compare.get("behind_by") or parents != [main]:
        raise NotPinBump(f"PR #{number} ({sha[:7]}) is not one commit on top of main ({main[:7]})")
    base = {name: read_text(get, repo, name, main) for name in files}
    tip = {name: read_text(get, repo, name, sha) for name in files}
    current, version = pin_bump(template, files, compare.get("files"), base, tip)
    return {"pr": pr, "head": sha, "main": main, "current": current, "version": version}


def tag_commit(get, template, tag):
    """(the commit of the template's tag `tag`, whether the template's main contains it). The tag is resolved through
    its ref (and its tag object for an annotated tag), so a branch of the same name never stands in; main by
    compare <commit>...main (identical or ahead). Raises when GitHub cannot tell."""
    target = get(f"/repos/{template}/git/ref/tags/{urllib.parse.quote(tag)}")["object"]
    sha = target["sha"]
    if target.get("type") == "tag":
        sha = get(f"/repos/{template}/git/tags/{sha}")["object"]["sha"]
    status = (get(f"/repos/{template}/compare/{sha}...main") or {}).get("status")
    return sha, status in ("identical", "ahead")


def _file_names(files):
    return [entry.get("filename", "") if isinstance(entry, dict) else entry for entry in files or []]


def _matches(name, path):
    """`name` is `path`, or under it when it ends with /; a `*` of `path` stands for one path segment (no /)."""
    if "*" in path:
        pattern = "[^/]*".join(re.escape(part) for part in path.split("*"))
        return re.fullmatch(pattern + (".*" if path.endswith("/") else ""), name) is not None
    return name.startswith(path) if path.endswith("/") else name == path


def _under(name, paths):
    """`name` is one of `paths` (a trailing / marks a directory, a `*` one path segment)."""
    return any(_matches(name, path) for path in paths)


def gate_files(files):
    """The changed template files (compare API entries or names) that can touch the gate."""
    return [name for name in _file_names(files) if _under(name, GATE_PATHS)]


def image_files(files):
    """The changed template files (compare API entries or names) that go into the dev worker image."""
    return [
        name
        for name in _file_names(files)
        if _under(name, IMAGE_PATHS)
        and not _under(name, IMAGE_EXCLUDED_PATHS)
        and not any(part in name for part in IMAGE_EXCLUDED_PARTS)
        and not name.endswith(IMAGE_EXCLUDED_SUFFIXES)
    ]


def telegram_files(files):
    """The changed template files (compare API entries or names) that telegram-setup runs or sets from."""
    return [name for name in _file_names(files) if _under(name, TELEGRAM_PATHS)]


# Each step's inputs among changed files
STEP_FILES = {"image": image_files, "telegram": telegram_files}


def compare_files(get, template, old, new, span=False):
    """The template files changed between two versions or commits, or None when the compare cannot be read or may be
    cut. span: `old` must come before `new` on one history (compare status identical or ahead), else None too (a
    three-dot compare of diverged commits would hide what `old` has and `new` lacks)."""
    try:
        compare = get(f"/repos/{template}/compare/{urllib.parse.quote(old)}...{urllib.parse.quote(new)}")
    except Exception as error:
        print(f"compare {old}...{new}: {error!r}")
        return None
    if span and (compare or {}).get("status") not in ("identical", "ahead"):
        print(f"compare {old}...{new}: {(compare or {}).get('status')}, not one history")
        return None
    files = _file_names((compare or {}).get("files"))
    if len(files) >= COMPARE_FILES_MAX:
        print(f"compare {old}...{new}: {len(files)} files, the list may be cut")
        return None
    return files


def gate_change(files):
    """Whether the template files `files` (compare_files) can touch the gate; None (unknown) when `files` is None."""
    return None if files is None else bool(gate_files(files))


def published_from(record, template):
    """(commit, tag) of `template` that a step last ran from, by its record (gate/published.py); None when the record
    is missing, unreadable or not one of this template (built from the project's own repository, another template)."""
    if not isinstance(record, dict) or record.get("template") != template:
        return None
    commit, tag = record.get("commit"), record.get("tag")
    if not isinstance(commit, str) or not SHA.match(commit):
        return None
    return commit, (tag if semver(tag) else None)


def published_steps(get, template, records, tag_sha):
    """Whether a template update to the tag's commit `tag_sha` runs each step of PUBLISHED_KEYS, by its record
    (records[step], read by the caller: None when missing or unreadable): {step: {"run", "from", "why"}}.

    The template's compare from the recorded commit to `tag_sha`, one over the whole span (compare_files, span=True),
    decides: a step runs when it touches one of the step's inputs (STEP_FILES; why "changed"), not when it touches none
    or the commits are the same ("unchanged"). Fail safe, the step runs: no record of the template ("none"), no commit
    to compare with, a compare that cannot be read, may be cut or cannot place the record before the tag ("unreadable").
    "from": the tag (or the short commit) the step last ran from, None without a record."""
    steps, compared = {}, {}
    for step in PUBLISHED_KEYS:
        found = published_from((records or {}).get(step), template)
        if not found:
            steps[step] = {"run": True, "from": None, "why": "none"}
            continue
        commit, tag = found
        label = tag or commit[:7]
        if commit == tag_sha:
            files = []
        elif not (isinstance(tag_sha, str) and SHA.match(tag_sha)):
            files = None
        else:
            if commit not in compared:
                compared[commit] = compare_files(get, template, commit, tag_sha, span=True)
            files = compared[commit]
        if files is None:
            steps[step] = {"run": True, "from": label, "why": "unreadable"}
        else:
            changed = bool(STEP_FILES[step](files))
            steps[step] = {"run": changed, "from": label, "why": "changed" if changed else "unchanged"}
    return steps
