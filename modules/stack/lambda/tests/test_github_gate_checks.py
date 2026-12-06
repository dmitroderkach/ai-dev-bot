"""github-gate checks the PR head again before it merges: every check run green, or none at all (a project without
CI) once they had CHECKS_START_SECONDS to start; an unreadable answer never passes.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import importlib
import os
import sys
import unittest
from datetime import datetime, timezone
from unittest import mock

CODEBUILD_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "codebuild")
LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
SHA = "a" * 40
OLD = "2026-12-06T10:00:00Z"
ENV = {"GITHUB_REPO": "example-owner/example-project", "PR": "7", "SHA": SHA, "GATE_LANGUAGE": "en"}


def now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def load_github_gate():
    with mock.patch.dict(os.environ, ENV, clear=False):
        sys.path[:0] = [CODEBUILD_DIR, LAMBDA_DIR]
        try:
            sys.modules.pop("github_gate", None)
            return importlib.import_module("github_gate")
        finally:
            del sys.path[:2]


class Merge(unittest.TestCase):
    def merge(self, check_runs, committed=OLD, updated=OLD, runs_status=200):
        gate = load_github_gate()
        calls = []
        pr = {
            "state": "open",
            "title": "Feature",
            "updated_at": updated,
            "base": {"ref": "main"},
            "head": {"sha": SHA, "repo": {"full_name": "example-owner/example-project"}},
        }

        def call(method, path, _token, _body=None, **_kwargs):
            calls.append((method, path))
            if path.endswith("/check-runs?per_page=100"):
                return runs_status, {"check_runs": check_runs}
            if path.endswith(f"/git/commits/{SHA}"):
                return 200, {"committer": {"date": committed}}
            if method == "PUT":
                return 200, {"merged": True, "sha": "b" * 40}
            return 200, pr

        gate.call = call
        with mock.patch.dict(os.environ, ENV, clear=False), mock.patch("builtins.print") as printed:
            try:
                gate.merge("token")
                return printed.call_args.args[0], calls
            except SystemExit as stop:
                return str(stop.code), calls

    def merged(self, calls):
        return "PUT" in [method for method, _path in calls]

    def test_green_checks_merge(self):
        outcome, calls = self.merge([{"name": "tests", "status": "completed", "conclusion": "success"}])
        self.assertIn("merged into main", outcome)
        self.assertTrue(self.merged(calls))

    def test_failed_or_running_checks_do_not(self):
        for run in (
            {"name": "tests", "status": "completed", "conclusion": "failure"},
            {"name": "tests", "status": "in_progress", "conclusion": None},
        ):
            with self.subTest(run=run["status"]):
                outcome, calls = self.merge([run])
                self.assertIn("tests", outcome)
                self.assertFalse(self.merged(calls))

    def test_no_checks_at_all_merge_once_they_had_time_to_start(self):
        outcome, calls = self.merge([])
        self.assertIn("merged into main", outcome)

    def test_no_checks_yet_on_a_fresh_commit_or_push_do_not(self):
        for name, times in {"commit": {"committed": now()}, "push": {"updated": now()}}.items():
            with self.subTest(fresh=name):
                _outcome, calls = self.merge([], **times)
                self.assertFalse(self.merged(calls))

    def test_unreadable_checks_never_pass(self):
        _outcome, calls = self.merge([], runs_status=403)
        self.assertFalse(self.merged(calls))


if __name__ == "__main__":
    unittest.main()
