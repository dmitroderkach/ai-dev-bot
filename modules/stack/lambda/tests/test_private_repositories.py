"""A project in a private repository (docs/SETUP.md, step 1), read with the fine-grained `github_read_token`: the gate's
clones carry it as an HTTP header (never in a URL, a command line or a log), anonymous without it or when it fails
(public projects unchanged); the commit's checks come from the Actions API where the check-runs API is closed to the
token (it has no Checks permission), with the same verdicts. GitHub stubbed.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
STACK_DIR = os.path.join(LAMBDA_DIR, "..")
GATE_DIR = os.path.join(STACK_DIR, "gate")
sys.path[:0] = [LAMBDA_DIR, GATE_DIR]
import github_checks  # noqa: E402
import template_apply  # noqa: E402

del sys.path[:2]

from test_dev_ops_checks import BRANCH, GREEN, MAIN, Case, FakeGitHub  # noqa: E402
from test_github_gate_checks import ENV as GATE_ENV, SHA as GATE_SHA, load_github_gate  # noqa: E402

TOKEN = "github_pat_11SECRETSECRETSECRET"
REPO = "example-owner/example-project"


def forbidden(path):
    return urllib.error.HTTPError(path, 403, "Resource not accessible by personal access token", {}, io.BytesIO(b""))


def workflow_run(run_id, event="push", path=".github/workflows/ci.yml", status="completed", conclusion="success"):
    return {"id": run_id, "name": f"run-{run_id}", "event": event, "path": path, "status": status,
            "conclusion": conclusion, "check_suite_id": run_id}


def job(name, status="completed", conclusion="success"):
    return {"name": name, "status": status, "conclusion": conclusion}


class ClosedChecksGitHub(FakeGitHub):
    """The repository as a fine-grained token reads it when private: check runs closed (403), workflow runs and jobs
    open. `actions[sha]`: [(workflow run, [jobs])]."""

    def __init__(self, actions=None, **kwargs):
        super().__init__(**kwargs)
        self.actions = actions or {}
        self.jobs_paths = []

    def __call__(self, path, repo=None):
        if not repo and "/check-runs" in path:
            self.paths.append(path)
            raise forbidden(path)
        if not repo and path.startswith("/actions/runs?head_sha="):
            self.paths.append(path)
            sha = path.split("=")[1].split("&")[0]
            return {"workflow_runs": [run for run, _jobs in self.actions.get(sha, [])]}
        if not repo and re.match(r"/actions/runs/\d+/jobs", path):
            self.jobs_paths.append(path)
            run_id = int(path.split("/")[3])
            for sha_runs in self.actions.values():
                for run, jobs in sha_runs:
                    if run["id"] == run_id:
                        return {"jobs": jobs}
            return {"jobs": []}
        return super().__call__(path, repo)


class ActionsFallback(Case):
    """dev-ops' verdicts from the Actions API, as from check runs."""

    def closed(self, actions):
        self.github = ClosedChecksGitHub(actions=actions)
        self.ops.github = self.github

    def test_green(self):
        self.closed({MAIN: [(workflow_run(1), [job("lint"), job("tests", conclusion="skipped")])]})
        self.assertEqual(self.ops.checks_of(MAIN)[0], "green")
        self.assertTrue(all("filter=latest" in path for path in self.github.jobs_paths))

    def test_pending_failed_none(self):
        cases = {
            "pending": [(workflow_run(1, status="in_progress", conclusion=None), [job("tests", "in_progress", None)])],
            "failed": [(workflow_run(1, conclusion="failure"), [job("lint"), job("tests", conclusion="failure")])],
            "none": [],
        }
        for state, actions in cases.items():
            with self.subTest(state=state):
                self.closed({MAIN: actions})
                self.assertEqual(self.ops.checks_of(MAIN)[0], state)

    def test_a_queued_run_without_jobs_is_pending(self):
        self.closed({MAIN: [(workflow_run(1, status="queued", conclusion=None), [])]})
        self.assertEqual(self.ops.checks_of(MAIN), ("pending", self.ops.msg("ops.checks.pending", names="run-1")))

    def test_a_rerun_counts_its_latest_attempt(self):
        # GitHub lists the run once with its latest attempt; its jobs with filter=latest are that attempt's
        self.closed({MAIN: [(dict(workflow_run(1), run_attempt=2), [job("tests")])]})
        self.assertEqual(self.ops.checks_of(MAIN)[0], "green")

    def test_scheduled_dispatched_and_request_runs_are_left_out(self):
        self.closed(
            {
                MAIN: [
                    (workflow_run(1), [job("lint")]),
                    (workflow_run(2, event="schedule", conclusion="failure"), [job("oncall", conclusion="failure")]),
                    (workflow_run(3, event="workflow_dispatch", status="in_progress"), [job("update", "in_progress", None)]),
                    (workflow_run(4, path=".github/workflows/dev-worker-publish.yml", status="in_progress"), [job("ask", "in_progress", None)]),
                ]
            }
        )
        self.assertEqual(self.ops.checks_of(MAIN), ("green", "green (1)"))

    def test_untested_through_the_merged_pr(self):
        head = "e" * 40
        self.closed({head: [(workflow_run(5), [job("lint")])]})
        self.github.pulls[MAIN] = [
            {"merged_at": "2026-12-06T10:00:00Z", "merge_commit_sha": MAIN, "number": 9, "base": {"ref": "main"},
             "head": {"sha": head, "repo": {"full_name": REPO}}}
        ]
        self.assertEqual(self.ops.checks_of(MAIN)[0], "untested")

    def test_public_check_runs_are_read_as_before(self):
        self.github = FakeGitHub(checks={MAIN: GREEN, BRANCH: GREEN})
        self.ops.github = self.github
        self.assertEqual(self.ops.checks_of(MAIN), ("green", "green (3)"))
        self.assertFalse([path for path in self.github.paths if "/jobs" in path])

    def test_another_error_is_no_closed_api(self):
        error = urllib.error.HTTPError("x", 500, "boom", {}, io.BytesIO(b""))
        with self.assertRaises(urllib.error.HTTPError):
            github_checks.commit_checks(mock.Mock(side_effect=error), REPO, MAIN)


class TemplateApplyChecks(unittest.TestCase):
    def test_closed_check_runs_judged_by_the_jobs(self):
        def get(path):
            if "/check-runs" in path:
                raise template_apply.GitHubError(403, "Resource not accessible")
            if "/actions/runs?head_sha=" in path:
                return {"workflow_runs": [workflow_run(1)]}
            return {"jobs": [job("lint"), job("tests", conclusion="failure")]}

        apply = template_apply.TemplateApply.__new__(template_apply.TemplateApply)
        apply.github = mock.Mock(get=get)
        apply.repo, apply.sha, apply.env = REPO, MAIN, {}
        with mock.patch("builtins.print"):
            self.assertEqual(apply.failed_checks(), ["tests"])


class GithubGateChecks(unittest.TestCase):
    def test_the_app_refused_the_read_token_reads_the_jobs(self):
        gate = load_github_gate({**GATE_ENV, "GITHUB_READ_TOKEN": TOKEN})
        used = []

        def call(method, path, token, _body=None, **_kwargs):
            used.append((path, token))
            if "/check-runs" in path or token == "app-token":
                return 403, {"message": "Resource not accessible by integration"}
            if "/actions/runs?head_sha=" in path:
                return 200, {"workflow_runs": [workflow_run(1)]}
            return 200, {"jobs": [job("lint")]}

        gate.call = call
        with mock.patch("builtins.print"):
            self.assertEqual(gate.checks_green("app-token", GATE_SHA), (True, []))
        # Never anonymous: every read carried the App's token or the read token
        self.assertTrue(all(token in ("app-token", TOKEN) for _path, token in used))

    def test_without_a_read_token_a_closed_api_never_passes(self):
        gate = load_github_gate({**GATE_ENV, "GITHUB_READ_TOKEN": ""})
        gate.call = lambda method, path, token, _body=None, **_kw: (403, {"message": "no"})
        gate.time = mock.Mock()
        with mock.patch("builtins.print"):
            self.assertEqual(gate.checks_green("app-token", GATE_SHA), (False, ["HTTP 403"]))


def project_clone_function():
    """The project_clone shell function of the buildspecs (dev_worker_ops.tf, local.project_clone), as bash runs it."""
    with open(os.path.join(STACK_DIR, "dev_worker_ops.tf"), encoding="utf-8") as handle:
        source = handle.read()
    literal = re.search(r'\n  project_clone = (".*")\n', source).group(1)
    return json.loads(literal).replace("$${", "${")


@unittest.skipUnless(shutil.which("bash"), "bash needed")
class ProjectClone(unittest.TestCase):
    """The buildspecs' clone: the token only in git's environment, anonymous without it or when it fails."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.log = os.path.join(self.tmp, "calls")
        fake = os.path.join(self.tmp, "git")
        # A git that records its arguments and the header it got, and clones only with the header when told to
        with open(fake, "w") as handle:
            handle.write(
                "#!/bin/sh\n"
                f'echo "args: $*" >> "{self.log}"\n'
                f'echo "header: ${{GIT_CONFIG_VALUE_0:-none}}" >> "{self.log}"\n'
                'last=""; for a in "$@"; do last="$a"; done\n'
                'if [ "$NEED_HEADER" = 1 ] && [ -z "$GIT_CONFIG_VALUE_0" ]; then exit 128; fi\n'
                'if [ "$FAIL_WITH_HEADER" = 1 ] && [ -n "$GIT_CONFIG_VALUE_0" ]; then mkdir -p "$last"; exit 128; fi\n'
                'mkdir -p "$last"\n'
            )
        os.chmod(fake, os.stat(fake).st_mode | stat.S_IEXEC)

    def clone(self, token, **env):
        script = project_clone_function() + f'\nproject_clone --depth 1 https://github.com/{REPO}.git "{self.tmp}/repo"; ' \
            'code=$?; echo "left: ${GITHUB_READ_TOKEN:-unset}"; exit $code'
        result = subprocess.run(
            ["bash", "-c", script],
            env={**os.environ, "PATH": f"{self.tmp}:{os.environ['PATH']}", "GITHUB_READ_TOKEN": token, **env},
            capture_output=True,
            text=True,
        )
        with open(self.log) as handle:
            calls = handle.read()
        return result, calls

    def test_the_token_goes_as_a_header_only(self):
        result, calls = self.clone(TOKEN, NEED_HEADER="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("header: Authorization: Basic ", calls)
        self.assertNotIn(TOKEN, calls.replace(calls.split("header: ")[1], ""))
        for line in calls.splitlines():
            if line.startswith("args:"):
                self.assertNotIn(TOKEN, line)
                self.assertNotIn("x-access-token", line)
        self.assertNotIn(TOKEN, result.stdout + result.stderr)
        # Unset afterwards: nothing the build runs later sees it
        self.assertIn("left: unset", result.stdout)

    def test_without_a_token_anonymous_as_before(self):
        result, calls = self.clone("")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls.count("args:"), 1)
        self.assertIn("header: none", calls)

    def test_a_clone_the_token_fails_falls_back_to_anonymous(self):
        result, calls = self.clone(TOKEN, FAIL_WITH_HEADER="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls.count("args:"), 2)
        self.assertTrue(calls.strip().endswith("header: none"))

    def test_a_failed_anonymous_clone_fails_the_build(self):
        result, _calls = self.clone("", NEED_HEADER="1")
        self.assertNotEqual(result.returncode, 0)


@unittest.skipUnless(shutil.which("bash"), "bash needed")
class ReadTokenLoad(unittest.TestCase):
    """The builds read the token themselves: a secret without the key (or a failed read) is an empty token, never a
    failed build (the buildspec's secrets-manager map would fail it)."""

    def load(self, answer, code=0):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        fake = os.path.join(tmp, "aws")
        with open(fake, "w") as handle:
            handle.write(f"#!/bin/sh\necho '{answer}'\nexit {code}\n")
        os.chmod(fake, os.stat(fake).st_mode | stat.S_IEXEC)
        with open(os.path.join(STACK_DIR, "dev_worker_ops.tf"), encoding="utf-8") as handle:
            literal = re.search(r'\n  read_token_load = (".*")\n', handle.read()).group(1)
        command = json.loads(literal).replace("${data.aws_secretsmanager_secret.oncall.arn}", "arn")
        result = subprocess.run(
            ["bash", "-c", f'{command}; echo "token=[$GITHUB_READ_TOKEN]"'],
            env={**os.environ, "PATH": f"{tmp}:{os.environ['PATH']}"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip().splitlines()[-1]

    def test_the_key_is_read(self):
        self.assertEqual(self.load(json.dumps({"github_read_token": TOKEN})), f"token=[{TOKEN}]")

    def test_no_key_or_no_answer_is_no_token(self):
        self.assertEqual(self.load(json.dumps({"telegram_bot_token": "x"})), "token=[]")
        self.assertEqual(self.load("", code=255), "token=[]")


class TemplateApplyClone(unittest.TestCase):
    def run_clone(self, token, codes):
        calls = []

        class Shell:
            def run(self, args, cwd=None, quiet=False, env=None):
                calls.append((list(args), env))
                return codes.pop(0) if codes else 0, ""

        workspace = template_apply.Workspace(Shell(), REPO, "/tmp/merged", "terraform", ".", "stack", read_token=token)
        with mock.patch("builtins.print") as printed:
            workspace.clone()
        return calls, " ".join(str(c.args) for c in printed.call_args_list)

    def test_with_the_token_in_gits_environment_only(self):
        calls, printed = self.run_clone(TOKEN, [0])
        (args, env), = calls
        self.assertNotIn(TOKEN, " ".join(args))
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "http.https://github.com/.extraheader")
        self.assertTrue(env["GIT_CONFIG_VALUE_0"].startswith("Authorization: Basic "))
        self.assertNotIn(TOKEN, printed)

    def test_a_failed_clone_with_the_token_goes_anonymous(self):
        calls, _printed = self.run_clone(TOKEN, [128, 0, 0])
        self.assertEqual([args[0:2] for args, _env in calls], [["git", "clone"], ["rm", "-rf"], ["git", "clone"]])
        self.assertIsNone(calls[-1][1])

    def test_without_a_token_anonymous(self):
        calls, _printed = self.run_clone(None, [0])
        self.assertEqual(len(calls), 1)
        self.assertIsNone(calls[0][1])


class Buildspecs(unittest.TestCase):
    """The sources: which builds clone with the token, and that it never reaches a URL."""

    def setUp(self):
        with open(os.path.join(STACK_DIR, "dev_worker_ops.tf"), encoding="utf-8") as handle:
            self.source = handle.read()

    def project(self, name):
        start = self.source.index(f'resource "aws_codebuild_project" "{name}"')
        return self.source[start : self.source.index('\nresource "', start + 10)]

    def test_the_gate_builds_clone_with_the_token(self):
        for name in ("tf_plan", "image_publish", "telegram_setup"):
            with self.subTest(build=name):
                project = self.project(name)
                # One command: CodeBuild keeps variables between commands, not shell functions
                self.assertIn('"${local.read_token_load}; ${local.project_clone}; project_clone ', project)
                self.assertNotIn("local.project_clone,", project)
                self.assertNotIn('"git clone --quiet ${local.dev_ops_repo_url}', project)

    def test_the_gate_reads_the_token_in_its_own_command(self):
        project = self.project("github_gate")
        self.assertIn('"${local.read_token_load}; export GITHUB_READ_TOKEN; python3 /tmp/gate/github_gate.py', project)
        self.assertNotIn('"export GITHUB_READ_TOKEN",', project)

    def test_image_build_stays_anonymous_without_the_on_call_secret(self):
        project = self.project("image_build")
        self.assertNotIn("read_token_load", project)
        self.assertNotIn("GITHUB_READ_TOKEN", project)
        self.assertIn('"git clone --quiet ${local.dev_ops_repo_url} /tmp/repo"', project)

    def test_no_token_in_a_url_and_the_template_checkout_anonymous(self):
        self.assertNotRegex(self.source, r"https://[^\"' ]*@github\.com")
        checkout = re.search(r"\n  template_checkout = (\".*\")\n", self.source).group(1)
        self.assertNotIn("GITHUB_READ_TOKEN", checkout)
        self.assertNotIn("extraheader", checkout)


if __name__ == "__main__":
    unittest.main()
