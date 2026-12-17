"""Dev worker operations (docs/DEV_WORKER.md, "Infrastructure and images"; terraform/dev_worker_ops.tf).

Invoked by the worker (scripts/dev-worker/dev-ops.sh) with one of:

- {"action": "plan"}: terraform plan of main in CodeBuild (tf-plan), of exactly the head commit whose checks were seen
  green here; the plan goes to the owner's chat with ✅ Apply.
- {"action": "build", "image": "runner" | "dev-worker", "ref": "<branch or commit>"}: builds the image into the
  candidates repository (CodeBuild image-build), which neither CI nor the worker runs, from the commit the ref names
  now (resolved here, recorded in the ops bucket as candidates/<image tag>.json: what "test" checks). Only where the
  worker is built from this repository (the candidate test path, candidate.tf: IMAGE_BUILD_PROJECT set); elsewhere
  "build" and "test" answer that candidates are off here.
- {"action": "publish", "image": "runner" | "dev-worker"}: asks the owner (✅ / 🚫 under a message sent from here) to
  publish :latest built from the current main commit; dev-bot starts image-publish on ✅.
- {"action": "telegram"}: asks the owner to set the bot up from the current main commit (webhook to dev-bot, the command
  menu of scripts/dev-worker/src/constants/botCommands.ts, listed in the request); dev-bot starts telegram-setup on ✅.
- {"action": "merge", "pr": <number>}: asks the owner to squash-merge an open PR into main at its current head commit;
  the request shows facts read from GitHub (files, +/−, ⚠️ sensitive paths, checks), not the worker's words. On ✅
  dev-bot starts github-gate, which merges with the gate GitHub App only if the head is still that commit.
- {"action": "release"}: asks the owner to release the version in package.json of the current main commit; on ✅
  github-gate creates the tag vX.Y.Z on that commit with the gate App (release.yml builds and publishes the release).
- {"action": "test", "image": "dev-worker", "tag": "<candidate tag>"}: asks the owner to try a candidate image (made by
  "build") on the worker and the fast lane; the request shows the commit it was built from and the image's digests,
  recorded with it. On ✅ dev-bot turns candidate mode on with exactly those digests (candidate.tf).
- {"action": "template_merge", "pr": <number>, "tag_sha": "<commit>" (optional)}: the one request of a template update
  (docs/TEMPLATE_UPDATES.md; the scheduler asks for it): only for the template update PR, a pure pin bump to a tag on
  the template's main; it shows the versions, what changes (the infrastructure, the gate), whether the worker image is
  published and the bot set up again (whether their inputs changed since what they last ran from: published/*.json)
  and the PR. On ✅ dev-bot starts template-apply, which checks everything again, merges, applies, publishes and sends
  the one result message.

merge, template_merge, release, publish, plan, telegram and test ask only once every check run of the exact commit (the PR's head,
main's head, the candidate's commit) has completed green (checks_of); otherwise they answer {"error", "checks": none |
pending | failed} and nothing reaches the owner.

image-build runs one build at a time (concurrent_build_limit = 1): a build asked for while one runs is refused with
{"error": <ops.build.busy in the chat language>, "busy": true}.

Nothing started here changes the infrastructure or a published image: what changes them waits for the owner's button,
and the message with the button is sent from here or from tf-plan, never by the worker.

The requests are in the owner's chat language (/language: `shared.language` of the worker's state/settings.json, read
here; English by default; the phrases in gate_messages.py); tf-plan gets it as GATE_LANGUAGE.
"""

import base64
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import boto3

import github_checks

from gate_common import StateStore, TelegramApi
from gate_messages import LANGUAGE_ENV, SETTINGS_KEY, settings_language, t, template_steps
from template_pins import (
    PUBLISHED_KEYS,
    TEMPLATE_UPDATE_BRANCH,
    EmptyPinBump,
    NotPinBump,
    compare_files,
    gate_change,
    published_steps,
    tag_commit,
    update_pr,
)

codebuild = boto3.client("codebuild")
ecr = boto3.client("ecr")
s3 = boto3.client("s3")
secrets = boto3.client("secretsmanager")

TF_PLAN_PROJECT = os.environ["TF_PLAN_PROJECT"]
# The candidate test path (candidate.tf): image-build and the candidates repository exist only where the worker is built
# from this repository (template_repository empty); empty elsewhere, and build / test answer that candidates are off
IMAGE_BUILD_PROJECT = os.environ.get("IMAGE_BUILD_PROJECT", "")
OPS_BUCKET = os.environ["OPS_BUCKET"]
ONCALL_SECRET_ARN = os.environ["ONCALL_SECRET_ARN"]
GITHUB_REPO = os.environ["GITHUB_REPO"]
# A project on the template (module inputs template_repository, template_source_file): telegram-setup builds the menu
# from the template at the version the project pins
TEMPLATE_REPOSITORY = os.environ.get("TEMPLATE_REPOSITORY", "")
TEMPLATE_SOURCE_FILE = os.environ.get("TEMPLATE_SOURCE_FILE", "terraform/main.tf")
CANDIDATES_REPO_URL = os.environ.get("CANDIDATES_REPO_URL", "")
CANDIDATES_REPO = os.environ.get("CANDIDATES_REPO", "")
# The worker's state bucket: only its settings file is read here (the chat language); empty: English
STATE_BUCKET = os.environ.get("STATE_BUCKET", "")
# GitHub API reads: `github_read_token` of the on-call secret, a fine-grained token of the owner, read-only: "Public
# repositories (read-only)" for a public project (the API's rate limit: anonymous calls share 60 an hour with every
# Lambda on the same public IP), the project's repository with Contents, Pull requests, Actions, Metadata: read for a
# private one (docs/SETUP.md, step 3; no Checks permission exists for it: github_checks). It writes nothing; the gate
# App's key stays github-gate's alone. Without the key the calls stay anonymous.

# Each with its catalogue entry ops.image.<image>: what publishing it changes
IMAGES = ("runner", "dev-worker")
# A branch name or a commit (no option-like or path-escaping refs)
REF = re.compile(r"^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}$")

# Gate records (what dev-bot compares a pressed message with); only this Lambda and tf-plan write them
ops_store = StateStore(s3, OPS_BUCKET)
# The commit each candidate was built from (candidates/<image tag>.json): written by "build" here only (the worker, CI
# and image-build, which runs branch code, cannot write the ops bucket); no s3:ListBucket: a missing record reads as
# AccessDenied
candidates_store = StateStore(s3, OPS_BUCKET, access_denied_is_missing=True)
# What the worker image and the bot last ran from (published/*.json: image-publish and telegram-setup write them); read
# only, no s3:ListBucket: a missing record reads as AccessDenied, an unreadable one as missing (the step runs)
published_store = StateStore(s3, OPS_BUCKET, access_denied_is_missing=True)
# No s3:ListBucket on the state bucket: a missing settings file reads as AccessDenied
settings_store = StateStore(s3, STATE_BUCKET, access_denied_is_missing=True) if STATE_BUCKET else None
_telegram = None
_language_cache = {}


def language():
    """The owner's chat language (state/settings.json `shared.language`), read once per invocation; English when the file is
    missing, unreadable or names no known language."""
    if "value" not in _language_cache:
        settings = settings_store.get(SETTINGS_KEY) if settings_store else None
        _language_cache["value"] = settings_language(settings)
    return _language_cache["value"]


def msg(key, **params):
    """The catalogue phrase `key` (gate_messages.py) in the chat language."""
    return t(language(), key, **params)


def telegram():
    """The Bot API client for the owner's chat (the on-call secret's bot; one per Lambda instance)."""
    global _telegram
    if _telegram is None:
        oncall = json.loads(secrets.get_secret_value(SecretId=ONCALL_SECRET_ARN)["SecretString"])
        _telegram = TelegramApi(oncall["telegram_bot_token"], oncall["telegram_chat_id"])
    return _telegram


def main_commit():
    """(sha, subject) of the head of main."""
    commit = github("/commits/main")
    return commit["sha"], commit["commit"]["message"].splitlines()[0]


_token = {"value": None, "read_at": 0}


def github_token():
    """The read-only token (re-read every 10 minutes, so a rotation applies without a deploy), or None."""
    if time.time() - _token["read_at"] > 600:
        oncall = json.loads(secrets.get_secret_value(SecretId=ONCALL_SECRET_ARN)["SecretString"])
        _token["value"] = (oncall.get("github_read_token") or "").strip() or None
        _token["read_at"] = time.time()
    return _token["value"]


def github_api(path, anonymous=False):
    """GitHub REST API (`path` from the root, e.g. /repos/<owner>/<name>/…) with the read-only token (anonymous
    without it, or when asked), JSON. An HTTP error raises urllib's HTTPError (its status in `code`)."""
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "ai-dev-bot-dev-ops"}
    token = None if anonymous else github_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(f"https://api.github.com{path}", headers=headers)
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read())


def github(path, repo=None):
    """GitHub REST API of the repository (or of `repo`; `path` below /repos/<owner>/<name>), JSON."""
    return github_api(f"/repos/{repo or GITHUB_REPO}{path}")


def template_get(path):
    """A read of the public template (TEMPLATE_REPOSITORY): with the read-only token, anonymous if GitHub refuses it
    (a token scoped to the project repository)."""
    try:
        return github(path, TEMPLATE_REPOSITORY)
    except urllib.error.HTTPError as error:
        if error.code not in (401, 403):
            raise
    return github_api(f"/repos/{TEMPLATE_REPOSITORY}{path}", anonymous=True)


def raw_file(sha, path):
    """A file at a commit (contents API: authenticated, unlike raw.githubusercontent.com)."""
    content = github(f"/contents/{path}?ref={sha}")
    return base64.b64decode(content["content"]).decode()


# Changes there decide what runs with which rights or what reaches users: marked ⚠️ in a merge request. The template's
# own paths (modules/: the stack, the gate and its Lambdas) plus the project's (module input merge_sensitive_paths,
# e.g. the build config of what users get)
DEFAULT_SENSITIVE_PATHS = (
    ".github/",
    "modules/",
    "terraform/",
    "scripts/dev-worker/",
    "scripts/oncall/",
    "scripts/claude-update/",
    ".cursor/",
    "CLAUDE.md",
    "package.json",
    "package-lock.json",
)


def sensitive_paths(extra):
    """The default paths and the project's own (comma-separated; a trailing / marks a directory)."""
    added = tuple(p.strip() for p in (extra or "").split(",") if p.strip())
    return DEFAULT_SENSITIVE_PATHS + tuple(p for p in added if p not in DEFAULT_SENSITIVE_PATHS)


SENSITIVE_PATHS = sensitive_paths(os.environ.get("MERGE_SENSITIVE_PATHS"))
# Check runs that count as passed (a skipped job is fine: the workflow decided it has nothing to run)
CHECK_OK = {"success", "neutral", "skipped"}
# Workflow runs that check a commit; scheduled and dispatched ones (the on-call run, the Claude Code update) run on
# main's head too, but test nothing of it
CHECK_EVENTS = {"push", "pull_request", "pull_request_target", "merge_group"}
# The module input ci_checks_required (variables.tf): true (the default) needs at least one check run, on the commit or
# on the PR merged as it; only "false" lets a commit without any pass (a project without CI)
CI_CHECKS_REQUIRED = os.environ.get("CI_CHECKS_REQUIRED", "true") != "false"
# The workflow that sends the publish request after a merge: it waits for the other checks (still running while it asks)
REQUEST_WORKFLOWS = {".github/workflows/dev-worker-publish.yml"}


def repo_get(path):
    """github() for a path from the root of this repository (/repos/<owner>/<name>/…: github_checks' paths)."""
    return github(path[len(f"/repos/{GITHUB_REPO}") :])


def check_runs(sha):
    """The check runs of a commit that check it: all but those of the workflow runs of other events and of the request
    workflow (check runs of other apps all count). Where the check-runs API is closed (a private repository read with
    the fine-grained github_read_token) the jobs of its workflow runs (github_checks), with the same runs left out."""
    runs, source = github_checks.commit_checks(repo_get, GITHUB_REPO, sha)
    if source == "actions":
        return runs
    workflow_runs = github(f"/actions/runs?head_sha={sha}&per_page=100").get("workflow_runs", [])
    ignored = {
        w["check_suite_id"]
        for w in workflow_runs
        if w.get("check_suite_id")
        and (w.get("event") not in CHECK_EVENTS or (w.get("path") or "").split("@")[0] in REQUEST_WORKFLOWS)
    }
    return [r for r in runs if (r.get("check_suite") or {}).get("id") not in ignored]


def merged_pr(sha):
    """The pull request GitHub merged into main as exactly this commit (its `merge_commit_sha`), from this repository
    (not a fork), or None. A commit pushed to main directly has none."""
    for pr in github(f"/commits/{sha}/pulls?per_page=100"):
        if (
            pr.get("merged_at")
            and pr.get("merge_commit_sha") == sha
            and (pr.get("base") or {}).get("ref") == "main"
            and ((pr.get("head") or {}).get("repo") or {}).get("full_name") == GITHUB_REPO
        ):
            return pr
    return None


def tree_of(sha):
    return github(f"/git/commits/{sha}")["tree"]["sha"]


def checks_of(sha):
    """(state, summary) of the check runs of a commit: "green" when every run completed and passed, "pending" or
    "failed" otherwise. A commit with no check runs of its own (a project whose CI runs only on pull requests) is
    judged by the checks of the PR merged as it, read now, when that PR's head has exactly the commit's tree (it was up
    to date with main, so its checks tested this very code); merged behind main it is "untested". No check runs
    anywhere: "none", or with ci_checks_required off (a project without CI) "absent", which passes."""
    runs = check_runs(sha)
    via = None
    if not runs:
        pr = merged_pr(sha)
        if pr:
            head = pr["head"]["sha"]
            if tree_of(head) != tree_of(sha):
                if check_runs(head):
                    return "untested", msg("ops.checks.untested", number=pr["number"])
            else:
                runs, via = check_runs(head), pr["number"]
    if not runs:
        return ("none", msg("ops.checks.none")) if CI_CHECKS_REQUIRED else ("absent", msg("ops.checks.absent"))
    state, summary = verdict_of(runs)
    return state, msg("ops.checks.via_pr", checks=summary, number=via) if via else summary


def verdict_of(runs):
    """(state, summary) of a list of check runs (checks_of)."""
    pending = [r["name"] for r in runs if r.get("status") != "completed"]
    failed = [r["name"] for r in runs if r.get("status") == "completed" and r.get("conclusion") not in CHECK_OK]
    if not runs:
        return "none", msg("ops.checks.none")
    if pending:
        return "pending", msg("ops.checks.pending", names=", ".join(pending))
    if failed:
        return "failed", msg("ops.checks.failed", names=", ".join(failed))
    return "green", msg("ops.checks.green", count=len(runs))


def green_checks(sha, what):
    """(summary, None) when every check of the commit finished green (or it has none at all and ci_checks_required is
    off), else (None, the refusal): nothing goes to the owner then. `checks` tells the caller whether waiting helps
    (none, pending) or not (failed, untested)."""
    state, summary = checks_of(sha)
    if state in ("green", "absent"):
        return summary, None
    return None, {"error": f"{what} checks are not green: {summary}", "checks": state, "sha": sha}


def merge(event):
    try:
        number = int(event.get("pr"))
    except (TypeError, ValueError):
        return {"error": "pr must be a PR number"}
    pr = github(f"/pulls/{number}")
    if pr.get("state") != "open" or pr.get("merged"):
        return {"error": f"PR #{number} is not open"}
    if (pr.get("base") or {}).get("ref") != "main":
        return {"error": f"PR #{number} does not target main"}
    if ((pr.get("head") or {}).get("repo") or {}).get("full_name") != GITHUB_REPO:
        return {"error": f"PR #{number} comes from a fork: refused"}
    if TEMPLATE_REPOSITORY and (pr.get("head") or {}).get("ref") == TEMPLATE_UPDATE_BRANCH:
        # Merged alone it would stay unapplied: the template update goes through its one request (template-apply)
        return {"error": f"PR #{number} is the template update PR: ask with dev-ops update {number} (template_merge)"}
    sha = pr["head"]["sha"]
    checks, refused = green_checks(sha, f"PR #{number}")
    if refused:
        return refused
    files = github(f"/pulls/{number}/files?per_page=100")
    sensitive = sorted({f["filename"] for f in files if f["filename"].startswith(SENSITIVE_PATHS)})
    paths = "\n".join(f"• {name}" for name in sensitive[:20])
    text = msg(
        "ops.merge.request",
        number=number,
        title=pr.get("title", "")[:150],
        sha=sha[:7],
        files=pr.get("changed_files", len(files)),
        additions=pr.get("additions", 0),
        deletions=pr.get("deletions", 0),
        checks=checks,
        sensitive=msg("ops.merge.sensitive", paths=paths) if sensitive else "",
        url=f"https://github.com/{GITHUB_REPO}/pull/{number}/files",
    )
    request_id = ask_owner("merge", sha, text[:3900], msg("ops.merge.button"), {"pr": number})
    return {"request_id": request_id, "pr": number, "sha": sha, "checks": checks, "sensitive": len(sensitive)}


# Template updates (docs/TEMPLATE_UPDATES.md): the files whose pins the update PR moves (TEMPLATE_REPOSITORY above);
# empty: no template updates in this project
TEMPLATE_UPDATE_FILES = [name.strip() for name in os.environ.get("TEMPLATE_UPDATE_FILES", "").split(",") if name.strip()]


def template_changes(gate):
    """What a template update applies, for its request: the infrastructure always, the gate when the template's compare
    of the pins says so (gate_change; None: unknown)."""
    parts = [msg("ops.template.part.infrastructure")]
    if gate:
        parts.append(msg("ops.template.part.gate"))
    elif gate is None:
        parts.append(msg("ops.template.part.gate_unknown"))
    return ", ".join(parts)


def template_steps_of(tag_sha):
    """Which steps outside terraform the update runs (template_pins.published_steps): the template's compare from what
    the worker image and the bot last ran from (their records) to the new tag's commit; template-apply decides the same
    way."""
    records = {step: published_store.get(key) for step, key in PUBLISHED_KEYS.items()}
    return published_steps(github_api, TEMPLATE_REPOSITORY, records, tag_sha)


def template_merge(event):
    """The one request of a template update (the scheduler asks for it once the update PR's checks are green): only
    for the template update PR when it is a pure pin bump to a tag on the template's main (template_pins.update_pr,
    tag_commit; a pre-release's tag commit recorded at the offer must be unchanged). On ✅ dev-bot starts
    template-apply with the recorded PR, head commit, version and tag commit, which checks all of it again."""
    if not TEMPLATE_REPOSITORY or not TEMPLATE_UPDATE_FILES:
        return {"error": "template updates are not set up here (module input template_repository)"}
    try:
        number = int(event.get("pr"))
    except (TypeError, ValueError):
        return {"error": "pr must be a PR number"}
    recorded = event.get("tag_sha")
    if recorded is not None and not (isinstance(recorded, str) and SHA.match(recorded)):
        return {"error": "tag_sha must be a commit"}
    try:
        update = update_pr(github_api, GITHUB_REPO, TEMPLATE_REPOSITORY, TEMPLATE_UPDATE_FILES, number)
    except EmptyPinBump:
        # Opened from a read of main from before a merge: main already pins what it would bring
        return {
            "error": f"PR #{number} changes no files: main already has these pins, nothing to update (close the PR)"
        }
    except NotPinBump as error:
        return {"error": f"not a template update: {error}"}
    version, current, sha = update["version"], update["current"], update["head"]
    tag_sha, on_main = tag_commit(github_api, TEMPLATE_REPOSITORY, version)
    if recorded and tag_sha != recorded:
        return {"error": f"the tag {version} moved since the PR was offered ({recorded[:7]} → {tag_sha[:7]})"}
    if not on_main:
        return {"error": f"the tag {version} ({tag_sha[:7]}) is not on the template's main"}
    checks, refused = green_checks(sha, f"PR #{number}")
    if refused:
        return refused
    gate = gate_change(compare_files(github_api, TEMPLATE_REPOSITORY, current, version))
    text = msg(
        "ops.template.request",
        template=TEMPLATE_REPOSITORY.split("/")[-1],
        current=current,
        version=version,
        number=number,
        url=f"https://github.com/{GITHUB_REPO}/pull/{number}",
        changes=template_changes(gate),
        steps=template_steps(language(), template_steps_of(tag_sha)),
        checks=checks,
    )
    request_id = ask_owner(
        "template_update",
        sha,
        text[:3900],
        msg("ops.template.button"),
        {"pr": number, "version": version, "from": current, "tag_sha": tag_sha},
    )
    return {"request_id": request_id, "pr": number, "sha": sha, "version": version, "tag_sha": tag_sha, "checks": checks}


VERSION = re.compile(r"^\d+\.\d+\.\d+$")


def release(_event):
    sha, subject = main_commit()
    version = json.loads(raw_file(sha, "package.json")).get("version", "")
    if not VERSION.match(version):
        return {"error": f"package.json version {version!r} is not X.Y.Z"}
    tag = f"v{version}"
    try:
        github(f"/git/ref/tags/{tag}")
        return {"error": f"tag {tag} already exists: bump the version first"}
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
    checks, refused = green_checks(sha, f"main@{sha[:7]}")
    if refused:
        return refused
    changelog = raw_file(sha, "CHANGELOG.md")
    section = re.search(rf"^## \[?{re.escape(version)}\]?.*?(?=^## |\Z)", changelog, re.M | re.S)
    notes = section.group(0).strip()[:1500] if section else msg("ops.release.no_notes")
    text = msg("ops.release.request", tag=tag, sha=sha[:7], subject=subject[:120], checks=checks, notes=notes)
    request_id = ask_owner("release", sha, text[:3900], msg("ops.release.button"), {"version": version})
    return {"request_id": request_id, "version": version, "sha": sha, "checks": checks}


def plan(_event):
    sha, _subject = main_commit()
    checks, refused = green_checks(sha, f"main@{sha[:7]}")
    if refused:
        return refused
    # The plan report in the owner's language (gate/report.py); tf-plan plans only this commit (it fails when main has
    # moved on: the newer commit's checks were not seen)
    build = codebuild.start_build(
        projectName=TF_PLAN_PROJECT,
        environmentVariablesOverride=[
            {"name": LANGUAGE_ENV, "value": language(), "type": "PLAINTEXT"},
            {"name": "COMMIT", "value": sha, "type": "PLAINTEXT"},
        ],
    )["build"]
    return {"build_id": build["id"], "run_id": build["id"].split(":")[-1], "sha": sha, "checks": checks}


SHA = re.compile(r"^[0-9a-f]{40}$")


def candidate_key(image_tag):
    """The ops bucket record of the commit a candidate image tag was built from."""
    return f"candidates/{image_tag}.json"


# StartBuild's refusal while the project runs its concurrent_build_limit of builds (AccountLimitExceededException is
# the only limit error StartBuild has)
BUILD_LIMIT_ERRORS = {"AccountLimitExceededException"}


def error_code(error):
    """The AWS error code of a botocore ClientError, else None."""
    return ((getattr(error, "response", None) or {}).get("Error") or {}).get("Code")


def candidates_off():
    """The answer of build / test where the candidate test path does not exist (a project on the template: its worker
    comes from the template's releases), else None."""
    if IMAGE_BUILD_PROJECT and CANDIDATES_REPO:
        return None
    return {"error": msg("ops.candidates.off"), "candidates": "off"}


def build_image(event):
    off = candidates_off()
    if off:
        return off
    image, ref = event.get("image"), event.get("ref") or "main"
    if image not in IMAGES:
        return {"error": f"image must be one of {sorted(IMAGES)}"}
    if not REF.match(ref) or ".." in ref:
        return {"error": "ref must be a branch name or a commit"}
    # The commit the ref names now: image-build checks out exactly this one, and it is what a test request shows and
    # checks (a branch that moves meanwhile changes neither)
    try:
        commit = github(f"/commits/{urllib.parse.quote(ref, safe='')}")
    except urllib.error.HTTPError as error:
        if error.code not in (404, 422):
            raise
        return {"error": f"ref {ref} names no commit of {GITHUB_REPO}"}
    sha, subject = commit["sha"], commit["commit"]["message"].splitlines()[0]
    tag = re.sub(r"[^A-Za-z0-9._-]", "-", ref)[:80] + "-" + time.strftime("%Y%m%d%H%M%S", time.gmtime())
    try:
        build = codebuild.start_build(
            projectName=IMAGE_BUILD_PROJECT,
            environmentVariablesOverride=[
                {"name": "IMAGE", "value": image, "type": "PLAINTEXT"},
                {"name": "REF", "value": sha, "type": "PLAINTEXT"},
                {"name": "TAG", "value": tag, "type": "PLAINTEXT"},
            ],
        )["build"]
    except Exception as error:
        if error_code(error) not in BUILD_LIMIT_ERRORS:
            raise
        # One build at a time: nothing started, nothing recorded
        print(f"build refused: {error!r}")
        return {"error": msg("ops.build.busy"), "busy": True}
    image_tag = f"{image}-{tag}"
    candidates_store.put(
        candidate_key(image_tag),
        {
            "image": image,
            "tag": image_tag,
            "ref": ref,
            "sha": sha,
            "subject": subject[:200],
            "build_id": build["id"],
            "created_at": int(time.time()),
        },
    )
    return {"build_id": build["id"], "image_uri": f"{CANDIDATES_REPO_URL}:{image_tag}", "sha": sha}


def ask_owner(kind, sha, text, button, extra):
    """The request with ✅ / 🚫 and its gate record (what dev-bot compares the pressed message with)."""
    request_id = str(uuid.uuid4())
    markup = {
        "inline_keyboard": [
            [
                {"text": button, "callback_data": f"gate:{request_id}:ok"},
                {"text": msg("gate.reject_button"), "callback_data": f"gate:{request_id}:no"},
            ]
        ]
    }
    api = telegram()
    # Raises after the last attempt: without the message there is no request (the worker gets the error)
    message = api.call("sendMessage", TelegramApi.plain(api.chat_id, text, reply_markup=markup))
    ops_store.put(
        f"gate/{request_id}.json",
        {
            "kind": kind,
            "id": request_id,
            "sha": sha,
            "message_id": message["message_id"],
            "text": message.get("text", ""),
            "reply_markup": message.get("reply_markup") or {},
            "created_at": int(time.time()),
            **extra,
        },
    )
    return request_id


# The bot's command menu (read at the main commit for the telegram request; a project on the template: in the template
# at the version it pins, where telegram-setup builds from)
MENU_FILE = "scripts/dev-worker/src/constants/botCommands.ts"


def template_pin(sha):
    """The template version the project's module source pins in TEMPLATE_SOURCE_FILE at `sha` (vX.Y.Z or
    vX.Y.Z-rc.N), the pattern of the gate's template checkout (dev_worker_ops.tf, template_checkout); None without one."""
    source = raw_file(sha, TEMPLATE_SOURCE_FILE)
    pin = re.search(
        rf"github\.com/{re.escape(TEMPLATE_REPOSITORY)}\.git//modules/stack\?ref=(v\d+\.\d+\.\d+(?:-rc\.\d+)?)", source
    )
    return pin.group(1) if pin else None


def menu_source(sha):
    """botCommands.ts as telegram-setup would build it from main@sha: the project's own, or with TEMPLATE_REPOSITORY
    the template's at the pinned tag, only when the template's main contains that tag (the build checks the same and
    refuses otherwise); None when there is nothing to show."""
    if not TEMPLATE_REPOSITORY:
        return raw_file(sha, MENU_FILE)
    tag = template_pin(sha)
    if not tag:
        return None
    compare = template_get(f"/compare/{urllib.parse.quote(tag)}...main")
    if compare.get("status") not in ("ahead", "identical"):
        return None
    content = template_get(f"/contents/{MENU_FILE}?ref={urllib.parse.quote(f'refs/tags/{tag}')}")
    return base64.b64decode(content["content"]).decode()


def menu_commands(sha):
    """The command menu the setup-telegram CLI sets from main@sha (scripts/dev-worker/src/constants/botCommands.ts):
    ["/up — …", …]; an entry may span lines and end with a trailing comma (prettier). Best effort: [] when it cannot be
    read (the request says so and goes out anyway)."""
    try:
        source = menu_source(sha)
    except (urllib.error.URLError, KeyError, ValueError) as error:
        print(f"menu of main@{sha[:7]} unreadable: {error!r}")
        return []
    found = re.findall(r"\{\s*command:\s*'([^']+)',\s*description:\s*'([^']*)',?\s*\}", source or "")
    return [f"/{name} — {description}" for name, description in found]


def telegram_setup(_event):
    sha, subject = main_commit()
    checks, refused = green_checks(sha, f"main@{sha[:7]}")
    if refused:
        return refused
    commands = menu_commands(sha)
    text = msg(
        "ops.telegram.request",
        sha=sha[:7],
        subject=subject[:120],
        checks=checks,
        commands="\n".join(commands) if commands else msg("ops.telegram.menu_unreadable"),
    )
    request_id = ask_owner("telegram", sha, text[:3900], msg("ops.telegram.button"), {})
    return {"request_id": request_id, "sha": sha, "checks": checks, "commands": len(commands)}


def publish(event):
    image = event.get("image")
    if image not in IMAGES:
        return {"error": f"image must be one of {sorted(IMAGES)}"}
    sha, subject = main_commit()
    checks, refused = green_checks(sha, f"main@{sha[:7]}")
    if refused:
        return refused
    text = msg(
        "ops.publish.request",
        image=image,
        sha=sha[:7],
        subject=subject[:120],
        checks=checks,
        effect=msg(f"ops.image.{image}"),
    )
    request_id = ask_owner("image", sha, text, msg("ops.publish.button"), {"image": image})
    return {"request_id": request_id, "image": image, "sha": sha, "checks": checks}


# A tag `dev-ops build dev-worker <ref>` pushed (`dev-worker-<ref>-<time>`); its `-lambda` twin is the fast lane's
CANDIDATE_TAG = re.compile(r"^dev-worker-[A-Za-z0-9._-]{1,110}$")


def build_problem(build_id, images):
    """Why the candidate's images may not be what its recorded build pushed, or None: that build succeeded and pushed
    both while it ran (a tag pushed again later, by any build, is caught here)."""
    builds = codebuild.batch_get_builds(ids=[build_id]).get("builds") or []
    if not builds:
        return f"its build {build_id} is unknown"
    build = builds[0]
    if build.get("buildStatus") != "SUCCEEDED":
        return f"its build {build_id} is {build.get('buildStatus')}"
    start, end = build.get("startTime"), build.get("endTime")
    for image in images:
        pushed = image.get("imagePushedAt")
        if not (start and end and pushed and start <= pushed <= end):
            return f"an image of it was pushed outside its build {build_id}: build it again"
    return None


def test_candidate(event):
    off = candidates_off()
    if off:
        return off
    image, tag = event.get("image"), (event.get("tag") or "").strip()
    if image != "dev-worker":
        return {"error": "image must be dev-worker (the worker and the fast lane)"}
    if not CANDIDATE_TAG.match(tag) or tag.endswith("-lambda") or tag == "dev-worker-candidate":
        return {"error": "tag must be a candidate tag printed by `dev-ops build dev-worker <ref>`"}
    # The commit it was built from, as "build" recorded it (never what the caller says)
    record = candidates_store.read(candidate_key(tag))
    record = record.value if record is not None and isinstance(record.value, dict) else {}
    sha = record.get("sha")
    if record.get("tag") != tag or not isinstance(sha, str) or not SHA.match(sha) or not record.get("build_id"):
        return {"error": f"no record of the commit {tag} was built from: build it again with dev-ops build dev-worker <ref>"}
    found = {}
    for wanted in (tag, f"{tag}-lambda"):
        try:
            details = ecr.describe_images(repositoryName=CANDIDATES_REPO, imageIds=[{"imageTag": wanted}])["imageDetails"]
        except Exception as error:
            if "ImageNotFound" not in repr(error):
                raise
            details = []
        if not details:
            return {"error": f"no image {wanted} in {CANDIDATES_REPO}: build it with dev-ops build dev-worker <ref>"}
        found[wanted] = details[0]
    worker, fast = found[tag], found[f"{tag}-lambda"]
    problem = build_problem(record["build_id"], (worker, fast))
    if problem:
        return {"error": f"{tag}: {problem}"}
    checks, refused = green_checks(sha, f"{tag} (commit {sha[:7]})")
    if refused:
        return refused
    pushed = worker.get("imagePushedAt")
    pushed_text = pushed.strftime("%Y-%m-%d %H:%M UTC") if hasattr(pushed, "strftime") else "?"
    text = msg(
        "ops.test.request",
        tag=tag,
        sha=sha[:7],
        subject=str(record.get("subject") or "")[:120],
        checks=checks,
        digest=worker["imageDigest"][:19],
        pushed=pushed_text,
    )
    request_id = ask_owner(
        "test",
        worker["imageDigest"],
        text,
        msg("ops.test.button"),
        {"tag": tag, "digest": worker["imageDigest"], "lambda_digest": fast["imageDigest"], "commit": sha},
    )
    return {"request_id": request_id, "tag": tag, "digest": worker["imageDigest"], "sha": sha, "checks": checks}


ACTIONS = {
    "plan": plan,
    "build": build_image,
    "publish": publish,
    "telegram": telegram_setup,
    "merge": merge,
    "release": release,
    "test": test_candidate,
    "template_merge": template_merge,
}


def handler(event, _context):
    # The chat language is read at most once per invocation
    _language_cache.clear()
    action = ACTIONS.get((event or {}).get("action"))
    if not action:
        return {"error": f"action must be one of {sorted(ACTIONS)}"}
    try:
        return action(event)
    except Exception as error:
        print(f"{event.get('action')} failed: {error!r}")
        return {"error": str(error)}
