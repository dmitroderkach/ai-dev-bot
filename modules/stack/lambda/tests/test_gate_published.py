"""The record of what a gate build ran from (modules/stack/gate/published.py): image-publish of dev-worker and
telegram-setup write published/<step>.json when they succeeded; template-apply, dev-ops and the scheduler compare its
commit with a new template tag's (template_pins.published_steps). git and the aws CLI stubbed; the buildspecs and the
roles' rights read from the Terraform.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import datetime
import json
import os
import re
import sys
import unittest
from unittest import mock

from test_candidate_policies import block, source, statements

LAMBDA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path[:0] = [os.path.abspath(os.path.join(LAMBDA_DIR, "..", "gate")), LAMBDA_DIR]
import published  # noqa: E402
from template_pins import PUBLISHED_KEYS, published_from  # noqa: E402

del sys.path[:2]

TEMPLATE = "example-owner/ai-dev-bot"
PROJECT_COMMIT = "1" * 40
TEMPLATE_COMMIT = "2" * 40
NOW = datetime.datetime(2026, 12, 6, 10, 30, tzinfo=datetime.timezone.utc)
ENV = {"CODEBUILD_BUILD_ID": "p-image-publish:abc"}


def fake_git(answers):
    """git -C <directory> <args…> → answers[(directory, first argument)] ("" when missing: the command failed)."""

    def git(directory, *args):
        return answers.get((directory, args[0]), "")

    return git


CHECKOUTS = {
    ("/tmp/repo", "rev-parse"): PROJECT_COMMIT,
    ("/tmp/template", "rev-parse"): TEMPLATE_COMMIT,
    ("/tmp/template", "tag"): "v1.0.0-rc.8",
}


class Run:
    """The aws CLI: records each call and the JSON body it uploads."""

    def __init__(self, code=0):
        self.code = code
        self.calls = []

    def __call__(self, args, **_kwargs):
        body = args[args.index("--body") + 1]
        with open(body, encoding="utf-8") as handle:
            self.calls.append((args, json.load(handle)))
        return mock.Mock(returncode=self.code, stdout="" if self.code == 0 else "An error occurred (AccessDenied)")


class Record(unittest.TestCase):
    def test_a_template_build(self):
        record = published.record("dev-worker", TEMPLATE, ENV, fake_git(CHECKOUTS), NOW)
        self.assertEqual(record, {
            "step": "dev-worker",
            "template": TEMPLATE,
            "tag": "v1.0.0-rc.8",
            "commit": TEMPLATE_COMMIT,
            "project_commit": PROJECT_COMMIT,
            "built_at": "2026-12-06T10:30:00Z",
            "build_id": "p-image-publish:abc",
        })
        # What template-apply reads from it
        self.assertEqual(published_from(record, TEMPLATE), (TEMPLATE_COMMIT, "v1.0.0-rc.8"))

    def test_a_project_without_a_template_records_its_own_commit(self):
        record = published.record("telegram", "", ENV, fake_git(CHECKOUTS), NOW)
        self.assertEqual((record["template"], record["tag"], record["commit"]), ("", None, PROJECT_COMMIT))
        # Never a baseline of a template update
        self.assertIsNone(published_from(record, TEMPLATE))

    def test_nothing_is_recorded_without_the_checkouts(self):
        for answers in (
            {**CHECKOUTS, ("/tmp/repo", "rev-parse"): ""},
            {**CHECKOUTS, ("/tmp/template", "rev-parse"): ""},
            {**CHECKOUTS, ("/tmp/template", "tag"): ""},
            {**CHECKOUTS, ("/tmp/template", "tag"): "v1.0.0-rc.8\nv1.0.0"},
            {**CHECKOUTS, ("/tmp/template", "tag"): "main"},
        ):
            with self.subTest(answers=answers), self.assertRaises(ValueError):
                published.record("dev-worker", TEMPLATE, ENV, fake_git(answers), NOW)
        with self.assertRaises(ValueError):
            published.record("runner", TEMPLATE, ENV, fake_git(CHECKOUTS), NOW)


class Main(unittest.TestCase):
    def main(self, argv, run):
        with mock.patch("builtins.print") as printed:
            code = published.main(argv, ENV, fake_git(CHECKOUTS), run)
        return code, " ".join(str(call.args[0]) for call in printed.call_args_list)

    def test_writes_its_own_key_with_put_object(self):
        run = Run()
        code, _out = self.main(["p-dev-ops", TEMPLATE, "dev-worker"], run)
        self.assertEqual(code, 0)
        (args, body), = run.calls
        self.assertEqual(args[:7], ["aws", "s3api", "put-object", "--bucket", "p-dev-ops", "--key", "published/dev-worker.json"])
        self.assertEqual(body["commit"], TEMPLATE_COMMIT)
        # The keys template_pins reads
        self.assertEqual(set(PUBLISHED_KEYS.values()), {"published/dev-worker.json", "published/telegram.json"})

    def test_a_failed_write_or_bad_arguments_record_nothing(self):
        code, out = self.main(["p-dev-ops", TEMPLATE, "telegram"], Run(code=1))
        self.assertEqual(code, 1)
        self.assertIn("published/telegram.json not written", out)
        run = Run()
        self.assertEqual(self.main(["p-dev-ops", TEMPLATE], run)[0], 2)
        self.assertEqual(self.main(["", TEMPLATE, "telegram"], run)[0], 2)
        self.assertEqual(run.calls, [])


class Terraform(unittest.TestCase):
    """The builds write their record only when they succeeded; each role may put only its own key."""

    OPS = "dev_worker_ops.tf"

    def test_post_build_writes_the_record_only_on_success(self):
        for name, step, condition in (
            ("image_publish", "dev-worker", '[ \\"$IMAGE\\" = dev-worker ]'),
            ("telegram_setup", "telegram", ""),
        ):
            with self.subTest(name=name):
                project = block(source(self.OPS), f'resource "aws_codebuild_project" "{name}"')
                post_build = project[project.index("post_build"):]
                line = next(line for line in post_build.splitlines() if "local.published_record" in line)
                self.assertIn('if [ \\"$CODEBUILD_BUILD_SUCCEEDING\\" = 1 ]', line)
                self.assertIn(condition, line)
                self.assertIn(f"${{local.published_record}} {step} || true", line)
                # After the gate bundle is fetched (the script comes from it)
                self.assertLess(post_build.index("local.gate_bundle_fetch"), post_build.index("local.published_record"))
        command = re.search(r'^  published_record = "(.*)"$', source(self.OPS), re.M).group(1)
        self.assertEqual(command, "python3 /tmp/gate/published.py '${aws_s3_bucket.dev_ops.bucket}' '${var.template_repository}'")

    def test_each_role_puts_only_its_own_record(self):
        writers = {}
        for name in ("image_publish", "telegram_setup", "dev_ops_lambda", "tf_plan", "github_gate", "template_apply"):
            policy = block(source(self.OPS), f'resource "aws_iam_role_policy" "{name}"')
            for statement in statements(policy):
                if "/published/" in statement and "s3:PutObject" in statement:
                    writers[name] = re.search(r'Resource = "\$\{aws_s3_bucket\.dev_ops\.arn\}/(published/[^"]+)"', statement).group(1)
                    self.assertRegex(statement, r'Action\s*=\s*"s3:PutObject"')
        self.assertEqual(writers, {"image_publish": "published/dev-worker.json", "telegram_setup": "published/telegram.json"})


if __name__ == "__main__":
    unittest.main()
