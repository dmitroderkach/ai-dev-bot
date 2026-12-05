"""The scheduler Lambda's template update (docs/TEMPLATE_UPDATES.md) against a fake GitHub API, no AWS or network.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import importlib
import os
import sys
import types
import unittest
from unittest import mock

LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
TEMPLATE = "example-owner/ai-dev-bot"
PROJECT = "example-owner/example-project"
MAIN_TF = (
    "# docs: https://github.com/example-owner/ai-dev-bot/tree/v1.2.0/docs\n"
    'module "stack" {\n'
    '  source = "git::https://github.com/example-owner/ai-dev-bot.git//modules/stack?ref=v1.2.0"\n'
    "}\n"
)
ENV = {
    "GITHUB_OWNER": "example-owner",
    "GITHUB_REPO": "example-project",
    "GITHUB_APP_ID": "1",
    "GITHUB_APP_INSTALLATION_ID": "2",
    "GITHUB_APP_PRIVATE_KEY_SECRET_ARN": "key",
    "TEMPLATE_REPOSITORY": TEMPLATE,
    "TEMPLATE_UPDATE_FILES": "terraform/main.tf",
}


def load_scheduler():
    """Import oncall_schedule with stub boto3 and jwt (the Lambda layer is not installed locally)."""
    stubs = {
        "boto3": types.SimpleNamespace(client=lambda *_args, **_kwargs: mock.MagicMock()),
        "jwt": types.SimpleNamespace(encode=lambda *_args, **_kwargs: "jwt"),
    }
    # The stubs stay bound inside the module only; other tests see the real packages again
    with mock.patch.dict(sys.modules, stubs):
        sys.path.insert(0, LAMBDA_DIR)
        try:
            sys.modules.pop("oncall_schedule", None)
            return importlib.import_module("oncall_schedule")
        finally:
            sys.path.remove(LAMBDA_DIR)


def release(tag, draft=False, prerelease=False, body=None):
    return {"tag_name": tag, "draft": draft, "prerelease": prerelease, "body": body or f"notes {tag}"}


def encoded(text):
    return {"content": base64.b64encode(text.encode("utf-8")).decode("ascii")}


class FakeGitHub:
    """Routes (method, path) to canned answers and records every call."""

    def __init__(self, module, releases, open_prs=(), closed_prs=(), branch_file=None, compare_files=()):
        self.module = module
        self.calls = []
        self.releases = releases
        self.open_prs = list(open_prs)
        self.closed_prs = list(closed_prs)
        self.branch_file = branch_file
        self.compare_files = list(compare_files)

    def __call__(self, path, token=None, method="GET", body=None):
        self.calls.append((method, path, body))
        if method == "GET":
            if path == f"/repos/{PROJECT}":
                return {"default_branch": "main"}
            if path == f"/repos/{PROJECT}/contents/terraform/main.tf?ref=main":
                return encoded(MAIN_TF)
            if path == f"/repos/{PROJECT}/contents/terraform/main.tf?ref=template-update":
                if self.branch_file is None:
                    raise self.module.GitHubError(404, "Not Found")
                return encoded(self.branch_file)
            if path.startswith(f"/repos/{TEMPLATE}/releases"):
                return self.releases
            if path.startswith(f"/repos/{PROJECT}/pulls?state=open"):
                return self.open_prs
            if path.startswith(f"/repos/{PROJECT}/pulls?state=closed"):
                return self.closed_prs
            if path == f"/repos/{PROJECT}/git/ref/heads/main":
                return {"object": {"sha": "base-sha"}}
            if path == f"/repos/{PROJECT}/git/commits/base-sha":
                return {"tree": {"sha": "base-tree"}}
            if path.startswith(f"/repos/{TEMPLATE}/compare/"):
                return {"files": [{"filename": name} for name in self.compare_files]}
        if method == "POST" and path == f"/repos/{PROJECT}/git/trees":
            return {"sha": "new-tree"}
        if method == "POST" and path == f"/repos/{PROJECT}/git/commits":
            return {"sha": "new-commit"}
        if method == "PATCH" and path == f"/repos/{PROJECT}/git/refs/heads/template-update":
            if self.branch_file is None:
                raise self.module.GitHubError(422, "Reference does not exist")
            return {}
        if method == "POST" and path == f"/repos/{PROJECT}/git/refs":
            return {}
        if method == "POST" and path == f"/repos/{PROJECT}/pulls":
            return {"number": 7, "html_url": "https://github.com/example-owner/example-project/pull/7"}
        if method == "PATCH" and path.startswith(f"/repos/{PROJECT}/pulls/"):
            return {}
        raise AssertionError(f"unexpected call {method} {path}")

    def find(self, method, path):
        return [call for call in self.calls if call[0] == method and call[1] == path]

    def writes(self):
        return [call for call in self.calls if call[0] != "GET"]


class Helpers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_scheduler()

    def test_pins_cover_module_source_and_docs_links(self):
        self.assertEqual(self.mod.find_pins(MAIN_TF, TEMPLATE), ["v1.2.0", "v1.2.0"])
        rewritten = self.mod.rewrite_pins(MAIN_TF, TEMPLATE, "v1.3.0")
        self.assertEqual(self.mod.find_pins(rewritten, TEMPLATE), ["v1.3.0", "v1.3.0"])
        self.assertNotIn("v1.2.0", rewritten)

    def test_pins_of_another_repository_are_ignored(self):
        text = 'source = "git::https://github.com/someone/ai-dev-bot-fork.git//modules/stack?ref=v9.0.0"'
        self.assertEqual(self.mod.find_pins(text, TEMPLATE), [])

    def test_pick_release_skips_drafts_prereleases_and_loose_tags(self):
        releases = [
            release("v1.1.0"),
            release("v1.4.0", draft=True),
            release("v1.5.0-rc.1", prerelease=True),
            release("v2.0.0-beta"),
            release("v1.3.0"),
            release("v1.10.0"),
        ]
        self.assertEqual(self.mod.pick_release(releases, "v1.2.0")["tag_name"], "v1.10.0")
        self.assertIsNone(self.mod.pick_release([release("v1.2.0"), release("v1.1.0")], "v1.2.0"))

    def test_releases_between_oldest_first(self):
        releases = [release("v1.4.0"), release("v1.3.0"), release("v1.2.0"), release("v1.5.0")]
        got = self.mod.releases_between(releases, "v1.2.0", "v1.4.0")
        self.assertEqual([r["tag_name"] for r in got], ["v1.3.0", "v1.4.0"])

    def test_gate_files(self):
        files = [
            {"filename": "modules/stack/dev_worker_ops.tf"},
            {"filename": "modules/stack/gate/report.py"},
            {"filename": "modules/stack/lambda/oncall_schedule.py"},
            {"filename": "docs/SETUP.md"},
        ]
        self.assertEqual(
            self.mod.gate_files(files), ["modules/stack/dev_worker_ops.tf", "modules/stack/gate/report.py"]
        )

    def test_pr_body_flags_a_gate_change_and_lists_notes(self):
        body = self.mod.pr_body(
            TEMPLATE, "v1.2.0", "v1.3.0", [release("v1.3.0")], ["modules/stack/dev_bot.py"], ["terraform/main.tf"]
        )
        self.assertIn("**Gate change**", body)
        self.assertIn("## v1.3.0", body)
        self.assertIn("notes v1.3.0", body)
        self.assertTrue(body.endswith(f"https://github.com/{TEMPLATE}/compare/v1.2.0...v1.3.0"))
        quiet = self.mod.pr_body(TEMPLATE, "v1.2.0", "v1.3.0", [], [], ["terraform/main.tf"])
        self.assertNotIn("Gate change", quiet)


class TemplateUpdate(unittest.TestCase):
    def setUp(self):
        self.mod = load_scheduler()
        self.token = mock.patch.object(self.mod, "_github_installation_token", return_value="app-token").start()
        mock.patch.dict(os.environ, ENV, clear=False).start()
        self.addCleanup(mock.patch.stopall)

    def run_with(self, github):
        with mock.patch.object(self.mod, "_github", github):
            return self.mod.schedule_handler({"action": "template_update"}, None)

    def test_opens_a_pr_for_a_newer_published_release(self):
        github = FakeGitHub(
            self.mod,
            [release("v1.2.0"), release("v1.3.0"), release("v1.4.0", draft=True)],
            compare_files=["modules/stack/dev_worker_ops.tf"],
        )
        result = self.run_with(github)

        self.assertEqual(result["status"], "opened")
        self.assertEqual(result["version"], "v1.3.0")
        self.token.assert_called_once_with({"contents": "write", "pull_requests": "write"})
        tree = github.find("POST", f"/repos/{PROJECT}/git/trees")[0][2]
        self.assertEqual(tree["base_tree"], "base-tree")
        self.assertEqual(tree["tree"][0]["path"], "terraform/main.tf")
        self.assertIn("?ref=v1.3.0", tree["tree"][0]["content"])
        self.assertIn("tree/v1.3.0/docs", tree["tree"][0]["content"])
        commit = github.find("POST", f"/repos/{PROJECT}/git/commits")[0][2]
        self.assertEqual(commit["parents"], ["base-sha"])
        ref = github.find("POST", f"/repos/{PROJECT}/git/refs")[0][2]
        self.assertEqual(ref, {"ref": "refs/heads/template-update", "sha": "new-commit"})
        pr = github.find("POST", f"/repos/{PROJECT}/pulls")[0][2]
        self.assertEqual(pr["head"], "template-update")
        self.assertEqual(pr["base"], "main")
        self.assertEqual(pr["title"], "Template ai-dev-bot v1.3.0")
        self.assertIn("**Gate change**", pr["body"])

    def test_up_to_date_writes_nothing(self):
        github = FakeGitHub(self.mod, [release("v1.2.0"), release("v1.3.0-rc.1", prerelease=True)])
        self.assertEqual(self.run_with(github)["status"], "up-to-date")
        self.assertEqual(github.writes(), [])

    def test_open_pr_already_at_the_release_is_left_alone(self):
        github = FakeGitHub(
            self.mod,
            [release("v1.3.0")],
            open_prs=[{"number": 5, "html_url": "pr-5"}],
            branch_file=MAIN_TF.replace("v1.2.0", "v1.3.0"),
        )
        self.assertEqual(self.run_with(github)["status"], "open")
        self.assertEqual(github.writes(), [])

    def test_open_pr_moves_to_a_newer_release(self):
        github = FakeGitHub(
            self.mod,
            [release("v1.3.0"), release("v1.4.0")],
            open_prs=[{"number": 5, "html_url": "pr-5"}],
            branch_file=MAIN_TF.replace("v1.2.0", "v1.3.0"),
        )
        result = self.run_with(github)

        self.assertEqual(result["status"], "updated")
        self.assertEqual(result["version"], "v1.4.0")
        ref = github.find("PATCH", f"/repos/{PROJECT}/git/refs/heads/template-update")[0][2]
        self.assertEqual(ref, {"sha": "new-commit", "force": True})
        patch = github.find("PATCH", f"/repos/{PROJECT}/pulls/5")[0][2]
        self.assertEqual(patch["title"], "Template ai-dev-bot v1.4.0")
        self.assertIn("## v1.3.0", patch["body"])
        self.assertIn("## v1.4.0", patch["body"])
        self.assertEqual(github.find("POST", f"/repos/{PROJECT}/pulls"), [])

    def test_a_declined_release_is_not_reopened(self):
        github = FakeGitHub(
            self.mod,
            [release("v1.3.0")],
            closed_prs=[{"title": "Template ai-dev-bot v1.3.0", "merged_at": None, "html_url": "pr-4"}],
        )
        self.assertEqual(self.run_with(github)["status"], "declined")
        self.assertEqual(github.writes(), [])

    def test_no_pins_writes_nothing(self):
        github = FakeGitHub(self.mod, [release("v1.3.0")])
        with mock.patch.object(self.mod, "_read_file", return_value=("# no module here\n", True)):
            self.assertEqual(self.run_with(github)["status"], "no-pins")
        self.assertEqual(github.writes(), [])

    def test_without_template_repository_it_fails_loudly(self):
        with mock.patch.dict(os.environ, {"TEMPLATE_REPOSITORY": ""}):
            with self.assertRaises(ValueError):
                self.run_with(FakeGitHub(self.mod, []))


class Dispatch(unittest.TestCase):
    def test_a_workflow_event_still_dispatches(self):
        mod = load_scheduler()
        with mock.patch.dict(os.environ, {**ENV, "SCHEDULED_WORKFLOW": "oncall.yml"}), mock.patch.object(
            mod, "_github_installation_token", return_value="t"
        ), mock.patch.object(mod, "_github_dispatch_workflow", return_value=204) as dispatch:
            result = mod.schedule_handler({"workflow": "claude-code-update.yml"}, None)
        dispatch.assert_called_once_with("claude-code-update.yml", "main", "t")
        self.assertEqual(result["statusCode"], 204)


if __name__ == "__main__":
    unittest.main()
