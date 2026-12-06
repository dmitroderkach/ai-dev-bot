"""The template update's one ✅ (docs/TEMPLATE_UPDATES.md): dev-ops' request (action template_merge: only the template
update PR, a pure pin bump to a tag on the template's main, once its checks are green), dev-bot's ✅ (only the record of
that kind starts template-apply, with the record's facts, and nothing is said in between), and the Terraform that
keeps it so (only dev-bot's role may start template-apply; its role outside the boundary, limited to the project).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import json
import os
import re
import unittest
import urllib.error
import urllib.parse
from unittest import mock

from test_candidate_policies import all_tf, block, source, statements
from test_dev_bot_candidate import BOT_ENV, StateBucket, load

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
TAG = "4" * 40
OPS_ENV = {
    "TF_PLAN_PROJECT": "plan",
    "IMAGE_BUILD_PROJECT": "build",
    "OPS_BUCKET": "ops",
    "ONCALL_SECRET_ARN": "oncall",
    "GITHUB_REPO": PROJECT,
    "CANDIDATES_REPO_URL": "candidates",
    "TEMPLATE_REPOSITORY": TEMPLATE,
    "TEMPLATE_UPDATE_FILES": "terraform/main.tf",
}


def http_error(path, code):
    return urllib.error.HTTPError(path, code, "error", {}, None)


class Repo:
    """GitHub as dev-ops reads it (absolute API paths)."""

    def __init__(self):
        self.pr = {
            "number": 5,
            "state": "open",
            "base": {"ref": "main"},
            "head": {"sha": HEAD, "ref": "template-update", "repo": {"full_name": PROJECT}},
            "title": "Template ai-dev-bot v1.3.0",
        }
        self.compare = {
            "status": "ahead",
            "behind_by": 0,
            "commits": [{"sha": HEAD, "parents": [{"sha": MAIN}]}],
            "files": [{"filename": "terraform/main.tf", "status": "modified"}],
        }
        self.texts = {MAIN: MAIN_TF, HEAD: MAIN_TF.replace("v1.2.0", "v1.3.0")}
        self.tag = ("tag", "tag-object", "ahead")
        self.check_runs = [{"name": "lint", "status": "completed", "conclusion": "success", "check_suite": {"id": 1}}]
        self.template_files = ["modules/stack/dev_worker_ops.tf", "scripts/dev-worker/src/x.ts"]

    def __call__(self, path):
        if path == f"/repos/{PROJECT}/pulls/5":
            return self.pr
        if path == f"/repos/{PROJECT}/git/ref/heads/main":
            return {"object": {"sha": MAIN}}
        if path == f"/repos/{PROJECT}/compare/{MAIN}...{HEAD}":
            return self.compare
        if path.startswith(f"/repos/{PROJECT}/contents/terraform/main.tf?ref="):
            return {"content": base64.b64encode(self.texts[path.split("?ref=")[1]].encode()).decode()}
        if path.startswith(f"/repos/{PROJECT}/commits/{HEAD}/check-runs"):
            return {"check_runs": self.check_runs}
        if path.startswith(f"/repos/{PROJECT}/actions/runs?head_sha="):
            return {"workflow_runs": []}
        if path == f"/repos/{TEMPLATE}/git/ref/tags/v1.3.0":
            return {"object": {"type": self.tag[0], "sha": self.tag[1]}}
        if path == f"/repos/{TEMPLATE}/git/tags/tag-object":
            return {"object": {"type": "commit", "sha": TAG}}
        if path == f"/repos/{TEMPLATE}/compare/{TAG}...main":
            return {"status": self.tag[2]}
        if path == f"/repos/{TEMPLATE}/compare/v1.2.0...v1.3.0":
            if self.template_files is None:
                raise http_error(path, 500)
            return {"files": [{"filename": name} for name in self.template_files]}
        raise AssertionError(f"unexpected GitHub call {path}")


class DevOpsRequest(unittest.TestCase):
    def setUp(self):
        self.ops, self.clients = load("dev_ops", OPS_ENV)
        self.repo = Repo()
        self.ops.github_api = self.repo
        self.api = mock.MagicMock(chat_id="42")
        self.api.call.return_value = {"message_id": 9, "text": "t", "reply_markup": {"inline_keyboard": []}}
        self.ops.telegram = mock.MagicMock(return_value=self.api)
        self.records = {}
        self.clients["s3"].put_object.side_effect = lambda Bucket, Key, Body, **_: self.records.update({Key: json.loads(Body)}) or {}
        self.clients["s3"].get_object.side_effect = Exception("An error occurred (AccessDenied)")

    def ask(self, **extra):
        with mock.patch("builtins.print"):
            return self.ops.handler({"action": "template_merge", "pr": 5, **extra}, None)

    def test_the_one_request(self):
        answer = self.ask()
        self.assertEqual(
            {k: answer[k] for k in ("pr", "sha", "version", "tag_sha", "checks")},
            {"pr": 5, "sha": HEAD, "version": "v1.3.0", "tag_sha": TAG, "checks": "green (1)"},
        )
        payload = self.api.call.call_args.args[1]
        self.assertEqual(
            payload["text"],
            "🧩 Update the platform: ai-dev-bot v1.2.0 → v1.3.0?\nPR #5: https://github.com/example-owner/example-project/pull/5\n"
            "What changes: the infrastructure, the gate, the worker image.\nChecks: green (1).\n\n"
            "On ✅ template-apply checks the PR again, merges it and does the rest by itself (the apply, the image, the "
            "menu); then one message with the result. The button is valid for an hour.",
        )
        self.assertEqual([b["text"] for b in payload["reply_markup"]["inline_keyboard"][0]], ["✅ Update", "🚫 Reject"])
        record = self.records[f"gate/{answer['request_id']}.json"]
        self.assertEqual(
            {k: record[k] for k in ("kind", "sha", "pr", "version", "from", "tag_sha")},
            {"kind": "template_update", "sha": HEAD, "pr": 5, "version": "v1.3.0", "from": "v1.2.0", "tag_sha": TAG},
        )

    def test_the_changes_it_names(self):
        self.repo.template_files = None
        self.ask()
        self.assertIn("What changes: unknown (the versions could not be compared): every step runs.", self.api.call.call_args.args[1]["text"])
        self.repo.template_files = ["docs/SETUP.md", "scripts/dev-worker/release/setup-telegram.mjs"]
        self.ask()
        # The setup bundle is in the image too
        self.assertIn("What changes: the infrastructure, the worker image, the bot menu.", self.api.call.call_args.args[1]["text"])
        self.repo.template_files = ["docs/SETUP.md"]
        self.ask()
        self.assertIn("What changes: the infrastructure.", self.api.call.call_args.args[1]["text"])

    def test_in_ukrainian(self):
        self.ops.language = mock.MagicMock(return_value="uk")
        self.ask()
        text = self.api.call.call_args.args[1]["text"]
        self.assertTrue(text.startswith("🧩 Оновити платформу: ai-dev-bot v1.2.0 → v1.3.0?"), text)
        self.assertIn("Що змінюється: інфраструктура, гейт, образ воркера.", text)

    def assert_refused(self, answer, why):
        self.assertIn("error", answer)
        self.assertIn(why, answer["error"])
        self.api.call.assert_not_called()
        self.assertEqual(self.records, {})

    def test_only_the_template_update_pr(self):
        self.repo.pr["head"]["ref"] = "feature"
        self.assert_refused(self.ask(), "not a template update: PR #5 is not from the branch template-update")

    def test_only_a_pure_pin_bump(self):
        self.repo.compare["files"].append({"filename": ".github/workflows/ci.yml", "status": "modified"})
        self.assert_refused(self.ask(), "not a template update: it changes files other than the template update files")
        self.setUp()
        self.repo.texts[HEAD] += 'resource "null_resource" "x" {}\n'
        self.assert_refused(self.ask(), "not a template update: terraform/main.tf is not exactly")

    def test_the_tag(self):
        self.assert_refused(self.ask(tag_sha="8" * 40), "the tag v1.3.0 moved since the PR was offered (8888888 → 4444444)")
        self.assertIn("request_id", self.ask(tag_sha=TAG))
        self.setUp()
        self.repo.tag = ("tag", "tag-object", "diverged")
        self.assert_refused(self.ask(), "the tag v1.3.0 (4444444) is not on the template's main")
        self.assert_refused(self.ask(tag_sha="main"), "tag_sha must be a commit")

    def test_waits_for_green_checks(self):
        self.repo.check_runs = [{"name": "lint", "status": "in_progress", "conclusion": None, "check_suite": {"id": 1}}]
        answer = self.ask()
        self.assert_refused(answer, "checks are not green")
        self.assertEqual(answer["checks"], "pending")

    def test_off_without_template_updates(self):
        ops, _clients = load("dev_ops", {**OPS_ENV, "TEMPLATE_REPOSITORY": ""})
        with mock.patch("builtins.print"):
            answer = ops.handler({"action": "template_merge", "pr": 5}, None)
        self.assertIn("template updates are not set up here", answer["error"])

    def test_a_plain_merge_request_of_the_update_pr_is_refused(self):
        def github(path):
            return self.repo.pr

        self.ops.github = github
        with mock.patch("builtins.print"):
            answer = self.ops.handler({"action": "merge", "pr": 5}, None)
        self.assertIn("is the template update PR: ask with dev-ops update 5", answer["error"])
        self.api.call.assert_not_called()


class DevBotStart(unittest.TestCase):
    RECORD = {"kind": "template_update", "id": "r", "sha": HEAD, "pr": 5, "version": "v1.3.0", "from": "v1.2.0", "tag_sha": TAG}

    def setUp(self):
        self.bot, self.clients = load("dev_bot", {**BOT_ENV, "TEMPLATE_APPLY_PROJECT": "p-prod-template-apply"})
        self.bot.config = mock.MagicMock(return_value={"chat_id": "1", "webhook_secret": "s"})
        self.state = StateBucket(self.clients["s3"])
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p-prod-template-apply:abc"}}

    def started(self):
        build = self.clients["codebuild"].start_build.call_args.kwargs
        return build["projectName"], {item["name"]: item["value"] for item in build["environmentVariablesOverride"]}

    def test_the_record_starts_template_apply_with_its_facts(self):
        self.bot.start_gated_build(dict(self.RECORD))
        self.assertEqual(
            self.started(),
            ("p-prod-template-apply", {"PR": "5", "SHA": HEAD, "VERSION": "v1.3.0", "TAG_SHA": TAG, "GATE_LANGUAGE": "en"}),
        )

    def test_no_other_kind_starts_it(self):
        for record in (
            {"kind": "tf", "id": "r"},
            {"kind": "image", "image": "dev-worker", "sha": "s"},
            {"kind": "telegram", "sha": "s"},
            {"kind": "merge", "sha": "s", "pr": 5},
            {"kind": "release", "sha": "s", "version": "1.0.0"},
            {"kind": "test", "tag": "t", "digest": "d", "lambda_digest": "l", "id": "r"},
        ):
            with self.subTest(kind=record["kind"]):
                self.bot.start_gated_build(record)
                self.assertNotEqual(self.started()[0], "p-prod-template-apply")

    def test_off_without_the_project(self):
        bot, _clients = load("dev_bot", {**BOT_ENV, "TEMPLATE_APPLY_PROJECT": ""})
        with self.assertRaises(ValueError):
            bot.start_gated_build(dict(self.RECORD))

    def test_the_press_says_nothing_until_the_result(self):
        request_id = "1" * 8 + "-1111-1111-1111-" + "1" * 12
        record = {**self.RECORD, "id": request_id, "message_id": 7, "text": "🧩 …", "reply_markup": {}, "created_at": 2_000_000_000}
        self.state.objects[("ops", f"gate/{request_id}.json")] = json.dumps(record).encode()
        self.bot.bot_api = mock.MagicMock(name="bot_api")
        query = {"id": "q", "message": {"message_id": 7, "text": "🧩 …", "chat": {"id": 1}}, "from": {"id": 2}}
        with mock.patch.object(self.bot.time, "time", return_value=2_000_000_010):
            self.assertEqual(self.bot.gate(query, request_id, "ok"), {"statusCode": 200, "body": "started"})
        methods = [c.args[0] for c in self.bot.bot_api.call_args_list]
        # The button's spinner answered and the buttons removed; no message in the chat
        self.assertEqual(methods, ["editMessageReplyMarkup", "answerCallbackQuery"])
        self.assertEqual(self.started()[0], "p-prod-template-apply")


class Terraform(unittest.TestCase):
    """The sources: who may start template-apply, what its role may do."""

    def test_only_dev_bot_may_start_it(self):
        granted = []
        for name, text in all_tf().items():
            for header in re.findall(r'resource "aws_iam_(?:role_)?policy" "\w+" \{', text):
                for statement in statements(block(text, header)):
                    starts = re.search(r'"codebuild:(\*|Start|Retry)', statement)
                    if '"Allow"' in statement and starts and ("template_apply" in statement or "template-apply" in statement):
                        granted.append((name, header))
        self.assertEqual(granted, [("dev_worker.tf", 'resource "aws_iam_role_policy" "dev_bot" {')])
        dev_bot = block(source("dev_worker.tf"), 'resource "aws_iam_role_policy" "dev_bot"')
        start = [s for s in statements(dev_bot) if "aws_codebuild_project.template_apply[*].arn" in s]
        self.assertEqual(len(start), 1)
        self.assertIn('Action   = "codebuild:StartBuild"', start[0])

    def test_its_role_is_outside_the_boundary_and_a_gate_address(self):
        ops = source("dev_worker_ops.tf")
        role = block(ops, 'resource "aws_iam_role" "template_apply"')
        self.assertNotIn("permissions_boundary", role)
        addresses = block(ops, "gate_addresses = [")
        for address in (
            "aws_iam_role.template_apply",
            "aws_iam_role_policy_attachment.template_apply_read",
            "aws_iam_role_policy_attachment.template_apply_apply",
            "aws_iam_role_policy.template_apply",
            "aws_codebuild_project.template_apply",
        ):
            self.assertIn(f'"{address}"', addresses)
        # Its role's name is protected by the boundary like the other gate roles'
        self.assertIn('"template-apply-"', block(ops, "gate_pass_role_arns = concat("))

    def test_its_policy_stays_within_the_project_and_never_reads_the_gate_app_key(self):
        policy = block(source("dev_worker_ops.tf"), 'resource "aws_iam_role_policy" "template_apply"')
        self.assertNotIn("gate_github_app", policy)
        self.assertNotIn("dev_worker.arn", policy)
        for statement in statements(policy):
            with self.subTest(statement=statement[:80]):
                if re.search(r'Effect\s*=\s*"Deny"', statement):
                    # A deny only narrows what the allows give
                    continue
                if "Resource = \"*\"" in statement:
                    # Only Cloud Control (no resource-level permissions; it acts with the role's own Lambda rights)
                    self.assertIn('Sid      = "CloudControl"', statement)
                elif "codebuild:StartBuild" in statement:
                    self.assertIn("aws_codebuild_project.github_gate.arn, aws_codebuild_project.image_publish.arn, aws_codebuild_project.telegram_setup.arn]", statement)
                    self.assertNotIn("template_apply", statement)
                else:
                    self.assertRegex(
                        statement,
                        r"local\.gate_role_arns|local\.name_prefix\}-\*|dev_ops\.arn\}/gate-bundle/\*|template_apply_project|oncall\.arn",
                    )

    def test_the_quiet_steps_send_nothing(self):
        ops = source("dev_worker_ops.tf")
        for name in ("github_gate", "image_publish", "telegram_setup"):
            with self.subTest(project=name):
                project = block(ops, f'resource "aws_codebuild_project" "{name}"')
                post_build = project[project.index("post_build") :]
                sends = [line for line in post_build.splitlines() if "api.telegram.org" in line]
                self.assertTrue(sends)
                for line in sends:
                    self.assertTrue('[ \\"$QUIET\\" = true ] ||' in line or '[ \\"$QUIET\\" != true ]' in line, line)


if __name__ == "__main__":
    unittest.main()
