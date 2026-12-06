"""github-gate checks the PR head again before it merges: every check run green; a head without any check run only
with ci_checks_required off (a project without CI); an unreadable answer never passes.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import importlib
import os
import sys
import unittest
from unittest import mock

CODEBUILD_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "codebuild")
LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
SHA = "a" * 40
ENV = {"GITHUB_REPO": "example-owner/example-project", "PR": "7", "SHA": SHA, "GATE_LANGUAGE": "en"}
GREEN = {"name": "tests", "status": "completed", "conclusion": "success"}
FAILED = {"name": "tests", "status": "completed", "conclusion": "failure"}
RUNNING = {"name": "tests", "status": "in_progress", "conclusion": None}


def load_github_gate(env):
    with mock.patch.dict(os.environ, env, clear=False):
        if "CI_CHECKS_REQUIRED" not in env:
            os.environ.pop("CI_CHECKS_REQUIRED", None)
        sys.path[:0] = [CODEBUILD_DIR, LAMBDA_DIR]
        try:
            sys.modules.pop("github_gate", None)
            return importlib.import_module("github_gate")
        finally:
            del sys.path[:2]


class Merge(unittest.TestCase):
    def merge(self, check_runs, required=None, runs_status=200):
        env = {**ENV, **({} if required is None else {"CI_CHECKS_REQUIRED": required})}
        gate = load_github_gate(env)
        calls = []
        pr = {
            "state": "open",
            "title": "Feature",
            "base": {"ref": "main"},
            "head": {"sha": SHA, "repo": {"full_name": "example-owner/example-project"}},
        }

        def call(method, path, _token, _body=None, **_kwargs):
            calls.append(method)
            if path.endswith("/check-runs?per_page=100"):
                return runs_status, {"check_runs": check_runs}
            if method == "PUT":
                return 200, {"merged": True, "sha": "b" * 40}
            return 200, pr

        gate.call = call
        with mock.patch.dict(os.environ, env, clear=False), mock.patch("builtins.print"):
            try:
                gate.merge("token")
            except SystemExit:
                pass
        return "PUT" in calls

    def test_green_checks_merge_either_way(self):
        for required in (None, "false"):
            with self.subTest(required=required):
                self.assertTrue(self.merge([GREEN], required))

    def test_failed_or_running_checks_never_merge(self):
        for required in (None, "false"):
            for run in (FAILED, RUNNING):
                with self.subTest(required=required, run=run["status"]):
                    self.assertFalse(self.merge([GREEN, run], required))

    def test_no_checks_merge_only_with_ci_checks_required_off(self):
        self.assertFalse(self.merge([]))
        self.assertFalse(self.merge([], "true"))
        self.assertTrue(self.merge([], "false"))

    def test_unreadable_checks_never_pass(self):
        self.assertFalse(self.merge([], "false", runs_status=403))


if __name__ == "__main__":
    unittest.main()
