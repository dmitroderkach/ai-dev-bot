"""Template updates (docs/TEMPLATE_UPDATES.md): what the scheduler, dev-ops and template-apply share about a project's
template pins and its update PR.

- The pins: the template versions a project's files pin (the module source `?ref=vX.Y.Z`, links to the template's docs
  at `tree|blob/vX.Y.Z`), found and rewritten the same way everywhere (find_pins, rewrite_pins).
- The pure pin bump: a PR that changes only the template update files, each to exactly its text on main with every pin
  set to one newer version (pin_bump, re-computed byte for byte), one commit on top of main's head (update_pr).
- The template's tag of that version: its commit, and whether the template's main contains it (tag_commit).
- What changed between two versions of the template: gate, image and menu files (changed_parts).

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
# Template paths that go into the dev worker image (modules/stack/dev-worker/Dockerfile copies them; the build script
# pushes it): a release that changes one needs a new image (template-apply publishes it). Tests and their helpers are
# not in the image.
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
# The bot's command menu and the setup bundle that sets it (telegram-setup runs the bundle)
MENU_PATHS = (
    "scripts/dev-worker/src/constants/botCommands.ts",
    "scripts/dev-worker/release/setup-telegram.mjs",
)
# The compare API lists at most 300 files: a longer list may hide gate, image or menu files
COMPARE_FILES_MAX = 300


class NotPinBump(ValueError):
    """The PR is not the template update PR or not a pure pin bump; the message says why (for the log)."""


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
        raise NotPinBump("it changes nothing")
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


def _under(name, paths):
    """`name` is one of `paths` (a trailing / marks a directory)."""
    return any(name.startswith(path) if path.endswith("/") else name == path for path in paths)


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


def menu_files(files):
    """The changed template files (compare API entries or names) of the bot's menu and its setup bundle."""
    return [name for name in _file_names(files) if _under(name, MENU_PATHS)]


def compare_files(get, template, old, new):
    """The template files changed between two versions, or None when the compare cannot be read or may be cut."""
    try:
        compare = get(f"/repos/{template}/compare/{urllib.parse.quote(old)}...{urllib.parse.quote(new)}")
    except Exception as error:
        print(f"compare {old}...{new}: {error!r}")
        return None
    files = _file_names((compare or {}).get("files"))
    if len(files) >= COMPARE_FILES_MAX:
        print(f"compare {old}...{new}: {len(files)} files, the list may be cut")
        return None
    return files


def changed_parts(files):
    """{"gate", "image", "menu"}: whether the template files `files` change each part; all None (unknown: every step
    runs) when `files` is None."""
    if files is None:
        return {"gate": None, "image": None, "menu": None}
    return {"gate": bool(gate_files(files)), "image": bool(image_files(files)), "menu": bool(menu_files(files))}
