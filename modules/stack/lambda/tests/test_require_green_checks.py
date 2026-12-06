"""require_green_checks = false (a project without CI): the gate asks and merges without reading any check run, and
every request says the checks were not required. The default (anything but "false") keeps requiring them.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import importlib
import os
import sys
import unittest
from unittest import mock

from test_dev_bot_candidate import load
from test_dev_ops_checks import BUILD_ID, ENV, FAILED, MAIN, Case, FakeGitHub

CODEBUILD_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "codebuild")
LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")


class TheSetting(unittest.TestCase):
    def test_only_false_turns_the_checks_off(self):
        for value, required in {None: True, "true": True, "": True, "False": True, "false": False}.items():
            with self.subTest(value=value):
                env = {**ENV, **({} if value is None else {"REQUIRE_GREEN_CHECKS": value})}
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("REQUIRE_GREEN_CHECKS", None)
                    ops, _clients = load("dev_ops", env)
                self.assertIs(ops.REQUIRE_GREEN_CHECKS, required)


class DevOpsWithChecksOff(Case):
    def setUp(self):
        super().setUp()
        self.ops.REQUIRE_GREEN_CHECKS = False
        # Red checks everywhere: nothing may read them
        self.github.checks[MAIN] = FAILED

    def test_main_requests_go_on_without_reading_checks(self):
        for event in ({"action": "publish", "image": "dev-worker"}, {"action": "plan"}, {"action": "telegram"}):
            with self.subTest(action=event["action"]):
                result = self.call(**event)
                self.assertNotIn("error", result)
                self.assertTrue(result["checks"].startswith("not required (CI checks are off"), result)
        self.assertFalse([p for p in self.github.paths if "/check-runs" in p or "/actions/runs" in p])

    def test_the_plan_still_plans_exactly_main(self):
        result = self.call(action="plan")
        self.assertEqual((result["build_id"], result["sha"]), (BUILD_ID, MAIN))

    def test_the_request_tells_the_owner(self):
        self.call(action="release")
        text = self.ops.ask_owner.call_args.args[2]
        self.assertIn("Checks: not required (CI checks are off for this project: require_green_checks = false)", text)


def load_github_gate(env):
    with mock.patch.dict(os.environ, env, clear=False):
        sys.path[:0] = [CODEBUILD_DIR, LAMBDA_DIR]
        try:
            sys.modules.pop("github_gate", None)
            return importlib.import_module("github_gate")
        finally:
            del sys.path[:2]


class GitHubGateMerge(unittest.TestCase):
    """github-gate checks the PR head again before it merges, unless require_green_checks is off."""

    SHA = "a" * 40

    def run_merge(self, require, check_runs):
        env = {"GITHUB_REPO": "example-owner/example-project", "PR": "7", "SHA": self.SHA, "GATE_LANGUAGE": "en"}
        if require is not None:
            env["REQUIRE_GREEN_CHECKS"] = require
        gate = load_github_gate(env)
        calls = []
        pr = {
            "state": "open",
            "title": "Feature",
            "base": {"ref": "main"},
            "head": {"sha": self.SHA, "repo": {"full_name": "example-owner/example-project"}},
        }

        def call(method, path, _token, _body=None, **_kwargs):
            calls.append((method, path))
            if path.endswith("/check-runs?per_page=100"):
                return 200, {"check_runs": check_runs}
            if method == "PUT":
                return 200, {"merged": True, "sha": "b" * 40}
            return 200, pr

        gate.call = call
        with mock.patch.dict(os.environ, env, clear=False), mock.patch("builtins.print") as printed:
            try:
                gate.merge("token")
                outcome = printed.call_args.args[0]
            except SystemExit as stop:
                outcome = str(stop.code)
        return outcome, calls

    def test_by_default_a_pr_without_checks_is_not_merged(self):
        outcome, calls = self.run_merge(None, [])
        self.assertIn("#7", outcome)
        self.assertNotIn("PUT", [method for method, _path in calls])

    def test_with_checks_off_it_merges_without_reading_them(self):
        outcome, calls = self.run_merge("false", [{"name": "tests", "status": "completed", "conclusion": "failure"}])
        self.assertIn("merged into main", outcome)
        self.assertFalse([path for _method, path in calls if "check-runs" in path])


if __name__ == "__main__":
    unittest.main()
