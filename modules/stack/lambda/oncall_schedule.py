"""Scheduler Lambda (modules/stack/oncall_schedule.tf): EventBridge Scheduler starts the project's scheduled workflows
(the daily on-call, the weekly Claude Code update) through workflow_dispatch with the automation GitHub App, and mints a
short-lived App token for the Claude Code update job (action app_token: push a branch and open the PR as the App, so
the PR's checks run; a PR opened with GITHUB_TOKEN starts no workflows).

Template updates (action template_update, docs/TEMPLATE_UPDATES.md): looks for a newer published release of the
template and opens or updates one PR in the project (branch `template-update`) that moves only the template pins, through
the GitHub API with the same App (a PR opened by the App starts the project's checks).

Env: GITHUB_OWNER, GITHUB_REPO, GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY_SECRET_ARN,
SCHEDULED_WORKFLOW, SCHEDULED_REF, TEMPLATE_REPOSITORY, TEMPLATE_UPDATE_FILES (comma-separated).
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

_secrets_client = boto3.client("secretsmanager")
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
_SEMVER = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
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
)
# A PR body is limited to 65536 characters
_PR_BODY_LIMIT = 60000


def semver(tag):
    """(major, minor, patch) of a strict vX.Y.Z, or None."""
    match = _SEMVER.match(str(tag or ""))
    return tuple(int(part) for part in match.groups()) if match else None


def _pin_patterns(template):
    repo = re.escape(template)
    return (
        # The module source: git::https://github.com/<template>.git//modules/stack?ref=vX.Y.Z
        re.compile(r"(github\.com/" + repo + r"\.git//[^\"'\s?]*\?ref=)(v\d+\.\d+\.\d+)"),
        # Links to the template's docs at the pinned version: github.com/<template>/tree|blob/vX.Y.Z
        re.compile(r"(github\.com/" + repo + r"/(?:tree|blob)/)(v\d+\.\d+\.\d+)"),
    )


def find_pins(text, template):
    """Every template version pinned in `text`."""
    return [match.group(2) for pattern in _pin_patterns(template) for match in pattern.finditer(text)]


def rewrite_pins(text, template, version):
    """`text` with every template pin set to `version`."""
    for pattern in _pin_patterns(template):
        text = pattern.sub(lambda match: match.group(1) + version, text)
    return text


def _published_after(releases, current):
    return [
        release
        for release in releases or []
        if not release.get("draft")
        and not release.get("prerelease")
        and semver(release.get("tag_name"))
        and (current is None or semver(release["tag_name"]) > semver(current))
    ]


def pick_release(releases, current):
    """The newest published release (not a draft, not a pre-release, a strict vX.Y.Z tag) above `current`, or None."""
    candidates = _published_after(releases, current)
    return max(candidates, key=lambda release: semver(release["tag_name"])) if candidates else None


def releases_between(releases, current, target):
    """The published releases after `current` up to and including `target`, oldest first (their notes go to the PR)."""
    chosen = [r for r in _published_after(releases, current) if semver(r["tag_name"]) <= semver(target)]
    return sorted(chosen, key=lambda release: semver(release["tag_name"]))


def gate_files(files):
    """The changed template files (compare API entries) that can touch the gate."""
    names = [entry.get("filename", "") if isinstance(entry, dict) else entry for entry in files or []]
    return [
        name
        for name in names
        if any(name.startswith(path) if path.endswith("/") else name == path for path in GATE_PATHS)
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
    if gate:
        listed = ", ".join(f"`{name}`" for name in gate)
        lines += [
            f"> **Gate change**: between {current} and {target} the template changed files of the gate ({listed}). "
            "The owner applies this change locally (no ✅ for gate changes).",
            "",
        ]
    lines += [
        "After the merge: the module change needs a plan / apply, and a new worker image from this template version "
        "(image publish).",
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


def _template_get(path, token):
    """A read of the public template: with the App token (its rate limit), without one if GitHub refuses it."""
    try:
        return _github(path, token)
    except GitHubError as error:
        if error.status not in (401, 403, 404):
            raise
        return _github(path)


def template_update():
    """Open or update the template update PR when the template published a newer release than the project pins."""
    template = os.environ.get("TEMPLATE_REPOSITORY", "")
    if not template:
        raise ValueError("TEMPLATE_REPOSITORY is not set (module input template_repository)")
    files = [name.strip() for name in os.environ.get("TEMPLATE_UPDATE_FILES", "").split(",") if name.strip()]
    if not files:
        raise ValueError("TEMPLATE_UPDATE_FILES is empty")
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
    releases = _template_get(f"/repos/{template}/releases?per_page=100", token)
    target = pick_release(releases, current)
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
        return {"status": "open", "url": open_pr["html_url"], "version": version}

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

    try:
        compare = _template_get(f"/repos/{template}/compare/{current}...{version}", token)
    except GitHubError as error:
        print(f"compare {current}...{version}: {error}")
        compare = {"files": []}
    body = pr_body(
        template,
        current,
        version,
        releases_between(releases, current, version),
        gate_files(compare.get("files")),
        list(changed),
    )
    if open_pr:
        _github(f"/repos/{project}/pulls/{open_pr['number']}", token, "PATCH", {"title": title, "body": body})
        print(f"updated {open_pr['html_url']} -> {version}")
        return {"status": "updated", "url": open_pr["html_url"], "version": version}
    pr = _github(
        f"/repos/{project}/pulls",
        token,
        "POST",
        {"title": title, "head": TEMPLATE_UPDATE_BRANCH, "base": base_branch, "body": body},
    )
    print(f"opened {pr['html_url']} -> {version}")
    return {"status": "opened", "url": pr["html_url"], "version": version}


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
