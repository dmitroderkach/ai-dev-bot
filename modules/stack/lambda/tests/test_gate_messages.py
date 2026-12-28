"""The gate's chat phrases (modules/stack/lambda/gate_messages.py): every catalogue like the default one, the language
each component reads (dev-bot, dev-ops and the scheduler from state/settings.json, the CodeBuild scripts from
GATE_LANGUAGE), every key used and every key used defined, the CodeBuild scripts' lines in English and Ukrainian, and a
third (test-only) language that every check takes with no code change.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import importlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

from test_dev_bot_candidate import BOT_ENV, StateBucket, load
from test_dev_ops_sensitive import ENV as DEV_OPS_ENV

LAMBDA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
STACK_DIR = os.path.dirname(LAMBDA_DIR)
sys.path.insert(0, LAMBDA_DIR)
import gate_messages  # noqa: E402
from gate_messages import DEFAULT_LANGUAGE, EN, MESSAGES, placeholders, t  # noqa: E402

sys.path.pop(0)

# Where the phrases are used: the Lambdas, the CodeBuild scripts and the buildspecs (Terraform)
SOURCES = [
    os.path.join(LAMBDA_DIR, name)
    for name in ("dev_bot.py", "dev_ops.py", "oncall_schedule.py", "gate_common.py", "hetzner_worker.py")
] + [
    os.path.join(STACK_DIR, "gate", "report.py"),
    os.path.join(STACK_DIR, "gate", "template_apply.py"),
    os.path.join(STACK_DIR, "codebuild", "github_gate.py"),
    os.path.join(STACK_DIR, "dev_worker_ops.tf"),
    os.path.join(STACK_DIR, "candidate.tf"),
]
# Keys built at run time: a prefix and the rest from a record (gate.what.<kind>, ops.image.<image>,
# ops.template.part.<part>); a template update's steps (gate_messages.template_steps, template_step_why: by step and by
# why it runs)
DYNAMIC_PREFIXES = ("gate.what.", "ops.image.", "ops.template.part.", "ops.template.step.", "template.why.")
SETTINGS = ("bucket", "state/settings.json")


def sources():
    text = ""
    for path in SOURCES:
        with open(path, encoding="utf-8") as handle:
            text += handle.read() + "\n"
    return text


class Catalogues(unittest.TestCase):
    def test_every_language_has_the_keys_of_the_default(self):
        self.assertIs(MESSAGES[DEFAULT_LANGUAGE], EN)
        for language, catalogue in MESSAGES.items():
            with self.subTest(language=language):
                self.assertEqual(sorted(catalogue), sorted(EN))

    def test_every_language_has_the_placeholders_of_the_default(self):
        for language, catalogue in MESSAGES.items():
            for key in EN:
                with self.subTest(language=language, key=key):
                    self.assertEqual(placeholders(catalogue[key]), placeholders(EN[key]))

    def test_every_entry_is_a_phrase(self):
        for language, catalogue in MESSAGES.items():
            for key, text in catalogue.items():
                with self.subTest(language=language, key=key):
                    self.assertIsInstance(text, str)
                    self.assertTrue(text.strip())
                    # Renders with every placeholder given (no stray brace)
                    text.format(**{name: "x" for name in placeholders(text)})

    def test_english_is_english(self):
        for key, text in EN.items():
            with self.subTest(key=key):
                self.assertIsNone(re.search(r"[а-яіїєґ]", text, re.I))

    def test_every_key_used_is_defined_and_every_entry_is_used(self):
        text = sources()
        used = set(re.findall(r"""\b(?:msg|t)\(\s*(?:[a-z_()]+,\s*)?f?["']([a-z][\w.-]*)["']""", text))
        used |= set(re.findall(r"""msg\(\s*["']([a-z][\w.-]*)["']\s+if""", text))
        used |= set(re.findall(r"""else\s+["']([a-z][\w.-]*\.[\w.-]+)["']""", text))
        used |= set(re.findall(r"gate_message\} ([a-z][\w.-]*)", text))
        # template-apply's causes (gate/template_apply.py, Stop(<key>, …))
        used |= set(re.findall(r"""\bStop\(\s*["']([a-z][\w.-]*)["']""", text))
        # Keys in tables (OWNER_REASONS, ECS_REASONS, the alarm maps): any quoted catalogue key in the sources
        quoted = set(re.findall(r"""["']([a-z][\w-]*\.[\w.-]+)["']""", text))
        undefined = sorted(key for key in used if key not in EN and not key.endswith("."))
        self.assertEqual(undefined, [])
        unused = sorted(
            key for key in EN if key not in used | quoted and not key.startswith(DYNAMIC_PREFIXES)
        )
        self.assertEqual(unused, [])

    def test_a_lookup(self):
        self.assertEqual(t("en", "scheduled.task", text="x"), "⏰ Scheduled task: x")
        self.assertEqual(t("uk", "scheduled.task", text="x"), "⏰ Запланована задача: x")
        # An unknown language is the default; an unknown key is a bug
        self.assertEqual(t("de", "scheduled.task", text="x"), "⏰ Scheduled task: x")
        self.assertEqual(t(None, "scheduled.task", text="x"), "⏰ Scheduled task: x")
        with self.assertRaises(KeyError):
            t("en", "no.such.key")
        # A value with braces is data, not a placeholder
        self.assertEqual(t("en", "scheduled.task", text="{x}"), "⏰ Scheduled task: {x}")

    def test_the_local_apply_message_says_what_follows_it(self):
        # template-apply stopped after the merge: after the owner's local apply the scheduler asks for the bot setup
        # and the image publish itself (oncall_schedule.py, Followups), in every language
        follows = {
            "en": "After the local apply I ask for the rest myself where it is needed: the bot setup, then the worker "
            "image publish, one request at a time.",
            "uk": "Після локального застосування решту попрошу сам, де треба: налаштування бота, потім публікацію "
            "образу воркера, по одному запиту.",
            "pl": "Po lokalnym zastosowaniu o resztę poproszę sam, gdzie trzeba: konfigurację bota, potem publikację "
            "obrazu workera, po jednej prośbie.",
        }
        self.assertEqual(set(follows), set(MESSAGES))
        for lang, sentence in follows.items():
            with self.subTest(lang=lang):
                text = t(lang, "template.not_applied", version="v1.3.0", number=5, cause="c", log="l", commands="cmd")
                self.assertTrue(text.endswith("\ncmd\n" + sentence), text)


class LanguageSources(unittest.TestCase):
    def test_the_settings_file(self):
        cases = [
            (None, "en"),
            ({}, "en"),
            ({"shared": {"timeZone": "Europe/Kyiv"}}, "en"),
            ({"shared": {"language": "uk"}}, "uk"),
            ({"shared": {"language": "en"}}, "en"),
            ({"shared": {"language": "de"}}, "en"),
            ({"shared": {"language": ["uk"]}}, "en"),
            ({"shared": "uk"}, "en"),
            # Where the lanes keep it: shared.language (scripts/dev-worker/src/utils/Settings.ts), not the top level
            ({"language": "uk"}, "en"),
            ([], "en"),
        ]
        for settings, language in cases:
            with self.subTest(settings=settings):
                self.assertEqual(gate_messages.settings_language(settings), language)

    def test_the_build_environment(self):
        self.assertEqual(gate_messages.environment_language({}), "en")
        self.assertEqual(gate_messages.environment_language({"GATE_LANGUAGE": "uk"}), "uk")
        self.assertEqual(gate_messages.environment_language({"GATE_LANGUAGE": "uk; rm -rf /"}), "en")

    def test_the_command_of_the_buildspecs(self):
        script = os.path.join(LAMBDA_DIR, "gate_messages.py")
        base = {k: v for k, v in os.environ.items() if k != "GATE_LANGUAGE"}

        def run(*args, language=None):
            env = {**base, **({"GATE_LANGUAGE": language} if language else {})}
            done = subprocess.run([sys.executable, "-I", script, *args], env=env, capture_output=True, text=True)
            return done.returncode, done.stdout.rstrip("\n")

        self.assertEqual(
            run("publish.done", "image=dev-worker", "ref=abc1234"),
            (0, "✅ Image dev-worker:latest published from main@abc1234"),
        )
        self.assertEqual(
            run("publish.done", "image=dev-worker", "ref=abc1234", language="uk"),
            (0, "✅ Образ dev-worker:latest опубліковано з main@abc1234"),
        )
        self.assertEqual(
            run("candidate.failed", "tag=dev-worker-x", "build=p:a=b", language="uk"),
            (0, "🔴 Тестовий режим не ввімкнено (кандидат dev-worker-x), лог: p:a=b"),
        )
        self.assertEqual(run()[0], 2)


class DevBotLanguage(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load("dev_bot", BOT_ENV)
        self.bot.say = mock.MagicMock(name="say")
        self.bot.config = mock.MagicMock(return_value={"chat_id": "1", "webhook_secret": "s"})
        self.state = StateBucket(self.clients["s3"])

    def language(self):
        self.bot._language_cache.clear()
        return self.bot.language()

    def test_missing_bad_and_ukrainian(self):
        self.assertEqual(self.language(), "en")
        self.state.objects[SETTINGS] = b"{not json"
        with mock.patch("builtins.print"):
            self.assertEqual(self.language(), "en")
        self.state.objects[SETTINGS] = json.dumps({"shared": {"language": "xx"}}).encode()
        self.assertEqual(self.language(), "en")
        self.state.objects[SETTINGS] = json.dumps({"shared": {"language": "uk", "timeZone": "Europe/Kyiv"}}).encode()
        self.assertEqual(self.language(), "uk")
        self.clients["s3"].get_object.side_effect = Exception("An error occurred (InternalError)")
        with mock.patch("builtins.print"):
            self.assertEqual(self.language(), "en")

    def test_read_once_per_invocation(self):
        self.state.objects[SETTINGS] = json.dumps({"shared": {"language": "uk"}}).encode()
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        self.bot.handler(update("/up"), None)
        self.bot.handler(update("/up"), None)
        self.assertEqual([call.args[0] for call in self.bot.say.call_args_list], ["🛠 Робочий воркер уже працює"] * 2)
        reads = [c.kwargs["Key"] for c in self.clients["s3"].get_object.call_args_list if c.kwargs["Key"] == SETTINGS[1]]
        self.assertEqual(len(reads), 2)
        # Changed between two updates: the next one follows it
        self.state.objects[SETTINGS] = json.dumps({"shared": {"language": "en"}}).encode()
        self.bot.handler(update("/up"), None)
        self.assertEqual(self.bot.say.call_args.args[0], "🛠 The worker is already running")

    def test_the_start_help_names_language(self):
        self.bot.handler(update("/start"), None)
        self.assertIn("/language — language", self.bot.say.call_args.args[0])

    def test_a_running_worker_gets_language_live(self):
        self.assertEqual(self.bot.valid_control({"language": "uk"}), {"language": "uk"})
        self.assertEqual(self.bot.valid_control({"language": "en", "model": "opus"}), {"language": "en", "model": "opus"})
        for value in ("de", "Ukrainian", "", None, 1, "uk" * 60):
            with self.subTest(value=value):
                self.assertIsNone(self.bot.valid_control({"language": value}))

    def test_every_gated_build_gets_the_language(self):
        self.state.objects[SETTINGS] = json.dumps({"shared": {"language": "uk"}}).encode()
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p:abcdef123"}}
        records = [
            {"kind": "tf", "id": "r"},
            {"kind": "image", "image": "dev-worker", "sha": "s"},
            {"kind": "telegram", "sha": "s"},
            {"kind": "merge", "sha": "s", "pr": 5},
            {"kind": "release", "sha": "s", "version": "1.0.0"},
            {"kind": "test", "tag": "t", "digest": "d", "lambda_digest": "l", "id": "r"},
        ]
        for record in records:
            with self.subTest(kind=record["kind"]):
                self.bot._language_cache.clear()
                self.bot.start_gated_build(record)
                build = self.clients["codebuild"].start_build.call_args.kwargs
                names = {item["name"]: item["value"] for item in build["environmentVariablesOverride"]}
                self.assertEqual(names["GATE_LANGUAGE"], "uk")

    def test_the_gate_reply_in_both_languages(self):
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p-prod-github-gate:abcdef123"}}
        for language, expected in (
            ("en", "▶️ Merging PR #5… The result will come here (CodeBuild abcdef12)"),
            ("uk", "▶️ Мерджу PR #5… Результат прийде сюди (CodeBuild abcdef12)"),
        ):
            with self.subTest(language=language):
                request_id = ("1" if language == "en" else "2") * 8 + "-1111-1111-1111-" + "1" * 12
                record = {
                    "kind": "merge",
                    "id": request_id,
                    "sha": "s",
                    "pr": 5,
                    "message_id": 7,
                    "text": "🔀 …",
                    "reply_markup": {},
                    "created_at": 2_000_000_000,
                }
                self.state.objects[("ops", f"gate/{request_id}.json")] = json.dumps(record).encode()
                self.bot.language = mock.MagicMock(return_value=language)
                self.bot.bot_api = mock.MagicMock(name="bot_api")
                query = {"id": "q", "message": {"message_id": 7, "text": "🔀 …", "chat": {"id": 1}}, "from": {"id": 2}}
                with mock.patch.object(self.bot.time, "time", return_value=2_000_000_010):
                    self.bot.gate(query, request_id, "ok")
                replies = [c.args[1]["text"] for c in self.bot.bot_api.call_args_list if c.args[0] == "sendMessage"]
                self.assertEqual(replies, [expected])


# A third chat language, for the tests only: the default catalogue with a marker, registered as gate_messages would
# register a real one (an entry of MESSAGES), with no other change
TEST_LANGUAGE = "xx"
TEST_MARKER = "[xx] "


def test_catalogue():
    return {key: TEST_MARKER + text for key, text in EN.items()}


class ThirdLanguage(unittest.TestCase):
    """A language added the way the docs say (its catalogue in MESSAGES) goes through every check unchanged."""

    def setUp(self):
        patcher = mock.patch.dict(MESSAGES, {TEST_LANGUAGE: test_catalogue()})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_parity_checks_take_it(self):
        Catalogues("test_every_language_has_the_keys_of_the_default").test_every_language_has_the_keys_of_the_default()
        Catalogues("test_every_entry_is_a_phrase").test_every_entry_is_a_phrase()
        self.assertIn(TEST_LANGUAGE, MESSAGES)

    def test_its_phrases_and_the_language_sources(self):
        self.assertEqual(t(TEST_LANGUAGE, "scheduled.task", text="x"), "[xx] ⏰ Scheduled task: x")
        self.assertTrue(gate_messages.is_language(TEST_LANGUAGE))
        self.assertEqual(gate_messages.settings_language({"shared": {"language": TEST_LANGUAGE}}), TEST_LANGUAGE)
        self.assertEqual(gate_messages.environment_language({"GATE_LANGUAGE": TEST_LANGUAGE}), TEST_LANGUAGE)
        stdout = io.StringIO()
        with mock.patch.dict(os.environ, {"GATE_LANGUAGE": TEST_LANGUAGE}), mock.patch("sys.stdout", new=stdout):
            self.assertEqual(gate_messages.main(["publish.done", "image=dev-worker", "ref=abc1234"]), 0)
        self.assertEqual(stdout.getvalue(), "[xx] ✅ Image dev-worker:latest published from main@abc1234\n")

    def test_dev_bot_takes_it_in_a_control_message_and_its_builds(self):
        bot, clients = load("dev_bot", BOT_ENV)
        self.assertEqual(bot.valid_control({"language": TEST_LANGUAGE}), {"language": TEST_LANGUAGE})
        self.assertIsNone(bot.valid_control({"language": "yy"}))
        state = StateBucket(clients["s3"])
        state.objects[SETTINGS] = json.dumps({"shared": {"language": TEST_LANGUAGE}}).encode()
        bot._language_cache.clear()
        self.assertEqual(bot.language(), TEST_LANGUAGE)
        self.assertEqual(bot.msg("scheduled.task", text="x"), "[xx] ⏰ Scheduled task: x")


def update(text):
    """A webhook event of the owner's chat (chat 1, secret s)."""
    body = {"message": {"message_id": 3, "date": 1000, "chat": {"id": 1}, "text": text}}
    return {"headers": {"X-Telegram-Bot-Api-Secret-Token": "s"}, "body": json.dumps(body), "requestContext": {}}


def green_github(path):
    """GitHub as dev-ops reads a commit's checks: one green check run of a push workflow."""
    if "/check-runs" in path:
        return {"check_runs": [{"name": "lint", "status": "completed", "conclusion": "success"}]}
    if path.startswith("/actions/runs"):
        return {"workflow_runs": [{"check_suite_id": 1, "event": "push", "path": ".github/workflows/ci.yml"}]}
    raise AssertionError(path)


def load_dev_ops(env):
    stubs = {"boto3": types.SimpleNamespace(client=lambda *_args, **_kwargs: mock.MagicMock())}
    with mock.patch.dict(sys.modules, stubs), mock.patch.dict(os.environ, env):
        sys.path.insert(0, LAMBDA_DIR)
        try:
            sys.modules.pop("dev_ops", None)
            return importlib.import_module("dev_ops")
        finally:
            sys.path.remove(LAMBDA_DIR)


class DevOpsLanguage(unittest.TestCase):
    def load(self, settings=None, state_bucket="bucket"):
        ops = load_dev_ops({**DEV_OPS_ENV, "STATE_BUCKET": state_bucket})
        if settings is None:
            ops.s3.get_object.side_effect = Exception("An error occurred (AccessDenied) when calling GetObject")
        else:
            ops.s3.get_object.side_effect = lambda Bucket, Key: {"Body": io.BytesIO(json.dumps(settings).encode())}
        return ops

    def test_the_language_of_the_settings_file(self):
        self.assertEqual(self.load().language(), "en")
        ops = self.load({"shared": {"language": "uk"}})
        self.assertEqual(ops.language(), "uk")
        ops.s3.get_object.assert_called_once_with(Bucket="bucket", Key="state/settings.json")
        # Without the bucket configured: English, nothing read
        ops = self.load({"shared": {"language": "uk"}}, state_bucket="")
        self.assertEqual(ops.language(), "en")
        ops.s3.get_object.assert_not_called()

    def test_tf_plan_gets_the_language(self):
        ops = self.load({"shared": {"language": "uk"}})
        ops.main_commit = mock.MagicMock(return_value=("c" * 40, "Subject"))
        ops.github = green_github
        ops.codebuild.start_build.return_value = {"build": {"id": "plan:run-1"}}
        self.assertEqual(
            ops.handler({"action": "plan"}, None),
            {"build_id": "plan:run-1", "run_id": "run-1", "sha": "c" * 40, "checks": "зелені (1)"},
        )
        ops.codebuild.start_build.assert_called_once_with(
            projectName="plan",
            environmentVariablesOverride=[
                {"name": "GATE_LANGUAGE", "value": "uk", "type": "PLAINTEXT"},
                {"name": "COMMIT", "value": "c" * 40, "type": "PLAINTEXT"},
            ],
        )

    def test_a_publish_request_in_both_languages(self):
        for settings, text, buttons in (
            (
                None,
                "🐳 Publish the image dev-worker:latest from main@abcdef1?\n«Subject»\nChecks: green (1).\n\n"
                "The worker takes it on the next /up. CodeBuild builds it from this commit. The button is valid for an hour.",
                ["✅ Publish", "🚫 Reject"],
            ),
            (
                {"shared": {"language": "uk"}},
                "🐳 Опублікувати образ dev-worker:latest з main@abcdef1?\n«Subject»\nПеревірки зелені (1).\n\n"
                "Воркер візьме його на наступному /up. Збере CodeBuild з цього коміту. Кнопка діє годину.",
                ["✅ Опублікувати", "🚫 Відхилити"],
            ),
        ):
            with self.subTest(settings=settings):
                ops = self.load(settings)
                ops.main_commit = mock.MagicMock(return_value=("abcdef1234", "Subject"))
                ops.github = green_github
                api = mock.MagicMock(chat_id="42")
                api.call.return_value = {"message_id": 9, "text": "t"}
                ops.telegram = mock.MagicMock(return_value=api)
                ops.handler({"action": "publish", "image": "dev-worker"}, None)
                payload = api.call.call_args.args[1]
                self.assertEqual(payload["text"], text)
                self.assertEqual([b["text"] for b in payload["reply_markup"]["inline_keyboard"][0]], buttons)

    def test_a_merge_request_in_both_languages(self):
        pr = {
            "state": "open",
            "base": {"ref": "main"},
            "head": {"sha": "a" * 40, "repo": {"full_name": "example-owner/example-project"}},
            "title": "Fix",
            "changed_files": 2,
            "additions": 3,
            "deletions": 1,
        }

        def github(path):
            if path.startswith("/pulls/5/files"):
                return [{"filename": "modules/stack/dev_bot.py"}, {"filename": "docs/x.md"}]
            if "/check-runs" in path:
                return {"check_runs": [{"name": "lint", "status": "completed", "conclusion": "success"}]}
            return pr

        for settings, expected in (
            (
                None,
                "🔀 Merge PR #5 into main (squash)?\n«Fix»\n\nCommit aaaaaaa, files: 2, +3/−1; checks: green (1).\n"
                "⚠️ Sensitive paths:\n• modules/stack/dev_bot.py\n\nDiff: "
                "https://github.com/example-owner/example-project/pull/5/files\n",
            ),
            (
                {"shared": {"language": "uk"}},
                "🔀 Змерджити PR #5 у main (squash)?\n«Fix»\n\nКоміт aaaaaaa, файлів: 2, +3/−1; перевірки зелені (1).\n"
                "⚠️ Чутливі шляхи:\n• modules/stack/dev_bot.py\n\nДиф: "
                "https://github.com/example-owner/example-project/pull/5/files\n",
            ),
        ):
            with self.subTest(settings=settings):
                ops = self.load(settings)
                ops.github = github
                ops.ask_owner = mock.MagicMock(return_value="request-id")
                ops.handler({"action": "merge", "pr": 5}, None)
                text = ops.ask_owner.call_args.args[2]
                self.assertTrue(text.startswith(expected), text)


class CodeBuildScripts(unittest.TestCase):
    """gate/report.py and codebuild/github_gate.py: the catalogue next to them (as in /tmp/gate), the language from
    GATE_LANGUAGE."""

    def load(self, folder, name, env):
        with mock.patch.dict(os.environ, env):
            sys.path[:0] = [os.path.join(STACK_DIR, folder), LAMBDA_DIR]
            try:
                sys.modules.pop(name, None)
                return importlib.import_module(name)
            finally:
                del sys.path[:2]

    def test_the_plan_report_lines(self):
        report = self.load("gate", "report", {})
        for language, expected in (
            (None, "🔴 Terraform plan of main@abcdef1 failed:\n\nError: x"),
            ("uk", "🔴 Terraform plan main@abcdef1 не вдався:\n\nError: x"),
        ):
            with self.subTest(language=language):
                env = {"SHA": "abcdef1234", **({"GATE_LANGUAGE": language} if language else {})}
                path = os.path.join(self.tmp(), "plan-log.txt")
                with open(path, "w") as handle:
                    handle.write("Error: x\n")
                with mock.patch.dict(os.environ, env), mock.patch.object(report, "say") as say:
                    if language is None:
                        os.environ.pop("GATE_LANGUAGE", None)
                    report.plan_failed(path)
                say.assert_called_once_with(expected)

    def test_the_plan_report_buttons(self):
        report = self.load("gate", "report", {})
        change = {"mode": "managed", "type": "aws_s3_bucket", "address": "aws_s3_bucket.x"}
        plan = {"resource_changes": [{**change, "change": {"actions": ["create"]}}]}
        folder = self.tmp()
        with open(os.path.join(folder, "plan.json"), "w") as handle:
            json.dump(plan, handle)
        with open(os.path.join(folder, "plan.txt"), "w") as handle:
            handle.write("plan")
        env = {"SHA": "abcdef1234", "SUBJECT": "Subject", "RUN_ID": "run", "TELEGRAM_CHAT_ID": "1", "GATE_LANGUAGE": "uk"}
        cwd = os.getcwd()
        try:
            os.chdir(folder)
            with mock.patch.dict(os.environ, env), mock.patch.object(report, "telegram"), mock.patch.object(
                report, "say", return_value={"message_id": 1}
            ) as say, mock.patch.object(report, "s3_put_json"):
                report.plan_report("plan.json")
        finally:
            os.chdir(cwd)
        text, markup = say.call_args.args[0], say.call_args.kwargs["reply_markup"]
        self.assertTrue(text.startswith("🏗 Terraform plan: main@abcdef1\n«Subject»\n+1 ~0 -0 -/+0"), text)
        self.assertTrue(text.endswith("Повний план — у файлі вище. Кнопка діє годину."), text)
        self.assertEqual([b["text"] for b in markup["inline_keyboard"][0]], ["✅ Apply", "🚫 Відхилити"])

    def test_a_gate_plan_names_the_local_apply_commands(self):
        report = self.load("gate", "report", {})
        address = "module.stack.aws_iam_policy.project_boundary"
        plan = {
            "planned_values": {"outputs": {"dev_worker_gate_addresses": {"value": [address]}}},
            "resource_changes": [
                {"mode": "managed", "type": "aws_iam_policy", "address": address, "change": {"actions": ["update"]}}
            ],
        }
        folder = self.tmp()
        with open(os.path.join(folder, "plan.json"), "w") as handle:
            json.dump(plan, handle)
        with open(os.path.join(folder, "plan.txt"), "w") as handle:
            handle.write("plan")
        # A project pinning the module from git (MODULE_DIR is path.module as the root configuration sees it), and this
        # repository's own root configuration (../modules/stack)
        layers = {
            ".terraform/modules/stack/modules/stack": "terraform/.terraform/modules/stack/modules/stack/lambda/build-layer.sh",
            "../modules/stack": "modules/stack/lambda/build-layer.sh",
        }
        expected = {
            "en": "No Apply button: your local apply is needed from the root of the project repository:\n",
            "uk": "Кнопки Apply не буде: потрібен твій локальний apply з кореня репозиторію проєкту:\n",
            "pl": "Przycisku Apply nie będzie: potrzebny twój lokalny apply z katalogu głównego repozytorium projektu:\n",
        }
        for language, phrase in expected.items():
            for module_dir, layer in layers.items():
                with self.subTest(language=language, module_dir=module_dir):
                    env = {
                        "SHA": "abcdef1234",
                        "SUBJECT": "Subject",
                        "RUN_ID": "run",
                        "TELEGRAM_CHAT_ID": "1",
                        "GATE_LANGUAGE": language,
                        "TERRAFORM_DIR": "terraform",
                        "MODULE_DIR": module_dir,
                    }
                    cwd = os.getcwd()
                    try:
                        os.chdir(folder)
                        with mock.patch.dict(os.environ, env), mock.patch.object(report, "telegram"), mock.patch.object(
                            report, "say", return_value={"message_id": 1}
                        ) as say, mock.patch.object(report, "s3_put_json") as put:
                            report.plan_report("plan.json")
                    finally:
                        os.chdir(cwd)
                    text = say.call_args.args[0]
                    # No button and no gate record: only the owner's local apply
                    self.assertNotIn("reply_markup", say.call_args.kwargs)
                    put.assert_not_called()
                    self.assertIn("🔒 ", text)
                    self.assertIn(address, text)
                    self.assertTrue(
                        text.endswith(
                            phrase
                            + "git checkout main && git pull\n"
                            + "terraform -chdir=terraform init\n"
                            + f"bash {layer}\n"
                            + "terraform -chdir=terraform plan -out=tfplan\n"
                            + "terraform -chdir=terraform apply tfplan"
                        ),
                        text,
                    )

    def test_the_github_gate_lines(self):
        gate = self.load("codebuild", "github_gate", {"GITHUB_REPO": "example-owner/example-project"})
        pr = {"state": "closed"}
        for language, expected in ((None, "🔴 PR #5: not open (closed), not merging"), ("uk", "🔴 PR #5: не відкритий (закритий), не мерджу")):
            with self.subTest(language=language):
                env = {"PR": "5", "SHA": "a" * 40, **({"GATE_LANGUAGE": language} if language else {})}
                with mock.patch.dict(os.environ, env), mock.patch.object(gate, "call", return_value=(200, pr)):
                    if language is None:
                        os.environ.pop("GATE_LANGUAGE", None)
                    with self.assertRaises(SystemExit) as stopped:
                        gate.merge("token")
                self.assertEqual(stopped.exception.code, expected)

    def tmp(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        return folder


class Packaging(unittest.TestCase):
    """Every Lambda zip with gate_common.py has gate_messages.py too; the scheduler counts it as a gate file."""

    def test_the_zips(self):
        for name in ("dev_worker.tf", "dev_worker_ops.tf", "oncall_schedule.tf"):
            with open(os.path.join(STACK_DIR, name), encoding="utf-8") as handle:
                source = handle.read()
            for block in re.findall(r'data "archive_file" "\w+" \{.*?\n\}', source, re.S):
                if "gate_common.py" in block:
                    with self.subTest(file=name):
                        self.assertIn('filename = "gate_messages.py"', block)

    def test_a_gate_path(self):
        # The gate paths of template updates (template_pins.py, shared by the scheduler, dev-ops and template-apply)
        with open(os.path.join(LAMBDA_DIR, "template_pins.py"), encoding="utf-8") as handle:
            source = handle.read()
        self.assertIn('"modules/stack/lambda/gate_messages.py"', source)
        self.assertIn('"modules/stack/lambda/template_pins.py"', source)

    def test_the_shared_pins_go_with_every_user(self):
        # The scheduler's and dev-ops' zips, and the gate bundle (template-apply)
        for name, block in (
            ("oncall_schedule.tf", 'data "archive_file" "oncall_schedule"'),
            ("dev_worker_ops.tf", 'data "archive_file" "dev_ops"'),
        ):
            with open(os.path.join(STACK_DIR, name), encoding="utf-8") as handle:
                source = handle.read()
            archive = source[source.index(block) :].split("\n}\n", 1)[0]
            with self.subTest(archive=block):
                self.assertIn('filename = "template_pins.py"', archive)
        with open(os.path.join(STACK_DIR, "dev_worker_ops.tf"), encoding="utf-8") as handle:
            self.assertIn('"template_pins.py"  = "lambda/template_pins.py"', handle.read())


if __name__ == "__main__":
    unittest.main()
