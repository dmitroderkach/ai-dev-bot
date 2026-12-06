"""dev-bot's text of a rich message (Bot API, "Rich messages": Message.rich_message, formatted text pasted into the
chat): its quotable texts joined by line feeds, list items and quotations marked, table cells joined by " | "; an
unknown block or message type with text is read, not refused; commands only from a plain text. The reply to a message
dev-bot cannot read: its type (named when known), then the kinds dev-bot reads (READ_KINDS).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import json
import unittest
from unittest import mock

from test_dev_bot_fast_lane import load_dev_bot


def update(**fields):
    return {"message_id": 7, "date": 1000, "chat": {"id": 42}, "from": {"id": 42, "first_name": "Dmytro"}, **fields}


def paragraph(text):
    return {"type": "paragraph", "text": text}


def item(label, *blocks, **extra):
    return {"label": label, "blocks": list(blocks), **extra}


RICH = {
    "blocks": [
        {"type": "heading", "text": "Release plan", "size": 2},
        paragraph(
            [
                "Ship ",
                {"type": "bold", "text": "1.0.0"},
                " after ",
                {"type": "italic", "text": ["the ", {"type": "underline", "text": "green"}, " checks"]},
                ", see ",
                {"type": "url", "text": "the PR", "url": "https://github.com/o/r/pull/19"},
                " ",
                {"type": "custom_emoji", "custom_emoji_id": "5368324170671202286", "alternative_text": "👍"},
            ]
        ),
        {"type": "divider"},
        {
            "type": "list",
            "items": [
                item("•", paragraph("CHANGELOG")),
                item("•", paragraph("Docs"), {"type": "list", "items": [item("•", paragraph("DEV_WORKER.md"))]}),
                item("•", paragraph("Tag"), has_checkbox=True, is_checked=True),
            ],
        },
        {
            "type": "list",
            "items": [
                item("1.", paragraph("Merge"), value=1, type="1"),
                item("2.", paragraph([{"type": "code", "text": "dev-ops release"}]), value=2, type="1"),
            ],
        },
        {
            "type": "blockquote",
            "blocks": [
                paragraph("Outer quote"),
                {"type": "blockquote", "blocks": [paragraph("Inner quote")]},
            ],
            "credit": "The Owner",
        },
        {
            "type": "table",
            "caption": "Checks",
            "cells": [
                [
                    {"text": "Job", "is_header": True, "align": "left", "valign": "top"},
                    {"text": "State", "is_header": True, "align": "left", "valign": "top"},
                ],
                [
                    {"text": "lint", "align": "left", "valign": "top"},
                    {"text": {"type": "bold", "text": "green"}, "align": "left", "valign": "top"},
                ],
            ],
        },
        {"type": "pre", "text": "npm test\nnpm run lint", "language": "bash"},
        {"type": "buttons", "buttons": [{"text": "Open", "url": "https://t.me"}]},
        {
            "type": "photo",
            "photo": [{"file_id": "p", "file_unique_id": "u", "width": 90, "height": 90}],
            "caption": {"text": "Screenshot", "credit": "CI"},
        },
    ]
}
RICH_TEXT = "\n".join(
    [
        "Release plan",
        "Ship 1.0.0 after the green checks, see the PR (https://github.com/o/r/pull/19) 👍",
        "- CHANGELOG",
        "- Docs",
        "  - DEV_WORKER.md",
        "- [x] Tag",
        "1. Merge",
        "2. dev-ops release",
        "> Outer quote",
        "> > Inner quote",
        "> — The Owner",
        "Checks",
        "Job | State",
        "lint | green",
        "npm test\nnpm run lint",
        "Screenshot",
        "CI",
    ]
)


class RichMessageText(unittest.TestCase):
    def setUp(self):
        self.bot, _ = load_dev_bot()

    def test_a_rich_message_is_its_plain_text(self):
        self.assertEqual(self.bot.text_of(update(rich_message=RICH)), RICH_TEXT)

    def test_an_unknown_block_type_with_text_still_yields_text(self):
        rich = {
            "blocks": [
                {"type": "hologram", "text": ["Future ", {"type": "sparkle", "text": "block"}], "depth": 3},
                {"type": "gallery", "items": [{"caption": {"text": "Nested caption"}}]},
            ]
        }
        self.assertEqual(self.bot.text_of(update(rich_message=rich)), "Future block\nNested caption")

    def test_an_unknown_message_type_with_text_is_read(self):
        message = update(memo={"title": "x", "body": {"text": "Remember the tag"}})
        self.assertEqual(self.bot.text_of(message), "Remember the tag")

    def test_the_fallback_never_reads_the_replied_to_message(self):
        message = update(sticker={"file_id": "s", "emoji": "🙂"}, reply_to_message=update(text="old text"))
        self.assertEqual(self.bot.text_of(message), "")


class RichMessageWebhook(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load_dev_bot()
        self.bot.config = mock.MagicMock(return_value={"chat_id": "42", "webhook_secret": "s"})
        self.bot.worker_tasks = mock.MagicMock(return_value=[])

    def post(self, message):
        event = {"headers": {"X-Telegram-Bot-Api-Secret-Token": "s"}, "body": json.dumps({"message": message})}
        return self.bot.telegram_update(event)

    def queued(self):
        return json.loads(self.clients["sqs"].send_message.call_args.kwargs["MessageBody"])

    def test_a_rich_message_reaches_the_fast_lane_as_text(self):
        self.post(update(rich_message=RICH))
        self.assertEqual(self.queued()["text"], RICH_TEXT)
        self.bot.say.assert_not_called()

    def test_a_reply_to_a_rich_message_carries_it_and_its_rich_quote(self):
        quote = {"text": "", "rich_texts": [{"type": "bold", "text": "1.0.0"}, "CHANGELOG"], "position": 18}
        self.post(update(text="why?", reply_to_message=update(message_id=5, rich_message=RICH), quote=quote))
        body = self.queued()
        self.assertEqual(body["text"], "why?")
        self.assertEqual(body["reply_to"]["text"], RICH_TEXT)
        self.assertEqual(body["reply_to"]["message_id"], 5)
        self.assertEqual(body["reply_to"]["quote"], "1.0.0\nCHANGELOG")

    def test_a_rich_message_starting_with_up_is_no_command(self):
        self.bot.up = mock.MagicMock()
        rich = {"blocks": [paragraph([{"type": "bot_command", "text": "/up", "bot_command": "/up"}, " now"])]}
        self.post(update(rich_message=rich))
        self.bot.up.assert_not_called()
        self.assertEqual(self.queued()["text"], "/up now")


SUPPORTED_EN = (
    "I can read: text, captions of media, formatted text, photos, voice messages, audio, files, checklists, polls, "
    "locations, contacts, dice."
)


class UnsupportedReply(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load_dev_bot()
        self.bot.config = mock.MagicMock(return_value={"chat_id": "42", "webhook_secret": "s"})
        self.bot.language = mock.MagicMock(return_value="en")

    def refused(self, message):
        event = {"headers": {"X-Telegram-Bot-Api-Secret-Token": "s"}, "body": json.dumps({"message": message})}
        with mock.patch("builtins.print"):
            self.bot.telegram_update(event)
        self.clients["sqs"].send_message.assert_not_called()
        return self.bot.say.call_args.args[0]

    def test_a_sticker_is_named_and_the_supported_kinds_follow(self):
        reply = self.refused(update(sticker={"file_id": "s", "emoji": "🙂"}))
        self.assertEqual(reply, f"I do not support this type of message: a sticker.\n{SUPPORTED_EN}")

    def test_a_video_note_in_ukrainian(self):
        self.bot.language.return_value = "uk"
        reply = self.refused(update(video_note={"file_id": "v", "length": 240, "duration": 3}))
        head, supported = reply.split("\n")
        self.assertEqual(head, "Такий тип повідомлень не підтримую: відеоповідомлення.")
        self.assertTrue(supported.startswith("Читаю: текст, підписи до медіа, форматований текст, фото"))

    def test_an_unknown_type_is_neutral(self):
        reply = self.refused(update(hologram={"file_id": "h", "depth": 3}))
        self.assertEqual(reply, f"I do not support this type of message.\n{SUPPORTED_EN}")

    def test_the_supported_list_is_the_kinds_text_of_and_attachments_of_read(self):
        """Each kind of READ_KINDS alone is read (text or an attachment), and nothing outside it is read."""
        samples = {
            "text": "hi",
            "caption": "hi",
            "rich_message": RICH,
            "photo": [{"file_id": "p", "file_unique_id": "u", "width": 90, "height": 90}],
            "voice": {"file_id": "v", "duration": 2},
            "audio": {"file_id": "a", "duration": 2},
            "document": {"file_id": "d", "file_name": "x.txt"},
            "checklist": {"title": "t", "tasks": []},
            "poll": {"question": "q", "options": []},
            "venue": {"location": {"latitude": 1, "longitude": 2}, "title": "v", "address": "a"},
            "location": {"latitude": 1, "longitude": 2},
            "contact": {"first_name": "c", "phone_number": "+1"},
            "dice": {"emoji": "🎲", "value": 3},
        }
        kinds = [kind for kind, _name, _read in self.bot.READ_KINDS]
        self.assertEqual(sorted(kinds), sorted(samples))
        for kind, value in samples.items():
            with self.subTest(kind=kind):
                message = update(**{kind: value})
                self.assertTrue(self.bot.text_of(message) or self.bot.attachments_of(message))
        for key in self.bot.UNSUPPORTED_KIND_NAMES:
            with self.subTest(unsupported=key):
                message = update(**{key: {"file_id": "x"}})
                self.assertEqual((self.bot.text_of(message), self.bot.attachments_of(message)), ("", []))
        # Every kind's name is in the reply, each once (a venue and a location are one name)
        names = list(dict.fromkeys(self.bot.msg(name) for _kind, name, _read in self.bot.READ_KINDS))
        self.assertEqual(SUPPORTED_EN, f"I can read: {', '.join(names)}.")


if __name__ == "__main__":
    unittest.main()
