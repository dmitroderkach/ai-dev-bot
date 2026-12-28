"""github-gate (modules/stack/dev_worker_ops.tf): merges a PR or tags a release with the gate GitHub App, after the owner's ✅.

Started only by dev-bot, for a request the dev-ops Lambda recorded (modules/stack/lambda/dev_ops.py, actions merge /
release). Comes from the gate bundle (dev_worker_ops.tf: a zip in the ops bucket, its sha256 checked by the buildspec;
part of the gate: changed only by the owner's local apply), so the code that holds the App's key never comes from the
repository at run time.

Env:
  ACTION   merge | release
  SHA      the commit the owner approved (the PR head / the main commit)
  PR       the PR number (merge)
  VERSION  X.Y.Z (release)
  GITHUB_REPO                       owner/name
  RELEASE_ASSET                     optional: the release asset to publish to RELEASE_BRANCH (release)
  RELEASE_BRANCH                    optional: the protected branch that serves RELEASE_ASSET (default release)
  GATE_APP_ID, GATE_APP_INSTALLATION_ID, GATE_APP_PRIVATE_KEY   from the gate App secret (<project>-gate-github-app)
  GATE_LANGUAGE                     the owner's chat language, set by dev-bot (English by default)
  CI_CHECKS_REQUIRED                false: a PR head without any check run may be merged (the module's ci_checks_required)
Prints one line for the chat (the phrases in gate_messages.py, next to this script in the gate bundle);
exits 1 when nothing was done.
"""

import base64
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

import github_checks
from gate_messages import environment_language, t

API = "https://api.github.com"
REPO = os.environ["GITHUB_REPO"]
# The fine-grained read-only token (github_read_token of the on-call secret; the buildspec's environment): the
# commit's workflow runs where the App may not read its check runs (a private repository). Never the App's key
READ_TOKEN = os.environ.get("GITHUB_READ_TOKEN", "").strip()
CHECK_OK = {"success", "neutral", "skipped"}
# The module input ci_checks_required: only "false" lets a PR head without any check run be merged
CI_CHECKS_REQUIRED = os.environ.get("CI_CHECKS_REQUIRED", "true") != "false"


def msg(key, **params):
    """The catalogue phrase `key` in the build's language (GATE_LANGUAGE)."""
    return t(environment_language(), key, **params)


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def app_jwt():
    """JWT of the App (RS256, signed with openssl: no extra Python packages in the build image)."""
    now = int(time.time())
    header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    payload = b64url(json.dumps({"iat": now - 60, "exp": now + 540, "iss": os.environ["GATE_APP_ID"]}).encode())
    with tempfile.NamedTemporaryFile("w", suffix=".pem", delete=False) as key:
        key.write(os.environ["GATE_APP_PRIVATE_KEY"].replace("\\n", "\n"))
    try:
        signature = subprocess.run(
            ["openssl", "dgst", "-sha256", "-sign", key.name],
            input=f"{header}.{payload}".encode(),
            capture_output=True,
            check=True,
        ).stdout
    finally:
        os.unlink(key.name)
    return f"{header}.{payload}.{b64url(signature)}"


# The status of a call GitHub gave no usable answer to (a timeout, a dropped connection, a cut or non-JSON body)
NO_ANSWER = 0


def answered(status):
    """A status for a phrase or the log: "HTTP 502", or that there was no answer."""
    return msg("github.no_answer") if status == NO_ANSWER else f"HTTP {status}"


def log(line):
    """A line of the build's log. Flushed: the result line (stdout or, for a refusal, stderr) stays the last one, which
    the chat and template-apply take."""
    print(line, flush=True)


def call(method, path, token, body=None, scheme="Bearer"):
    """(status, JSON) of one GitHub call, never repeated here; (NO_ANSWER, {"message"}) when no answer came: a write may
    have happened all the same."""
    request = urllib.request.Request(
        f"{API}{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"{scheme} {token}",
            "User-Agent": "ai-dev-bot-github-gate",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            text = response.read()
            return response.status, json.loads(text) if text else {}
    except urllib.error.HTTPError as error:
        try:
            text = error.read()
        except (OSError, http.client.HTTPException):
            text = b""
        try:
            return error.code, json.loads(text)
        except ValueError:
            # A proxy's HTML page: one line of it
            return error.code, {"message": " ".join(text.decode(errors="replace").split())[:300]}
    except (OSError, http.client.HTTPException, ValueError) as error:
        return NO_ANSWER, {"message": f"{type(error).__name__}: {error}"[:300]}


# GitHub answers a read with a one-off error now and then (2026-12-22: a merge refused as "not open" for a PR that was
# open), and may not know a fresh installation token yet: read again this many times, this many seconds apart (times the
# attempt), before refusing. Seconds in all: the owner waits for the line
READS = 3
READ_PAUSE_SECONDS = 3
READ_AGAIN_STATUSES = (NO_ANSWER, 401, 403, 404, 429)


def read(path, token, missing_ok=False):
    """(status, body) of a GET, read again while GitHub answers an error that may pass; the last answer. `missing_ok`:
    a 404 is an answer (the thing may not exist yet), returned at once."""
    for attempt in range(1, READS + 1):
        status, body = call("GET", path, token)
        if status == 200 or (missing_ok and status == 404):
            break
        log(f"GET {path}: {answered(status)}: {body.get('message')} (read {attempt} of {READS})")
        if attempt == READS or not (status in READ_AGAIN_STATUSES or status >= 500):
            break
        time.sleep(READ_PAUSE_SECONDS * attempt)
    return status, body


def installation_token():
    """A token of the gate App for this repository only, with only what it needs."""
    status, body = call(
        "POST",
        f"/app/installations/{os.environ['GATE_APP_INSTALLATION_ID']}/access_tokens",
        app_jwt(),
        {"repositories": [REPO.split("/")[1]], "permissions": {"contents": "write", "pull_requests": "write"}},
    )
    if status != 201:
        sys.exit(msg("github.token_failed", status=answered(status), message=body.get("message")))
    return body["token"]


# GitHub's check runs list has answered an error or an empty list for a commit whose checks dev-ops had just seen
# green (2026-12-06, PR #40): read again this many times, this many seconds apart, before refusing
CHECKS_READS = 4
CHECKS_READ_PAUSE_SECONDS = 5


class ReadError(Exception):
    def __init__(self, status):
        super().__init__(answered(status))
        self.status = status


def reader(token):
    """A GitHub GET (github_checks' `get`) with `token`: the JSON, or ReadError with the status."""

    def get(path):
        status, body = call("GET", path, token)
        if status != 200:
            raise ReadError(status)
        return body

    return get


def read_checks(token, sha):
    """(status, runs): the check runs with the App's token; where that API is closed to it (a private repository: the
    App has no Checks permission) the jobs of the commit's workflow runs (github_checks), with the App's token or else
    the fine-grained github_read_token (Actions: read), never anonymously."""
    try:
        return 200, github_checks.commit_checks(reader(token), REPO, sha)[0]
    except ReadError as error:
        if error.status not in github_checks.CLOSED_STATUSES or not READ_TOKEN:
            return error.status, []
    try:
        return 200, github_checks.actions_checks(reader(READ_TOKEN), REPO, sha)
    except ReadError as error:
        return error.status, []


def check_runs(token, sha):
    """(status, runs) of the commit's check runs: read again while GitHub answers an error or (when checks are
    required) an empty list; the last answer's status and runs."""
    for attempt in range(1, CHECKS_READS + 1):
        status, runs = read_checks(token, sha)
        if status == 200 and (runs or not CI_CHECKS_REQUIRED):
            return status, runs
        log(f"check runs of {sha[:7]}: {answered(status)}, {len(runs)} runs (read {attempt} of {CHECKS_READS})")
        if attempt < CHECKS_READS:
            time.sleep(CHECKS_READ_PAUSE_SECONDS * attempt)
    return status, runs


def checks_green(token, sha):
    """(ok, the names of the runs not green). No check runs at all passes only with ci_checks_required off (a project
    without CI); an answer GitHub keeps refusing never passes (its status is the name)."""
    status, runs = check_runs(token, sha)
    if status != 200:
        return False, [answered(status)]
    if not runs:
        return not CI_CHECKS_REQUIRED, []
    bad = [r["name"] for r in runs if r.get("status") != "completed" or r.get("conclusion") not in CHECK_OK]
    return not bad, bad


def merge(token):
    number, sha = int(os.environ["PR"]), os.environ["SHA"]
    status, pr = read(f"/repos/{REPO}/pulls/{number}", token)
    if status != 200:
        sys.exit(msg("github.pr_unreadable", number=number, status=answered(status)))
    if pr.get("merged"):
        sys.exit(msg("github.pr_already_merged", number=number))
    if pr.get("state") != "open":
        sys.exit(msg("github.pr_not_open", number=number))
    if pr["base"]["ref"] != "main" or pr["head"]["repo"]["full_name"] != REPO:
        sys.exit(msg("github.pr_not_main", number=number))
    if pr["head"]["sha"] != sha:
        sys.exit(msg("github.pr_moved", number=number, head=pr["head"]["sha"][:7], sha=sha[:7]))
    ok, bad = checks_green(token, sha)
    if not ok:
        sys.exit(msg("github.pr_checks", number=number, names=", ".join(bad) or msg("github.checks_none")))
    # sha: GitHub refuses if the head moved in the meantime
    status, body = call(
        "PUT",
        f"/repos/{REPO}/pulls/{number}/merge",
        token,
        {"merge_method": "squash", "sha": sha, "commit_title": f"{pr['title']} (#{number})"},
    )
    if status == 200 and body.get("merged"):
        print(msg("github.merged", number=number, sha=body["sha"][:7], title=pr["title"][:120]))
        return
    if status == NO_ANSWER or status >= 500:
        # GitHub may have merged anyway (2026-11-13: a 502 with the squash commit on main and the PR left open)
        merged = merged_anyway(token, number, sha)
        if merged:
            title = pr["title"][:100]
            print(
                msg("github.merged_anyway", number=number, sha=merged[:7], status=answered(status), title=title)
                + ("" if merged_pr(token, number) else msg("github.merged_anyway_open"))
            )
            return
    sys.exit(msg("github.merge_failed", number=number, status=answered(status), message=body.get("message")))


def merged_pr(token, number):
    status, pr = call("GET", f"/repos/{REPO}/pulls/{number}", token)
    return status == 200 and pr.get("merged")


def merged_anyway(token, number, sha):
    """After a 5xx or no answer: the merge commit, when the PR is merged or main's head has exactly the approved head's
    files."""
    for _ in range(6):
        time.sleep(10)
        status, pr = call("GET", f"/repos/{REPO}/pulls/{number}", token)
        if status == 200 and pr.get("merged"):
            return pr.get("merge_commit_sha") or "merged"
        status, approved = call("GET", f"/repos/{REPO}/git/commits/{sha}", token)
        status_main, main = call("GET", f"/repos/{REPO}/commits/main", token)
        if (
            status == 200
            and status_main == 200
            and main["commit"]["tree"]["sha"] == approved["tree"]["sha"]
            and main["sha"] != sha
        ):
            return main["sha"]
    return None


def read_for_release(token, version, path, what, missing_ok=False):
    """The JSON of a read the tag depends on (None: a 404 with `missing_ok`); one GitHub keeps refusing ends the build
    before anything is tagged, with its status (never taken as an answer)."""
    status, body = read(path, token, missing_ok)
    if status == 200:
        return body
    if missing_ok and status == 404:
        return None
    sys.exit(msg("github.release_unreadable", version=version, what=what, status=answered(status)))


def release(token):
    version, sha = os.environ["VERSION"], os.environ["SHA"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        sys.exit(msg("github.release_bad_input"))
    tag_path = f"/repos/{REPO}/git/ref/tags/v{version}"
    # Normally a 404: the tag does not exist yet
    if read_for_release(token, version, tag_path, f"tag v{version}", missing_ok=True) is not None:
        sys.exit(msg("github.release_tag_exists", version=version))
    # The approved commit must be on main (it was main's head when the owner was asked)
    compare = read_for_release(token, version, f"/repos/{REPO}/compare/{sha}...main", f"compare {sha[:7]}...main")
    if compare.get("status") not in ("identical", "ahead"):
        sys.exit(msg("github.release_not_main", sha=sha[:7]))
    content = read_for_release(
        token, version, f"/repos/{REPO}/contents/package.json?ref={sha}", f"package.json@{sha[:7]}"
    )
    found = json.loads(base64.b64decode(content.get("content", ""))).get("version")
    if found != version:
        sys.exit(msg("github.release_version_mismatch", sha=sha[:7], found=found, version=version))
    # No check runs on main itself: it only gets merges whose PR checks passed (ruleset)
    status, body = call("POST", f"/repos/{REPO}/git/refs", token, {"ref": f"refs/tags/v{version}", "sha": sha})
    if status == NO_ANSWER or status >= 500:
        # GitHub may have created it anyway: read, never written again
        log(f"tag v{version}: {answered(status)}: {body.get('message')}; reading whether it exists")
        tag = read_for_release(token, version, tag_path, f"tag v{version}", missing_ok=True)
        if tag and (tag.get("object") or {}).get("sha") == sha:
            status = 201
    if status != 201:
        sys.exit(msg("github.release_tag_failed", version=version, status=answered(status), message=body.get("message")))
    if not SCRIPT:
        print(msg("github.release_tagged", version=version, sha=sha[:7]))
        return
    print(msg("github.release_waiting", version=version, sha=sha[:7]), flush=True)
    publish_to_release_branch(token, version, sha)


# Optional (module input release_asset_name): a file that clients read from a protected branch (e.g. a userscript's
# @updateURL), which only the gate App (and the owner) may update. The gate copies it there from the release that
# release.yml built and attested on the tag. Without it a release is only the tag.
RELEASE_BRANCH = os.environ.get("RELEASE_BRANCH") or "release"
SCRIPT = os.environ.get("RELEASE_ASSET", "")
ACTIONS_BOT = "github-actions[bot]"
RELEASE_WAIT_SECONDS = 20 * 60


def published_release(token, version):
    """The release of the tag once release.yml has published it, made by GitHub Actions itself (not by anyone else)."""
    deadline = time.time() + RELEASE_WAIT_SECONDS
    while time.time() < deadline:
        status, rel = call("GET", f"/repos/{REPO}/releases/tags/v{version}", token)
        if status == 200 and not rel.get("draft"):
            if (rel.get("author") or {}).get("login") != ACTIONS_BOT:
                sys.exit(msg("github.release_wrong_author", version=version, login=(rel.get("author") or {}).get("login")))
            asset = next((a for a in rel.get("assets", []) if a.get("name") == SCRIPT), None)
            if not asset or (asset.get("uploader") or {}).get("login") != ACTIONS_BOT or asset.get("state") != "uploaded":
                sys.exit(msg("github.release_no_asset", version=version, asset=SCRIPT))
            return asset
        time.sleep(20)
    sys.exit(msg("github.release_timeout", version=version, minutes=RELEASE_WAIT_SECONDS // 60))


def verify_attestation(token, script, version):
    """The file must carry a build attestation (Sigstore) signed by release.yml running on the tag vX.Y.Z on a
    GitHub-hosted runner: any workflow of the repository uploads as github-actions[bot], but only release.yml on a
    version tag (which only the gate creates) can sign as that workflow and ref."""
    with tempfile.NamedTemporaryFile(suffix="-" + os.path.basename(SCRIPT), delete=False) as file:
        file.write(script)
    try:
        result = subprocess.run(
            [
                "gh", "attestation", "verify", file.name,
                "--repo", REPO,
                "--signer-workflow", f"{REPO}/.github/workflows/release.yml",
                "--source-ref", f"refs/tags/v{version}",
                "--deny-self-hosted-runners",
            ],
            env={**os.environ, "GH_TOKEN": token},
            capture_output=True,
            text=True,
            timeout=120,
        )
    finally:
        os.unlink(file.name)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip().splitlines()[-1:] or ["?"]
        sys.exit(msg("github.release_no_attestation", version=version, asset=SCRIPT, detail=detail[0][:200]))


def not_published(version, what, status):
    """The end of a release whose tag exists but whose asset cannot be published: a read GitHub keeps refusing."""
    sys.exit(
        msg(
            "github.asset_unreadable",
            version=version,
            what=what,
            status=answered(status),
            asset=SCRIPT,
            branch=RELEASE_BRANCH,
        )
    )


def download(url):
    """(status, bytes) of a release asset, read again like `read` (seconds, READS times)."""
    # Public repository: the asset's download URL needs no token (and redirects to storage that refuses one)
    request = urllib.request.Request(url, headers={"User-Agent": "ai-dev-bot-github-gate"})
    for attempt in range(1, READS + 1):
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                return 200, response.read()
        except urllib.error.HTTPError as error:
            status, reason = error.code, error.reason
        except (OSError, http.client.HTTPException) as error:
            status, reason = NO_ANSWER, f"{type(error).__name__}: {error}"
        log(f"download of {SCRIPT}: {answered(status)}: {reason} (read {attempt} of {READS})")
        if attempt < READS:
            time.sleep(READ_PAUSE_SECONDS * attempt)
    return status, b""


def publish_to_release_branch(token, version, sha):
    asset = published_release(token, version)
    status, script = download(asset["browser_download_url"])
    if status != 200:
        not_published(version, SCRIPT, status)
    # A userscript carries its version in its header: it must be the released one
    if SCRIPT.endswith(".user.js") and not re.search(
        rb"^// @version\s+" + re.escape(version.encode()) + rb"\s*$", script, re.M
    ):
        sys.exit(msg("github.release_wrong_version", version=version, asset=SCRIPT))
    verify_attestation(token, script, version)
    # A 404 is an answer to both reads below: the first release creates the branch and the file
    status, _ = read(f"/repos/{REPO}/git/ref/heads/{RELEASE_BRANCH}", token, missing_ok=True)
    if status not in (200, 404):
        not_published(version, RELEASE_BRANCH, status)
    if status == 404:
        status, body = call("POST", f"/repos/{REPO}/git/refs", token, {"ref": f"refs/heads/{RELEASE_BRANCH}", "sha": sha})
        if status != 201:
            message = body.get("message")
            sys.exit(msg("github.branch_failed", branch=RELEASE_BRANCH, status=answered(status), message=message))
    status, current = read(f"/repos/{REPO}/contents/{SCRIPT}?ref={RELEASE_BRANCH}", token, missing_ok=True)
    if status not in (200, 404):
        not_published(version, f"{RELEASE_BRANCH}/{SCRIPT}", status)
    body = {
        "message": f"Release v{version}: {SCRIPT}",
        "content": base64.b64encode(script).decode(),
        "branch": RELEASE_BRANCH,
        **({"sha": current["sha"]} if status == 200 else {}),
    }
    status, result = call("PUT", f"/repos/{REPO}/contents/{SCRIPT}", token, body)
    if status not in (200, 201):
        sys.exit(
            msg(
                "github.asset_failed",
                asset=SCRIPT,
                version=version,
                branch=RELEASE_BRANCH,
                status=answered(status),
                message=result.get("message"),
            )
        )
    print(
        msg(
            "github.released",
            version=version,
            sha=sha[:7],
            asset=SCRIPT,
            branch=RELEASE_BRANCH,
            url=f"https://raw.githubusercontent.com/{REPO}/{RELEASE_BRANCH}/{SCRIPT}",
        )
    )


if __name__ == "__main__":
    action = os.environ.get("ACTION")
    if action not in ("merge", "release"):
        sys.exit(msg("github.unknown_action", action=repr(action)))
    {"merge": merge, "release": release}[action](installation_token())
