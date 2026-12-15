"""dev-bot's chat lines without raw errors: an alarm of alarms.tf (SNS) in plain words checked against the alarm itself,
and the failures of the candidate image check, the worker start and a gated start as gate_common.owner_reason; in
English (the default) and in Ukrainian (the owner's /language).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import io
import json
import os
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from test_dev_bot_candidate import (
    BOT_ENV,
    DIGEST,
    LAMBDA_DIGEST,
    RECORD,
    TAG,
    PreconditionFailed,
    StateBucket,
    candidate_record,
    load,
)
from test_dev_bot_fast_lane import load_dev_bot

TOPIC = "arn:aws:sns:eu-central-1:123456789012:p-prod-alarms"
ALARM_ENV = {"ALARM_TOPIC_ARN": TOPIC, "ALARM_NAME_PREFIX": "p-prod-"}
TASK_ARN = "arn:aws:ecs:eu-central-1:123456789012:task/p-prod-dev-worker/0123456789abcdef0123456789abcdef"
DESCRIPTION = "the worker: at least 5 failed external calls in 10 min"
# What a forged or raw notification may carry: never shown in the chat
RAW = "Threshold Crossed: 1 datapoint [7.0 (05/12/26 20:00:00)] was greater than the threshold (5.0) <b>x</b>"


def notification(name="p-prod-dev-worker-errors", new_state="ALARM", topic=TOPIC, changed=None, old_state=None):
    if old_state is None:
        old_state = "ALARM" if new_state == "OK" else "OK"
    message = {
        "AlarmName": name,
        "NewStateValue": new_state,
        "OldStateValue": old_state,
        "NewStateReason": RAW,
        "AlarmDescription": RAW,
    }
    if changed is not None:
        # CloudWatch's spelling: milliseconds, "+0000"
        message["StateChangeTime"] = changed.strftime("%Y-%m-%dT%H:%M:%S.") + f"{changed.microsecond // 1000:03d}+0000"
    return {"Records": [{"EventSource": "aws:sns", "Sns": {"TopicArn": topic, "Message": json.dumps(message)}}]}


class AlarmLines(unittest.TestCase):
    def setUp(self):
        with mock.patch.dict(os.environ, ALARM_ENV):
            self.bot, self.clients = load_dev_bot()
        self.bot.config = mock.MagicMock(return_value={"chat_id": "42"})
        self.bot.telegram_update = mock.MagicMock(name="telegram_update")
        self.describe = self.clients["cloudwatch"].describe_alarms
        self.markers = {}
        self.clients["s3"].put_object.side_effect = self.put_marker

    def put_marker(self, Bucket, Key, Body, **conditions):
        if conditions.get("IfNoneMatch") == "*" and Key in self.markers:
            raise PreconditionFailed("An error occurred (PreconditionFailed) when calling the PutObject operation")
        self.markers[Key] = json.loads(Body)
        return {"ETag": '"m"'}

    def alarm(
        self, state="ALARM", age=60, description=DESCRIPTION, reason_data='{"version":"1.0"}', name=None, **extra
    ):
        """The alarm as DescribeAlarms gives it; returns the time of its state change (for the notification)."""
        changed = datetime.fromtimestamp(round(time.time() - age, 3), timezone.utc)
        alarm = {
            "AlarmName": name or "p-prod-dev-worker-errors",
            "AlarmDescription": description,
            "StateValue": state,
            "StateUpdatedTimestamp": changed,
            **extra,
        }
        if reason_data is not None:
            alarm["StateReasonData"] = reason_data
        self.describe.return_value = {"MetricAlarms": [alarm]}
        return changed

    def test_an_alarm_is_one_plain_line_with_its_own_description(self):
        changed = self.alarm()
        result = self.bot.handler(notification(changed=changed), None)
        self.assertEqual(result, {"alarms": 1})
        self.bot.telegram_update.assert_not_called()
        self.describe.assert_called_once_with(AlarmNames=["p-prod-dev-worker-errors"], AlarmTypes=["MetricAlarm"])
        self.bot.say.assert_called_once_with(f"🚨 Alarm: {DESCRIPTION} (triggered)")
        self.assertNotIn("Threshold", self.bot.say.call_args.args[0])
        stamp = changed.isoformat(timespec="milliseconds")
        self.assertEqual(self.markers, {f"state/alarms/p-prod-dev-worker-errors@{stamp}": {"state": "ALARM"}})

    def test_back_to_ok_after_an_alarm(self):
        changed = self.alarm(state="OK")
        self.assertEqual(self.bot.handler(notification(new_state="OK", changed=changed, old_state="ALARM"), None), {"alarms": 1})
        self.bot.say.assert_called_once_with(f"✅ Alarm: {DESCRIPTION} (cleared)")

    def test_ok_after_insufficient_data_says_nothing(self):
        # A new alarm goes INSUFFICIENT_DATA → OK once its metric has data (after the apply of 2026-12-06): it never fired
        changed = self.alarm(state="OK")
        with mock.patch("builtins.print"):
            result = self.bot.handler(notification(new_state="OK", changed=changed, old_state="INSUFFICIENT_DATA"), None)
        self.assertEqual(result, {"alarms": 0})
        self.bot.say.assert_not_called()
        self.assertEqual(self.markers, {})
        # Nor without OldStateValue (nothing proves it fired)
        message = json.loads(notification(new_state="OK", changed=changed)["Records"][0]["Sns"]["Message"])
        del message["OldStateValue"]
        event = {"Records": [{"EventSource": "aws:sns", "Sns": {"TopicArn": TOPIC, "Message": json.dumps(message)}}]}
        with mock.patch("builtins.print"):
            self.assertEqual(self.bot.handler(event, None), {"alarms": 0})
        self.bot.say.assert_not_called()

    def test_an_alarm_after_insufficient_data_is_said(self):
        changed = self.alarm()
        result = self.bot.handler(notification(changed=changed, old_state="INSUFFICIENT_DATA"), None)
        self.assertEqual(result, {"alarms": 1})

    def test_the_alarms_of_the_module_in_the_chat_language(self):
        cases = [
            (
                "p-prod-worker-errors",
                {"Metrics": [{"Id": "errors", "Period": 600}], "Threshold": 5.0},
                "🚨 Alarm: the worker: at least 5 failed external calls in 10 min (triggered)",
                "🚨 Аларм: робочий воркер: щонайменше 5 збоїв зовнішніх викликів за 10 хв (спрацював)",
            ),
            (
                "p-prod-fast-lane-errors",
                {"Metrics": [{"Id": "errors", "Period": 600}], "Threshold": 5.0},
                "🚨 Alarm: the fast lane: at least 5 failed external calls in 10 min (triggered)",
                "🚨 Аларм: швидка лінія: щонайменше 5 збоїв зовнішніх викликів за 10 хв (спрацював)",
            ),
            (
                # Without the Hetzner backend: no Hetzner in the words
                "p-prod-dev-bot-lambda-errors",
                {"Period": 600, "Threshold": 1.0},
                "🚨 Alarm: dev-bot (the Telegram webhook, the gate's buttons, the schedule) fails or runs out of time (triggered)",
                "🚨 Аларм: dev-bot (вебхук Telegram, кнопки гейта, розклад) падає або не вкладається в час (спрацював)",
            ),
            (
                "p-prod-dev-ops-lambda-errors",
                {"Period": 600, "Threshold": 1.0},
                "🚨 Alarm: dev-ops (the worker's gate requests) fails or runs out of time (triggered)",
                "🚨 Аларм: dev-ops (запити гейта від воркера) падає або не вкладається в час (спрацював)",
            ),
        ]
        for name, extra, english, ukrainian in cases:
            for language, expected in (("en", english), ("uk", ukrainian)):
                with self.subTest(name=name, language=language):
                    self.bot.say.reset_mock()
                    self.markers.clear()
                    self.bot.language = mock.MagicMock(return_value=language)
                    changed = self.alarm(name=name, description="English description in AWS", **extra)
                    self.bot.handler(notification(name=name, changed=changed), None)
                    self.bot.say.assert_called_once_with(expected)

    def test_in_ukrainian(self):
        self.bot.language = mock.MagicMock(return_value="uk")
        changed = self.alarm(state="OK")
        self.bot.handler(notification(new_state="OK", changed=changed), None)
        self.bot.say.assert_called_once_with(f"✅ Аларм: {DESCRIPTION} (минув)")

    def test_a_replayed_notification_says_nothing(self):
        changed = self.alarm()
        self.assertEqual(self.bot.handler(notification(changed=changed), None), {"alarms": 1})
        with mock.patch("builtins.print"):
            self.assertEqual(self.bot.handler(notification(changed=changed), None), {"alarms": 0})
        self.bot.say.assert_called_once()

    def test_the_marker_is_written_before_the_line_and_a_failed_marker_says_nothing(self):
        changed = self.alarm()
        self.clients["s3"].put_object.side_effect = Exception("An error occurred (InternalError)")
        with mock.patch("builtins.print"):
            self.assertEqual(self.bot.handler(notification(changed=changed), None), {"alarms": 0})
        self.bot.say.assert_not_called()

    def test_what_is_not_this_projects_current_alarm_is_never_said(self):
        cases = {
            "another topic": ({"topic": "arn:aws:sns:eu-central-1:1:other-alarms"}, {}, 0),
            "another project's alarm": ({"name": "other-prod-dev-worker-errors"}, {}, 0),
            "insufficient data": ({"new_state": "INSUFFICIENT_DATA"}, {}, 0),
            "the alarm is in another state now": ({}, {"state": "OK"}, 0),
            "an old state change": ({}, {"age": 2 * 3600}, 0),
            "no StateChangeTime": ({}, {}, None),
            "an earlier state change": ({}, {}, -1),
            "a later state change": ({}, {}, 0.001),
            "set without an evaluation (no StateReasonData)": ({}, {"reason_data": None}, 0),
            "an empty StateReasonData": ({}, {"reason_data": ""}, 0),
        }
        for name, (event, alarm, shift) in cases.items():
            with self.subTest(name):
                self.bot.say.reset_mock()
                self.markers.clear()
                changed = self.alarm(**alarm)
                at = None if shift is None else changed + timedelta(seconds=shift)
                with mock.patch("builtins.print"):
                    self.assertEqual(self.bot.handler(notification(changed=at, **event), None), {"alarms": 0})
                self.bot.say.assert_not_called()
                self.assertEqual(self.markers, {})

    def test_an_unknown_alarm_or_a_failed_check_says_nothing_and_does_not_raise(self):
        self.describe.return_value = {"MetricAlarms": []}
        changed = datetime.now(timezone.utc)
        self.assertEqual(self.bot.handler(notification(changed=changed), None), {"alarms": 0})
        self.describe.side_effect = Exception("An error occurred (AccessDenied) when calling DescribeAlarms")
        self.assertEqual(self.bot.handler(notification(changed=changed), None), {"alarms": 0})
        self.bot.say.assert_not_called()

    def test_without_the_alarm_topic_configured_nothing_is_said(self):
        bot, clients = load_dev_bot()
        bot.config = mock.MagicMock(return_value={"chat_id": "42"})
        self.assertEqual(bot.handler(notification(), None), {"alarms": 0})
        clients["cloudwatch"].describe_alarms.assert_not_called()
        bot.say.assert_not_called()


# Raw errors as AWS gives them: an ARN, an SDK diagnostic, a request id
DENIED = Exception(
    "An error occurred (AccessDeniedException) when calling the DescribeImages operation: User: "
    "arn:aws:sts::123456789012:assumed-role/p-prod-dev-bot-role/p-prod-dev-bot is not authorized"
)
DIAGNOSTIC = Exception("[ede_diagnostic] result_type=user request_id=7f1c")
THROTTLED = Exception("An error occurred (ThrottlingException) when calling the StartBuild operation: Rate exceeded")
BUSY = Exception(
    "An error occurred (AccountLimitExceededException) when calling the StartBuild operation: Concurrent build limit "
    "exceeded. This build project has a limit of 1 concurrent build(s)."
)


class ErrorLines(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load("dev_bot", BOT_ENV)
        self.bot.say = mock.MagicMock(name="say")
        self.bot.bot_api = mock.MagicMock(name="bot_api")
        self.bot.config = mock.MagicMock(return_value={"chat_id": "1", "webhook_secret": "s"})
        self.state = StateBucket(self.clients["s3"])
        self.bot._candidate_cache.clear()

    def assertPlain(self, text, raw):
        self.assertNotIn(str(raw), text)
        for fragment in ("arn:", "ede_diagnostic", "An error occurred", "Exception"):
            self.assertNotIn(fragment, text)

    def test_a_failed_candidate_image_check(self):
        self.state.objects[RECORD] = json.dumps(candidate_record()).encode()
        self.clients["ecr"].describe_images.side_effect = DENIED
        with mock.patch("builtins.print") as printed:
            self.assertFalse(self.bot.start_worker(100))
        said = self.bot.say.call_args.args[0]
        self.assertEqual(said, "🔴 Could not check the candidate image: no access (details in the logs)")
        self.assertPlain(said, DENIED)
        self.assertTrue(any("not authorized" in str(call.args[0]) for call in printed.call_args_list))
        self.clients["ecs"].run_task.assert_not_called()

    def test_a_failed_worker_start(self):
        self.clients["ecs"].run_task.side_effect = DIAGNOSTIC
        with mock.patch("builtins.print") as printed:
            self.assertFalse(self.bot.start_worker(100))
        said = self.bot.say.call_args.args[0]
        self.assertEqual(said, "🔴 Could not start the worker: internal error (details in the logs)")
        self.assertPlain(said, DIAGNOSTIC)
        self.assertTrue(any("ede_diagnostic" in str(call.args[0]) for call in printed.call_args_list))

    def test_a_failed_worker_start_in_ukrainian(self):
        self.bot.language = mock.MagicMock(return_value="uk")
        self.clients["ecs"].run_task.side_effect = DENIED
        with mock.patch("builtins.print"):
            self.assertFalse(self.bot.start_worker(100))
        self.assertEqual(
            self.bot.say.call_args.args[0], "🔴 Не вдалося підняти робочий воркер: немає доступу (деталі в логах)"
        )

    def test_a_failed_gated_start(self):
        request = {
            "kind": "test",
            "id": "11111111-1111-1111-1111-111111111111",
            "sha": DIGEST,
            "message_id": 7,
            "text": "🧪 …",
            "reply_markup": {},
            "created_at": int(time.time()),
            "tag": TAG,
            "digest": DIGEST,
            "lambda_digest": LAMBDA_DIGEST,
        }
        self.state.objects[("ops", f"gate/{request['id']}.json")] = json.dumps(request).encode()
        query = {"id": "q", "message": {"message_id": 7, "text": "🧪 …", "chat": {"id": 1}}, "from": {"id": 2}}
        self.clients["codebuild"].start_build.side_effect = THROTTLED
        with mock.patch("builtins.print") as printed:
            result = self.bot.gate(query, request["id"], "ok")
        self.assertEqual(result["body"], "start failed")
        replies = [c.args[1] for c in self.bot.bot_api.call_args_list if c.args[0] == "sendMessage"]
        self.assertEqual(replies[-1]["text"], "🔴 Could not start: too many requests, a limit (details in the logs)")
        self.assertEqual(replies[-1]["reply_parameters"], {"message_id": 7, "allow_sending_without_reply": True})
        self.assertPlain(replies[-1]["text"], THROTTLED)
        self.assertTrue(any("Rate exceeded" in str(call.args[0]) for call in printed.call_args_list))
        # The decision is written once before the start
        self.assertIn(("ops", f"gate/{request['id']}.decision.json"), self.state.objects)


    def gate_request(self):
        request_id = "22222222-2222-2222-2222-222222222222"
        keyboard = {"inline_keyboard": [[{"text": "✅", "callback_data": f"g:{request_id}:ok"}]]}
        request = {
            "kind": "merge",
            "id": request_id,
            "sha": "a" * 40,
            "pr": 44,
            "message_id": 7,
            "text": "🔀 …",
            "reply_markup": keyboard,
            "created_at": int(time.time()),
        }
        self.state.objects[("ops", f"gate/{request['id']}.json")] = json.dumps(request).encode()
        query = {
            "id": "q",
            "message": {"message_id": 7, "text": "🔀 …", "chat": {"id": 1}, "reply_markup": keyboard},
            "from": {"id": 2},
        }
        return request, query, keyboard

    def test_a_busy_gate_build_waits_a_little_then_starts(self):
        # Two merges approved in a row: github-gate runs one build at a time
        request, query, _keyboard = self.gate_request()
        self.clients["codebuild"].start_build.side_effect = [BUSY, {"build": {"id": "github-gate:abcdef12"}}]
        with mock.patch.object(self.bot.time, "sleep") as sleep, mock.patch("builtins.print"):
            result = self.bot.gate(query, request["id"], "ok")
        self.assertEqual(result["body"], "started")
        sleep.assert_called_once_with(self.bot.GATE_BUSY_WAIT_SECONDS)

    def test_a_gate_build_still_busy_asks_for_the_request_again(self):
        request, query, _keyboard = self.gate_request()
        self.clients["codebuild"].start_build.side_effect = BUSY
        with mock.patch.object(self.bot.time, "sleep"), mock.patch("builtins.print"):
            result = self.bot.gate(query, request["id"], "ok")
        self.assertEqual(result["body"], "busy")
        self.assertEqual(self.clients["codebuild"].start_build.call_count, self.bot.GATE_BUSY_RETRIES + 1)
        calls = [(c.args[0], c.args[1]) for c in self.bot.bot_api.call_args_list]
        replies = [body["text"] for method, body in calls if method == "sendMessage"]
        self.assertEqual(
            replies[-1],
            "⏳ Another gate action is still running (they run one at a time), nothing was started: ask the worker for "
            "this request again in a minute.",
        )
        # The buttons are gone and the decision stays: the same message cannot start anything later
        markups = [body["reply_markup"] for method, body in calls if method == "editMessageReplyMarkup"]
        self.assertEqual(markups, [{"inline_keyboard": []}])
        self.assertIn(("ops", f"gate/{request['id']}.decision.json"), self.state.objects)
        # Pressed again: Telegram's message now carries edit_date (its buttons were removed), so nothing starts
        again = {**query, "message": {**query["message"], "edit_date": int(time.time())}}
        with mock.patch.object(self.bot.time, "sleep"), mock.patch("builtins.print"):
            self.assertEqual(self.bot.gate(again, request["id"], "ok")["body"], "refused")
        self.assertEqual(self.clients["codebuild"].start_build.call_count, self.bot.GATE_BUSY_RETRIES + 1)


class EcsLines(unittest.TestCase):
    """ECS's own text of a failed start (RunTask failures) or an unexpected stop (stoppedReason, stopCode, a container's
    reason) is never said: a plain-words reason, the raw text in the log."""

    def setUp(self):
        self.bot, self.clients = load("dev_bot", BOT_ENV)
        self.bot.say = mock.MagicMock(name="say")
        self.bot.config = mock.MagicMock(return_value={"chat_id": "1", "webhook_secret": "s"})
        self.state = StateBucket(self.clients["s3"])
        self.bot._candidate_cache.clear()

    def test_run_task_failures(self):
        cases = {
            "RESOURCE:MEMORY": "no free capacity",
            "RESOURCE:CPU": "no free capacity",
            "Capacity is unavailable at this time. Please try again later": "no free capacity",
            "MISSING": "internal error (details in the logs)",
        }
        for reason, plain in cases.items():
            with self.subTest(reason):
                self.clients["ecs"].run_task.return_value = {
                    "tasks": [],
                    "failures": [{"arn": "arn:aws:ecs:eu-central-1:1:container-instance/x", "reason": reason}],
                }
                with mock.patch("builtins.print") as printed:
                    self.assertFalse(self.bot.start_worker(100))
                said = self.bot.say.call_args.args[0]
                self.assertTrue(said.startswith("🔴 Could not start the worker: "), said)
                self.assertIn(plain, said)
                self.assertNotIn(reason, said)
                self.assertNotIn("arn:", said)
                self.assertTrue(any(reason in str(call.args[0]) for call in printed.call_args_list))

    def test_no_task_and_no_failure(self):
        self.clients["ecs"].run_task.return_value = {"tasks": [], "failures": []}
        with mock.patch("builtins.print"):
            self.assertFalse(self.bot.start_worker(100))
        self.assertEqual(self.bot.say.call_args.args[0], "🔴 Could not start the worker: internal error (details in the logs)")

    def stopped(self, exit_code=1, event_detail=None, **detail):
        """The task as ECS describes it (detail); the event names it only (plus whatever event_detail forges)."""
        container = {"name": "dev-worker", "exitCode": exit_code}
        if "container_reason" in detail:
            container["reason"] = detail.pop("container_reason")
        self.clients["ecs"].describe_tasks.return_value = {
            "tasks": [{"taskArn": TASK_ARN, "lastStatus": "STOPPED", "containers": [container], **detail}]
        }
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.mark_stopped = mock.MagicMock()
        self.bot.start_pending = mock.MagicMock()
        self.bot.last_save_time = mock.MagicMock(return_value="2026-12-05 20:00 UTC")
        event = {"source": "aws.ecs", "detail": {"taskArn": TASK_ARN, "lastStatus": "STOPPED", **(event_detail or {})}}
        with mock.patch("builtins.print") as printed:
            self.bot.task_stopped(event)
        said = self.bot.say.call_args.args[0] if self.bot.say.called else None
        return said, " ".join(str(call.args[0]) for call in printed.call_args_list)

    def test_unexpected_stops(self):
        cases = [
            ({"stoppedReason": "Essential container in task exited", "stopCode": "EssentialContainerExited"}, "with an error"),
            (
                {
                    "stoppedReason": "Essential container in task exited",
                    "container_reason": "OutOfMemoryError: Container killed due to memory usage",
                },
                "ran out of memory",
            ),
            (
                {
                    "stoppedReason": "CannotPullContainerError: pull image manifest has been retried 5 time(s): "
                    "failed to resolve ref 123.dkr.ecr.eu-central-1.amazonaws.com/p-prod-dev-worker:latest: not found",
                    "stopCode": "TaskFailedToStart",
                },
                "image could not be downloaded",
            ),
            (
                {
                    "stoppedReason": "ResourceInitializationError: unable to pull secrets or registry auth: "
                    "execution resource retrieval failed",
                    "stopCode": "TaskFailedToStart",
                },
                "its secrets",
            ),
            ({"stoppedReason": "Task stopped by user", "stopCode": "UserInitiated"}, "by hand"),
            ({"stoppedReason": "/down from Telegram", "stopCode": "UserInitiated"}, "after /down"),
            ({"stoppedReason": "Your Spot Task was interrupted.", "stopCode": "SpotInterruption"}, "took back"),
            (
                {"stoppedReason": "Scaling activity initiated by (deployment ecs-svc/123)"},
                "ECS scheduler",
            ),
            ({"stoppedReason": "Task is being retired: maintenance"}, "maintenance"),
            ({"stoppedReason": "[ede_diagnostic] something new"}, "internal error (details in the logs)"),
            ({}, "ECS gave no reason"),
        ]
        for detail, plain in cases:
            raw = detail.get("container_reason") or detail.get("stoppedReason") or ""
            with self.subTest(raw or "no reason"):
                said, logged = self.stopped(exit_code=137, **dict(detail))
                self.assertTrue(said.startswith("🔴 The worker stopped unexpectedly (exit code 137): "), said)
                self.assertIn(plain, said)
                self.assertIn("2026-12-05 20:00 UTC", said)
                if raw:
                    self.assertNotIn(raw, said)
                    self.assertIn(raw, logged)
                for fragment in ("Error", "arn:", "ede_diagnostic", "dkr.ecr"):
                    self.assertNotIn(fragment, said)

    def test_a_reported_exit_is_not_an_unexpected_stop(self):
        said, _ = self.stopped(exit_code=10, stoppedReason="Essential container in task exited")
        self.assertEqual(said, "😴 The worker has stopped")
        self.clients["ecs"].describe_tasks.assert_called_once_with(cluster=BOT_ENV["CLUSTER_ARN"], tasks=[TASK_ARN])

    def test_only_a_numeric_exit_code_is_said(self):
        for code in ("<b>137</b> https://evil.example", 1.5, True, None, {"x": 1}):
            with self.subTest(code=code):
                self.bot.say.reset_mock()
                said, _ = self.stopped(exit_code=code, stoppedReason="Essential container in task exited")
                self.assertTrue(said.startswith("🔴 The worker stopped unexpectedly: "), said)
                self.assertNotIn("exit code", said)
                self.assertNotIn("evil", said)

    def test_the_event_only_names_the_task_what_is_said_comes_from_ecs(self):
        forged = {
            "containers": [{"name": "dev-worker", "exitCode": "<a href='https://evil.example'>1</a>", "reason": RAW}],
            "stoppedReason": RAW,
        }
        said, _ = self.stopped(exit_code=137, event_detail=forged, stoppedReason="Task stopped by user")
        self.assertEqual(
            said,
            "🔴 The worker stopped unexpectedly (exit code 137): the task was stopped by hand outside the bot (details in "
            "the logs). Context of the last save: 2026-12-05 20:00 UTC",
        )

    def test_an_unexpected_stop_in_ukrainian(self):
        self.bot.language = mock.MagicMock(return_value="uk")
        said, _ = self.stopped(exit_code=137, stoppedReason="Task stopped by user")
        self.assertEqual(
            said,
            "🔴 Робочий воркер несподівано зупинився (код виходу 137): таск зупинили вручну поза ботом (деталі в логах). "
            "Контекст останнього збереження: 2026-12-05 20:00 UTC",
        )

    def test_an_event_that_names_no_stopped_task_of_the_cluster_does_nothing(self):
        cases = {
            "no task ARN": ({"lastStatus": "STOPPED"}, None),
            "not a task ARN": ({"lastStatus": "STOPPED", "taskArn": "https://evil.example"}, None),
            "ECS does not know it": ({"lastStatus": "STOPPED", "taskArn": TASK_ARN}, {"tasks": []}),
            "still running": (
                {"lastStatus": "STOPPED", "taskArn": TASK_ARN},
                {"tasks": [{"taskArn": TASK_ARN, "lastStatus": "RUNNING"}]},
            ),
        }
        for name, (detail, described) in cases.items():
            with self.subTest(name):
                self.clients["ecs"].describe_tasks.reset_mock()
                self.clients["ecs"].describe_tasks.return_value = described
                self.bot.mark_stopped = mock.MagicMock()
                self.bot.start_pending = mock.MagicMock()
                with mock.patch("builtins.print"):
                    result = self.bot.handler({"source": "aws.ecs", "detail": detail}, None)
                self.assertEqual(result["body"], "not stopped")
                self.bot.say.assert_not_called()
                self.bot.mark_stopped.assert_not_called()
                self.bot.start_pending.assert_not_called()
                if described is None:
                    self.clients["ecs"].describe_tasks.assert_not_called()


class GateDecisionOnce(unittest.TestCase):
    """A second press finds the decision written (If-None-Match: * fails with 412): nothing starts."""

    def test_a_second_press_is_already_decided(self):
        bot, clients = load("dev_bot", BOT_ENV)
        bot.bot_api = mock.MagicMock(name="bot_api")
        bot.config = mock.MagicMock(return_value={"chat_id": "1"})
        state = StateBucket(clients["s3"])
        request = {"kind": "tf", "id": "2" * 8 + "-2222-2222-2222-" + "2" * 12, "message_id": 7, "text": "plan"}
        request["created_at"] = int(time.time())
        state.objects[("ops", f"gate/{request['id']}.json")] = json.dumps(request).encode()

        class PreconditionFailed(Exception):
            response = {"Error": {"Code": "PreconditionFailed"}, "ResponseMetadata": {"HTTPStatusCode": 412}}

        clients["s3"].put_object.side_effect = PreconditionFailed("An error occurred (PreconditionFailed)")
        query = {"id": "q", "message": {"message_id": 7, "text": "plan", "chat": {"id": 1}}}
        self.assertEqual(bot.gate(query, request["id"], "ok")["body"], "decided")
        clients["codebuild"].start_build.assert_not_called()
        bot.bot_api.assert_called_once_with("answerCallbackQuery", {"callback_query_id": "q", "text": "Already decided"})


if __name__ == "__main__":
    unittest.main()
