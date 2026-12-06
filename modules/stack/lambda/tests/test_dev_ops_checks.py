"""dev-ops asks the owner only once every check of the exact commit finished green (or it has none at all and
ci_checks_required is off: a project without CI): publish, release, plan, telegram (main's head) and test (the commit the candidate was built from, as `build` recorded it in the ops bucket). image-build
runs one build at a time: a refused StartBuild is answered in plain words.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import io
import json
import unittest
import urllib.error
import urllib.parse
from datetime import datetime, timedelta, timezone
from unittest import mock

from test_dev_bot_candidate import DIGEST, LAMBDA_DIGEST, REPO_URL, TAG, load

ENV = {
    "TF_PLAN_PROJECT": "plan",
    "IMAGE_BUILD_PROJECT": "build",
    "OPS_BUCKET": "ops",
    "ONCALL_SECRET_ARN": "oncall",
    "GITHUB_REPO": "example-owner/example-project",
    "CANDIDATES_REPO_URL": REPO_URL,
    "CANDIDATES_REPO": "p-prod-image-candidates",
}
MAIN = "c" * 40
BRANCH = "d" * 40
BUILD_ID = "p-prod-image-build:1111"
START = datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc)
END = START + timedelta(minutes=12)
PUSHED = START + timedelta(minutes=10)


def run(name, status="completed", conclusion="success", suite=1):
    return {"name": name, "status": status, "conclusion": conclusion, "check_suite": {"id": suite}}


GREEN = [run("lint"), run("node-tests"), run("python-tests", conclusion="skipped")]
PENDING = [run("lint"), run("node-tests", status="in_progress", conclusion=None)]
FAILED = [run("lint"), run("node-tests", conclusion="failure")]
CASES = {"none": [], "pending": PENDING, "failed": FAILED}


class FakeGitHub:
    """The repository as dev-ops reads it: main's head, check runs and workflow runs per commit, files, refs."""

    def __init__(self, checks=None, workflow_runs=None, commits=None):
        self.checks = checks or {}
        self.workflow_runs = workflow_runs or {}
        self.commits = commits or {"main": MAIN}
        # Pull requests associated with a commit, and each commit's tree (its own sha unless set)
        self.pulls = {}
        self.trees = {}
        # Open pull requests by number (merge)
        self.prs = {}
        # A project on the template: its terraform/main.tf, and the template's answers by path
        self.main_tf = None
        self.template = {}
        self.template_paths = []
        self.paths = []

    def __call__(self, path, repo=None):
        if repo:
            return self.other_repo(repo, path)
        self.paths.append(path)
        if path.startswith("/commits/") and "/check-runs" in path:
            return {"check_runs": self.checks.get(path.split("/")[2], [])}
        if path.startswith("/commits/") and "/pulls" in path:
            return self.pulls.get(path.split("/")[2], [])
        if path.startswith("/git/commits/"):
            sha = path.split("/")[3]
            return {"sha": sha, "tree": {"sha": self.trees.get(sha, "tree-of-" + sha)}}
        if path.startswith("/pulls/"):
            number = int(path.split("/")[2].split("?")[0])
            return [] if "/files" in path else self.prs[number]
        if path.startswith("/actions/runs?head_sha="):
            sha = path.split("=")[1].split("&")[0]
            return {"workflow_runs": self.workflow_runs.get(sha, [])}
        if path.startswith("/commits/"):
            ref = urllib.parse.unquote(path[len("/commits/") :])
            if ref not in self.commits:
                raise urllib.error.HTTPError(path, 422, "No commit found", {}, io.BytesIO(b""))
            return {"sha": self.commits[ref], "commit": {"message": f"Subject of {ref}\n\nbody"}}
        if path.startswith("/contents/package.json"):
            return {"content": base64.b64encode(b'{"version": "1.2.3"}').decode()}
        if path.startswith("/contents/scripts/dev-worker/src/constants/botCommands.ts"):
            return {"content": base64.b64encode(b"{ command: 'up', description: 'Start the worker' },").decode()}
        if path.startswith("/contents/CHANGELOG.md"):
            return {"content": base64.b64encode(b"## [1.2.3] - 2026-12-06\n\n- X\n").decode()}
        if path.startswith("/contents/terraform/main.tf"):
            if self.main_tf is None:
                raise urllib.error.HTTPError(path, 404, "Not Found", {}, io.BytesIO(b""))
            return {"content": base64.b64encode(self.main_tf.encode()).decode()}
        if path.startswith("/git/ref/tags/"):
            raise urllib.error.HTTPError(path, 404, "Not Found", {}, io.BytesIO(b""))
        raise AssertionError(f"unexpected GitHub call {path}")

    def other_repo(self, repo, path):
        self.template_paths.append((repo, path))
        if path not in self.template:
            raise urllib.error.HTTPError(path, 404, "Not Found", {}, io.BytesIO(b""))
        return self.template[path]


class Case(unittest.TestCase):
    def setUp(self):
        self.ops, self.clients = load("dev_ops", ENV)
        self.ops.ask_owner = mock.MagicMock(return_value="request-id")
        self.github = FakeGitHub(checks={MAIN: GREEN, BRANCH: GREEN})
        self.ops.github = self.github
        self.clients["codebuild"].start_build.return_value = {"build": {"id": BUILD_ID}}
        self.records = {}

        def put_object(Bucket, Key, Body, **_kwargs):
            self.records[(Bucket, Key)] = Body
            return {"ETag": '"e"'}

        def get_object(Bucket, Key):
            if (Bucket, Key) not in self.records:
                raise Exception("An error occurred (AccessDenied) when calling the GetObject operation")
            return {"Body": io.BytesIO(self.records[(Bucket, Key)])}

        self.clients["s3"].put_object.side_effect = put_object
        self.clients["s3"].get_object.side_effect = get_object

    def call(self, **event):
        return self.ops.handler(event, None)


class ChecksOfACommit(Case):
    def test_green_needs_every_run_completed_and_passed(self):
        self.assertEqual(self.ops.checks_of(MAIN), ("green", "green (3)"))
        for state, runs in CASES.items():
            with self.subTest(state=state):
                self.github.checks[MAIN] = runs
                self.assertEqual(self.ops.checks_of(MAIN)[0], state)

    def test_scheduled_dispatched_and_request_runs_are_not_checks_of_the_commit(self):
        self.github.checks[MAIN] = [
            run("lint", suite=1),
            run("oncall", status="in_progress", conclusion=None, suite=2),
            run("update", conclusion="failure", suite=3),
            run("publish-request", status="in_progress", conclusion=None, suite=4),
            # Another app's check (no workflow run): counts
            run("external", suite=5),
        ]
        self.github.workflow_runs[MAIN] = [
            {"check_suite_id": 1, "event": "push", "path": ".github/workflows/ci.yml"},
            {"check_suite_id": 2, "event": "workflow_dispatch", "path": ".github/workflows/oncall.yml"},
            {"check_suite_id": 3, "event": "schedule", "path": ".github/workflows/claude-code-update.yml"},
            {"check_suite_id": 4, "event": "push", "path": ".github/workflows/dev-worker-publish.yml"},
        ]
        self.assertEqual(self.ops.checks_of(MAIN), ("green", "green (2)"))
        # A failed run of a check workflow still fails
        self.github.checks[MAIN][0]["conclusion"] = "failure"
        self.assertEqual(self.ops.checks_of(MAIN), ("failed", "failed: lint"))

    def test_only_ignored_runs_read_as_none(self):
        self.github.checks[MAIN] = [run("oncall", suite=2)]
        self.github.workflow_runs[MAIN] = [{"check_suite_id": 2, "event": "workflow_dispatch", "path": "x.yml"}]
        self.assertEqual(self.ops.checks_of(MAIN)[0], "none")


HEAD = "e" * 40


def merged(number=17, merge_commit=MAIN, head=HEAD, repo="example-owner/example-project", base="main", at="2026-12-06"):
    return {
        "number": number,
        "merged_at": at,
        "merge_commit_sha": merge_commit,
        "base": {"ref": base},
        "head": {"sha": head, "repo": {"full_name": repo}},
    }


class MainWithoutChecksOfItsOwn(Case):
    """A project whose CI runs only on pull requests: main's merge commit has no check runs; the PR merged as it vouches
    for it when its head has the same tree (up to date with main) and its checks are green now."""

    def setUp(self):
        super().setUp()
        self.github.checks[MAIN] = []
        self.github.checks[HEAD] = GREEN
        self.github.trees[HEAD] = self.github.trees[MAIN] = "same-tree"

    def test_green_checks_of_the_pr_merged_as_this_commit(self):
        self.github.pulls[MAIN] = [merged()]
        self.assertEqual(self.ops.checks_of(MAIN), ("green", "green (3) on PR #17"))
        self.assertIn(f"/commits/{HEAD}/check-runs?per_page=100", self.github.paths)

    def test_every_main_request_goes_on_with_them(self):
        self.github.pulls[MAIN] = [merged()]
        for action, event in MainRequests.REQUESTS.items():
            with self.subTest(action=action):
                result = self.call(**event)
                self.assertEqual(result["checks"], "green (3) on PR #17", result)
                self.assertNotIn("error", result)

    def test_pushed_without_a_pr_it_is_refused(self):
        with mock.patch("builtins.print"):
            result = self.call(action="plan")
        self.assertEqual(result["checks"], "none")
        self.clients["codebuild"].start_build.assert_not_called()

    def test_a_pr_that_is_not_this_merge_does_not_count(self):
        others = {
            "open": merged(at=None),
            "another merge commit": merged(merge_commit="f" * 40),
            "another base": merged(base="develop"),
            "a fork": merged(repo="someone/fork"),
        }
        for name, pr in others.items():
            with self.subTest(pr=name):
                self.github.pulls[MAIN] = [pr]
                self.assertEqual(self.ops.checks_of(MAIN)[0], "none")

    def test_the_prs_checks_must_be_green_now(self):
        self.github.pulls[MAIN] = [merged()]
        for state, runs in CASES.items():
            with self.subTest(state=state):
                self.github.checks[HEAD] = runs
                with mock.patch("builtins.print"):
                    result = self.call(action="publish", image="dev-worker")
                self.assertEqual(result["checks"], state)
                self.ops.ask_owner.assert_not_called()

    def test_a_pr_merged_behind_main_did_not_test_this_commit(self):
        self.github.pulls[MAIN] = [merged()]
        self.github.trees[HEAD] = "older-tree"
        with mock.patch("builtins.print"):
            result = self.call(action="release")
        self.assertEqual(result["checks"], "untested")
        self.assertIn("PR #17 was merged behind main", result["error"])
        self.ops.ask_owner.assert_not_called()

    def test_a_pr_merged_behind_main_without_checks_has_none(self):
        self.github.pulls[MAIN] = [merged()]
        self.github.trees[HEAD] = "older-tree"
        self.github.checks[HEAD] = []
        self.assertEqual(self.ops.checks_of(MAIN)[0], "none")
        self.ops.CI_CHECKS_REQUIRED = False
        self.assertEqual(self.ops.checks_of(MAIN)[0], "absent")

    def test_checks_of_its_own_win_over_the_pr(self):
        self.github.pulls[MAIN] = [merged()]
        self.github.checks[MAIN] = FAILED
        self.assertEqual(self.ops.checks_of(MAIN)[0], "failed")
        self.assertNotIn(f"/commits/{MAIN}/pulls?per_page=100", self.github.paths)


def open_pr(number=7, head=HEAD):
    return {
        "number": number,
        "state": "open",
        "merged": False,
        "title": "Feature",
        "changed_files": 1,
        "base": {"ref": "main"},
        "head": {"sha": head, "repo": {"full_name": "example-owner/example-project"}},
    }


class ChecksRequired(Case):
    """ci_checks_required = true (the default): a commit without any check run, its own or its PR's, is refused at
    once."""

    def setUp(self):
        super().setUp()
        self.github.checks[MAIN] = []
        self.github.checks[HEAD] = []
        self.github.prs[7] = open_pr()

    def test_the_default(self):
        self.assertIs(self.ops.CI_CHECKS_REQUIRED, True)

    def test_a_pr_without_checks_is_not_offered_for_merge(self):
        with mock.patch("builtins.print"):
            result = self.call(action="merge", pr=7)
        self.assertEqual(result["checks"], "none")
        self.ops.ask_owner.assert_not_called()

    def test_main_without_checks_is_refused(self):
        for event in MainRequests.REQUESTS.values():
            with self.subTest(action=event["action"]):
                with mock.patch("builtins.print"):
                    result = self.call(**event)
                self.assertEqual(result["checks"], "none")
        self.ops.ask_owner.assert_not_called()
        self.clients["codebuild"].start_build.assert_not_called()


class NoCIAtAll(Case):
    """ci_checks_required = false (a project without CI): a commit with no check runs anywhere (not its own, not its
    PR's) passes at once and the request says so; checks that exist still have to be green."""

    def setUp(self):
        super().setUp()
        self.ops.CI_CHECKS_REQUIRED = False
        self.github.checks[MAIN] = []
        self.github.checks[HEAD] = []
        self.github.prs[7] = open_pr()

    def test_main_requests_go_on_and_say_there_were_no_checks(self):
        for event in MainRequests.REQUESTS.values():
            with self.subTest(action=event["action"]):
                result = self.call(**event)
                self.assertNotIn("error", result)
                self.assertEqual(result["checks"], "no CI checks (none ran on this commit or its PR)")
        text = self.ops.ask_owner.call_args.args[2]
        self.assertIn("Checks: no CI checks (none ran on this commit or its PR).", text)

    def test_a_pr_without_checks_is_offered_for_merge(self):
        result = self.call(action="merge", pr=7)
        self.assertEqual((result["sha"], result["checks"]), (HEAD, "no CI checks (none ran on this commit or its PR)"))

    def test_a_merged_pr_without_checks_too(self):
        self.github.pulls[MAIN] = [merged()]
        self.github.trees[HEAD] = self.github.trees[MAIN] = "same-tree"
        self.assertEqual(self.ops.checks_of(MAIN)[0], "absent")

    def test_checks_that_ran_and_failed_or_still_run_still_block(self):
        for state, runs in (("failed", FAILED), ("pending", PENDING)):
            with self.subTest(state=state):
                self.github.checks[MAIN] = runs
                self.github.checks[HEAD] = runs
                with mock.patch("builtins.print"):
                    self.assertEqual(self.call(action="publish", image="dev-worker")["checks"], state)
                    self.assertEqual(self.call(action="merge", pr=7)["checks"], state)
                self.ops.ask_owner.assert_not_called()


class MainRequests(Case):
    """publish, release, plan and telegram judge main's head commit."""

    REQUESTS = {
        "publish": {"action": "publish", "image": "dev-worker"},
        "release": {"action": "release"},
        "plan": {"action": "plan"},
        "telegram": {"action": "telegram"},
    }

    def assert_nothing_sent(self):
        self.ops.ask_owner.assert_not_called()
        self.clients["codebuild"].start_build.assert_not_called()

    def test_refused_while_checks_are_missing_running_or_failed(self):
        for action, event in self.REQUESTS.items():
            for state, runs in CASES.items():
                with self.subTest(action=action, state=state):
                    self.github.checks[MAIN] = runs
                    with mock.patch("builtins.print"):
                        result = self.call(**event)
                    self.assertEqual(result["checks"], state)
                    self.assertEqual(result["sha"], MAIN)
                    self.assertTrue(result["error"].startswith("main@ccccccc checks are not green: "), result)
                    self.assert_nothing_sent()

    def test_publish_on_green_shows_the_checks(self):
        result = self.call(**self.REQUESTS["publish"])
        self.assertEqual(result["sha"], MAIN)
        self.assertEqual(result["checks"], "green (3)")
        kind, sha, text, _button, extra = self.ops.ask_owner.call_args.args
        self.assertEqual((kind, sha, extra), ("image", MAIN, {"image": "dev-worker"}))
        self.assertIn("main@ccccccc?\n«Subject of main»\nChecks: green (3).\n", text)

    def test_release_on_green_shows_the_checks(self):
        result = self.call(**self.REQUESTS["release"])
        self.assertEqual((result["version"], result["sha"]), ("1.2.3", MAIN))
        kind, sha, text, _button, extra = self.ops.ask_owner.call_args.args
        self.assertEqual((kind, sha, extra), ("release", MAIN, {"version": "1.2.3"}))
        self.assertIn("🚀 Release v1.2.3 from main@ccccccc?\n«Subject of main»\nChecks: green (3).\n", text)

    def test_telegram_on_green_shows_the_checks_and_the_menu(self):
        result = self.call(**self.REQUESTS["telegram"])
        self.assertEqual(result, {"request_id": "request-id", "sha": MAIN, "checks": "green (3)", "commands": 1})
        kind, sha, text, _button, extra = self.ops.ask_owner.call_args.args
        self.assertEqual((kind, sha, extra), ("telegram", MAIN, {}))
        self.assertIn("main@ccccccc?\n«Subject of main»\nChecks: green (3).\n", text)
        self.assertIn("/up — Start the worker", text)

    def test_plan_on_green_plans_exactly_that_commit(self):
        result = self.call(**self.REQUESTS["plan"])
        self.assertEqual(result, {"build_id": BUILD_ID, "run_id": "1111", "sha": MAIN, "checks": "green (3)"})
        overrides = self.clients["codebuild"].start_build.call_args.kwargs["environmentVariablesOverride"]
        self.assertIn({"name": "COMMIT", "value": MAIN, "type": "PLAINTEXT"}, overrides)

    def test_the_checks_are_read_for_the_head_of_main(self):
        self.call(**self.REQUESTS["publish"])
        self.assertIn(f"/commits/{MAIN}/check-runs?per_page=100", self.github.paths)
        self.assertIn(f"/actions/runs?head_sha={MAIN}&per_page=100", self.github.paths)


TEMPLATE = "example-owner/ai-dev-bot"
PINNED_MAIN_TF = (
    'module "stack" {\n  source = "git::https://github.com/example-owner/ai-dev-bot.git//modules/stack?ref=v1.3.0-rc.2"\n}\n'
)
TEMPLATE_MENU = "{ command: 'up', description: 'Start the worker' },\n{ command: 'language', description: 'Chat language' },"


class TelegramMenu(Case):
    """The telegram request lists the menu telegram-setup would set: the project's own botCommands.ts, or for a project
    on the template the template's at the version it pins (on the template's main). Unreadable: the request still goes
    out and says so."""

    def on_the_template(self):
        self.ops.TEMPLATE_REPOSITORY = TEMPLATE
        self.github.main_tf = PINNED_MAIN_TF
        self.github.template = {
            "/compare/v1.3.0-rc.2...main": {"status": "ahead"},
            "/contents/scripts/dev-worker/src/constants/botCommands.ts?ref=refs/tags/v1.3.0-rc.2": {
                "content": base64.b64encode(TEMPLATE_MENU.encode()).decode()
            },
        }

    def test_a_project_on_the_template_shows_the_templates_menu_at_its_pin(self):
        self.on_the_template()
        result = self.call(action="telegram")
        self.assertEqual(result["commands"], 2)
        text = self.ops.ask_owner.call_args.args[2]
        self.assertIn("/up — Start the worker\n/language — Chat language", text)
        self.assertFalse([p for p in self.github.paths if "botCommands.ts" in p])
        self.assertIn((TEMPLATE, "/compare/v1.3.0-rc.2...main"), self.github.template_paths)

    def test_a_pin_off_the_templates_main_shows_no_menu(self):
        self.on_the_template()
        self.github.template["/compare/v1.3.0-rc.2...main"] = {"status": "diverged"}
        result = self.call(action="telegram")
        self.assertEqual(result["commands"], 0)
        self.assertIn("(could not read the menu from botCommands.ts)", self.ops.ask_owner.call_args.args[2])

    def test_an_unreadable_menu_does_not_stop_the_request(self):
        # A project without its own botCommands.ts and no template set: GitHub answers 404
        self.github.main_tf = None
        with mock.patch.object(self.ops, "raw_file", side_effect=urllib.error.HTTPError("x", 404, "Not Found", {}, None)):
            with mock.patch("builtins.print"):
                result = self.call(action="telegram")
        self.assertEqual((result["request_id"], result["commands"]), ("request-id", 0))
        self.assertIn("(could not read the menu from botCommands.ts)", self.ops.ask_owner.call_args.args[2])

    def test_a_template_project_without_a_pin_shows_no_menu(self):
        self.on_the_template()
        self.github.main_tf = 'module "stack" {\n  source = "../modules/stack"\n}\n'
        self.assertEqual(self.call(action="telegram")["commands"], 0)


class CandidateBuildRecord(Case):
    def test_build_resolves_the_ref_builds_that_commit_and_records_it(self):
        self.github.commits["feature/x"] = BRANCH
        with mock.patch.object(self.ops.time, "strftime", return_value="20261206100000"):
            result = self.call(action="build", image="dev-worker", ref="feature/x")
        tag = "dev-worker-feature-x-20261206100000"
        self.assertEqual(result, {"build_id": BUILD_ID, "image_uri": f"{REPO_URL}:{tag}", "sha": BRANCH})
        # The ref is resolved by its encoded name; image-build gets the commit, not the ref
        self.assertIn("/commits/feature%2Fx", self.github.paths)
        overrides = self.clients["codebuild"].start_build.call_args.kwargs["environmentVariablesOverride"]
        self.assertIn({"name": "REF", "value": BRANCH, "type": "PLAINTEXT"}, overrides)
        record = json.loads(self.records[("ops", f"candidates/{tag}.json")])
        self.assertEqual(
            {k: record[k] for k in ("image", "tag", "ref", "sha", "subject", "build_id")},
            {
                "image": "dev-worker",
                "tag": tag,
                "ref": "feature/x",
                "sha": BRANCH,
                "subject": "Subject of feature/x",
                "build_id": BUILD_ID,
            },
        )

    def test_a_build_refused_while_one_runs_is_answered_in_plain_words(self):
        self.github.commits["feature/x"] = BRANCH
        refused = Exception("An error occurred (AccountLimitExceededException) when calling the StartBuild operation")
        refused.response = {"Error": {"Code": "AccountLimitExceededException", "Message": "concurrent build limit"}}
        self.clients["codebuild"].start_build.side_effect = refused
        with mock.patch("builtins.print"):
            result = self.call(action="build", image="dev-worker", ref="feature/x")
        self.assertEqual(
            result,
            {"error": "An image build is already running (one at a time): try again in a few minutes.", "busy": True},
        )
        # Nothing recorded: no candidate of a build that did not start
        self.assertEqual(self.records, {})

    def test_a_refused_build_in_the_chat_language(self):
        self.github.commits["feature/x"] = BRANCH
        refused = Exception("limit")
        refused.response = {"Error": {"Code": "AccountLimitExceededException"}}
        self.clients["codebuild"].start_build.side_effect = refused
        with mock.patch.object(self.ops, "language", return_value="uk"), mock.patch("builtins.print"):
            result = self.call(action="build", image="dev-worker", ref="feature/x")
        self.assertEqual(result["error"], "Збірка образу вже йде (по одній за раз): спробуй ще раз за кілька хвилин.")

    def test_other_start_build_errors_stay_errors(self):
        self.github.commits["feature/x"] = BRANCH
        failed = Exception("An error occurred (InvalidInputException) when calling the StartBuild operation: bad")
        failed.response = {"Error": {"Code": "InvalidInputException"}}
        self.clients["codebuild"].start_build.side_effect = failed
        with mock.patch("builtins.print"):
            result = self.call(action="build", image="dev-worker", ref="feature/x")
        self.assertEqual(result, {"error": str(failed)})
        self.assertEqual(self.records, {})

    def test_a_ref_that_names_no_commit_starts_nothing(self):
        result = self.call(action="build", image="dev-worker", ref="no-such-branch")
        self.assertIn("names no commit", result["error"])
        self.clients["codebuild"].start_build.assert_not_called()
        self.assertEqual(self.records, {})


class CandidateTest(Case):
    def setUp(self):
        super().setUp()
        self.record()
        self.images = {
            TAG: {"imageDigest": DIGEST, "imagePushedAt": PUSHED},
            f"{TAG}-lambda": {"imageDigest": LAMBDA_DIGEST, "imagePushedAt": PUSHED},
        }
        self.clients["ecr"].describe_images.side_effect = lambda repositoryName, imageIds: {
            "imageDetails": [self.images[imageIds[0]["imageTag"]]]
        }
        self.build = {"id": BUILD_ID, "buildStatus": "SUCCEEDED", "startTime": START, "endTime": END}
        self.clients["codebuild"].batch_get_builds.side_effect = lambda ids: {
            "builds": [self.build] if ids == [BUILD_ID] else []
        }

    def record(self, **fields):
        value = {"image": "dev-worker", "tag": TAG, "ref": "refactor-v1", "sha": BRANCH, "subject": "Refactor"}
        value.update({"build_id": BUILD_ID, **fields})
        self.records[("ops", f"candidates/{TAG}.json")] = json.dumps(value).encode()

    def ask(self):
        with mock.patch("builtins.print"):
            return self.call(action="test", image="dev-worker", tag=TAG)

    def test_on_green_the_request_shows_the_commit_and_its_checks(self):
        result = self.ask()
        self.assertEqual(
            result, {"request_id": "request-id", "tag": TAG, "digest": DIGEST, "sha": BRANCH, "checks": "green (3)"}
        )
        kind, sha, text, _button, extra = self.ops.ask_owner.call_args.args
        self.assertEqual((kind, sha), ("test", DIGEST))
        self.assertEqual(extra, {"tag": TAG, "digest": DIGEST, "lambda_digest": LAMBDA_DIGEST, "commit": BRANCH})
        self.assertIn("Commit ddddddd «Refactor», checks: green (3).\n", text)
        self.assertIn(f"/commits/{BRANCH}/check-runs?per_page=100", self.github.paths)

    def test_refused_while_the_commits_checks_are_missing_running_or_failed(self):
        for state, runs in CASES.items():
            with self.subTest(state=state):
                self.github.checks[BRANCH] = runs
                result = self.ask()
                self.assertEqual((result["checks"], result["sha"]), (state, BRANCH))
                self.assertTrue(result["error"].startswith(f"{TAG} (commit ddddddd) checks are not green: "))
                self.ops.ask_owner.assert_not_called()

    def test_without_a_record_of_its_commit_it_is_refused(self):
        for broken in (None, {"tag": "dev-worker-other-1"}, {"sha": "main"}, {"sha": None}, {"build_id": ""}):
            with self.subTest(record=broken):
                if broken is None:
                    self.records.clear()
                else:
                    self.record(**broken)
                result = self.ask()
                self.assertIn("no record of the commit", result["error"])
                self.ops.ask_owner.assert_not_called()
                self.assertFalse([p for p in self.github.paths if "/check-runs" in p])

    def test_a_record_the_caller_cannot_write_is_the_only_source(self):
        # Whatever the event says, the commit is the recorded one
        result = self.call(action="test", image="dev-worker", tag=TAG, sha=MAIN, commit=MAIN)
        self.assertEqual(result["sha"], BRANCH)

    def test_its_build_must_have_succeeded_and_pushed_both_images_while_it_ran(self):
        cases = {
            "failed build": lambda: self.build.update(buildStatus="FAILED"),
            "running build": lambda: self.build.update(buildStatus="IN_PROGRESS", endTime=None),
            "unknown build": lambda: self.record(build_id="p-prod-image-build:other"),
            "pushed again later": lambda: self.images[TAG].update(imagePushedAt=END + timedelta(minutes=5)),
            "lambda pushed before": lambda: self.images[f"{TAG}-lambda"].update(imagePushedAt=START - timedelta(1)),
            "no push time": lambda: self.images[TAG].pop("imagePushedAt"),
        }
        for name, breaks in cases.items():
            with self.subTest(case=name):
                self.setUp()
                breaks()
                result = self.ask()
                self.assertTrue(result["error"].startswith(f"{TAG}: "), result)
                self.ops.ask_owner.assert_not_called()


if __name__ == "__main__":
    unittest.main()
