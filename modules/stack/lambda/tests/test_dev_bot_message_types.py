"""dev-bot's text of Telegram messages without `text` (text_of): a checklist, a poll, a location or venue, a contact and
a dice roll reach the fast lane as text, also as the replied-to message; anything else is refused with its keys logged.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import json
import unittest
from unittest import mock

from test_dev_bot_fast_lane import load_dev_bot

CHECKLIST = {
    "title": "Перед релізом",
    "tasks": [
        {"id": 1, "text": "CHANGELOG", "completed_by_user": {"id": 2}, "completion_date": 1764960000},
        {"id": 2, "text": "Тег v1.0.0"},
        {"id": 3, "text": "Локальний apply", "completion_date": 0},
    ],
}
CHECKLIST_TEXT = "📋 Checklist: Перед релізом\n- [x] CHANGELOG\n- [ ] Тег v1.0.0\n- [ ] Локальний apply"


def update(**fields):
    return {"message_id": 7, "date": 1000, "chat": {"id": 42}, **fields}


class TextOf(unittest.TestCase):
    def setUp(self):
        self.bot, _ = load_dev_bot()

    def test_text_and_caption_come_first(self):
        self.assertEqual(self.bot.text_of(update(text="привіт", checklist=CHECKLIST)), "привіт")
        self.assertEqual(self.bot.text_of(update(caption="підпис")), "підпис")

    def test_checklist(self):
        self.assertEqual(self.bot.text_of(update(checklist=CHECKLIST)), CHECKLIST_TEXT)

    def test_poll(self):
        poll = {"question": "Коли реліз?", "options": [{"text": "Сьогодні"}, {"text": "Завтра"}], "type": "regular"}
        self.assertEqual(self.bot.text_of(update(poll=poll)), "📊 Poll: Коли реліз?\n- Сьогодні\n- Завтра")
        self.assertTrue(self.bot.text_of(update(poll={**poll, "type": "quiz"})).startswith("📊 Quiz: "))

    def test_location_and_venue(self):
        location = {"latitude": 52.2297, "longitude": 21.0122}
        self.assertEqual(self.bot.text_of(update(location=location)), "📍 Location: 52.2297, 21.0122")
        venue = {"location": location, "title": "Офіс", "address": "Marszałkowska 1"}
        # A venue message carries its location too: the venue wins
        self.assertEqual(
            self.bot.text_of(update(location=location, venue=venue)),
            "📍 Venue: Офіс, Marszałkowska 1 (52.2297, 21.0122)",
        )

    def test_contact(self):
        contact = {"first_name": "Дмитро", "last_name": "Деркач", "phone_number": "+48123456789", "user_id": 1}
        self.assertEqual(self.bot.text_of(update(contact=contact)), "👤 Contact: Дмитро Деркач, +48123456789")

    def test_dice(self):
        self.assertEqual(self.bot.text_of(update(dice={"emoji": "🎯", "value": 6})), "🎲 Dice: 🎯 6")

    def test_anything_else_is_empty(self):
        self.assertEqual(self.bot.text_of(update(sticker={"file_id": "x"})), "")


class Webhook(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load_dev_bot()
        self.bot.config = mock.MagicMock(return_value={"chat_id": "42", "webhook_secret": "s"})
        self.bot.worker_tasks = mock.MagicMock(return_value=[])

    def post(self, message):
        event = {"headers": {"X-Telegram-Bot-Api-Secret-Token": "s"}, "body": json.dumps({"message": message})}
        return self.bot.telegram_update(event)

    def queued(self):
        return json.loads(self.clients["sqs"].send_message.call_args.kwargs["MessageBody"])

    def test_a_checklist_reaches_the_fast_lane_as_text(self):
        self.post(update(checklist=CHECKLIST))
        self.assertEqual(self.clients["sqs"].send_message.call_args.kwargs["QueueUrl"], "fast-lane-queue")
        self.assertEqual(self.queued()["text"], CHECKLIST_TEXT)
        self.bot.say.assert_not_called()

    def test_a_reply_to_a_checklist_carries_it(self):
        self.post(update(text="зроби це", reply_to_message=update(message_id=5, checklist=CHECKLIST)))
        body = self.queued()
        self.assertEqual(body["text"], "зроби це")
        self.assertEqual(body["reply_to"]["text"], CHECKLIST_TEXT)
        self.assertEqual(body["reply_to"]["message_id"], 5)

    def test_a_reply_to_a_poll_carries_it(self):
        poll = {"question": "Так чи ні?", "options": [{"text": "Так"}, {"text": "Ні"}]}
        self.post(update(text="?", reply_to_message=update(message_id=5, poll=poll)))
        self.assertEqual(self.queued()["reply_to"]["text"], "📊 Poll: Так чи ні?\n- Так\n- Ні")

    def test_a_checklist_titled_like_a_command_is_no_command(self):
        self.bot.up = mock.MagicMock()
        self.post(update(checklist={"title": "/up", "tasks": []}))
        self.bot.up.assert_not_called()
        self.assertEqual(self.queued()["text"], "📋 Checklist: /up")

    def test_an_unsupported_type_is_refused_and_its_keys_logged_without_content(self):
        with mock.patch("builtins.print") as printed:
            self.post(update(sticker={"file_id": "secret-file-id", "emoji": "🙂"}))
        self.clients["sqs"].send_message.assert_not_called()
        self.assertIn("I do not support this type of message", self.bot.say.call_args.args[0])
        logged = " ".join(str(call.args[0]) for call in printed.call_args_list)
        self.assertIn("sticker", logged)
        self.assertNotIn("secret-file-id", logged)


if __name__ == "__main__":
    unittest.main()
