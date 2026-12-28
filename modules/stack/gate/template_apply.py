#!/usr/bin/env python3
"""CodeBuild template-apply (modules/stack/dev_worker_ops.tf; docs/TEMPLATE_UPDATES.md): a template update in one ✅.

Started only by dev-bot, on the owner's ✅ under the update request dev-ops recorded (gate kind template_update, action
template_merge), with the request's PR, its head commit (SHA), the version (VERSION) and the commit of the template's
tag (TAG_SHA). It trusts none of them beyond what it checks again here, all read fresh:

1. The PR: open, into main, from the update branch of this repository (no fork), at exactly SHA, one commit on top of
   main's head, a pure pin bump to VERSION (template_pins.update_pr: every changed file is exactly main's text with the
   pins moved, re-computed byte for byte); the template's tag VERSION still resolves to TAG_SHA and the template's main
   contains it; the PR's checks pass the gate's rule (ci_checks_required).
2. terraform plan of main before the merge has no resource changes (otherwise the project has unapplied changes of its
   own or drift: nothing is merged).
3. The merge, through github-gate (it holds the gate App's key; this build never does), waited for; then main's head
   must be exactly that merge commit, on top of the main that was planned, with the PR head's tree (read again for a
   minute while GitHub still shows the PR or main from before the merge).
4. terraform plan of the merge commit (its module: the template's source at VERSION, the commit TAG_SHA, on the
   template's main), every resource change under the stack module (outside it only a Lambda of the root
   configuration whose only change is the move to the module's new layer version: layer_only) and none to the
   permissions boundaries (either boundary policy, which boundary a role is under, a new role under anything but the
   project's boundary: only the owner's local apply changes those, and IAM denies them to template-apply); then the
   apply of exactly that plan.
5. The steps that run template code outside terraform, each when the template's compare from the commit its record
   names (published/*.json in the ops bucket, written by the step's build when it succeeded: gate/published.py) to the
   new tag's commit TAG_SHA, one compare over the whole span however the pins reached main, touches one of the step's
   inputs (template_pins.published_steps, IMAGE_PATHS, TELEGRAM_PATHS); no record, an unreadable one or an unreadable
   compare: it runs:
   a. image-publish of the merge commit (the dev worker and the fast lane images, quietly: no message, no plan request
      of its own), then the same plan / apply again (the fast lane moves to the new image). A running worker keeps its
      image until it stops (it stops itself when idle); its next start runs the new one.
   b. telegram-setup of the merge commit (webhook, command menu), quietly.
6. One message: the result (for each step: done and why, or unchanged since what it last ran from), or the
   one failure with its cause and this build's log (when merged but not applied, with the commands of the owner's
   local apply).

Env: PR, SHA, VERSION, TAG_SHA (dev-bot), GATE_LANGUAGE; GITHUB_REPO, TEMPLATE_REPOSITORY, TEMPLATE_UPDATE_FILES,
CI_CHECKS_REQUIRED, MODULE_ADDRESS, ONCALL_SECRET_ARN (the bot token and chat, github_read_token), GITHUB_GATE_PROJECT,
IMAGE_PUBLISH_PROJECT, TELEGRAM_SETUP_PROJECT, OPS_BUCKET (the steps' records); TERRAFORM_DIR, MODULE_DIR (the
buildspec, local.gate_scripts); CODEBUILD_BUILD_ID, CODEBUILD_BUILD_ARN. The phrases and the pin helpers are next to
this script in the gate bundle.
"""

import base64
import http.client
import json
import os
import re
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

import github_checks
from gate_messages import environment_language, local_apply_commands, t, template_step_why
from template_pins import (
    PUBLISHED_KEYS,
    SHA,
    EmptyPinBump,
    NotPinBump,
    compare_files,
    gate_change,
    module_source,
    published_steps,
    semver,
    tag_commit,
    update_pr,
)

GATE_DIR = os.path.dirname(os.path.abspath(__file__))
CHECK_OK = {"success", "neutral", "skipped"}
# The other gate builds: polled every POLL_SECONDS, at most BUILD_WAIT_SECONDS (image-publish's own timeout is an hour);
# a build refused while its project runs its concurrent_build_limit is started again every START_RETRY_SECONDS
POLL_SECONDS = 15
BUILD_WAIT_SECONDS = 90 * 60
START_ATTEMPTS = 20
START_RETRY_SECONDS = 30
# github-gate's refusal, from the end of its build's log (its line starts with REFUSAL_MARK in every chat language, the
# build's own lines after it are about thirty): read again for a few seconds while the log may still be on its way
REFUSAL_MARK = "🔴"
REFUSAL_LOG_EVENTS = 100
REFUSAL_READS = 3
REFUSAL_READ_SECONDS = 3
REFUSAL_CHARS = 600
# After github-gate's merge GitHub may serve the PR and main from before it for a while: read again this often
MERGE_READ_ATTEMPTS = 7
MERGE_READ_SECONDS = 10
# Terraform waits this long for the state lock (a tf-apply the owner started may hold it)
LOCK_TIMEOUT = "5m"
TELEGRAM_MAX = 3800
TELEGRAM_ATTEMPTS = 3
ADDRESSES_SHOWN = 5
# The permissions boundaries (dev_worker_ops.tf): the policies and which role is under which change only by the owner's
# local apply; the project's boundary as the root configuration outputs it (gate/report.py reads it too)
BOUNDARY_POLICIES = ("aws_iam_policy.project_boundary", "aws_iam_policy.gate_boundary")
BOUNDARY_OUTPUT = "dev_worker_permissions_boundary"
# The module's layer of the Lambdas' Python packages (main.tf) and its output: a project's own Lambdas may use it, and
# a new layer version changes them too (layer_only)
LAYER_RESOURCE = "aws_lambda_layer_version.lambda_deps"
LAYER_OUTPUT = "lambda_deps_layer_arn"
# The end of a failed command's output in the message (the rest is in the log; the local apply commands follow it)
OUTPUT_TAIL_LINES = 15
OUTPUT_TAIL_CHARS = 1500


def msg(key, **params):
    """The catalogue phrase `key` in the build's language (GATE_LANGUAGE)."""
    return t(environment_language(), key, **params)


class Stop(Exception):
    """The update stops: `cause` is the catalogue key of the reason (template.cause.*) and its parameters."""

    def __init__(self, cause, **params):
        super().__init__(f"{cause} {params}")
        self.cause = cause
        self.params = params


class GitHubError(Exception):
    def __init__(self, status, message):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status


class GitHub:
    """GitHub REST reads (`github_read_token` of the on-call secret: read-only, also the project's repository when it is
    private; anonymous without it)."""

    def __init__(self, token=None):
        self.token = token

    def get(self, path):
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "ai-dev-bot-template-apply"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(f"https://api.github.com{path}", headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                text = response.read()
        except urllib.error.HTTPError as error:
            raise GitHubError(error.code, error.read().decode("utf-8", "replace")[:300]) from None
        except (OSError, http.client.HTTPException) as error:
            # No answer (a timeout, a dropped connection): GitHub could not be read, as with an HTTP error
            raise GitHubError(type(error).__name__, str(error)[:300]) from None
        return json.loads(text) if text else None


class Shell:
    """The build's commands (git, terraform, the gate's scripts, the aws CLI): (exit code, output), the output also
    printed to the build's log unless `quiet`."""

    def run(self, args, cwd=None, quiet=False, env=None):
        result = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
        if not quiet and result.stdout:
            print(result.stdout, end="" if result.stdout.endswith("\n") else "\n", flush=True)
        return result.returncode, result.stdout or ""


def listed(addresses):
    """The first ADDRESSES_SHOWN addresses for a message, "…" for the rest."""
    return ", ".join(addresses[:ADDRESSES_SHOWN]) + (" …" if len(addresses) > ADDRESSES_SHOWN else "")


def tail(text, lines=OUTPUT_TAIL_LINES):
    return "\n".join((text or "").strip().splitlines()[-lines:])[-OUTPUT_TAIL_CHARS:]


class Builds:
    """The gate's other builds through the aws CLI: start one with environment overrides, wait for its end."""

    def __init__(self, shell, sleep=time.sleep, clock=time.time):
        self.shell = shell
        self.sleep = sleep
        self.clock = clock

    def start(self, project, env):
        request = {
            "projectName": project,
            "environmentVariablesOverride": [{"name": k, "value": v, "type": "PLAINTEXT"} for k, v in env.items()],
        }
        for attempt in range(1, START_ATTEMPTS + 1):
            code, output = self.shell.run(
                ["aws", "codebuild", "start-build", "--cli-input-json", json.dumps(request), "--output", "json"],
                quiet=True,
            )
            if code == 0:
                return json.loads(output)["build"]["id"]
            # One build at a time (concurrent_build_limit): started again once the running one ends
            if "AccountLimitExceededException" not in output or attempt == START_ATTEMPTS:
                print(output)
                raise RuntimeError(f"{project} did not start")
            print(f"{project} is busy (attempt {attempt} of {START_ATTEMPTS}): again in {START_RETRY_SECONDS} s")
            self.sleep(START_RETRY_SECONDS)
        raise RuntimeError(f"{project} did not start")

    def wait(self, build_id):
        """The build's final status (SUCCEEDED, FAILED, …; TIMED_OUT after BUILD_WAIT_SECONDS of waiting here)."""
        deadline = self.clock() + BUILD_WAIT_SECONDS
        while True:
            code, output = self.shell.run(
                ["aws", "codebuild", "batch-get-builds", "--ids", build_id, "--query", "builds[0].buildStatus",
                 "--output", "text"],
                quiet=True,
            )
            status = output.strip() if code == 0 else "UNKNOWN"
            if status not in ("IN_PROGRESS", "UNKNOWN"):
                return status
            if self.clock() >= deadline:
                return "TIMED_OUT"
            self.sleep(POLL_SECONDS)

    def run(self, project, env):
        build_id = self.start(project, env)
        print(f"{project}: {build_id} started", flush=True)
        status = self.wait(build_id)
        print(f"{project}: {build_id} {status}", flush=True)
        return build_id, status

    def refusal(self, build_id):
        """Why github-gate's build refused: its line in the build's CloudWatch log, without the mark; None when there is
        none (the build ended before it) or the log cannot be read (best effort: the message then has the status and the
        link). The role reads the project's build logs anyway (project_read, ProjectLogs)."""
        try:
            for attempt in range(1, REFUSAL_READS + 1):
                line = self._refusal_line(build_id)
                if line:
                    return line.removeprefix(REFUSAL_MARK).strip()[:REFUSAL_CHARS]
                if attempt < REFUSAL_READS:
                    self.sleep(REFUSAL_READ_SECONDS)
        except Exception as error:
            print(f"{build_id}: its log could not be read: {error!r}")
        return None

    def _refusal_line(self, build_id):
        code, output = self.shell.run(
            ["aws", "codebuild", "batch-get-builds", "--ids", build_id, "--query",
             "builds[0].logs.[groupName,streamName]", "--output", "json"],
            quiet=True,
        )
        group, stream = (json.loads(output) or [None, None]) if code == 0 else (None, None)
        if not group or not stream:
            print(f"{build_id}: no log yet ({tail(output, 2)})")
            return None
        code, output = self.shell.run(
            ["aws", "logs", "get-log-events", "--log-group-name", group, "--log-stream-name", stream,
             "--limit", str(REFUSAL_LOG_EVENTS), "--no-start-from-head", "--output", "json"],
            quiet=True,
        )
        if code != 0:
            print(f"{build_id}: its log could not be read ({tail(output, 2)})")
            return None
        lines = [(event.get("message") or "").strip() for event in json.loads(output).get("events") or []]
        return next((line for line in reversed(lines) if line.startswith(REFUSAL_MARK)), None)


class Records:
    """What the steps outside terraform last ran from: published/*.json in the ops bucket (gate/published.py writes them
    when image-publish / telegram-setup succeeded), through the aws CLI. A missing or unreadable record is None (the step
    runs)."""

    def __init__(self, shell, bucket):
        self.shell = shell
        self.bucket = bucket

    def read(self, key):
        if not self.bucket:
            return None
        code, output = self.shell.run(["aws", "s3", "cp", "--quiet", f"s3://{self.bucket}/{key}", "-"], quiet=True)
        if code != 0:
            print(f"{key}: no record ({tail(output, 2)})")
            return None
        try:
            return json.loads(output)
        except ValueError:
            print(f"{key}: not JSON")
            return None

    def __call__(self):
        return {step: self.read(key) for step, key in PUBLISHED_KEYS.items()}


def changed(plan):
    """The managed resource changes of a plan (terraform show -json) that change something."""
    return [
        change
        for change in plan.get("resource_changes") or []
        if change.get("mode") == "managed" and tuple((change.get("change") or {}).get("actions") or ()) not in (("no-op",), ("read",))
    ]


def resource_changes(plan):
    """The addresses of the managed resources a plan changes."""
    return [change["address"] for change in changed(plan)]


def _unknown(value):
    """after_unknown mirrors an attribute's shape: True marks a value known only after the apply."""
    if isinstance(value, dict):
        return any(_unknown(v) for v in value.values())
    if isinstance(value, list):
        return any(_unknown(v) for v in value)
    return value is True


def layer_only(rc, plan, module_address):
    """Whether a change outside the stack module is only a project Lambda of the root configuration moving to the
    module's new layer version: a Lambda whose `layers` is the module's output lambda_deps_layer_arn (youtube-pip's own
    Lambdas use it) changes with every new layer version. Accepted only when the module's layer version is replaced in
    this plan, the change is an in-place update whose only changed attribute is `layers` (nothing else differs or
    becomes unknown), every layer the Lambda had that is the module's old layer ARN becomes the new one (unknown at plan
    time, so the configuration must take it from the module's output alone) and every other layer stays as it is."""
    change = rc.get("change") or {}
    if rc.get("type") != "aws_lambda_function" or rc.get("module_address"):
        return False
    if tuple(change.get("actions") or ()) != ("update",):
        return False
    layer = next(
        (c for c in plan.get("resource_changes") or [] if c.get("address") == f"{module_address}.{LAYER_RESOURCE}"), {}
    ).get("change") or {}
    old = (layer.get("before") or {}).get("arn")
    if "create" not in (layer.get("actions") or ()) or not old:
        return False
    new_unknown = (layer.get("after_unknown") or {}).get("arn") is True
    new = None if new_unknown else (layer.get("after") or {}).get("arn")
    before, after, unknown = change.get("before") or {}, change.get("after") or {}, change.get("after_unknown") or {}
    for name in set(before) | set(after) | set(unknown):
        if name != "layers" and (before.get(name) != after.get(name) or _unknown(unknown.get(name))):
            return False
    was, now, marks = before.get("layers"), after.get("layers"), unknown.get("layers")
    if not isinstance(was, list) or not isinstance(now, list) or len(was) != len(now) or marks is True:
        return False
    marks = marks if isinstance(marks, list) else []
    moved = 0
    for index, arn in enumerate(was):
        unknown_now = index < len(marks) and marks[index] is True
        if arn == old:
            known = bool(new) and new != old and now[index] == new and not unknown_now
            if not (unknown_now if new_unknown else known):
                return False
            moved += 1
        elif unknown_now or now[index] != arn:
            return False
    if not moved:
        return False
    # The new ARN comes from the module's output and nothing else (the plan's configuration of the root resource)
    resources = ((plan.get("configuration") or {}).get("root_module") or {}).get("resources") or []
    config = next((r for r in resources if r.get("address") == f"{rc['type']}.{rc.get('name')}"), {})
    references = set(((config.get("expressions") or {}).get("layers") or {}).get("references") or [])
    output = f"{module_address}.{LAYER_OUTPUT}"
    return output in references and references <= {output, module_address}


def outside_changes(plan, module_address):
    """The addresses of a plan's changes outside the stack module that template-apply does not apply: all of them but
    a project Lambda's move to the module's new layer version (layer_only)."""
    return [
        rc["address"]
        for rc in changed(plan)
        if not rc["address"].startswith(module_address + ".") and not layer_only(rc, plan, module_address)
    ]


def boundary_changes(plan, module_address):
    """The addresses of a plan's changes that only the owner's local apply may make (both permissions boundaries deny
    them to every role under them, template-apply's own included): either boundary policy, the boundary of an existing
    role (changed, removed, unknown), a new role under anything but the project's boundary (a new gate role: under the
    gate's boundary, or none). The project's boundary is the root output dev_worker_permissions_boundary."""
    policies = {f"{module_address}.{name}" for name in BOUNDARY_POLICIES}
    outputs = (plan.get("planned_values") or {}).get("outputs") or {}
    project_boundary = (outputs.get(BOUNDARY_OUTPUT) or {}).get("value")
    found = []
    for rc in changed(plan):
        change = rc.get("change") or {}
        actions = tuple(change.get("actions") or ())
        if rc["address"] in policies:
            found.append(rc["address"])
            continue
        if rc.get("type") != "aws_iam_role" or actions == ("delete",):
            continue
        before = change.get("before")
        after = (change.get("after") or {}).get("permissions_boundary")
        if (change.get("after_unknown") or {}).get("permissions_boundary") is True:
            found.append(rc["address"])
        elif before is None:
            if not after or after != project_boundary:
                found.append(rc["address"])
        elif after != before.get("permissions_boundary"):
            found.append(rc["address"])
    return found


def clone_auth_env(token):
    """git's environment for one command with `token` as the Authorization header of https://github.com/ (GIT_CONFIG_*:
    nothing in the URL, the repository's config or the command line)."""
    basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    return {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader",
        "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}",
    }


class Workspace:
    """A checkout of the project repository at one commit with its root configuration initialised: the module checked
    to be on its repository's main (gate/module-on-main.sh) and, for the merge commit, to be exactly the template at
    the approved tag, before anything of it runs (lambda/build-layer.sh, the plan)."""

    def __init__(self, shell, repo, directory, terraform_dir, module_dir, module_name, read_token=None):
        self.shell = shell
        self.repo = repo
        # github_read_token: the project repository may be private (docs/SETUP.md, step 1)
        self.read_token = read_token
        self.directory = directory
        self.root = os.path.join(directory, terraform_dir)
        self.module_dir = module_dir
        self.module_name = module_name

    def _must(self, args, cwd, step):
        code, output = self.shell.run(args, cwd=cwd)
        if code != 0:
            raise Stop("template.cause.step", step=step, tail=tail(output))
        return output

    def clone(self):
        """The project repository into the workspace: with the read token as an HTTP header in git's own environment
        (never in the URL, .git/config, the command line or the log), anonymously when there is none or the clone with it
        fails (a public repository changes nothing)."""
        args = ["git", "clone", "--quiet", f"https://github.com/{self.repo}.git", self.directory]
        if self.read_token:
            code, _output = self.shell.run(args, env={**os.environ, **clone_auth_env(self.read_token)}, quiet=True)
            if code == 0:
                print("cloned with the read token")
                return
            print("the clone with the read token failed: anonymously")
            self.shell.run(["rm", "-rf", self.directory], quiet=True)
        self._must(args, None, "git clone")

    def prepare(self, sha, template=None, version=None, tag_sha=None):
        self.clone()
        self._must(
            ["git", "-C", self.directory, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", sha],
            None,
            "git checkout",
        )
        head = self._must(["git", "-C", self.directory, "rev-parse", "HEAD"], None, "git rev-parse").strip()
        if head != sha:
            raise Stop("template.cause.step", step=f"git checkout {sha[:7]}", tail=head)
        self._must(["terraform", "init", "-input=false", "-no-color"], self.root, "terraform init")
        self._must(["bash", os.path.join(GATE_DIR, "module-on-main.sh"), self.module_dir], self.root, "module-on-main")
        if template:
            self.check_module(template, version, tag_sha)
        self._must(["bash", os.path.join(self.module_dir, "lambda", "build-layer.sh")], self.root, "build-layer.sh")

    def check_module(self, template, version, tag_sha):
        """The module terraform init fetched: the template's source at `version` (the root configuration's module
        manifest) and checked out at the tag's commit `tag_sha`."""
        manifest = os.path.join(self.root, ".terraform", "modules", "modules.json")
        try:
            with open(manifest, encoding="utf-8") as handle:
                modules = json.load(handle).get("Modules") or []
        except (OSError, ValueError):
            modules = []
        entry = next((m for m in modules if m.get("Key") == self.module_name), {})
        source = entry.get("Source")
        expected_dir = os.path.normpath(self.module_dir)
        _code, commit = self.shell.run(
            ["git", "-C", os.path.join(self.root, self.module_dir), "rev-parse", "HEAD"], quiet=True
        )
        commit = commit.strip()
        print(f"module {self.module_name}: {source} at {commit} ({entry.get('Dir')})")
        if (
            source != module_source(template, version)
            or os.path.normpath(entry.get("Dir") or "") != expected_dir
            or commit != tag_sha
        ):
            raise Stop("template.cause.module", source=source or "?", commit=(commit or "?")[:7], tag=tag_sha[:7])

    def plan(self, name):
        """The plan (terraform show -json) of a saved plan `name`."""
        self._must(
            ["terraform", "plan", "-input=false", "-no-color", f"-lock-timeout={LOCK_TIMEOUT}", f"-out={name}"],
            self.root,
            "terraform plan",
        )
        code, output = self.shell.run(["terraform", "show", "-no-color", "-json", name], cwd=self.root, quiet=True)
        if code != 0:
            raise Stop("template.cause.step", step="terraform show", tail=tail(output))
        return json.loads(output)

    def apply(self, name):
        """Apply exactly the saved plan `name`; its summary line."""
        output = self._must(
            ["terraform", "apply", "-input=false", "-no-color", f"-lock-timeout={LOCK_TIMEOUT}", name],
            self.root,
            "terraform apply",
        )
        return next((line for line in reversed(output.splitlines()) if line.startswith("Apply complete!")), "")


class Chat:
    """The owner's chat (the on-call secret's bot): one message per run."""

    def __init__(self, token, chat_id, sleep=time.sleep):
        self.token = token
        self.chat_id = chat_id
        self.sleep = sleep

    def say(self, text):
        body = json.dumps({"chat_id": self.chat_id, "text": text[:TELEGRAM_MAX], "disable_web_page_preview": True})
        request = urllib.request.Request(
            f"https://api.telegram.org/bot{self.token}/sendMessage",
            data=body.encode(),
            headers={"Content-Type": "application/json"},
        )
        for attempt in range(1, TELEGRAM_ATTEMPTS + 1):
            try:
                with urllib.request.urlopen(request, timeout=20) as response:
                    response.read()
                return
            except Exception as error:
                # Never the URL (it holds the token): the error's type only
                print(f"telegram sendMessage failed ({type(error).__name__}), attempt {attempt} of {TELEGRAM_ATTEMPTS}")
                if attempt == TELEGRAM_ATTEMPTS:
                    raise RuntimeError("the result message did not reach the chat") from None
                self.sleep(5 * attempt)


def build_link(build_id, build_arn):
    """The console link of a CodeBuild build of this account and region (from this build's ARN)."""
    parts = (build_arn or "").split(":")
    region, account = (parts[3], parts[4]) if len(parts) > 5 else ("", "")
    project = build_id.split(":")[0]
    return (
        f"https://{region}.console.aws.amazon.com/codesuite/codebuild/{account}/projects/{project}/build/"
        f"{urllib.parse.quote(build_id, safe='')}/?region={region}"
    )


class TemplateApply:
    """One run: the checks, the merge, the applies, the image and the menu, the one message."""

    def __init__(self, env, github, builds, workspace, chat, records=dict, sleep=time.sleep):
        self.env = env
        self.sleep = sleep
        self.github = github
        self.builds = builds
        # workspace(name) → a Workspace in a directory of its own
        self.workspace = workspace
        self.chat = chat
        # records() → {step: its record or None} (Records; none at all: every step runs)
        self.records = records
        self.stage = "checks"
        self.current = "?"
        self.lines = []

    # -------------------------------------------------------------- inputs

    def inputs(self):
        env = self.env
        number, sha, version, tag_sha = (env.get(name, "") for name in ("PR", "SHA", "VERSION", "TAG_SHA"))
        valid = re.fullmatch(r"[1-9]\d{0,9}", number) and SHA.match(sha) and semver(version) and SHA.match(tag_sha)
        if not valid:
            raise Stop("template.cause.input")
        for name in ("GITHUB_REPO", "TEMPLATE_REPOSITORY", "TEMPLATE_UPDATE_FILES", "MODULE_ADDRESS"):
            if not env.get(name):
                raise Stop("template.cause.input")
        self.number, self.sha, self.version, self.tag_sha = int(number), sha, version, tag_sha
        self.repo = env["GITHUB_REPO"]
        self.template = env["TEMPLATE_REPOSITORY"]
        self.files = [name.strip() for name in env["TEMPLATE_UPDATE_FILES"].split(",") if name.strip()]
        self.module_address = env["MODULE_ADDRESS"]

    def link(self, build_id=None):
        return build_link(build_id or self.env.get("CODEBUILD_BUILD_ID", ""), self.env.get("CODEBUILD_BUILD_ARN", ""))

    # -------------------------------------------------------------- the steps

    def check_pr(self):
        """Step 1: the PR, the tag, the checks."""
        try:
            update = update_pr(self.github.get, self.repo, self.template, self.files, self.number)
        except EmptyPinBump:
            # Opened from a read of main from before a merge: main already pins what it would bring
            print(f"PR #{self.number} changes no files: main already has its pins")
            self.current = self.version
            raise Stop("template.cause.empty") from None
        except NotPinBump as error:
            print(f"not a template update: {error}")
            raise Stop("template.cause.not_update") from None
        self.current, self.main = update["current"], update["main"]
        if update["head"] != self.sha:
            raise Stop("template.cause.moved", head=update["head"][:7], sha=self.sha[:7])
        if update["version"] != self.version:
            raise Stop("template.cause.version", found=update["version"], version=self.version)
        tag, on_main = tag_commit(self.github.get, self.template, self.version)
        if tag != self.tag_sha:
            raise Stop("template.cause.tag_moved", version=self.version, now=tag[:7], tag=self.tag_sha[:7])
        if not on_main:
            raise Stop("template.cause.tag_off_main", version=self.version, tag=tag[:7])
        bad = self.failed_checks()
        if bad is not None:
            raise Stop("template.cause.checks", names=", ".join(bad) or msg("template.checks_none"))
        print(f"PR #{self.number} at {self.sha[:7]}: {self.current} → {self.version} (tag {tag[:7]} on main), checks green")

    def failed_checks(self):
        """None when the PR head's checks pass the gate's rule (github-gate's: every run completed as success / neutral
        / skipped; none at all passes only with ci_checks_required off), else the names of the runs that do not."""
        # Where the check-runs API is closed to the read token (a private repository): the jobs of the head's
        # workflow runs (github_checks, from the gate bundle)
        runs = github_checks.commit_checks(self.github.get, self.repo, self.sha)[0]
        if not runs:
            return None if self.env.get("CI_CHECKS_REQUIRED", "true") == "false" else []
        bad = [r.get("name", "?") for r in runs if r.get("status") != "completed" or r.get("conclusion") not in CHECK_OK]
        return bad or None

    def check_clean(self):
        """Step 2: main before the merge is fully applied (no resource changes in its plan)."""
        before = self.workspace("main")
        before.prepare(self.main)
        changes = resource_changes(before.plan("tfplan"))
        if changes:
            raise Stop("template.cause.not_clean", count=len(changes), addresses=listed(changes))
        print(f"main {self.main[:7]}: no changes")

    def merge(self):
        """Step 3: github-gate merges exactly the approved head; main's head must then be that merge commit."""
        build_id, status = self.builds.run(
            self.env["GITHUB_GATE_PROJECT"],
            {"ACTION": "merge", "PR": str(self.number), "SHA": self.sha, "QUIET": "true", **self.language()},
        )
        try:
            merged, main = self.merged_main(status)
        except GitHubError as error:
            if status == "SUCCEEDED":
                # github-gate succeeds only once the PR is merged: the message must not say that nothing was
                self.stage = "merged"
                raise
            print(f"after github-gate's {status}: {error}")
            merged = None
        if not merged:
            raise self.not_merged(build_id, status)
        self.stage = "merged"
        self.merged = merged
        commit = self.github.get(f"/repos/{self.repo}/git/commits/{self.merged}")
        head = self.github.get(f"/repos/{self.repo}/git/commits/{self.sha}")
        parents = [parent.get("sha") for parent in commit.get("parents") or []]
        if main != self.merged or parents != [self.main] or commit["tree"]["sha"] != head["tree"]["sha"]:
            raise Stop("template.cause.main_moved", main=main[:7], merged=self.merged[:7])
        print(f"merged: main is {self.merged[:7]}")

    def not_merged(self, build_id, status):
        """The stop of a merge that did not happen: with github-gate's own reason when its build refused."""
        reason = self.builds.refusal(build_id) if status != "SUCCEEDED" else None
        if reason:
            return Stop("template.cause.merge_refused", reason=reason, log=self.link(build_id))
        return Stop("template.cause.merge_failed", status=status, log=self.link(build_id))

    def merged_main(self, status):
        """(the merge commit or None, main's head) as GitHub shows them after github-gate's build. Right after a merge
        GitHub may still serve the PR and main from before it (a read by another replica), so after a build that
        succeeded they are read again, MERGE_READ_ATTEMPTS times MERGE_READ_SECONDS apart, until main is the merge; a
        read GitHub answers with an error counts as not shown yet (raised only by the last attempt).
        A PR GitHub still shows open counts as merged when main moved to exactly the squash of the approved head on top
        of the planned main (github-gate accepts that after a 5xx: merged_anyway)."""
        merged, main = None, None
        attempts = MERGE_READ_ATTEMPTS if status == "SUCCEEDED" else 1
        for attempt in range(1, attempts + 1):
            if attempt > 1:
                print(f"GitHub does not show the merge of PR #{self.number} on main yet: read again")
                self.sleep(MERGE_READ_SECONDS)
            try:
                merged, main = self.read_merge()
            except GitHubError as error:
                if attempt == attempts:
                    raise
                print(f"the merge of PR #{self.number}: {error}")
                continue
            if merged and main == merged:
                break
        return merged, main

    def read_merge(self):
        """(the merge commit or None, main's head) as GitHub shows them now."""
        pr = self.github.get(f"/repos/{self.repo}/pulls/{self.number}")
        main = self.github.get(f"/repos/{self.repo}/git/ref/heads/main")["object"]["sha"]
        merged = pr.get("merge_commit_sha") if pr.get("merged") else None
        merged = merged if SHA.match(merged or "") else None
        if not merged and main != self.main and self.squash_of_head(main):
            print(f"PR #{self.number} shows open, but main {main[:7]} is the squash of its head on {self.main[:7]}")
            merged = main
        return merged, main

    def squash_of_head(self, sha):
        """`sha` is one commit on top of the planned main with exactly the approved head's tree."""
        commit = self.github.get(f"/repos/{self.repo}/git/commits/{sha}")
        head = self.github.get(f"/repos/{self.repo}/git/commits/{self.sha}")
        parents = [parent.get("sha") for parent in commit.get("parents") or []]
        return parents == [self.main] and commit["tree"]["sha"] == head["tree"]["sha"]

    def apply_merged(self):
        """Step 4: the plan of the merge commit, only the stack module's resources, and its apply."""
        self.after = self.workspace("merged")
        self.after.prepare(self.merged, self.template, self.version, self.tag_sha)
        summary = self.plan_and_apply("tfplan")
        self.stage = "applied"
        self.lines.append(msg("template.done.applied", summary=summary or msg("template.no_changes")))

    def plan_and_apply(self, name):
        plan = self.after.plan(name)
        changes = resource_changes(plan)
        outside = outside_changes(plan, self.module_address)
        layered = [a for a in changes if not a.startswith(self.module_address + ".") and a not in outside]
        if layered:
            print(f"{name}: outside {self.module_address} only the move to its new layer version: {', '.join(layered)}")
        if outside:
            raise Stop("template.cause.outside", module=self.module_address, addresses=listed(outside))
        # Nothing of it is applied (IAM would deny it half-way): the owner's local apply
        bounded = boundary_changes(plan, self.module_address)
        if bounded:
            raise Stop("template.cause.boundary", addresses=listed(bounded))
        if not changes:
            print(f"{name}: no resource changes")
            return ""
        return self.after.apply(name)

    def publish(self, state):
        """Step 5a: the worker and fast lane images from the merge commit (the template at the new tag), then the fast
        lane moved to its new image. `state`: why it runs (template_pins.published_steps)."""
        build_id, status = self.builds.run(
            self.env["IMAGE_PUBLISH_PROJECT"],
            {"IMAGE": "dev-worker", "REF": self.merged, "QUIET": "true", **self.language()},
        )
        if status != "SUCCEEDED":
            raise Stop("template.cause.publish_failed", status=status, log=self.link(build_id))
        try:
            self.plan_and_apply("tfplan-image")
        except Stop as stop:
            raise Stop("template.cause.image_apply_failed", detail=msg(stop.cause, **stop.params)) from None
        self.lines.append(msg("template.done.image", why=self.why("image", state)))

    def telegram(self, state):
        """Step 5b: the bot's webhook and menu from the merge commit (the template's setup bundle at the new tag).
        `state`: why it runs (template_pins.published_steps)."""
        build_id, status = self.builds.run(
            self.env["TELEGRAM_SETUP_PROJECT"], {"REF": self.merged, "QUIET": "true", **self.language()}
        )
        if status != "SUCCEEDED":
            raise Stop("template.cause.telegram_failed", status=status, log=self.link(build_id))
        self.lines.append(msg("template.done.telegram", why=self.why("telegram", state)))

    def language(self):
        return {"GATE_LANGUAGE": environment_language(self.env)}

    def why(self, step, state):
        return template_step_why(environment_language(), step, state)

    def update(self):
        self.inputs()
        self.check_pr()
        self.check_clean()
        self.merge()
        self.apply_merged()
        # The gate: what the apply changed (the pins' compare); the steps: whether their inputs changed since what they
        # last ran from (their records)
        gate = gate_change(compare_files(self.github.get, self.template, self.current, self.version))
        steps = published_steps(self.github.get, self.template, self.records(), self.tag_sha)
        print(f"{self.current} → {self.version}: gate {gate}, steps {steps}")
        if steps["image"]["run"]:
            self.publish(steps["image"])
        else:
            self.lines.append(msg("template.done.image_current", tag=steps["image"]["from"]))
        if steps["telegram"]["run"]:
            self.telegram(steps["telegram"])
        else:
            self.lines.append(msg("template.done.telegram_current", tag=steps["telegram"]["from"]))
        if gate:
            self.lines[0] += msg("template.done.gate")
        return steps

    # -------------------------------------------------------------- the one message

    def failure_text(self, stop):
        cause = msg(stop.cause, **stop.params)
        common = {"number": getattr(self, "number", "?"), "version": getattr(self, "version", "?"), "log": self.link()}
        if self.stage == "applied":
            return msg("template.partly", cause=cause, **common)
        if self.stage == "merged":
            terraform_dir = self.env.get("TERRAFORM_DIR") or "terraform"
            layer = os.path.normpath(os.path.join(terraform_dir, self.env.get("MODULE_DIR") or ".", "lambda", "build-layer.sh"))
            return msg("template.not_applied", cause=cause, commands=local_apply_commands(terraform_dir, layer), **common)
        return msg("template.stopped", cause=cause, current=self.current, **common)

    def run(self):
        """0 when the update is done, 1 when it stopped (the chat has the one message either way)."""
        try:
            self.update()
        except Stop as stop:
            print(f"stopped ({self.stage}): {stop}")
            self.chat.say(self.failure_text(stop))
            return 1
        except GitHubError as error:
            print(f"stopped ({self.stage}): GitHub: {error}")
            self.chat.say(self.failure_text(Stop("template.cause.github", status=error.status)))
            return 1
        except Exception:
            traceback.print_exc()
            self.chat.say(self.failure_text(Stop("template.cause.unexpected")))
            return 1
        text = msg("template.done", version=self.version, current=self.current, number=self.number)
        self.chat.say(text + "\n" + "\n".join(self.lines))
        return 0


def oncall_secret(shell, arn):
    code, output = shell.run(
        ["aws", "secretsmanager", "get-secret-value", "--secret-id", arn, "--query", "SecretString", "--output", "text"],
        quiet=True,
    )
    if code != 0:
        raise RuntimeError("the on-call secret could not be read")
    return json.loads(output)


def main():
    env = dict(os.environ)
    shell = Shell()
    secret = oncall_secret(shell, env["ONCALL_SECRET_ARN"])
    chat = Chat(secret["telegram_bot_token"], secret["telegram_chat_id"])
    read_token = (secret.get("github_read_token") or "").strip() or None
    github = GitHub(read_token)
    module_name = (env.get("MODULE_ADDRESS") or "").removeprefix("module.")

    def workspace(name):
        return Workspace(
            shell, env.get("GITHUB_REPO", ""), f"/tmp/{name}", env.get("TERRAFORM_DIR") or "terraform",
            env.get("MODULE_DIR") or ".", module_name, read_token=read_token,
        )

    records = Records(shell, env.get("OPS_BUCKET", ""))
    return TemplateApply(env, github, Builds(shell), workspace, chat, records).run()


if __name__ == "__main__":
    sys.exit(main())
