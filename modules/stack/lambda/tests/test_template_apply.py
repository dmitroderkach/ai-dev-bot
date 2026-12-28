"""template-apply (modules/stack/gate/template_apply.py): a template update in one ✅. Every check and branch against a
stubbed GitHub, stubbed CodeBuild builds (github-gate, image-publish, telegram-setup), stubbed terraform workspaces and
a fake chat; the workspace's and the builds' commands against a fake shell. No AWS, GitHub or terraform.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock

LAMBDA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
STACK_DIR = os.path.dirname(LAMBDA_DIR)
GATE_DIR = os.path.join(STACK_DIR, "gate")
sys.path[:0] = [GATE_DIR, LAMBDA_DIR]
import gate_messages  # noqa: E402
import template_apply  # noqa: E402
from template_apply import Builds, Stop, TemplateApply, Workspace, boundary_changes, build_link, resource_changes  # noqa: E402

del sys.path[:2]

TEMPLATE = "example-owner/ai-dev-bot"
PROJECT = "example-owner/example-project"
MAIN_TF = (
    "# docs: https://github.com/example-owner/ai-dev-bot/tree/v1.2.0/docs\n"
    'module "stack" {\n'
    '  source = "git::https://github.com/example-owner/ai-dev-bot.git//modules/stack?ref=v1.2.0"\n'
    "}\n"
)
MAIN = "1" * 40
HEAD = "2" * 40
MERGE = "3" * 40
TAG = "4" * 40
# The template commit the worker image and the bot were last published / set up from (their records)
OLD = "9" * 40
BUILD_ARN = "arn:aws:codebuild:eu-central-1:123456789012:build/p-template-apply:5555"
ENV = {
    "PR": "5",
    "SHA": HEAD,
    "VERSION": "v1.3.0",
    "TAG_SHA": TAG,
    "GATE_LANGUAGE": "en",
    "GITHUB_REPO": PROJECT,
    "TEMPLATE_REPOSITORY": TEMPLATE,
    "TEMPLATE_UPDATE_FILES": "terraform/main.tf",
    "CI_CHECKS_REQUIRED": "true",
    "MODULE_ADDRESS": "module.stack",
    "GITHUB_GATE_PROJECT": "p-github-gate",
    "IMAGE_PUBLISH_PROJECT": "p-image-publish",
    "TELEGRAM_SETUP_PROJECT": "p-telegram-setup",
    "OPS_BUCKET": "p-dev-ops",
    "TERRAFORM_DIR": "terraform",
    "MODULE_DIR": ".terraform/modules/stack/modules/stack",
    "CODEBUILD_BUILD_ID": "p-template-apply:5555",
    "CODEBUILD_BUILD_ARN": BUILD_ARN,
}
LOG = (
    "https://eu-central-1.console.aws.amazon.com/codesuite/codebuild/123456789012/projects/p-template-apply/build/"
    "p-template-apply%3A5555/?region=eu-central-1"
)
APPLIED = "Apply complete! Resources: 1 added, 2 changed, 0 destroyed."


def plan(*addresses, actions=("update",)):
    return {
        "resource_changes": [
            {"address": address, "mode": "managed", "change": {"actions": list(actions)}} for address in addresses
        ]
    }


NO_CHANGES = plan()
PROJECT_BOUNDARY = "arn:aws:iam::123456789012:policy/example-project-prod-permissions-boundary"
GATE_BOUNDARY = "arn:aws:iam::123456789012:policy/example-project-prod-gate-boundary"


def role_change(address, before, after, unknown=False, actions=None):
    """A role's change in a plan: its permissions boundary `before` (None: a new role) and `after`."""
    return {
        "address": address,
        "mode": "managed",
        "type": "aws_iam_role",
        "change": {
            "actions": list(actions or (("create",) if before is None else ("update",))),
            "before": None if before is None else {"permissions_boundary": before, "name": "x"},
            "after": {"permissions_boundary": after, "name": "y"},
            "after_unknown": {"permissions_boundary": True} if unknown else {},
        },
    }


def with_outputs(merged):
    """A plan with the root output of the project's boundary (gate/report.py reads it too)."""
    return {**merged, "planned_values": {"outputs": {"dev_worker_permissions_boundary": {"value": PROJECT_BOUNDARY}}}}


class Repo:
    """The project and the template as GitHub shows them; github-gate's merge changes them."""

    def __init__(self):
        self.pr = {
            "number": 5,
            "state": "open",
            "merged": False,
            "base": {"ref": "main"},
            "head": {"sha": HEAD, "ref": "template-update", "repo": {"full_name": PROJECT}},
        }
        self.main = MAIN
        self.compare = {
            "status": "ahead",
            "ahead_by": 1,
            "behind_by": 0,
            "commits": [{"sha": HEAD, "parents": [{"sha": MAIN}]}],
            "files": [{"filename": "terraform/main.tf", "status": "modified"}],
        }
        self.texts = {MAIN: MAIN_TF, HEAD: MAIN_TF.replace("v1.2.0", "v1.3.0")}
        self.tag = ("commit", TAG, "ahead")
        self.check_runs = [{"name": "lint", "status": "completed", "conclusion": "success"}]
        self.template_files = ["docs/SETUP.md"]
        # The template's compare from the records' commit to the tag's commit (the steps' span)
        self.span_files = ["docs/SETUP.md"]
        self.merge_parent = MAIN
        self.merge_tree = "tree-head"
        self.paths = []

    def merge(self):
        self.pr.update(state="closed", merged=True, merge_commit_sha=MERGE)
        self.main = MERGE

    def get(self, path):
        self.paths.append(path)
        if path == f"/repos/{PROJECT}/pulls/5":
            return self.pr
        if path == f"/repos/{PROJECT}/git/ref/heads/main":
            return {"object": {"sha": self.main}}
        if path == f"/repos/{PROJECT}/compare/{self.main}...{HEAD}":
            return self.compare
        if path.startswith(f"/repos/{PROJECT}/contents/terraform/main.tf?ref="):
            ref = path.split("?ref=")[1]
            return {"content": base64.b64encode(self.texts[ref].encode()).decode()}
        if path == f"/repos/{PROJECT}/commits/{HEAD}/check-runs?per_page=100":
            return {"check_runs": self.check_runs}
        if path == f"/repos/{PROJECT}/git/commits/{MERGE}":
            return {"sha": MERGE, "parents": [{"sha": self.merge_parent}], "tree": {"sha": self.merge_tree}}
        if path == f"/repos/{PROJECT}/git/commits/{HEAD}":
            return {"sha": HEAD, "tree": {"sha": "tree-head"}}
        if path == f"/repos/{TEMPLATE}/git/ref/tags/v1.3.0":
            return {"object": {"type": self.tag[0], "sha": self.tag[1]}}
        if path == f"/repos/{TEMPLATE}/compare/{self.tag[1]}...main":
            return {"status": self.tag[2]}
        if path == f"/repos/{TEMPLATE}/compare/v1.2.0...v1.3.0":
            if self.template_files is None:
                raise template_apply.GitHubError(500, "compare failed")
            return {"files": [{"filename": name} for name in self.template_files]}
        if path == f"/repos/{TEMPLATE}/compare/{OLD}...{TAG}":
            if self.span_files is None:
                raise template_apply.GitHubError(404, "No common ancestor")
            return {"status": "ahead", "files": [{"filename": name} for name in self.span_files]}
        raise AssertionError(f"unexpected GitHub call {path}")


class FakeBuilds:
    """The gate's other builds: each run recorded; github-gate merges when it succeeds."""

    def __init__(self, repo):
        self.repo = repo
        self.runs = []
        self.status = {}
        # github-gate's reason in its build's log (None: none found) and the builds it was read for
        self.reason = None
        self.refusals = []
        # Every build and every apply, in order (the workspaces add theirs)
        self.steps = []

    def run(self, project, env):
        self.runs.append((project, env))
        self.steps.append(project)
        status = self.status.get(project, "SUCCEEDED")
        if project == "p-github-gate" and status == "SUCCEEDED":
            self.repo.merge()
        return f"{project}:{len(self.runs)}", status

    def refusal(self, build_id):
        self.refusals.append(build_id)
        return self.reason

    def projects(self):
        return [project for project, _env in self.runs]


class FakeWorkspace:
    def __init__(self, case, name):
        self.case = case
        self.name = name
        self.prepared = None
        self.applied = []

    def prepare(self, sha, template=None, version=None, tag_sha=None):
        self.prepared = (sha, template, version, tag_sha)
        if self.name in self.case.prepare_errors:
            raise self.case.prepare_errors[self.name]

    def plan(self, name):
        return self.case.plans[self.name].pop(0)

    def apply(self, name):
        self.applied.append(name)
        self.case.builds.steps.append(f"apply {name}")
        if self.case.apply_error:
            raise Stop("template.cause.step", step="terraform apply", tail="Error: AccessDenied")
        return APPLIED


class FakeChat:
    def __init__(self):
        self.texts = []

    def say(self, text):
        self.texts.append(text)


class Case(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()
        self.builds = FakeBuilds(self.repo)
        self.chat = FakeChat()
        self.env = dict(ENV)
        self.plans = {"main": [NO_CHANGES], "merged": [plan("module.stack.aws_lambda_function.dev_bot")]}
        self.prepare_errors = {}
        self.apply_error = False
        self.workspaces = {}
        # The pauses between reads of GitHub after the merge (no real waiting)
        self.sleeps = []
        # The steps' records (published/*.json): the image and the bot from v1.2.0
        self.records = {
            "image": {"step": "dev-worker", "template": TEMPLATE, "tag": "v1.2.0", "commit": OLD},
            "telegram": {"step": "telegram", "template": TEMPLATE, "tag": "v1.2.0", "commit": OLD},
        }
        mock.patch.dict(os.environ, {"GATE_LANGUAGE": "en"}).start()
        self.addCleanup(mock.patch.stopall)

    def workspace(self, name):
        self.workspaces[name] = FakeWorkspace(self, name)
        return self.workspaces[name]

    def run_update(self):
        with mock.patch("builtins.print"), mock.patch("traceback.print_exc"):
            code = TemplateApply(
                self.env, self.repo, self.builds, self.workspace, self.chat, lambda: self.records, self.sleeps.append
            ).run()
        self.assertEqual(len(self.chat.texts), 1, self.chat.texts)  # exactly one message, whatever happened
        return code, self.chat.texts[0]

    def assert_stopped_before_the_merge(self, text, cause):
        self.assertTrue(text.startswith("🔴 Platform update v1.2.0 → v1.3.0 (PR #5) stopped before the merge: "), text)
        self.assertIn(cause, text)
        self.assertIn("Nothing was merged or applied.", text)
        self.assertIn(LOG, text)
        self.assertNotIn("p-github-gate", self.builds.projects())

    def assert_not_applied(self, text, cause):
        self.assertTrue(text.startswith("🔴 Platform update to v1.3.0: PR #5 is merged, but the infrastructure is not applied: "), text)
        self.assertIn(cause, text)
        for command in (
            "git checkout main && git pull",
            "terraform -chdir=terraform init",
            "bash terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh",
            "terraform -chdir=terraform plan -out=tfplan",
            "terraform -chdir=terraform apply tfplan",
        ):
            self.assertIn(command, text)
        # What follows the local apply: the scheduler's follow-up requests (oncall_schedule.py, Followups)
        self.assertTrue(text.endswith("the bot setup, then the worker image publish, one request at a time."), text)


class Done(Case):
    def test_a_module_only_update(self):
        code, text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(
            text,
            "✅ Platform updated to v1.3.0 (from v1.2.0, PR #5):\n• the infrastructure applied: " + APPLIED + "\n"
            "• the worker image: unchanged since v1.2.0\n• the bot setup: unchanged since v1.2.0",
        )
        # The merge through github-gate, quietly (template-apply's message is the only one), of exactly the approved head
        self.assertEqual(
            self.builds.runs,
            [("p-github-gate", {"ACTION": "merge", "PR": "5", "SHA": HEAD, "QUIET": "true", "GATE_LANGUAGE": "en"})],
        )
        self.assertEqual(self.workspaces["main"].prepared, (MAIN, None, None, None))
        self.assertEqual(self.workspaces["merged"].prepared, (MERGE, TEMPLATE, "v1.3.0", TAG))
        self.assertEqual(self.workspaces["main"].applied, [])
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan"])

    def test_the_bot_step_runs_after_the_fast_lane_is_on_the_new_image(self):
        # A changed menu text: the image (the fast lane sets the menu from its own code) and the bot step (it asks the
        # fast lane to set it) both run, the bot step only once the fast lane was applied on the new image
        self.repo.span_files = ["scripts/dev-worker/src/i18n/uk/menu.ts"]
        self.plans["merged"].append(plan("module.stack.aws_lambda_function.fast_lane"))
        code, _text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(
            self.builds.steps,
            ["p-github-gate", "apply tfplan", "p-image-publish", "apply tfplan-image", "p-telegram-setup"],
        )

    def test_image_menu_and_gate_changed(self):
        self.repo.template_files = ["modules/stack/dev_worker_ops.tf"]
        self.repo.span_files = [
            "modules/stack/dev_worker_ops.tf",
            "scripts/dev-worker/src/lanes/worker/Worker.ts",
            "scripts/dev-worker/release/setup-telegram.mjs",
        ]
        self.plans["merged"].append(plan("module.stack.aws_lambda_function.fast_lane"))
        code, text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.builds.projects(), ["p-github-gate", "p-image-publish", "p-telegram-setup"])
        self.assertEqual(self.builds.runs[1][1], {"IMAGE": "dev-worker", "REF": MERGE, "QUIET": "true", "GATE_LANGUAGE": "en"})
        self.assertEqual(self.builds.runs[2][1], {"REF": MERGE, "QUIET": "true", "GATE_LANGUAGE": "en"})
        # Applied twice: the update, then the fast lane on the new image
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan", "tfplan-image"])
        self.assertEqual(
            text,
            "✅ Platform updated to v1.3.0 (from v1.2.0, PR #5):\n"
            f"• the infrastructure applied: {APPLIED} (the gate included)\n"
            "• the new worker image published (changed since it was last published from v1.2.0): the fast lane runs it "
            "already, the worker from its next start\n"
            "• the bot set up again, webhook and command menu (changed since the bot was last set up from v1.2.0)",
        )

    def test_an_unreadable_compare_runs_every_step(self):
        self.repo.template_files = None
        self.repo.span_files = None
        self.plans["merged"].append(NO_CHANGES)
        code, text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.builds.projects(), ["p-github-gate", "p-image-publish", "p-telegram-setup"])
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan"])  # nothing to apply after the image
        self.assertIn("(the changes since v1.2.0 could not be compared)", text)

    def test_several_versions_without_a_publish_then_an_update_on_the_same_commit(self):
        """youtube-pip: the pins moved on by manual PRs and local applies (no publish, no setup); the image and the bot
        are still from an older tag. The update's own versions change nothing of them, the span since their records
        does: both run."""
        self.repo.template_files = []
        self.repo.span_files = ["scripts/dev-worker/src/lanes/worker/Worker.ts", "scripts/dev-worker/release/setup-telegram.mjs"]
        for record in self.records.values():
            record["tag"] = "v1.0.0-rc.3"
        self.plans["merged"].append(NO_CHANGES)
        code, text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.builds.projects(), ["p-github-gate", "p-image-publish", "p-telegram-setup"])
        self.assertIn("• the new worker image published (changed since it was last published from v1.0.0-rc.3)", text)
        self.assertIn("(changed since the bot was last set up from v1.0.0-rc.3)", text)
        self.assertIn(f"/repos/{TEMPLATE}/compare/{OLD}...{TAG}", self.repo.paths)

    def test_records_of_the_new_commit_run_neither(self):
        for record in self.records.values():
            record.update(commit=TAG, tag="v1.3.0")
        code, text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.builds.projects(), ["p-github-gate"])
        self.assertIn("• the worker image: unchanged since v1.3.0\n• the bot setup: unchanged since v1.3.0", text)
        self.assertNotIn(f"/repos/{TEMPLATE}/compare/{OLD}...{TAG}", self.repo.paths)

    def test_no_record_runs_both(self):
        self.records = {"image": None, "telegram": {"template": "", "commit": OLD}}
        self.plans["merged"].append(NO_CHANGES)
        code, text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.builds.projects(), ["p-github-gate", "p-image-publish", "p-telegram-setup"])
        self.assertEqual(text.count("(no record of an earlier run)"), 2)

    def test_in_ukrainian(self):
        self.env["GATE_LANGUAGE"] = "uk"
        with mock.patch.dict(os.environ, {"GATE_LANGUAGE": "uk"}):
            _code, text = self.run_update()
        self.assertTrue(text.startswith("✅ Платформу оновлено до v1.3.0 (з v1.2.0, PR #5):"), text)
        self.assertEqual(self.builds.runs[0][1]["GATE_LANGUAGE"], "uk")

    def test_changes_within_the_boundaries_are_applied(self):
        """A gate role's other attributes, a new role under the project's boundary, a role removed: no local apply."""
        self.plans["merged"] = [
            with_outputs({
                "resource_changes": [
                    role_change("module.stack.aws_iam_role.dev_bot", GATE_BOUNDARY, GATE_BOUNDARY),
                    role_change("module.stack.aws_iam_role.tf_apply", PROJECT_BOUNDARY, PROJECT_BOUNDARY, actions=("delete", "create")),
                    role_change("module.stack.aws_iam_role.new_feature", None, PROJECT_BOUNDARY),
                    role_change("module.stack.aws_iam_role.old_feature", PROJECT_BOUNDARY, None, actions=("delete",)),
                    {"address": "module.stack.aws_iam_role_policy.template_apply[0]", "mode": "managed", "type": "aws_iam_role_policy", "change": {"actions": ["update"]}},
                ]
            })
        ]
        code, _text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan"])

    def test_a_move_without_a_change_is_no_change(self):
        """A resource only moved to another address (a moved block, Terraform's implied move when count comes back:
        the CI role of a 1.0.0-rc.13 stack back to aws_iam_role.ci[0]) is a no-op: nothing to apply, no stop, even for a
        gate address."""
        for record in self.records.values():
            record.update(commit=TAG, tag="v1.3.0")
        self.plans["merged"] = [
            with_outputs({
                "resource_changes": [
                    {
                        "address": "module.stack.aws_iam_role.ci[0]",
                        "previous_address": "module.stack.aws_iam_role.ci",
                        "mode": "managed",
                        "type": "aws_iam_role",
                        "change": {"actions": ["no-op"], "before": {"permissions_boundary": PROJECT_BOUNDARY}, "after": {"permissions_boundary": PROJECT_BOUNDARY}},
                    },
                    {
                        "address": "module.stack.aws_iam_role_policy.ci[0]",
                        "previous_address": "module.stack.aws_iam_role_policy.ci",
                        "mode": "managed",
                        "type": "aws_iam_role_policy",
                        "change": {"actions": ["no-op"]},
                    },
                ]
            })
        ]
        code, _text = self.run_update()
        self.assertEqual(code, 0)
        self.assertEqual(self.workspaces["merged"].applied, [])

    def test_without_ci_checks_required_a_head_without_checks_goes_on(self):
        self.repo.check_runs = []
        self.env["CI_CHECKS_REQUIRED"] = "false"
        self.assertEqual(self.run_update()[0], 0)


class BeforeTheMerge(Case):
    """Step 1 and 2: anything wrong stops the update before anything changes."""

    def test_bad_inputs(self):
        for name, value in (("PR", "5; rm"), ("SHA", "main"), ("VERSION", "main"), ("TAG_SHA", ""), ("MODULE_ADDRESS", "")):
            with self.subTest(name=name):
                self.chat.texts.clear()
                self.env = {**ENV, name: value}
                code, text = self.run_update()
                self.assertEqual(code, 1)
                self.assertIn("the request's data is not valid", text)
                self.assertEqual((self.builds.runs, self.workspaces), ([], {}))
                self.assertEqual(self.repo.paths, [])

    def test_the_pr_moved_after_the_request(self):
        self.env["SHA"] = "9" * 40
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text, f"the PR changed after the request ({HEAD[:7]} instead of 9999999)")
        self.assertEqual(self.workspaces, {})

    def test_another_version(self):
        self.env["VERSION"] = "v1.4.0"
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text.replace("v1.4.0", "v1.3.0", 1), "the PR moves to v1.3.0, not to the approved v1.4.0")

    def test_not_a_pure_pin_bump(self):
        cases = {
            "another file": lambda r: r.compare["files"].append({"filename": ".github/workflows/x.yml", "status": "added"}),
            "another change": lambda r: r.texts.update({HEAD: r.texts[HEAD] + "# x\n"}),
            "not on main's head": lambda r: r.compare.update(status="diverged", behind_by=1),
            "another branch": lambda r: r.pr["head"].update(ref="feature"),
            "a fork": lambda r: r.pr["head"].update(repo={"full_name": "someone/example-project"}),
            "closed": lambda r: r.pr.update(state="closed"),
        }
        for name, change in cases.items():
            with self.subTest(case=name):
                self.setUp()
                change(self.repo)
                code, text = self.run_update()
                self.assertEqual(code, 1)
                self.assertIn("is not a pure template pin bump on top of main any more", text)
                self.assertEqual((self.builds.runs, self.workspaces), ([], {}))

    def test_an_empty_pr_is_refused_in_plain_words(self):
        """An update PR opened from a read of main from before a merge changes no files: nothing to merge."""
        self.repo.compare["files"] = []
        self.repo.texts[HEAD] = MAIN_TF
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assertEqual(
            text,
            "🔴 Platform update v1.3.0 → v1.3.0 (PR #5) stopped before the merge: the PR changes no files: main already "
            f"has its pins (close the PR without merging). Nothing was merged or applied. Log: {LOG}",
        )
        self.assertEqual((self.builds.runs, self.workspaces), ([], {}))

    def test_the_tag_moved_or_left_main(self):
        self.repo.tag = ("commit", "8" * 40, "ahead")
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text, "the template's tag v1.3.0 now points to 8888888, not to the approved 4444444")
        self.setUp()
        self.repo.tag = ("commit", TAG, "diverged")
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text, "the template's tag v1.3.0 (4444444) is not on the template's main")

    def test_checks_not_green(self):
        self.repo.check_runs = [
            {"name": "lint", "status": "completed", "conclusion": "failure"},
            {"name": "tests", "status": "in_progress", "conclusion": None},
        ]
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text, "the PR's checks are not green (lint, tests)")
        self.setUp()
        self.repo.check_runs = []
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text, "the PR's checks are not green (no check runs)")

    def test_main_with_unapplied_changes_is_not_merged(self):
        self.plans["main"] = [plan("aws_s3_bucket.extra", "module.stack.aws_lambda_function.dev_bot")]
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(
            text, "main has changes that are not applied (2: aws_s3_bucket.extra, module.stack.aws_lambda_function.dev_bot)"
        )
        self.assertNotIn("merged", self.workspaces)

    def test_a_failed_plan_of_main(self):
        self.prepare_errors["main"] = Stop("template.cause.step", step="module-on-main", tail="not on main")
        _code, text = self.run_update()
        self.assert_stopped_before_the_merge(text, "module-on-main failed:\nnot on main")

    def test_github_gate_did_not_merge(self):
        self.builds.status["p-github-gate"] = "FAILED"
        _code, text = self.run_update()
        self.assertIn("stopped before the merge: github-gate did not merge it (FAILED, its log: ", text)
        self.assertIn("p-github-gate%3A1", text)
        self.assertNotIn("merged", self.workspaces)

    def test_github_gates_reason_is_in_the_message(self):
        self.builds.status["p-github-gate"] = "FAILED"
        self.builds.reason = "Could not read PR #5 (HTTP 502), not merging: ask again"
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assertIn(
            "stopped before the merge: github-gate did not merge it: “Could not read PR #5 (HTTP 502), not merging: ask "
            "again” (its log: ",
            text,
        )
        self.assertIn("p-github-gate%3A1", text)
        self.assertIn("Nothing was merged or applied.", text)
        self.assertEqual(self.builds.refusals, ["p-github-gate:1"])

    def test_github_gates_reason_when_github_is_unreadable_here_too(self):
        run = self.builds.run

        def refused(project, env):
            answer = run(project, env)
            self.repo.get = mock.Mock(side_effect=template_apply.GitHubError(502, "Bad Gateway"))
            return answer

        self.builds.run = refused
        self.builds.status["p-github-gate"] = "FAILED"
        self.builds.reason = "Could not read PR #5 (HTTP 502), not merging: ask again"
        _code, text = self.run_update()
        self.assertIn("github-gate did not merge it: “Could not read PR #5 (HTTP 502)", text)

    def test_github_unreadable(self):
        def broken(path):
            raise template_apply.GitHubError(502, "Bad Gateway")

        self.repo.get = broken
        _code, text = self.run_update()
        self.assertIn("GitHub could not be read (502)", text)
        self.assertNotIn("Bad Gateway", text)


class GitHubAfterTheMerge(Case):
    """github-gate's build ended, but GitHub may still serve the PR and main from before the merge (another replica):
    template-apply reads them again for a minute instead of reporting a merge that happened as failed or moved."""

    def stale_reads(self, count, pr_open=False):
        """The first `count` reads of the PR and of main after the merge show them from before it; with `pr_open` the
        PR keeps showing open (GitHub merged after a 5xx, github-gate's merged_anyway)."""
        repo, get = self.repo, self.repo.get
        left = {"pr": count, "main": count}

        def stale(path):
            if repo.main == MERGE and path == f"/repos/{PROJECT}/pulls/5" and (pr_open or left["pr"] > 0):
                left["pr"] -= 1
                return {**repo.pr, "state": "open", "merged": False, "merge_commit_sha": None}
            if repo.main == MERGE and path == f"/repos/{PROJECT}/git/ref/heads/main" and left["main"] > 0:
                left["main"] -= 1
                return {"object": {"sha": MAIN}}
            return get(path)

        repo.get = stale

    def test_a_merge_github_shows_late_is_applied(self):
        self.stale_reads(2)
        code, text = self.run_update()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.sleeps, [template_apply.MERGE_READ_SECONDS] * 2)
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan"])

    def test_a_merge_while_github_shows_the_pr_open_is_applied(self):
        self.stale_reads(0, pr_open=True)
        code, text = self.run_update()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.workspaces["merged"].prepared[0], MERGE)

    def unreadable_reads(self, count):
        """The first `count` reads of GitHub after the merge fail."""
        repo, get = self.repo, self.repo.get
        left = [count]

        def failing(path):
            if repo.main == MERGE and left[0] > 0:
                left[0] -= 1
                raise template_apply.GitHubError(502, "Bad Gateway")
            return get(path)

        repo.get = failing

    def test_an_unreadable_answer_after_the_merge_is_read_again(self):
        self.unreadable_reads(2)
        code, text = self.run_update()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.sleeps, [template_apply.MERGE_READ_SECONDS] * 2)

    def test_a_merge_github_never_shows_is_not_called_nothing_merged(self):
        self.unreadable_reads(100)
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assertIn("PR #5 is merged, but the infrastructure is not applied: GitHub could not be read (502)", text)
        self.assertNotIn("Nothing was merged", text)
        self.assertEqual(len(self.sleeps), template_apply.MERGE_READ_ATTEMPTS - 1)

    def test_no_merge_within_the_minute_stops_before_anything_is_applied(self):
        self.stale_reads(template_apply.MERGE_READ_ATTEMPTS)
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assertIn("stopped before the merge: github-gate did not merge it (SUCCEEDED, its log: ", text)
        self.assertEqual(len(self.sleeps), template_apply.MERGE_READ_ATTEMPTS - 1)
        self.assertNotIn("merged", self.workspaces)


class AfterTheMerge(Case):
    """Merged but not applied: one message with the cause and the owner's local apply."""

    def test_main_moved_on_meanwhile(self):
        self.repo.merge_parent = "7" * 40
        _code, text = self.run_update()
        self.assert_not_applied(text, f"main is {MERGE[:7]}, not exactly the merge {MERGE[:7]} on top of the main that was planned")
        self.assertNotIn("merged", self.workspaces)

    def test_another_tree_than_the_approved_head(self):
        self.repo.merge_tree = "tree-other"
        _code, text = self.run_update()
        self.assert_not_applied(text, "not exactly the merge")

    def test_the_module_is_not_the_template_at_the_tag(self):
        self.prepare_errors["merged"] = Stop("template.cause.module", source="git::x", commit="8888888", tag="4444444")
        _code, text = self.run_update()
        self.assert_not_applied(text, "the module terraform fetched is not the template at the approved tag")

    def test_changes_outside_the_stack_module_are_not_applied(self):
        self.plans["merged"] = [plan("module.stack.aws_lambda_function.dev_bot", "aws_s3_bucket.other")]
        _code, text = self.run_update()
        self.assert_not_applied(text, "the plan changes resources outside module.stack: aws_s3_bucket.other")
        self.assertEqual(self.workspaces["merged"].applied, [])

    def test_a_changed_boundary_is_not_applied(self):
        """Either boundary policy, or which boundary a role is under, only by the owner's local apply: nothing of the
        plan is applied, the message has the local apply commands."""
        cases = {
            "the project's boundary": plan("module.stack.aws_lambda_function.dev_bot", "module.stack.aws_iam_policy.project_boundary"),
            "the gate's boundary": with_outputs(plan("module.stack.aws_iam_policy.gate_boundary")),
            "a gate role moved to the project's boundary": with_outputs(
                {"resource_changes": [role_change("module.stack.aws_iam_role.dev_bot", GATE_BOUNDARY, PROJECT_BOUNDARY)]}
            ),
            "a boundary removed": with_outputs({"resource_changes": [role_change("module.stack.aws_iam_role.tf_plan", GATE_BOUNDARY, None)]}),
            "a new gate role": with_outputs({"resource_changes": [role_change("module.stack.aws_iam_role.dev_new", None, GATE_BOUNDARY)]}),
            "a new role without one": with_outputs({"resource_changes": [role_change("module.stack.aws_iam_role.new", None, None)]}),
            "a boundary not known yet": with_outputs(
                {"resource_changes": [role_change("module.stack.aws_iam_role.dev_bot", GATE_BOUNDARY, None, unknown=True)]}
            ),
        }
        for name, merged in cases.items():
            with self.subTest(case=name):
                self.setUp()
                self.plans["merged"] = [merged]
                code, text = self.run_update()
                self.assertEqual(code, 1)
                self.assert_not_applied(text, "the plan changes the permissions boundaries or which boundary a role is under (")
                self.assertIn("which only a local apply may change", text)
                self.assertEqual(self.workspaces["merged"].applied, [])
        self.assertIn("(module.stack.aws_iam_policy.project_boundary)", self.run_case(cases["the project's boundary"]))

    def run_case(self, merged):
        self.setUp()
        self.plans["merged"] = [merged]
        return self.run_update()[1]

    def test_a_failed_apply(self):
        self.apply_error = True
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assert_not_applied(text, "terraform apply failed:\nError: AccessDenied")

    def test_an_unexpected_error(self):
        self.plans["merged"] = []  # the plan raises IndexError
        _code, text = self.run_update()
        self.assert_not_applied(text, "an unexpected error")


class AfterTheApply(Case):
    """Applied, a later step failed: one message that says what is done and what to ask for."""

    def setUp(self):
        super().setUp()
        self.repo.span_files = ["scripts/dev-worker/src/x.ts", "scripts/dev-worker/src/constants/botCommands.ts"]
        self.plans["merged"].append(plan("module.stack.aws_lambda_function.fast_lane"))

    def test_the_publish_failed(self):
        self.builds.status["p-image-publish"] = "FAILED"
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assertTrue(text.startswith("🟡 Platform updated to v1.3.0 (PR #5 merged, the infrastructure applied), but "), text)
        self.assertIn("the image was not published (FAILED, its log: ", text)
        self.assertIn("dev-ops publish dev-worker", text)
        self.assertNotIn("p-telegram-setup", self.builds.projects())

    def test_the_fast_lane_apply_failed(self):
        self.plans["merged"][1] = plan("aws_s3_bucket.other")
        _code, text = self.run_update()
        self.assertIn("the fast lane was not moved to the new image (the plan changes resources outside module.stack", text)
        self.assertIn("dev-ops plan", text)

    def test_the_bot_setup_failed(self):
        self.builds.status["p-telegram-setup"] = "TIMED_OUT"
        _code, text = self.run_update()
        self.assertIn("the bot was not set up again (TIMED_OUT, its log: ", text)
        self.assertIn("dev-ops telegram", text)


OLD_LAYER = "arn:aws:lambda:eu-central-1:123456789012:layer:example-project-prod-lambda-deps:7"
OWN_LAYER = "arn:aws:lambda:eu-central-1:123456789012:layer:example-project-prod-own:3"
DISPATCHER = "aws_lambda_function.dispatcher"


def lambda_before(name, layers):
    """A Lambda's attributes as the state has them (what the plan's `before` shows)."""
    return {
        "function_name": f"example-project-prod-{name}",
        "arn": f"arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-{name}",
        "layers": list(layers),
        "timeout": 180,
        "publish": False,
        "version": "$LATEST",
        "last_modified": "2026-12-01T10:00:00.000+0000",
        "qualified_arn": f"arn:aws:lambda:eu-central-1:123456789012:function:example-project-prod-{name}:$LATEST",
        "source_code_hash": "hash",
        "environment": [{"variables": {"QUEUE_URL": "https://sqs/queue"}}],
        "tags_all": {"Project": "example-project"},
    }


def layer_move(address, layers=(OLD_LAYER,), unknown=None, after=None, references=None, actions=("update",), **attrs):
    """(the resource change, its configuration) of a root Lambda whose `layers` is the module's output: in the plan of a
    new layer version `layers` becomes unknown where it had the module's old layer (terraform show -json renders an
    unknown list element as null in `after` and true in `after_unknown`), nothing else changes. `unknown` / `after` /
    `attrs` change that for the refusals."""
    resource_type, name = address.split(".")
    before = lambda_before(name, layers)
    marks = [arn == OLD_LAYER for arn in layers] if unknown is None else unknown
    planned = {**before, **attrs, "layers": after if after is not None else [None if m else arn for arn, m in zip(layers, marks)]}
    change = {
        "address": address,
        "mode": "managed",
        "type": resource_type,
        "name": name,
        "change": {
            "actions": list(actions),
            "before": before,
            "after": planned,
            "after_unknown": {"layers": marks, "environment": [{"variables": {}}], "tags_all": {}},
        },
    }
    config = {
        "address": address,
        "mode": "managed",
        "type": resource_type,
        "name": name,
        "expressions": {
            "layers": {"references": list(references or ["module.stack.lambda_deps_layer_arn", "module.stack"])},
            "timeout": {"constant_value": 180},
        },
    }
    return change, config


def layer_plan(*moves, layer_replaced=True, extra=()):
    """A plan of the merge commit that publishes a new version of the module's layer (a package pin moved): the layer
    version replaced (its new ARN unknown), the module's own Lambdas on it and the root Lambdas `moves`."""
    layer = {
        "address": "module.stack.aws_lambda_layer_version.lambda_deps",
        "mode": "managed",
        "type": "aws_lambda_layer_version",
        "name": "lambda_deps",
        "module_address": "module.stack",
        "change": {
            "actions": ["delete", "create"] if layer_replaced else ["no-op"],
            "before": {"arn": OLD_LAYER, "layer_name": "example-project-prod-lambda-deps", "version": "7"},
            "after": {"layer_name": "example-project-prod-lambda-deps"} if layer_replaced else {"arn": OLD_LAYER},
            "after_unknown": {"arn": True, "version": True} if layer_replaced else {},
        },
    }
    own = {
        "address": "module.stack.aws_lambda_function.dev_bot",
        "mode": "managed",
        "type": "aws_lambda_function",
        "module_address": "module.stack",
        "change": {"actions": ["update"], "before": {"layers": [OLD_LAYER]}, "after": {"layers": [None]}, "after_unknown": {"layers": [True]}},
    }
    return with_outputs({
        "resource_changes": [layer, own] + [change for change, _config in moves] + list(extra),
        "configuration": {"root_module": {"resources": [config for _change, config in moves]}},
    })


class ProjectLambdasOnTheModuleLayer(Case):
    """youtube-pip's dispatcher and dispatcher_worker (root resources) use module.stack.lambda_deps_layer_arn: a new
    layer version changes them outside the stack module. template-apply applies that change only when it is nothing but
    the move to the module's new layer version; anything else outside the module still stops the update."""

    def outside_stop(self, merged, addresses):
        self.setUp()
        self.plans["merged"] = [merged]
        code, text = self.run_update()
        self.assertEqual(code, 1)
        self.assert_not_applied(text, f"the plan changes resources outside module.stack: {addresses}")
        self.assertEqual(self.workspaces["merged"].applied, [])

    def test_the_layer_move_of_a_project_s_own_lambdas_is_applied(self):
        self.plans["merged"] = [layer_plan(layer_move(DISPATCHER), layer_move("aws_lambda_function.dispatcher_worker"))]
        code, text = self.run_update()
        self.assertEqual(code, 0, text)
        self.assertTrue(text.startswith("✅ Platform updated to v1.3.0"), text)
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan"])

    def test_the_rule_on_its_own(self):
        merged = layer_plan(
            layer_move(DISPATCHER),
            # Its own layer first, the module's second, a count index on the address
            layer_move("aws_lambda_function.with_own_layer", layers=(OWN_LAYER, OLD_LAYER)),
        )
        merged["resource_changes"][3]["address"] += "[0]"
        self.assertEqual(template_apply.outside_changes(merged, "module.stack"), [])
        self.assertTrue(template_apply.layer_only(merged["resource_changes"][2], merged, "module.stack"))
        # The new ARN already known (an apply that reads it): the module's new layer exactly
        known = layer_plan(layer_move(DISPATCHER, unknown=[False], after=[OLD_LAYER[:-1] + "8"]))
        known["resource_changes"][0]["change"].update(after={"arn": OLD_LAYER[:-1] + "8"}, after_unknown={})
        self.assertEqual(template_apply.outside_changes(known, "module.stack"), [])

    def test_anything_more_than_the_layer_move_stops_as_before(self):
        cases = {
            "another attribute changes": layer_plan(layer_move(DISPATCHER, timeout=300)),
            "an attribute becomes unknown": layer_plan(layer_move(DISPATCHER)),
            "a layer that is not the module's moves": layer_plan(layer_move(DISPATCHER, layers=(OWN_LAYER,), unknown=[True])),
            "the module's layer and an own layer both move": layer_plan(
                layer_move(DISPATCHER, layers=(OLD_LAYER, OWN_LAYER), unknown=[True, True])
            ),
            "a layer is added": layer_plan(layer_move(DISPATCHER, unknown=[True, False], after=[None, OWN_LAYER])),
            "a layer is dropped": layer_plan(layer_move(DISPATCHER, layers=(OLD_LAYER, OWN_LAYER), unknown=[True], after=[None])),
            "to another known layer": layer_plan(layer_move(DISPATCHER, unknown=[False], after=[OWN_LAYER])),
            "the whole list unknown": layer_plan(layer_move(DISPATCHER, unknown=True, after=[])),
            "the module's layer does not change (drift)": layer_plan(layer_move(DISPATCHER), layer_replaced=False),
            "the layers come from more than the module's output": layer_plan(
                layer_move(DISPATCHER, references=["module.stack.lambda_deps_layer_arn", "module.stack", "var.extra_layer"])
            ),
            "the layers come from elsewhere": layer_plan(
                layer_move(DISPATCHER, references=["aws_lambda_layer_version.own.arn", "aws_lambda_layer_version.own"])
            ),
            "the Lambda is replaced": layer_plan(layer_move(DISPATCHER, actions=("delete", "create"))),
            "not a Lambda": layer_plan(layer_move("aws_lambda_alias.dispatcher")),
        }
        cases["an attribute becomes unknown"]["resource_changes"][2]["change"]["after_unknown"]["last_modified"] = True
        for name, merged in cases.items():
            with self.subTest(case=name):
                self.outside_stop(merged, merged["resource_changes"][2]["address"])
        # A Lambda in another module of the project: its layers come through that module's input
        nested = layer_plan(layer_move(DISPATCHER))
        nested["resource_changes"][2].update(address="module.runner.aws_lambda_function.dispatcher", module_address="module.runner")
        self.outside_stop(nested, "module.runner.aws_lambda_function.dispatcher")

    def test_only_the_other_outside_changes_are_named(self):
        merged = layer_plan(layer_move(DISPATCHER), extra=plan("aws_s3_bucket.other")["resource_changes"])
        self.outside_stop(merged, "aws_s3_bucket.other")

    def test_the_fast_lane_apply_on_the_new_image_takes_the_same_rule(self):
        self.repo.span_files = ["scripts/dev-worker/src/x.ts"]
        self.plans["merged"] = [plan("module.stack.aws_lambda_function.dev_bot"), layer_plan(layer_move(DISPATCHER))]
        code, text = self.run_update()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.workspaces["merged"].applied, ["tfplan", "tfplan-image"])


class FakeShell:
    """Commands answered by the first matching rule: (prefix of the arguments, exit code, output)."""

    def __init__(self, rules=()):
        self.rules = list(rules)
        self.calls = []

    def run(self, args, cwd=None, quiet=False):
        self.calls.append((list(args), cwd))
        for prefix, code, output in self.rules:
            if list(args[: len(prefix)]) == list(prefix):
                return code, output
        return 0, ""


class WorkspaceCommands(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.directory = os.path.join(self.tmp, "merged")
        self.root = os.path.join(self.directory, "terraform")
        os.makedirs(os.path.join(self.root, ".terraform", "modules"))
        self.module_dir = ".terraform/modules/stack/modules/stack"

    def manifest(self, source, directory=None):
        with open(os.path.join(self.root, ".terraform", "modules", "modules.json"), "w") as handle:
            json.dump({"Modules": [{"Key": "", "Source": "", "Dir": "."}, {"Key": "stack", "Source": source, "Dir": directory or self.module_dir}]}, handle)

    def workspace(self, shell):
        return Workspace(shell, PROJECT, self.directory, "terraform", self.module_dir, "stack")

    def test_the_merge_commit_is_checked_before_anything_of_the_module_runs(self):
        self.manifest(f"git::https://github.com/{TEMPLATE}.git//modules/stack?ref=v1.3.0")
        shell = FakeShell([(["git", "-C", self.directory, "rev-parse"], 0, MERGE + "\n"), (["git", "-C", os.path.join(self.root, self.module_dir)], 0, TAG + "\n")])
        with mock.patch("builtins.print"):
            self.workspace(shell).prepare(MERGE, TEMPLATE, "v1.3.0", TAG)
        commands = [" ".join(args[:3]) for args, _cwd in shell.calls]
        self.assertEqual(
            commands,
            [
                f"git clone --quiet",
                f"git -C {self.directory}",
                f"git -C {self.directory}",
                "terraform init -input=false",
                f"bash {os.path.join(template_apply.GATE_DIR, 'module-on-main.sh')} {self.module_dir}",
                f"git -C {os.path.join(self.root, self.module_dir)}",
                f"bash {self.module_dir}/lambda/build-layer.sh",
            ],
        )
        self.assertEqual(shell.calls[0][0][3], f"https://github.com/{PROJECT}.git")
        self.assertIn(MERGE, shell.calls[1][0])

    def test_another_source_or_commit_stops_before_build_layer(self):
        cases = {
            "another repository": (f"git::https://github.com/attacker/ai-dev-bot.git//modules/stack?ref=v1.3.0", TAG, None),
            "another version": (f"git::https://github.com/{TEMPLATE}.git//modules/stack?ref=v1.3.1", TAG, None),
            "another commit": (f"git::https://github.com/{TEMPLATE}.git//modules/stack?ref=v1.3.0", "8" * 40, None),
            "another directory": (f"git::https://github.com/{TEMPLATE}.git//modules/stack?ref=v1.3.0", TAG, ".terraform/modules/other"),
        }
        for name, (source, commit, directory) in cases.items():
            with self.subTest(case=name):
                self.manifest(source, directory)
                shell = FakeShell([(["git", "-C", self.directory, "rev-parse"], 0, MERGE), (["git", "-C", os.path.join(self.root, self.module_dir)], 0, commit)])
                with mock.patch("builtins.print"), self.assertRaises(Stop) as stopped:
                    self.workspace(shell).prepare(MERGE, TEMPLATE, "v1.3.0", TAG)
                self.assertEqual(stopped.exception.cause, "template.cause.module")
                self.assertFalse([args for args, _cwd in shell.calls if "build-layer.sh" in " ".join(args)])

    def test_a_failed_step_stops_with_its_name(self):
        shell = FakeShell([(["git", "-C", self.directory, "rev-parse"], 0, MAIN), (["bash"], 1, "commit x is not on main of y\n")])
        with mock.patch("builtins.print"), self.assertRaises(Stop) as stopped:
            self.workspace(shell).prepare(MAIN)
        self.assertEqual((stopped.exception.cause, stopped.exception.params["step"]), ("template.cause.step", "module-on-main"))
        # A checkout that is not the commit asked for
        shell = FakeShell([(["git", "-C", self.directory, "rev-parse"], 0, "5" * 40)])
        with mock.patch("builtins.print"), self.assertRaises(Stop):
            self.workspace(shell).prepare(MAIN)

    def test_plan_and_apply(self):
        shell = FakeShell([
            (["terraform", "show"], 0, json.dumps(plan("module.stack.x"))),
            (["terraform", "apply"], 0, "aws_x: Modifying...\n" + APPLIED + "\n"),
        ])
        workspace = self.workspace(shell)
        self.assertEqual(resource_changes(workspace.plan("tfplan")), ["module.stack.x"])
        self.assertEqual(workspace.apply("tfplan"), APPLIED)
        self.assertEqual(shell.calls[0][0][:2], ["terraform", "plan"])
        self.assertIn("-out=tfplan", shell.calls[0][0])
        self.assertEqual(shell.calls[2][0][-1], "tfplan")  # exactly the saved plan
        failing = FakeShell([(["terraform", "plan"], 1, "Error: x")])
        with mock.patch("builtins.print"), self.assertRaises(Stop):
            self.workspace(failing).plan("tfplan")

    def test_resource_changes_skip_no_ops_and_reads(self):
        changes = plan("a", actions=("no-op",))["resource_changes"] + plan("b", actions=("read",))["resource_changes"]
        changes += plan("c", actions=("delete", "create"))["resource_changes"]
        changes.append({"address": "data.x", "mode": "data", "change": {"actions": ["read"]}})
        self.assertEqual(resource_changes({"resource_changes": changes}), ["c"])

    def test_boundary_changes(self):
        unchanged = plan("module.stack.aws_iam_policy.gate_boundary", "module.stack.aws_iam_policy.project_boundary", actions=("no-op",))
        self.assertEqual(boundary_changes(with_outputs(unchanged), "module.stack"), [])
        # The policies by the module's address (another module's policy of that name is not the stack's)
        self.assertEqual(boundary_changes(plan("module.other.aws_iam_policy.gate_boundary"), "module.stack"), [])
        self.assertEqual(
            boundary_changes(plan("module.stack.aws_iam_policy.gate_boundary", actions=("delete",)), "module.stack"),
            ["module.stack.aws_iam_policy.gate_boundary"],
        )
        # Without the project's boundary in the outputs, no new role is known to be under it
        new_role = {"resource_changes": [role_change("module.stack.aws_iam_role.new", None, PROJECT_BOUNDARY)]}
        self.assertEqual(boundary_changes(new_role, "module.stack"), ["module.stack.aws_iam_role.new"])
        self.assertEqual(boundary_changes(with_outputs(new_role), "module.stack"), [])
        # A replaced role keeps its boundary or is the owner's
        replaced = role_change("module.stack.aws_iam_role.dev_bot", GATE_BOUNDARY, PROJECT_BOUNDARY, actions=("create", "delete"))
        self.assertEqual(boundary_changes(with_outputs({"resource_changes": [replaced]}), "module.stack"), ["module.stack.aws_iam_role.dev_bot"])


class RecordsRead(unittest.TestCase):
    def test_the_records_from_the_ops_bucket(self):
        image = {"template": TEMPLATE, "tag": "v1.2.0", "commit": OLD}
        shell = FakeShell([
            (["aws", "s3", "cp", "--quiet", "s3://p-dev-ops/published/dev-worker.json", "-"], 0, json.dumps(image)),
            (["aws", "s3", "cp", "--quiet", "s3://p-dev-ops/published/telegram.json", "-"], 1, "fatal error: (404) Not Found"),
        ])
        with mock.patch("builtins.print"):
            self.assertEqual(template_apply.Records(shell, "p-dev-ops")(), {"image": image, "telegram": None})
            # Not JSON, no bucket: no record (the step runs)
            broken = FakeShell([(["aws"], 0, "<html>")])
            self.assertEqual(template_apply.Records(broken, "p-dev-ops")(), {"image": None, "telegram": None})
            self.assertEqual(template_apply.Records(FakeShell(), "")(), {"image": None, "telegram": None})


class BuildCommands(unittest.TestCase):
    def test_a_busy_project_is_started_again(self):
        busy = "An error occurred (AccountLimitExceededException) when calling the StartBuild operation"
        shell = FakeShell()
        answers = [(255, busy), (255, busy), (0, json.dumps({"build": {"id": "p-github-gate:1"}}))]
        shell.run = lambda args, cwd=None, quiet=False: (shell.calls.append(args), answers.pop(0))[1]
        sleeps = []
        with mock.patch("builtins.print"):
            build_id = Builds(shell, sleep=sleeps.append).start("p-github-gate", {"ACTION": "merge"})
        self.assertEqual(build_id, "p-github-gate:1")
        self.assertEqual(len(sleeps), 2)
        request = json.loads(shell.calls[0][shell.calls[0].index("--cli-input-json") + 1])
        self.assertEqual(request["environmentVariablesOverride"], [{"name": "ACTION", "value": "merge", "type": "PLAINTEXT"}])

    def test_another_error_is_not_retried(self):
        shell = FakeShell([(["aws"], 255, "AccessDeniedException")])
        with mock.patch("builtins.print"), self.assertRaises(RuntimeError):
            Builds(shell, sleep=lambda _s: None).start("p", {})
        self.assertEqual(len(shell.calls), 1)

    def test_wait_until_the_build_ends(self):
        statuses = ["IN_PROGRESS", "IN_PROGRESS", "SUCCEEDED"]
        shell = FakeShell()
        shell.run = lambda args, cwd=None, quiet=False: (0, statuses.pop(0) + "\n")
        sleeps = []
        self.assertEqual(Builds(shell, sleep=sleeps.append, clock=lambda: 0).wait("p:1"), "SUCCEEDED")
        self.assertEqual(sleeps, [template_apply.POLL_SECONDS] * 2)
        clock = iter([0, template_apply.BUILD_WAIT_SECONDS + 1])
        shell.run = lambda args, cwd=None, quiet=False: (0, "IN_PROGRESS")
        self.assertEqual(Builds(shell, sleep=lambda _s: None, clock=lambda: next(clock)).wait("p:1"), "TIMED_OUT")


class Refusal(unittest.TestCase):
    """github-gate's reason from the end of its build's log, with the rights the role has anyway."""

    LINE = "🔴 Could not read PR #5 (HTTP 502), not merging: ask again"

    def read(self, messages, logs=("/aws/codebuild/p-github-gate", "1"), code=0):
        """The reason of a log whose reads give `messages` one after another (the last one repeated)."""
        self.sleeps, self.commands = [], []
        messages = list(messages)

        def run(args, cwd=None, quiet=False, env=None):
            self.commands.append(args[1:3])
            if args[1] == "codebuild":
                return 0, json.dumps(list(logs))
            self.assertEqual(args[args.index("--log-group-name") + 1], logs[0])
            self.assertEqual(args[args.index("--log-stream-name") + 1], logs[1])
            lines = messages.pop(0) if len(messages) > 1 else messages[0]
            return code, json.dumps({"events": [{"message": line + "\n"} for line in lines]})

        shell = FakeShell()
        shell.run = run
        with mock.patch("builtins.print"):
            return Builds(shell, sleep=self.sleeps.append).refusal("p-github-gate:1")

    def test_the_line_of_the_refusal(self):
        log = ["[Container] Running command python3 /tmp/gate/github_gate.py", "GET /x: HTTP 502 (read 3 of 3)", self.LINE]
        log += ["", "[Container] Phase complete: BUILD State: FAILED"]
        self.assertEqual(self.read([log]), self.LINE.removeprefix("🔴 "))
        self.assertEqual(self.sleeps, [])

    def test_a_log_still_on_its_way(self):
        self.assertEqual(self.read([[], [self.LINE]]), self.LINE.removeprefix("🔴 "))
        self.assertEqual(self.sleeps, [template_apply.REFUSAL_READ_SECONDS])

    def test_no_reason(self):
        # A build that ended before its line (a traceback, a failed download), no log at all, a refused read
        self.assertIsNone(self.read([["Traceback (most recent call last):"]]))
        self.assertEqual(len(self.sleeps), template_apply.REFUSAL_READS - 1)
        self.assertIsNone(self.read([[self.LINE]], logs=(None, None)))
        self.assertIsNone(self.read([[self.LINE]], code=254))
        with mock.patch("builtins.print"):
            self.assertIsNone(Builds(FakeShell([(["aws"], 0, "<html>")]), sleep=lambda _s: None).refusal("p-github-gate:1"))

    def test_every_refusal_of_github_gate_has_the_mark(self):
        with open(os.path.join(STACK_DIR, "codebuild", "github_gate.py"), encoding="utf-8") as handle:
            keys = set(re.findall(r'sys\.exit\(\s*msg\(\s*"([\w.]+)"', handle.read()))
        self.assertIn("github.pr_unreadable", keys)
        for language, catalogue in gate_messages.MESSAGES.items():
            for key in keys:
                with self.subTest(language=language, key=key):
                    self.assertTrue(catalogue[key].startswith(template_apply.REFUSAL_MARK))

    def test_the_role_may_already_read_the_log(self):
        with open(os.path.join(STACK_DIR, "dev_worker_ops.tf"), encoding="utf-8") as handle:
            ops = handle.read()
        logs = ops[ops.index('Sid      = "ProjectLogs"') :].split("},", 1)[0]
        self.assertIn('"logs:GetLogEvents"', logs)
        self.assertIn('"/aws/codebuild/"', logs)


class GitHubReads(unittest.TestCase):
    def test_no_answer_is_an_unreadable_github(self):
        with mock.patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")):
            with self.assertRaises(template_apply.GitHubError) as raised:
                template_apply.GitHub("token").get("/x")
        self.assertEqual(raised.exception.status, "TimeoutError")


class Links(unittest.TestCase):
    def test_a_build_link(self):
        self.assertEqual(build_link("p-template-apply:5555", BUILD_ARN), LOG)
        self.assertIn("/projects/p-github-gate/build/p-github-gate%3A1/", build_link("p-github-gate:1", BUILD_ARN))
        self.assertEqual(urllib.parse.urlparse(LOG).netloc, "eu-central-1.console.aws.amazon.com")


if __name__ == "__main__":
    unittest.main()
