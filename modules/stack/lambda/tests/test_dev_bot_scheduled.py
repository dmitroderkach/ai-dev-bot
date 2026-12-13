"""dev-bot's scheduled tasks (docs/DEV_WORKER.md, "Scheduled tasks"): the recurrence of a series against the vectors
shared with scripts/dev-worker/src/utils/Recurrence.ts, and the minute tick with stubbed AWS clients.

Run: python3 -m unittest discover -s terraform/lambda/tests
"""

import io
import json
import os
import unittest
from datetime import datetime, timezone
from unittest import mock

from test_dev_bot_fast_lane import load_dev_bot

VECTORS = os.path.join(
    os.path.dirname(__file__), "..", "..", "..", "..", "scripts", "dev-worker", "recurrence.vectors.json"
)


def at(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class SharedVectors(unittest.TestCase):
    """The same answers as scripts/dev-worker/src/utils/Recurrence.ts for every vector (DST gaps and overlaps, month ends, zones)."""

    @classmethod
    def setUpClass(cls):
        cls.bot, _ = load_dev_bot()
        with open(VECTORS, encoding="utf-8") as handle:
            cls.vectors = json.load(handle)

    def test_next_occurrences(self):
        for case in self.vectors["next"]:
            with self.subTest(case["name"]):
                after = None
                not_before = at(case["notBefore"]) if case["notBefore"] else None
                for expected in case["expect"]:
                    got = self.bot.next_occurrence(
                        case["rule"], case["zone"], after, not_before, case["exceptions"]
                    )
                    if expected is None:
                        self.assertIsNone(got)
                        break
                    self.assertIsNotNone(got)
                    self.assertEqual(got[0], expected["date"])
                    self.assertEqual(self.bot.iso_seconds(got[1]), expected["at"])
                    after = got[0]

    def test_fire_series(self):
        for case in self.vectors["fire"]:
            with self.subTest(case["name"]):
                got = self.bot.fire_series(case["record"], at(case["now"]), case["zone"])
                expected = case["expect"]
                self.assertEqual(got["fire"], expected["fire"])
                self.assertEqual(got["changed"], expected["changed"])
                self.assertEqual(got["finished"], expected["finished"])
                self.assertEqual(got["missed"], expected["missed"])
                self.assertEqual(got["record"], expected["record"])


SERIES = {
    "id": "20261202T155500-123",
    "text": "check the open PRs",
    "createdAt": "2026-12-02T15:55:00Z",
    "state": "active",
    "repeat": {"freq": "daily", "interval": 1, "time": "09:00", "start": "2026-12-03"},
    "exceptions": [],
    "fired": 0,
    "dueAt": "2026-12-03T08:00:00Z",
    "dueDate": "2026-12-03",
    "dueZone": "Europe/Warsaw",
    "anchorAt": "2026-12-02T16:00:00Z",
}


class MinuteTick(unittest.TestCase):
    def tick(self, records, now, zone="Europe/Warsaw", language=None, put_error=None):
        bot, clients = load_dev_bot()
        s3 = clients["s3"]
        if put_error:
            s3.put_object.side_effect = put_error
        s3.list_objects_v2.return_value = {
            "Contents": [{"Key": f"state/scheduled/{name}.json"} for name in records]
        }

        def get_object(Bucket, Key):
            if Key == "state/settings.json":
                shared = {"timeZone": zone, **({"language": language} if language else {})}
                return {"Body": io.BytesIO(json.dumps({"shared": shared}).encode())}
            name = Key.rsplit("/", 1)[-1][: -len(".json")]
            return {"Body": io.BytesIO(json.dumps(records[name]).encode()), "ETag": f'"etag-{name}"'}

        s3.get_object.side_effect = get_object
        bot.forward = mock.MagicMock(name="forward")
        bot.config = mock.MagicMock(return_value={"chat_id": "42"})
        with mock.patch.object(bot.time, "time", return_value=at(now).timestamp()):
            fired = bot.due_tasks()
        return bot, s3, fired

    def test_a_due_series_is_rewritten_with_its_next_occurrence_before_it_is_sent(self):
        bot, s3, fired = self.tick({"a": SERIES}, "2026-12-03T08:00:20Z")
        self.assertEqual(fired, 1)
        put = s3.put_object.call_args.kwargs
        self.assertEqual(put["Key"], "state/scheduled/a.json")
        self.assertEqual(put["IfMatch"], '"etag-a"')
        written = json.loads(put["Body"])
        self.assertEqual(written["dueAt"], "2026-12-04T08:00:00Z")
        self.assertEqual(written["fired"], 1)
        s3.delete_object.assert_not_called()
        bot.say.assert_called_once()
        self.assertEqual(bot.say.call_args.args[0], "⏰ 🔁 Recurring task: check the open PRs")
        text = bot.forward.call_args.args[1]
        self.assertIn("recurring series 20261202T155500-123", text)
        self.assertTrue(text.endswith("check the open PRs"))
        self.assertEqual(bot.forward.call_args.args[0]["message_id"], "scheduled-20261202T155500-123-1")

    def test_a_failed_conditional_write_sends_nothing(self):
        bot, clients = load_dev_bot()
        records = {"a": SERIES}
        s3 = clients["s3"]
        s3.list_objects_v2.return_value = {"Contents": [{"Key": "state/scheduled/a.json"}]}
        s3.get_object.side_effect = lambda Bucket, Key: (
            {"Body": io.BytesIO(b"{}")}
            if Key == "state/settings.json"
            else {"Body": io.BytesIO(json.dumps(records["a"]).encode()), "ETag": '"e"'}
        )
        s3.put_object.side_effect = Exception("PreconditionFailed")
        bot.forward = mock.MagicMock(name="forward")
        with mock.patch.object(bot.time, "time", return_value=at("2026-12-03T08:00:20Z").timestamp()):
            self.assertEqual(bot.due_tasks(), 0)
        bot.forward.assert_not_called()
        bot.say.assert_not_called()

    def test_after_an_outage_one_catch_up_run_says_how_many_were_missed(self):
        bot, s3, fired = self.tick({"a": SERIES}, "2026-12-05T12:00:00Z")
        self.assertEqual(fired, 1)
        self.assertEqual(bot.say.call_args.args[0], "⏰ 🔁 Recurring task (missed occurrences: 2): check the open PRs")
        self.assertIn("2 earlier occurrence(s)", bot.forward.call_args.args[1])
        self.assertEqual(json.loads(s3.put_object.call_args.kwargs["Body"])["dueAt"], "2026-12-06T08:00:00Z")

    def test_the_last_run_of_a_series_removes_it(self):
        last = {**SERIES, "repeat": {**SERIES["repeat"], "count": 1}}
        bot, s3, fired = self.tick({"a": last}, "2026-12-03T08:00:20Z")
        self.assertEqual(fired, 1)
        s3.delete_object.assert_called_once_with(Bucket="bucket", Key="state/scheduled/a.json")
        # Only the claim over the version read before the removal: no next occurrence written
        claim = s3.put_object.call_args.kwargs
        self.assertEqual((claim["IfMatch"], "firing" in json.loads(claim["Body"])), ('"etag-a"', True))
        s3.put_object.assert_called_once()
        self.assertIn("last occurrence", bot.forward.call_args.args[1])

    def test_a_zone_change_re_times_a_series_without_running_it(self):
        bot, s3, fired = self.tick({"a": SERIES}, "2026-12-03T08:00:20Z", zone="America/New_York")
        self.assertEqual(fired, 0)
        written = json.loads(s3.put_object.call_args.kwargs["Body"])
        self.assertEqual((written["dueAt"], written["dueZone"]), ("2026-12-03T14:00:00Z", "America/New_York"))
        bot.forward.assert_not_called()

    def test_paused_series_and_fresh_drafts_are_left_alone_old_drafts_are_dropped(self):
        paused = {**SERIES, "state": "paused"}
        fresh = {
            **SERIES,
            "state": "draft",
            "createdAt": "2026-12-03T07:00:00Z",
            "announcedAt": "2026-12-03T07:00:01Z",
        }
        old = {**SERIES, "state": "draft", "createdAt": "2026-12-01T07:00:00Z"}
        bot, s3, fired = self.tick({"p": paused, "f": fresh, "o": old}, "2026-12-03T08:00:20Z")
        self.assertEqual(fired, 0)
        s3.put_object.assert_not_called()
        s3.delete_object.assert_called_once_with(Bucket="bucket", Key="state/scheduled/o.json")
        bot.forward.assert_not_called()

    def test_a_draft_the_worker_wrote_is_announced_once_through_the_fast_lane(self):
        draft = {**SERIES, "state": "draft", "createdAt": "2026-12-03T07:59:00Z"}
        announced = {**draft, "announcedAt": "2026-12-03T07:59:05Z"}
        bot, s3, fired = self.tick({"d": draft, "a": announced}, "2026-12-03T08:00:20Z")
        self.assertEqual(fired, 0)
        put = s3.put_object.call_args.kwargs
        self.assertEqual((put["Key"], put["IfMatch"]), ("state/scheduled/d.json", '"etag-d"'))
        self.assertEqual(json.loads(put["Body"])["announcedAt"], "2026-12-03T08:00:20Z")
        self.assertEqual(s3.put_object.call_count, 1)
        invoke = bot.lambda_client.invoke.call_args.kwargs
        self.assertEqual(invoke["FunctionName"], "fast-lane")
        self.assertEqual(json.loads(invoke["Payload"]), {"action": "confirm_series", "id": SERIES["id"]})
        bot.forward.assert_not_called()

    def test_a_change_the_worker_wrote_is_announced_once_and_the_series_still_runs(self):
        changed = {**SERIES, "pending": {"text": "new text", "at": "2026-12-03T07:59:00Z"}}
        announced = {**SERIES, "pending": {"text": "x", "at": "2026-12-03T07:00:00Z", "announcedAt": "2026-12-03T07:00:01Z"}}
        bot, s3, fired = self.tick({"c": changed, "a": {**announced, "dueAt": "2026-12-04T08:00:00Z"}}, "2026-12-03T08:00:20Z")
        invoke = bot.lambda_client.invoke.call_args.kwargs
        self.assertEqual(bot.lambda_client.invoke.call_count, 1)
        self.assertEqual(json.loads(invoke["Payload"]), {"action": "confirm_series", "id": SERIES["id"]})
        marks = [json.loads(c.kwargs["Body"]) for c in s3.put_object.call_args_list]
        self.assertEqual(marks[0]["pending"]["announcedAt"], "2026-12-03T08:00:20Z")
        # The due run of the unchanged series still happens in the same tick, with the old text
        self.assertEqual(fired, 1)
        self.assertEqual(marks[1]["dueAt"], "2026-12-04T08:00:00Z")
        self.assertEqual(marks[1]["pending"]["announcedAt"], "2026-12-03T08:00:20Z")
        self.assertTrue(bot.forward.call_args.args[1].endswith("check the open PRs"))

    def test_a_one_off_task_is_removed_and_sent_as_before(self):
        one_off = {
            "id": "20261202T155500-7",
            "dueAt": "2026-12-03T08:00:00Z",
            "timeZone": "Europe/Warsaw",
            "text": "remind me",
            "createdAt": "2026-12-02T15:55:00Z",
        }
        bot, s3, fired = self.tick({"t": one_off}, "2026-12-03T08:00:20Z")
        self.assertEqual(fired, 1)
        # Claimed over the version read, then removed, then sent
        claim = s3.put_object.call_args.kwargs
        self.assertEqual((claim["Key"], claim["IfMatch"]), ("state/scheduled/t.json", '"etag-t"'))
        s3.delete_object.assert_called_once_with(Bucket="bucket", Key="state/scheduled/t.json")
        self.assertEqual(bot.say.call_args.args[0], "⏰ Scheduled task: remind me")
        self.assertEqual(bot.forward.call_args.args[0]["message_id"], "scheduled-20261202T155500-7")

    def test_an_overlapping_tick_that_loses_the_claim_sends_nothing(self):
        one_off = {"id": "x", "dueAt": "2026-12-03T08:00:00Z", "text": "remind me", "createdAt": "2026-12-02T15:55:00Z"}
        last = {**SERIES, "repeat": {**SERIES["repeat"], "count": 1}}
        conflict = Exception("An error occurred (PreconditionFailed) when calling the PutObject operation")
        with mock.patch("builtins.print"):
            bot, s3, fired = self.tick({"t": one_off, "a": last}, "2026-12-03T08:00:20Z", put_error=conflict)
        self.assertEqual(fired, 0)
        s3.delete_object.assert_not_called()
        bot.say.assert_not_called()
        bot.forward.assert_not_called()

    def test_the_lines_in_the_chat_language_of_the_settings_file(self):
        bot, _s3, _fired = self.tick({"a": SERIES}, "2026-12-05T12:00:00Z", language="uk")
        self.assertEqual(bot.say.call_args.args[0], "⏰ 🔁 Регулярна задача (пропущено повторів: 2): check the open PRs")
        # Claude's note stays English (instructions for the worker, not a chat line)
        self.assertIn("2 earlier occurrence(s)", bot.forward.call_args.args[1])

    def test_owner_zone_falls_back_to_meta_and_then_the_default(self):
        bot, clients = load_dev_bot()
        clients["s3"].get_object.side_effect = lambda Bucket, Key: (
            {"Body": io.BytesIO(b'{"shared": {}}')}
            if Key == "state/settings.json"
            else {"Body": io.BytesIO(b'{"timeZone": "Asia/Tokyo"}')}
        )
        self.assertEqual(bot.owner_zone(), "Asia/Tokyo")
        clients["s3"].get_object.side_effect = lambda Bucket, Key: {"Body": io.BytesIO(b'{"shared": {"timeZone": "Mars/Base"}}')}
        self.assertEqual(bot.owner_zone(), "Europe/Warsaw")


if __name__ == "__main__":
    unittest.main()
