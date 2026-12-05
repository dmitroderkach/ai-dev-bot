"""dev-bot's chat lines without raw errors: an alarm of alarms.tf (SNS) in plain words checked against the alarm itself,
and the failures of the candidate image check, the worker start and a gated start as gate_common.owner_reason.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import io
import json
import os
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

from test_dev_bot_candidate import BOT_ENV, DIGEST, LAMBDA_DIGEST, RECORD, TAG, StateBucket, candidate_record, load
from test_dev_bot_fast_lane import load_dev_bot

TOPIC = "arn:aws:sns:eu-central-1:123456789012:p-prod-alarms"
ALARM_ENV = {"ALARM_TOPIC_ARN": TOPIC, "ALARM_NAME_PREFIX": "p-prod-"}
DESCRIPTION = "робочий воркер: щонайменше 5 збоїв зовнішніх викликів за 10 хв"
# What a forged or raw notification may carry: never shown in the chat
RAW = "Threshold Crossed: 1 datapoint [7.0 (05/12/26 20:00:00)] was greater than the threshold (5.0) <b>x</b>"


def notification(name="p-prod-dev-worker-errors", new_state="ALARM", topic=TOPIC):
    message = {"AlarmName": name, "NewStateValue": new_state, "NewStateReason": RAW, "AlarmDescription": RAW}
    return {"Records": [{"EventSource": "aws:sns", "Sns": {"TopicArn": topic, "Message": json.dumps(message)}}]}


class AlarmLines(unittest.TestCase):
    def setUp(self):
        with mock.patch.dict(os.environ, ALARM_ENV):
            self.bot, self.clients = load_dev_bot()
        self.bot.config = mock.MagicMock(return_value={"chat_id": "42"})
        self.bot.telegram_update = mock.MagicMock(name="telegram_update")
        self.describe = self.clients["cloudwatch"].describe_alarms

    def alarm(self, state="ALARM", age=60, description=DESCRIPTION):
        self.describe.return_value = {
            "MetricAlarms": [
                {
                    "AlarmName": "p-prod-dev-worker-errors",
                    "AlarmDescription": description,
                    "StateValue": state,
                    "StateUpdatedTimestamp": datetime.fromtimestamp(time.time() - age, timezone.utc),
                }
            ]
        }

    def test_an_alarm_is_one_plain_line_with_its_own_description(self):
        self.alarm()
        result = self.bot.handler(notification(), None)
        self.assertEqual(result, {"alarms": 1})
        self.bot.telegram_update.assert_not_called()
        self.describe.assert_called_once_with(AlarmNames=["p-prod-dev-worker-errors"], AlarmTypes=["MetricAlarm"])
        self.bot.say.assert_called_once_with(f"🚨 Аларм: {DESCRIPTION} (спрацював)")
        self.assertNotIn("Threshold", self.bot.say.call_args.args[0])

    def test_back_to_ok(self):
        self.alarm(state="OK")
        self.bot.handler(notification(new_state="OK"), None)
        self.bot.say.assert_called_once_with(f"✅ Аларм: {DESCRIPTION} (минув)")

    def test_what_is_not_this_projects_current_alarm_is_never_said(self):
        cases = {
            "another topic": (notification(topic="arn:aws:sns:eu-central-1:1:other-alarms"), {}),
            "another project's alarm": (notification(name="other-prod-dev-worker-errors"), {}),
            "insufficient data": (notification(new_state="INSUFFICIENT_DATA"), {}),
            "the alarm is in another state now": (notification(), {"state": "OK"}),
            "an old state change": (notification(), {"age": 2 * 3600}),
        }
        for name, (event, alarm) in cases.items():
            with self.subTest(name):
                self.bot.say.reset_mock()
                self.alarm(**alarm)
                self.assertEqual(self.bot.handler(event, None), {"alarms": 0})
                self.bot.say.assert_not_called()

    def test_an_unknown_alarm_or_a_failed_check_says_nothing_and_does_not_raise(self):
        self.describe.return_value = {"MetricAlarms": []}
        self.assertEqual(self.bot.handler(notification(), None), {"alarms": 0})
        self.describe.side_effect = Exception("An error occurred (AccessDenied) when calling DescribeAlarms")
        self.assertEqual(self.bot.handler(notification(), None), {"alarms": 0})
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
        self.assertEqual(said, "🔴 Не вдалося перевірити образ кандидата: немає доступу (деталі в логах)")
        self.assertPlain(said, DENIED)
        self.assertTrue(any("not authorized" in str(call.args[0]) for call in printed.call_args_list))
        self.clients["ecs"].run_task.assert_not_called()

    def test_a_failed_worker_start(self):
        self.clients["ecs"].run_task.side_effect = DIAGNOSTIC
        with mock.patch("builtins.print") as printed:
            self.assertFalse(self.bot.start_worker(100))
        said = self.bot.say.call_args.args[0]
        self.assertEqual(said, "🔴 Не вдалося підняти робочий воркер: внутрішня помилка (деталі в логах)")
        self.assertPlain(said, DIAGNOSTIC)
        self.assertTrue(any("ede_diagnostic" in str(call.args[0]) for call in printed.call_args_list))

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
        self.assertEqual(replies[-1]["text"], "🔴 Не вдалося запустити: забагато запитів, ліміт (деталі в логах)")
        self.assertEqual(replies[-1]["reply_parameters"], {"message_id": 7, "allow_sending_without_reply": True})
        self.assertPlain(replies[-1]["text"], THROTTLED)
        self.assertTrue(any("Rate exceeded" in str(call.args[0]) for call in printed.call_args_list))
        # The decision is written once before the start
        self.assertIn(("ops", f"gate/{request['id']}.decision.json"), self.state.objects)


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
        bot.bot_api.assert_called_once_with("answerCallbackQuery", {"callback_query_id": "q", "text": "Вже вирішено"})


if __name__ == "__main__":
    unittest.main()
