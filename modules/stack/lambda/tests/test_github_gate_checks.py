"""github-gate checks the PR head again before it merges: every check run green; a head without any check run only
with ci_checks_required off (a project without CI); an unreadable answer never passes. Its reads (the PR, what a release
depends on) are tried again after a one-off error and never taken as an answer; its writes are never repeated.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import http.client
import importlib
import io
import json
import os
import sys
import unittest
import urllib.error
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


PULL = f"/repos/{ENV['GITHUB_REPO']}/pulls/7"
OPEN_PR = {
    "state": "open",
    "title": "Feature",
    "base": {"ref": "main"},
    "head": {"sha": SHA, "repo": {"full_name": ENV["GITHUB_REPO"]}},
}
NO_ANSWER = (0, {"message": "TimeoutError: timed out"})
BAD_GATEWAY = (502, {"message": "Bad Gateway"})


class GateCase(unittest.TestCase):
    """github-gate against scripted GitHub answers: {(method, path): the answers in order, the last one repeated}."""

    env = ENV

    def setUp(self):
        mock.patch.dict(os.environ, self.env, clear=False).start()
        self.addCleanup(mock.patch.stopall)
        self.gate = load_github_gate(self.env)
        self.answers = {}
        self.calls = []
        self.sleeps = []
        self.gate.call = self.call
        self.gate.time = mock.Mock(sleep=self.sleeps.append, time=lambda: 0)

    def call(self, method, path, _token, _body=None, **_kwargs):
        self.calls.append((method, path))
        answers = self.answers[(method, path)]
        return answers.pop(0) if len(answers) > 1 else answers[0]

    def count(self, method, path):
        return self.calls.count((method, path))

    def run_gate(self, action):
        """The gate's line: (True, the last printed one) or (False, the refusal)."""
        with mock.patch("builtins.print") as printed:
            try:
                action("token")
            except SystemExit as stop:
                self.log = [call.args[0] for call in printed.call_args_list]
                return False, str(stop.code)
        self.log = [call.args[0] for call in printed.call_args_list]
        return True, self.log[-1]


class MergeReads(GateCase):
    def setUp(self):
        super().setUp()
        self.answers = {
            ("GET", PULL): [(200, OPEN_PR)],
            ("GET", f"/repos/{ENV['GITHUB_REPO']}/commits/{SHA}/check-runs?per_page=100"): [(200, {"check_runs": [GREEN]})],
            ("PUT", f"{PULL}/merge"): [(200, {"merged": True, "sha": "b" * 40})],
        }

    def merges(self):
        return self.count("PUT", f"{PULL}/merge")

    def test_a_one_off_error_is_read_again_and_merges(self):
        # Link&View, 2026-12-22: an open PR refused as "not open" after one unreadable answer
        for answer in (BAD_GATEWAY, NO_ANSWER, (429, {}), (401, {}), (403, {}), (404, {})):
            with self.subTest(status=answer[0]):
                self.calls, self.sleeps[:] = [], []
                self.answers[("GET", PULL)] = [answer, (200, OPEN_PR)]
                merged, text = self.run_gate(self.gate.merge)
                self.assertTrue(merged, text)
                self.assertEqual((self.merges(), self.sleeps), (1, [3]))

    def test_an_unreadable_pr_is_refused_with_the_status(self):
        for answer, status in ((BAD_GATEWAY, "HTTP 502"), ((404, {"message": "Not Found"}), "HTTP 404"), (NO_ANSWER, "no answer")):
            with self.subTest(status=status):
                self.calls, self.sleeps[:] = [], []
                self.answers[("GET", PULL)] = [answer]
                merged, text = self.run_gate(self.gate.merge)
                self.assertFalse(merged)
                self.assertEqual(text, f"🔴 Could not read PR #7 ({status}), not merging: ask again")
                self.assertEqual((self.count("GET", PULL), self.merges()), (3, 0))
                # Seconds, not minutes
                self.assertEqual(self.sleeps, [3, 6])
                self.assertIn(f"{status}: {answer[1]['message']} (read 1 of 3)", self.log[0])

    def test_an_answer_that_will_not_change_is_not_read_again(self):
        self.answers[("GET", PULL)] = [(410, {"message": "Gone"})]
        self.assertEqual(self.run_gate(self.gate.merge), (False, "🔴 Could not read PR #7 (HTTP 410), not merging: ask again"))
        self.assertEqual((self.count("GET", PULL), self.sleeps), (1, []))

    def test_a_closed_pr_is_refused_at_once(self):
        for pr, text in (
            ({"state": "closed", "merged": False}, "🔴 PR #7: not open (closed), not merging"),
            ({"state": "closed", "merged": True}, "🔴 PR #7: not open (already merged), not merging"),
        ):
            with self.subTest(pr=pr):
                self.calls = []
                self.answers[("GET", PULL)] = [(200, pr)]
                self.assertEqual(self.run_gate(self.gate.merge), (False, text))
                self.assertEqual((self.calls, self.sleeps), ([("GET", PULL)], []))

    def test_a_head_that_moved_while_github_failed_is_refused(self):
        moved = {**OPEN_PR, "head": {**OPEN_PR["head"], "sha": "c" * 40}}
        self.answers[("GET", PULL)] = [BAD_GATEWAY, (200, moved)]
        merged, text = self.run_gate(self.gate.merge)
        self.assertFalse(merged)
        self.assertIn("pushed to after the request", text)
        self.assertEqual(self.merges(), 0)

    def test_a_merge_without_an_answer_is_checked_never_repeated(self):
        self.answers[("PUT", f"{PULL}/merge")] = [NO_ANSWER]
        self.answers[("GET", PULL)] = [(200, OPEN_PR), (200, {**OPEN_PR, "merged": True, "merge_commit_sha": "b" * 40})]
        merged, text = self.run_gate(self.gate.merge)
        self.assertTrue(merged, text)
        self.assertTrue(text.startswith("✅ PR #7 merged into main (bbbbbbb): the merge call failed (no answer), but "), text)
        self.assertEqual(self.merges(), 1)
        # Not merged after all
        self.calls = []
        repo = f"/repos/{ENV['GITHUB_REPO']}"
        self.answers[("GET", PULL)] = [(200, OPEN_PR)]
        self.answers[("GET", f"{repo}/git/commits/{SHA}")] = [NO_ANSWER]
        self.answers[("GET", f"{repo}/commits/main")] = [NO_ANSWER]
        merged, text = self.run_gate(self.gate.merge)
        self.assertEqual((merged, text), (False, "🔴 PR #7: GitHub did not merge (no answer: TimeoutError: timed out)"))
        self.assertEqual(self.merges(), 1)


class ReleaseReads(GateCase):
    env = {**ENV, "VERSION": "1.3.0"}
    REPO = f"/repos/{ENV['GITHUB_REPO']}"
    TAG = ("GET", f"{REPO}/git/ref/tags/v1.3.0")
    COMPARE = ("GET", f"{REPO}/compare/{SHA}...main")
    PACKAGE = ("GET", f"{REPO}/contents/package.json?ref={SHA}")
    CREATE = ("POST", f"{REPO}/git/refs")
    TAGGED = "✅ Release v1.3.0: the tag created on main@aaaaaaa"

    def setUp(self):
        super().setUp()
        content = base64.b64encode(json.dumps({"version": "1.3.0"}).encode()).decode()
        self.answers = {
            self.TAG: [(404, {"message": "Not Found"})],
            self.COMPARE: [(200, {"status": "identical"})],
            self.PACKAGE: [(200, {"content": content})],
            self.CREATE: [(201, {})],
        }
        self.good = {key: list(answers) for key, answers in self.answers.items()}

    def test_a_tag_that_does_not_exist_yet_is_not_waited_for(self):
        self.assertEqual(self.run_gate(self.gate.release), (True, self.TAGGED))
        self.assertEqual(self.sleeps, [])
        self.assertEqual(self.calls, [self.TAG, self.COMPARE, self.PACKAGE, self.CREATE])

    def test_a_one_off_error_of_each_read_is_read_again(self):
        for read in (self.TAG, self.COMPARE, self.PACKAGE):
            for answer in (BAD_GATEWAY, NO_ANSWER):
                with self.subTest(read=read[1], status=answer[0]):
                    self.sleeps[:] = []
                    self.answers = {key: list(answers) for key, answers in self.good.items()}
                    self.answers[read].insert(0, answer)
                    self.assertEqual(self.run_gate(self.gate.release), (True, self.TAGGED))
                    self.assertEqual(self.sleeps, [3])

    def test_an_unreadable_answer_tags_nothing_and_names_the_status(self):
        for read, what in (
            (self.TAG, "tag v1.3.0"),
            (self.COMPARE, "compare aaaaaaa...main"),
            (self.PACKAGE, "package.json@aaaaaaa"),
        ):
            with self.subTest(read=read[1]):
                self.calls, self.sleeps[:] = [], []
                self.answers = {key: list(answers) for key, answers in self.good.items()}
                self.answers[read] = [BAD_GATEWAY]
                self.assertEqual(
                    self.run_gate(self.gate.release),
                    (False, f"🔴 Release v1.3.0: could not read {what} from GitHub (HTTP 502), not releasing: ask again"),
                )
                self.assertEqual((self.calls.count(read), self.sleeps), (3, [3, 6]))
                self.assertNotIn(self.CREATE, self.calls)

    def test_real_answers_keep_their_own_refusals(self):
        other = base64.b64encode(b'{"version": "1.2.0"}').decode()
        for read, answer, expected in (
            (self.TAG, (200, {}), "the tag v1.3.0 already exists"),
            (self.COMPARE, (200, {"status": "diverged"}), "is not on main"),
            (self.PACKAGE, (200, {"content": other}), "has version 1.2.0, not 1.3.0"),
        ):
            with self.subTest(read=read[1]):
                self.answers = {key: list(answers) for key, answers in self.good.items()}
                self.answers[read] = [answer]
                tagged, text = self.run_gate(self.gate.release)
                self.assertFalse(tagged)
                self.assertIn(expected, text)
        self.assertEqual(self.sleeps, [])
        self.assertNotIn(self.CREATE, self.calls)

    def test_a_tag_call_without_an_answer_is_checked_never_repeated(self):
        for after, expected in (
            ((200, {"object": {"sha": SHA}}), (True, self.TAGGED)),
            ((404, {}), (False, "🔴 Release: the tag v1.3.0 was not created (no answer: TimeoutError: timed out)")),
            ((200, {"object": {"sha": "c" * 40}}), (False, "🔴 Release: the tag v1.3.0 was not created (no answer: TimeoutError: timed out)")),
            (BAD_GATEWAY, (False, "🔴 Release v1.3.0: could not read tag v1.3.0 from GitHub (HTTP 502), not releasing: ask again")),
        ):
            with self.subTest(after=after):
                self.calls = []
                self.answers = {key: list(answers) for key, answers in self.good.items()}
                self.answers[self.CREATE] = [NO_ANSWER]
                self.answers[self.TAG].append(after)
                self.assertEqual(self.run_gate(self.gate.release), expected)
                self.assertEqual(self.calls.count(self.CREATE), 1)


class ReleaseBranchReads(GateCase):
    env = {**ENV, "VERSION": "1.3.0", "RELEASE_ASSET": "app.js"}
    REPO = f"/repos/{ENV['GITHUB_REPO']}"
    BRANCH = ("GET", f"{REPO}/git/ref/heads/release")
    FILE = ("GET", f"{REPO}/contents/app.js?ref=release")
    WRITE = ("PUT", f"{REPO}/contents/app.js")

    def setUp(self):
        super().setUp()
        self.gate.published_release = lambda *_args: {"browser_download_url": "https://example.invalid/app.js"}
        self.gate.verify_attestation = lambda *_args: None
        self.gate.download = lambda _url: (200, b"script")
        self.answers = {
            self.BRANCH: [(404, {})],
            self.FILE: [(404, {})],
            ("POST", f"{self.REPO}/git/refs"): [(201, {})],
            self.WRITE: [(200, {})],
        }

    def publish(self):
        return self.run_gate(lambda token: self.gate.publish_to_release_branch(token, "1.3.0", SHA))

    def test_the_first_release_creates_the_branch_and_the_file_at_once(self):
        published, text = self.publish()
        self.assertTrue(published, text)
        self.assertEqual(self.sleeps, [])

    def test_an_unreadable_branch_or_file_writes_nothing(self):
        for read, what in ((self.BRANCH, "release"), (self.FILE, "release/app.js")):
            with self.subTest(read=read[1]):
                self.setUp()
                self.answers[self.BRANCH] = [(200, {})]
                self.answers[read] = [BAD_GATEWAY]
                self.assertEqual(
                    self.publish(),
                    (
                        False,
                        f"🔴 Release v1.3.0: the tag is created, but {what} could not be read (HTTP 502): app.js is not "
                        "published to the branch release",
                    ),
                )
                self.assertNotIn(self.WRITE, self.calls)

    def test_an_asset_that_cannot_be_downloaded(self):
        self.gate = load_github_gate(self.env)
        self.gate.time = mock.Mock(sleep=self.sleeps.append)
        error = urllib.error.HTTPError("x", 503, "Unavailable", {}, io.BytesIO(b""))
        answers = [TimeoutError("timed out"), error, error]
        with mock.patch("urllib.request.urlopen", side_effect=answers), mock.patch("builtins.print"):
            self.assertEqual(self.gate.download("https://example.invalid/app.js"), (503, b""))
        self.assertEqual(self.sleeps, [3, 6])


class Calls(unittest.TestCase):
    """One GitHub call: an HTTP error is its status, no usable answer is NO_ANSWER; never a traceback, never repeated."""

    def setUp(self):
        self.gate = load_github_gate(ENV)

    def answer(self, **urlopen):
        with mock.patch("urllib.request.urlopen", **urlopen) as opened:
            result = self.gate.call("GET", "/x", "token")
        opened.assert_called_once()
        return result

    def test_no_answer(self):
        for error in (
            TimeoutError("timed out"),
            urllib.error.URLError("Name or service not known"),
            ConnectionResetError(104, "Connection reset by peer"),
            http.client.IncompleteRead(b"{"),
        ):
            with self.subTest(error=type(error).__name__):
                status, body = self.answer(side_effect=error)
                self.assertEqual(status, self.gate.NO_ANSWER)
                self.assertIn(type(error).__name__, body["message"])

    def test_a_body_that_is_not_json(self):
        response = mock.MagicMock(status=200)
        response.__enter__.return_value.read.return_value = b"<html>"
        self.assertEqual(self.answer(return_value=response)[0], self.gate.NO_ANSWER)
        page = urllib.error.HTTPError("x", 502, "Bad Gateway", {}, io.BytesIO(b"<html>\n<h1>\nUnicorn!\n"))
        # One line: the chat takes the last lines of the log
        self.assertEqual(self.answer(side_effect=page), (502, {"message": "<html> <h1> Unicorn!"}))

    def test_no_token_ends_in_a_phrase(self):
        self.gate.app_jwt = lambda: "jwt"
        with mock.patch.dict(os.environ, {"GATE_APP_INSTALLATION_ID": "1", "GATE_LANGUAGE": "en"}):
            with mock.patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")) as opened:
                with self.assertRaises(SystemExit) as stopped:
                    self.gate.installation_token()
        self.assertEqual(stopped.exception.code, "🔴 github-gate: no App token (no answer: TimeoutError: timed out)")
        opened.assert_called_once()


if __name__ == "__main__":
    unittest.main()
