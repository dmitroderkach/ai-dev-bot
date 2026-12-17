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
    def merge(self, check_runs, required=None, runs_status=200, runs_answers=None):
        """True when github-gate merged; self.message is its line (or its refusal)."""
        env = {**ENV, **({} if required is None else {"CI_CHECKS_REQUIRED": required})}
        answers = list(runs_answers or [])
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
                if answers:
                    status, runs = answers.pop(0)
                    return status, {"check_runs": runs}
                return runs_status, {"check_runs": check_runs}
            if "/actions/" in path:
                # The Actions API answers the App as the check runs do (no read token in these tests)
                return runs_status, {"workflow_runs": [], "jobs": []}
            if method == "PUT":
                return 200, {"merged": True, "sha": "b" * 40}
            return 200, pr

        gate.call = call
        self.sleeps = []
        gate.time = mock.Mock(sleep=self.sleeps.append)
        self.message = ""
        with mock.patch.dict(os.environ, env, clear=False), mock.patch("builtins.print") as printed:
            try:
                gate.merge("token")
                self.message = printed.call_args.args[0] if printed.call_args else ""
            except SystemExit as stop:
                self.message = str(stop.code)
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
        self.assertEqual(len(self.sleeps), 3)

    def test_an_empty_or_failed_read_is_read_again(self):
        # PR #40 (2026-12-06): dev-ops saw five green checks, github-gate's read a moment later found none
        answers = [(502, []), (200, []), (200, [GREEN])]
        self.assertTrue(self.merge([], runs_answers=answers))
        self.assertEqual(self.sleeps, [5, 10])

    def test_a_refusal_names_the_status_github_kept_answering(self):
        self.assertFalse(self.merge([], runs_status=403))
        self.assertIn("HTTP 403", self.message)


if __name__ == "__main__":
    unittest.main()
