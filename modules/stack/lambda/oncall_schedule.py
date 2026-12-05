"""Scheduler Lambda (modules/stack/oncall_schedule.tf): EventBridge Scheduler starts the project's scheduled workflows
(the daily on-call, the weekly Claude Code update) through workflow_dispatch with the automation GitHub App, and mints a
short-lived App token for the Claude Code update job (action app_token: push a branch and open the PR as the App, so
the PR's checks run; a PR opened with GITHUB_TOKEN starts no workflows).

Template updates (action template_update, docs/TEMPLATE_UPDATES.md): a stepper that walks a new template release
through the project, at most one step a run: it opens or updates one PR (branch `template-update`) that moves only the
template pins, through the GitHub API with the same App (a PR opened by the App starts the project's checks), tells the
owner's chat, and asks dev-ops for the merge, the plan and the image publish in turn. It never merges, applies or
publishes: dev-ops sends the same requests the worker can ask for, and the gate acts on the owner's ✅.

Env: GITHUB_OWNER, GITHUB_REPO, GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY_SECRET_ARN,
SCHEDULED_WORKFLOW, SCHEDULED_REF, TEMPLATE_REPOSITORY, TEMPLATE_UPDATE_FILES (comma-separated),
TEMPLATE_UPDATE_PRERELEASES ("true": release candidates too); for the template update flow: STATE_BUCKET,
ONCALL_SECRET_ARN (telegram_bot_token, telegram_chat_id, github_read_token), DEV_OPS_FUNCTION,
DEV_WORKER_REPO, MODULE_VERSION (the template version this Lambda was applied from; empty when unknown),
TERRAFORM_DIR and LAYER_SCRIPT (the owner's local apply commands).
"""

import base64
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3
import jwt

from gate_common import StateStore, TelegramApi, owner_reason

_secrets_client = boto3.client("secretsmanager")
_s3_client = boto3.client("s3")
_lambda_client = boto3.client("lambda")
_ecr_client = boto3.client("ecr")
_secret_cache = {}


def _read_secret(secret_arn):
    cached = _secret_cache.get(secret_arn)
    if cached is not None:
        return cached
    value = _secrets_client.get_secret_value(SecretId=secret_arn).get("SecretString")
    if value is None:
        raise ValueError(f"SecretString is empty for secret: {secret_arn}")
    _secret_cache[secret_arn] = value
    return value


def _github_app_jwt():
    private_key = _read_secret(os.environ["GITHUB_APP_PRIVATE_KEY_SECRET_ARN"])
    now = int(time.time())
    payload = {"iat": now - 60, "exp": now + 540, "iss": os.environ["GITHUB_APP_ID"]}
    return jwt.encode(payload, private_key, algorithm="RS256")


def _github_installation_token(permissions=None):
    """An installation token of the App; with `permissions`, narrowed to them and to this repository."""
    url = f"https://api.github.com/app/installations/{os.environ['GITHUB_APP_INSTALLATION_ID']}/access_tokens"
    body = None
    if permissions:
        body = json.dumps({"repositories": [os.environ["GITHUB_REPO"]], "permissions": permissions}).encode("utf-8")
    req = urllib.request.Request(
        url=url,
        method="POST",
        data=body,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {_github_app_jwt()}",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "ai-dev-bot-scheduler",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))["token"]


def _github_dispatch_workflow(workflow, ref, installation_token):
    owner, repo = os.environ["GITHUB_OWNER"], os.environ["GITHUB_REPO"]
    req = urllib.request.Request(
        url=f"https://api.github.com/repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches",
        method="POST",
        data=json.dumps({"ref": ref}).encode("utf-8"),
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {installation_token}",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "ai-dev-bot-scheduler",
        },
    )
    with urllib.request.urlopen(req, timeout=10) as response:
        return response.status


# ---- Template updates ----

TEMPLATE_UPDATE_BRANCH = "template-update"
# A template version: a release vX.Y.Z or a release candidate vX.Y.Z-rc.N (a pre-release: prerelease.yml of the
# template)
_VERSION = r"v\d+\.\d+\.\d+(?:-rc\.\d+)?"
_SEMVER = re.compile(r"^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$")
# A pin ends where the version does (not inside v1.2.0-beta or v1.2.0.1; a sentence's full stop may follow)
_PIN_END = r"(?![\w-]|\.\d)"
# Template paths whose change can touch the gate (the owner applies such a version locally in a project)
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
    "modules/stack/alarms.tf",
)
# Template paths that go into the dev worker image (modules/stack/dev-worker/Dockerfile copies them; the build script
# pushes it): a release that changes one needs `dev-ops publish dev-worker` in the project. Tests and their helpers are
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
# The compare API lists at most 300 files: a longer list may hide gate or image files
COMPARE_FILES_MAX = 300
# A PR body is limited to 65536 characters
_PR_BODY_LIMIT = 60000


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
        re.compile(r"(github\.com/" + repo + r"\.git//[^\"'\s?]*\?ref=)(" + _VERSION + ")" + _PIN_END),
        # Links to the template's docs at the pinned version: github.com/<template>/tree|blob/vX.Y.Z
        re.compile(r"(github\.com/" + repo + r"/(?:tree|blob)/)(" + _VERSION + ")" + _PIN_END),
    )


def find_pins(text, template):
    """Every template version pinned in `text`."""
    return [match.group(2) for pattern in _pin_patterns(template) for match in pattern.finditer(text)]


def rewrite_pins(text, template, version):
    """`text` with every template pin set to `version`."""
    for pattern in _pin_patterns(template):
        text = pattern.sub(lambda match: match.group(1) + version, text)
    return text


def _published_after(releases, current, prereleases=False):
    """Releases above `current`: published (not drafts) with a vX.Y.Z tag; with `prereleases`, also pre-releases and
    vX.Y.Z-rc.N tags."""
    return [
        release
        for release in releases or []
        if not release.get("draft")
        and semver(release.get("tag_name"))
        and (prereleases or (not release.get("prerelease") and not is_prerelease_version(release["tag_name"])))
        and (current is None or semver(release["tag_name"]) > semver(current))
    ]


def _is_prerelease(release):
    return bool(release.get("prerelease")) or is_prerelease_version(release.get("tag_name"))


def _trusted(release, on_main):
    """A final release as before; a pre-release only when `on_main(tag)` says its tag commit is on the template's main
    (rc tags are not protected by the rulesets: anyone with Contents: write can create one, on any commit)."""
    return not _is_prerelease(release) or (on_main is not None and on_main(release["tag_name"]))


def pick_release(releases, current, prereleases=False, on_main=None):
    """The newest published release above `current` (not a draft, a vX.Y.Z tag; with `prereleases`, also a pre-release
    or a vX.Y.Z-rc.N tag whose commit `on_main` confirms), or None. A project on an rc moves to that version's final
    release either way."""
    candidates = sorted(_published_after(releases, current, prereleases), key=lambda r: semver(r["tag_name"]))
    return next((release for release in reversed(candidates) if _trusted(release, on_main)), None)


def releases_between(releases, current, target, prereleases=False, on_main=None):
    """The published releases after `current` up to and including `target`, oldest first (their notes go to the PR)."""
    chosen = [
        release
        for release in _published_after(releases, current, prereleases)
        if semver(release["tag_name"]) <= semver(target) and _trusted(release, on_main)
    ]
    return sorted(chosen, key=lambda release: semver(release["tag_name"]))


def _file_names(files):
    return [entry.get("filename", "") if isinstance(entry, dict) else entry for entry in files or []]


def _under(name, paths):
    """`name` is one of `paths` (a trailing / marks a directory)."""
    return any(name.startswith(path) if path.endswith("/") else name == path for path in paths)


def gate_files(files):
    """The changed template files (compare API entries) that can touch the gate."""
    return [name for name in _file_names(files) if _under(name, GATE_PATHS)]


def image_files(files):
    """The changed template files (compare API entries) that go into the dev worker image."""
    return [
        name
        for name in _file_names(files)
        if _under(name, IMAGE_PATHS)
        and not _under(name, IMAGE_EXCLUDED_PATHS)
        and not any(part in name for part in IMAGE_EXCLUDED_PARTS)
        and not name.endswith(IMAGE_EXCLUDED_SUFFIXES)
    ]


def pr_title(template, version):
    return f"Template {template.split('/')[-1]} {version}"


def pr_body(template, current, target, releases, gate, files):
    pinned = ", ".join(f"`{name}`" for name in files)
    lines = [
        f"Moves this project to the template release **{target}** of `{template}` (from {current}).",
        "",
        f"This PR changes only the template pins ({pinned}). Opened by the project's scheduler Lambda (template updates, "
        f"docs/TEMPLATE_UPDATES.md of the template); it goes through this project's normal checks and gate.",
        "",
    ]
    if gate is None:
        lines += [
            f"> **Gate change unknown**: the compare of {current}...{target} could not be read or is too long; the "
            "plan report says whether the owner applies this change locally.",
            "",
        ]
    elif gate:
        listed = ", ".join(f"`{name}`" for name in gate)
        lines += [
            f"> **Gate change**: between {current} and {target} the template changed files of the gate ({listed}). "
            "The owner applies this change locally (no ✅ for gate changes).",
            "",
        ]
    lines += [
        "After the merge: the module change needs a plan / apply, and a new worker image from this template version "
        "when the image files changed (image publish). The scheduler asks for each step in the owner's chat.",
        "",
    ]
    for release in releases:
        lines += [f"## {release['tag_name']}", "", (release.get("body") or "(no release notes)").strip(), ""]
    compare = f"Template changes: https://github.com/{template}/compare/{current}...{target}"
    body = "\n".join(lines)
    if len(body) > _PR_BODY_LIMIT:
        body = body[:_PR_BODY_LIMIT] + "\n\n(release notes cut; see the compare link)\n"
    return body + "\n" + compare


class GitHubError(Exception):
    def __init__(self, status, message):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status


def _github(path, token=None, method="GET", body=None):
    """A GitHub REST call; the parsed JSON (None for an empty answer). Raises GitHubError on an HTTP error."""
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ai-dev-bot-scheduler",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url=f"https://api.github.com{path}", method=method, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            text = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        raise GitHubError(error.code, error.read().decode("utf-8", "replace")[:300]) from error
    return json.loads(text) if text else None


def _read_file(repo, path, ref, token):
    """(text, exists) of a file of `repo` at `ref`."""
    quoted = urllib.parse.quote(path)
    try:
        entry = _github(f"/repos/{repo}/contents/{quoted}?ref={urllib.parse.quote(ref)}", token)
    except GitHubError as error:
        if error.status == 404:
            return None, False
        raise
    return base64.b64decode(entry["content"]).decode("utf-8"), True


def _tag_on_main(template, tag, token):
    """The tag's commit is on the template's main (compare <commit>...main is identical or ahead); False when it is not
    or cannot be read. The tag is resolved to its commit first (an annotated tag through its tag object), so a branch
    of the same name cannot stand in for it."""
    try:
        target = _template_get(f"/repos/{template}/git/ref/tags/{urllib.parse.quote(tag)}", token)["object"]
        sha = target["sha"]
        if target.get("type") == "tag":
            sha = _template_get(f"/repos/{template}/git/tags/{sha}", token)["object"]["sha"]
        status = (_template_get(f"/repos/{template}/compare/{sha}...main", token) or {}).get("status")
    except (GitHubError, KeyError, TypeError) as error:
        print(f"pre-release {tag}: cannot check it is on main of {template}: {error!r}; skipped")
        return False
    if status in ("identical", "ahead"):
        return True
    print(f"pre-release {tag}: its commit {sha[:7]} is not on main of {template} ({status}); skipped")
    return False


def _template_get(path, token):
    """A read of the public template: with the App token (its rate limit), without one if GitHub refuses it."""
    try:
        return _github(path, token)
    except GitHubError as error:
        if error.status not in (401, 403, 404):
            raise
        return _github(path)


def _template_settings():
    template = os.environ.get("TEMPLATE_REPOSITORY", "")
    if not template:
        raise ValueError("TEMPLATE_REPOSITORY is not set (module input template_repository)")
    files = [name.strip() for name in os.environ.get("TEMPLATE_UPDATE_FILES", "").split(",") if name.strip()]
    if not files:
        raise ValueError("TEMPLATE_UPDATE_FILES is empty")
    return template, files


def _compare_files(template, old, new, token):
    """The template files changed between two versions, or None when the compare cannot be read or may be cut."""
    try:
        compare = _template_get(f"/repos/{template}/compare/{old}...{new}", token)
    except GitHubError as error:
        print(f"compare {old}...{new}: {error}")
        return None
    files = _file_names((compare or {}).get("files"))
    if len(files) >= COMPARE_FILES_MAX:
        print(f"compare {old}...{new}: {len(files)} files, the list may be cut")
        return None
    return files


def template_update():
    """One step of the template update flow (docs/TEMPLATE_UPDATES.md, "The flow in the chat"). The step is derived
    from GitHub and from the template version this Lambda was applied from: main pins a version above it → merged, not
    applied yet (plan); main at the version of the recorded update and this Lambda applied from it → the image and the
    closing message; otherwise the update PR (open / update it, announce it, CI, merge request). The state file only
    keeps the PR's facts and what was already sent."""
    template, files = _template_settings()
    project = f"{os.environ['GITHUB_OWNER']}/{os.environ['GITHUB_REPO']}"
    token = _github_installation_token({"contents": "write", "pull_requests": "write"})

    base_branch = _github(f"/repos/{project}", token)["default_branch"]
    contents = {}
    for name in files:
        text, exists = _read_file(project, name, base_branch, token)
        if exists:
            contents[name] = text
    pins = sorted({pin for text in contents.values() for pin in find_pins(text, template)}, key=semver)
    if not pins:
        print(f"no pin of {template} in {', '.join(files)}: nothing to do")
        return {"status": "no-pins"}
    # Mixed pins: the lowest one is the version the project is on
    current = pins[0]
    compared = {}

    def compare(old, new):
        if (old, new) not in compared:
            compared[(old, new)] = _compare_files(template, old, new, token)
        return compared[(old, new)]

    flow = UpdateFlow(project, template, token, compare)
    applied = os.environ.get("MODULE_VERSION", "").strip()
    if semver(applied) and semver(current) > semver(applied):
        return flow.merged(current, applied)
    if semver(flow.version()) and semver(current) >= semver(flow.version()):
        return flow.after_merge(applied)
    return flow.before_merge(_sync_pr(project, template, token, base_branch, contents, current, compare), current)


def _sync_pr(project, template, token, base_branch, contents, current, compare):
    """Open or update the template update PR when the template published a newer release than the project pins:
    {"status": up-to-date | declined | open | updated | opened, "version", "number", "url", "head"}."""
    releases = _template_get(f"/repos/{template}/releases?per_page=100", token)
    prereleases = os.environ.get("TEMPLATE_UPDATE_PRERELEASES", "").strip().lower() == "true"
    checked = {}

    def on_main(tag):
        if tag not in checked:
            checked[tag] = _tag_on_main(template, tag, token)
        return checked[tag]

    target = pick_release(releases, current, prereleases, on_main)
    if not target:
        print(f"{project} is on {current}; no newer published release of {template}")
        return {"status": "up-to-date", "current": current}
    version = target["tag_name"]
    changed = {name: rewrite_pins(text, template, version) for name, text in contents.items()}
    changed = {name: text for name, text in changed.items() if text != contents[name]}

    owner = os.environ["GITHUB_OWNER"]
    open_prs = _github(
        f"/repos/{project}/pulls?state=open&head={urllib.parse.quote(f'{owner}:{TEMPLATE_UPDATE_BRANCH}')}", token
    )
    open_pr = open_prs[0] if open_prs else None
    title = pr_title(template, version)
    if not open_pr:
        # The owner closed the PR of this release without merging: do not reopen it every hour (the next release will)
        closed = _github(
            f"/repos/{project}/pulls?state=closed&per_page=20"
            f"&head={urllib.parse.quote(f'{owner}:{TEMPLATE_UPDATE_BRANCH}')}",
            token,
        )
        declined = next((pr for pr in closed or [] if pr.get("title") == title and not pr.get("merged_at")), None)
        if declined:
            print(f"{declined['html_url']} ({version}) was closed without a merge: waiting for a newer release")
            return {"status": "declined", "url": declined["html_url"], "version": version}
    # Already at this release on the branch: nothing to push (an hourly force-push would restart its checks)
    if open_pr and all(
        _read_file(project, name, TEMPLATE_UPDATE_BRANCH, token)[0] == text for name, text in changed.items()
    ):
        print(f"{open_pr['html_url']} already moves to {version}")
        return {
            "status": "open",
            "url": open_pr["html_url"],
            "version": version,
            "number": open_pr["number"],
            "head": (open_pr.get("head") or {}).get("sha"),
        }

    base_sha = _github(f"/repos/{project}/git/ref/heads/{urllib.parse.quote(base_branch)}", token)["object"]["sha"]
    base_tree = _github(f"/repos/{project}/git/commits/{base_sha}", token)["tree"]["sha"]
    tree = _github(
        f"/repos/{project}/git/trees",
        token,
        "POST",
        {
            "base_tree": base_tree,
            "tree": [{"path": name, "mode": "100644", "type": "blob", "content": text} for name, text in changed.items()],
        },
    )["sha"]
    commit = _github(
        f"/repos/{project}/git/commits",
        token,
        "POST",
        {
            "message": f"{title}\n\nTemplate pins {current} -> {version} (template update).",
            "tree": tree,
            "parents": [base_sha],
        },
    )["sha"]
    # Our own branch, rebuilt from the default branch on every change: an open PR always shows the newest release
    try:
        _github(
            f"/repos/{project}/git/refs/heads/{TEMPLATE_UPDATE_BRANCH}", token, "PATCH", {"sha": commit, "force": True}
        )
    except GitHubError as error:
        if error.status not in (404, 422):
            raise
        _github(f"/repos/{project}/git/refs", token, "POST", {"ref": f"refs/heads/{TEMPLATE_UPDATE_BRANCH}", "sha": commit})

    files = compare(current, version)
    body = pr_body(
        template,
        current,
        version,
        releases_between(releases, current, version, prereleases, on_main),
        None if files is None else gate_files(files),
        list(changed),
    )
    if open_pr:
        _github(f"/repos/{project}/pulls/{open_pr['number']}", token, "PATCH", {"title": title, "body": body})
        print(f"updated {open_pr['html_url']} -> {version}")
        return {
            "status": "updated",
            "url": open_pr["html_url"],
            "version": version,
            "number": open_pr["number"],
            "head": commit,
        }
    pr = _github(
        f"/repos/{project}/pulls",
        token,
        "POST",
        {"title": title, "head": TEMPLATE_UPDATE_BRANCH, "base": base_branch, "body": body},
    )
    print(f"opened {pr['html_url']} -> {version}")
    return {"status": "opened", "url": pr["html_url"], "version": version, "number": pr["number"], "head": commit}


# ---- Template update flow: the chat, dev-ops, the state file ----

# The flow's record in the worker's state bucket: what was announced and requested (dedup only; the step itself comes
# from GitHub and MODULE_VERSION). The worker may write it too: at most a superfluous request, never an action.
STATE_KEY = "state/template-update.json"
# A dev-ops request expires after an hour (dev-bot's GATE_TTL_SECONDS); one not acted upon is sent again after this long
RESEND_SECONDS = 24 * 3600
# Check runs that count as passed: the rule of dev-ops `merge` (dev_ops.py, CHECK_OK), which refuses anything else
CHECK_OK = {"success", "neutral", "skipped"}
# At most this many failed check names in the chat
CHECK_NAMES_SHOWN = 5


def checks_verdict(runs):
    """("pending" | "failed" | "green", failed names) of a commit's check runs, as dev-ops `merge` judges them: no runs
    or one still running is pending; failed only once every run completed."""
    if not runs or any(run.get("status") != "completed" for run in runs):
        return "pending", []
    failed = [run.get("name", "?") for run in runs if run.get("conclusion") not in CHECK_OK]
    return ("failed", failed) if failed else ("green", [])


def _state_store():
    # No s3:ListBucket (oncall_schedule.tf): a missing record reads as AccessDenied
    return StateStore(_s3_client, os.environ["STATE_BUCKET"], access_denied_is_missing=True)


def _oncall():
    """The on-call secret: telegram_bot_token, telegram_chat_id, github_read_token."""
    return json.loads(_read_secret(os.environ["ONCALL_SECRET_ARN"]))


_telegram = {"api": None}


def _telegram_api():
    """The Bot API client for the owner's chat (the on-call secret's bot, as dev-ops and the gate's reports use)."""
    if _telegram["api"] is None:
        oncall = _oncall()
        _telegram["api"] = TelegramApi(oncall["telegram_bot_token"], oncall["telegram_chat_id"])
    return _telegram["api"]


def _invoke_dev_ops(event):
    """dev-ops' answer to `event` (its request id / build id, or {"error": …}); raises when the invocation failed."""
    response = _lambda_client.invoke(FunctionName=os.environ["DEV_OPS_FUNCTION"], Payload=json.dumps(event).encode())
    raw = response["Payload"].read()
    answer = json.loads(raw or b"{}")
    if response.get("FunctionError"):
        raise RuntimeError(f"dev-ops {event.get('action')} failed: {raw[:300]!r}")
    return answer if isinstance(answer, dict) else {"error": f"unexpected answer {answer!r}"}


def _check_runs(project, sha, app_token):
    """The check runs of a commit, read as dev-ops reads them (github_read_token, anonymous without it); with the App
    token when that is refused (a private repository)."""
    path = f"/repos/{project}/commits/{sha}/check-runs?per_page=100"
    read_token = (_oncall().get("github_read_token") or "").strip() or None
    try:
        return (_github(path, read_token) or {}).get("check_runs", [])
    except GitHubError as error:
        if error.status not in (401, 403, 404):
            raise
        return (_github(path, app_token) or {}).get("check_runs", [])


def _latest_image_pushed_at():
    """When dev-worker:latest was pushed (epoch seconds), or None when there is no such image."""
    try:
        details = _ecr_client.describe_images(
            repositoryName=os.environ["DEV_WORKER_REPO"], imageIds=[{"imageTag": "latest"}]
        )["imageDetails"]
    except Exception as error:
        if "ImageNotFound" not in repr(error):
            raise
        return None
    pushed = details[0].get("imagePushedAt") if details else None
    if pushed is None:
        return None
    return pushed.timestamp() if hasattr(pushed, "timestamp") else float(pushed)


class DevOpsRefused(Exception):
    """dev-ops answered {"error": …}: no request was sent."""


def local_apply_commands():
    """The owner's local apply of main (a gate change), from the project repository's root."""
    terraform_dir = os.environ.get("TERRAFORM_DIR") or "terraform"
    layer = os.environ.get("LAYER_SCRIPT") or (
        f"{terraform_dir}/.terraform/modules/stack/modules/stack/lambda/build-layer.sh"
    )
    return "\n".join(
        [
            "git checkout main && git pull",
            f"terraform -chdir={terraform_dir} init",
            f"bash {layer}",
            f"terraform -chdir={terraform_dir} plan -out=tfplan",
            f"terraform -chdir={terraform_dir} apply tfplan",
        ]
    )


def _pr_ref(state):
    return f"PR #{state['pr']}" if state.get("pr") else "PR"


def announce_text(template, state):
    """Step 1: the new release and its PR (once per version)."""
    gate, image = state.get("gate"), state.get("image")
    if gate is None:
        gate_line = "Зміна гейта: невідомо (не вдалося порівняти версії), скаже звіт плану."
    elif gate:
        gate_line = f"Зміна гейта: так (файлів гейта: {len(gate)}), після мерджу потрібен твій локальний apply."
    else:
        gate_line = "Зміна гейта: ні, після мерджу apply кнопкою."
    if image is None:
        image_line = "Новий образ: мабуть (не вдалося порівняти), після apply попрошу опублікувати."
    elif image:
        image_line = "Новий образ: так, після apply попрошу опублікувати dev-worker."
    else:
        image_line = "Новий образ: ні."
    return "\n".join(
        [
            f"🧩 Шаблон {template.split('/')[-1]} {state['version']} (зараз {state.get('from', '?')}) → "
            f"{_pr_ref(state)}: {state.get('pr_url', '')}",
            gate_line,
            image_line,
            "Чекаю CI, далі запит на мердж. Протермінований запит повторю раз на добу; одразу — попроси воркера.",
        ]
    )


def red_text(state, sha, failed):
    """Step 2, red checks (once per head commit)."""
    names = ", ".join(failed[:CHECK_NAMES_SHOWN]) + (" …" if len(failed) > CHECK_NAMES_SHOWN else "")
    return (
        f"🔴 Шаблон {state['version']}, {_pr_ref(state)}: перевірки впали на {sha[:7]} ({names}). "
        f"Мердж не прошу, доки не позеленіють: {state.get('pr_url', '')}/checks"
    )


def merged_text(state, apply_seen=True):
    """Step 3: merged, the plan requested; a gate change spells out the owner's local apply."""
    gate, image = state.get("gate"), state.get("image")
    lines = [f"✅ Шаблон {state['version']} у main ({_pr_ref(state)}). Запросив terraform plan, звіт прийде окремо."]
    if gate:
        lines += [
            "🔒 Зміна гейта: кнопки Apply не буде, потрібен твій локальний apply з кореня репозиторію проєкту:",
            local_apply_commands(),
        ]
    elif gate is None:
        lines += [
            "Якщо звіт скаже про захищені ресурси (🔒), застосуй локально з кореня репозиторію проєкту:",
            local_apply_commands(),
        ]
    else:
        lines.append("Гейт не змінюється: застосуй кнопкою ✅ Apply під звітом.")
    if not apply_seen:
        publish = "; після apply опублікуй образ: попроси воркера dev-ops publish dev-worker."
        lines.append(
            "Застосування я не бачу (версія модуля невідома), тож далі цей реліз не веду"
            + (publish if image or image is None else ".")
        )
    elif image or image is None:
        lines.append("Після apply я сам це побачу й попрошу опублікувати образ dev-worker.")
    else:
        lines.append("Образ не змінився, публікувати не треба. Після apply я сам це побачу.")
    return "\n".join(lines)


def done_text(state, published):
    """Step 5: the closing message."""
    parts = [f"🏁 Шаблон {state['version']} готовий: {_pr_ref(state)} змерджено, інфраструктуру застосовано"]
    if published:
        return (
            parts[0]
            + ", образ dev-worker опубліковано. Після публікації прийшов ще один план (fast lane на новому образі): "
            "застосуй його кнопкою, якщо ще ні."
        )
    return parts[0] + ". Образ не змінювався."


def failed_text(state, label, error):
    reason = owner_reason(error)
    return f"⚠️ Шаблон {state['version']}: не вдалося надіслати {label}: {reason}. Спробую знову за годину."


class UpdateFlow:
    """The template update's steps with their dedup: the state file, the owner's chat and dev-ops requests."""

    def __init__(self, project, template, token, compare):
        self.project = project
        self.template = template
        self.token = token
        self.compare = compare
        self.now = int(time.time())
        self.store = _state_store()
        stored = self.store.read(STATE_KEY)
        self.state = stored.value if stored and isinstance(stored.value, dict) else None
        self.etag = stored.etag if stored else None

    def version(self):
        return (self.state or {}).get("version")

    # -------------------------------------------------------------- record

    def _save(self):
        if self.etag:
            self.etag = self.store.put(STATE_KEY, self.state, if_match=self.etag, ensure_ascii=False)
        else:
            self.etag = self.store.put(STATE_KEY, self.state, if_none_match=True, ensure_ascii=False)

    def _drop(self, why):
        if self.state is None and self.etag is None:
            return
        self.store.delete(STATE_KEY)
        print(f"template update state cleared: {why}")
        self.state, self.etag = None, None

    def _start(self, version, old, pr=None, url=None):
        """A new record for the update to `version`: the PR's facts and what changed between the versions."""
        files = self.compare(old, version)
        self.state = {
            "version": version,
            "from": old,
            "pr": pr,
            "pr_url": url,
            "gate": None if files is None else gate_files(files),
            "image": None if files is None else image_files(files),
            "created_at": self.now,
            "requests": {},
            "notices": {},
        }
        self._save()

    # -------------------------------------------------------------- chat and dev-ops

    def _say_once(self, kind, key, text):
        """Send `text` unless the `kind` message was already sent for `key`; True when sent. A failed send raises (the
        next run sends it again)."""
        notices = self.state.setdefault("notices", {})
        if notices.get(kind) == key:
            return False
        api = _telegram_api()
        api.call("sendMessage", TelegramApi.plain(api.chat_id, text))
        notices[kind] = key
        self._save()
        return True

    def _request(self, step, key, event, label):
        """Ask dev-ops for `event` once per `key`; again only after RESEND_SECONDS (the request expired unanswered).
        sent | resent | waiting | failed (the owner hears of a failure once per key; the next run tries again)."""
        requests = self.state.setdefault("requests", {})
        sent = requests.get(step) or {}
        same = sent.get("key") == key
        if same and self.now - int(sent.get("sent_at") or 0) < RESEND_SECONDS:
            return "waiting"
        try:
            answer = _invoke_dev_ops(event)
            if answer.get("error"):
                raise DevOpsRefused(answer["error"])
        except Exception as error:
            print(f"dev-ops {event.get('action')} for {key}: {error!r}")
            self._say_once(f"{step}-failed", key, failed_text(self.state, label, error))
            return "failed"
        requests[step] = {
            "key": key,
            "sent_at": self.now,
            "count": int(sent.get("count") or 0) + 1 if same else 1,
            "id": str(answer.get("request_id") or answer.get("run_id") or ""),
        }
        self._save()
        print(f"dev-ops {event.get('action')} requested for {key}: {answer}")
        return "resent" if same else "sent"

    # -------------------------------------------------------------- steps

    def before_merge(self, result, current):
        """Steps 1 and 2: the PR announced once per version; its head's checks; the merge request when green."""
        status = result["status"]
        if status == "up-to-date":
            # A recorded update main never reached and no newer release (unpublished meanwhile): nothing to follow
            self._drop(f"no newer release than {current}")
            return result
        if status == "declined":
            if self.version() == result["version"]:
                self._drop(f"{result['url']} closed without a merge")
            return result
        version, number = result["version"], result["number"]
        if not self.state or self.state.get("version") != version or self.state.get("pr") != number:
            self._start(version, current, number, result["url"])
        if self._say_once("announce", version, announce_text(self.template, self.state)):
            return {**result, "step": "announced"}
        if status != "open" or not result.get("head"):
            # Just pushed: its checks start now
            return {**result, "step": "ci"}
        head = result["head"]
        verdict, failed = checks_verdict(_check_runs(self.project, head, self.token))
        if verdict == "pending":
            return {**result, "step": "ci"}
        if verdict == "failed":
            self._say_once("red", head, red_text(self.state, head, failed))
            return {**result, "step": "ci-red"}
        outcome = self._request("merge", head, {"action": "merge", "pr": number}, f"запит на мердж PR #{number}")
        return {**result, "step": f"merge-{outcome}"}

    def merged(self, current, applied):
        """Step 3: main pins `current`, this Lambda is still from `applied`: the plan request (its report decides ✅
        Apply or the owner's local apply) and the message that says which."""
        if self.version() != current:
            self._start(current, applied)
        if not self.state.get("merged_at"):
            self.state["merged_at"] = self.now
            self._save()
        outcome = self._request("plan", current, {"action": "plan"}, "запит на terraform plan")
        if outcome != "failed":
            self._say_once("merged", current, merged_text(self.state))
        return {"status": "merged", "version": current, "applied": applied, "step": f"plan-{outcome}"}

    def after_merge(self, applied):
        """Steps 4 and 5: the recorded update is on main and this Lambda runs from it (applied): the image publish when
        the image files changed, then the closing message. Without MODULE_VERSION the apply cannot be seen: the plan
        request and its message, then the flow lets go."""
        version = self.state["version"]
        if not semver(applied):
            outcome = self._request("plan", version, {"action": "plan"}, "запит на terraform plan")
            if outcome == "failed":
                return {"status": "merged", "version": version, "step": "plan-failed"}
            self._say_once("merged", version, merged_text(self.state, apply_seen=False))
            self._drop("the applied module version is unknown")
            return {"status": "merged", "version": version, "step": f"plan-{outcome}-untracked"}
        if not self.state.get("merged_at"):
            # Merged and applied between two runs: only an image pushed from now on is surely from the new version
            self.state["merged_at"] = self.now
            self._save()
        image = self.state.get("image")
        published = False
        if image or image is None:
            pushed = _latest_image_pushed_at()
            if pushed is None or pushed < self.state["merged_at"]:
                outcome = self._request(
                    "publish", version, {"action": "publish", "image": "dev-worker"}, "запит на публікацію образу"
                )
                return {"status": "applied", "version": version, "step": f"publish-{outcome}"}
            published = True
        self._say_once("done", version, done_text(self.state, published))
        self._drop(f"{version} done")
        return {"status": "done", "version": version, "published": published}


def schedule_handler(event, _context):
    """EventBridge Scheduler: start the scheduled workflow with workflow_dispatch (GitHub's own `schedule` trigger runs
    hours late and is disabled after 60 days without activity in a public repository; a dispatch runs at once)."""
    if (event or {}).get("action") == "app_token":
        # For the weekly Claude Code update job: valid for an hour; workflows: the bump edits a workflow file
        token = _github_installation_token({"contents": "write", "pull_requests": "write", "workflows": "write"})
        return {"token": token}
    if (event or {}).get("action") == "template_update":
        return template_update()
    workflow = (event or {}).get("workflow") or os.environ["SCHEDULED_WORKFLOW"]
    ref = (event or {}).get("ref") or os.environ.get("SCHEDULED_REF", "main")
    status = _github_dispatch_workflow(workflow, ref, _github_installation_token())
    print(f"dispatched {workflow} on {ref}: HTTP {status}")
    return {"statusCode": status, "body": f"dispatched {workflow} on {ref}"}
