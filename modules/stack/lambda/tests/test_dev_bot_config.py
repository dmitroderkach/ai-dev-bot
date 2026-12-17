"""dev-bot's secrets read again when a webhook's secret token does not match (bounded): a first setup stores the
webhook secret after the first apply warmed the Lambda (the live check of 2026-12-13: every webhook got 403 until a
new container).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

from test_dev_bot_fast_lane import load_dev_bot  # noqa: E402

T0 = 1_800_000_000
ONCALL = json.dumps({"telegram_bot_token": "123:abc", "telegram_chat_id": 42})


def secrets_answering(webhook_secrets):
    """get_secret_value: the on-call secret, and the worker's with each value of `webhook_secrets` in turn."""
    values = iter(webhook_secrets)

    def get_secret_value(SecretId):
        if SecretId == "oncall":
            return {"SecretString": ONCALL}
        return {"SecretString": json.dumps({"telegram_webhook_secret": next(values)})}

    return get_secret_value


def webhook(bot, token):
    return bot.telegram_update({"headers": {"X-Telegram-Bot-Api-Secret-Token": token}, "body": json.dumps({})})


class ConfigReread(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load_dev_bot()
        self.bot._config = None
        self.bot._config_read_at.clear()
        self.reads = self.clients["secretsmanager"].get_secret_value
        self.reads.side_effect = secrets_answering(["", "the-new-secret", "the-new-secret"])

    def at(self, moment):
        patcher = mock.patch("time.time", return_value=moment)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_secret_stored_after_the_first_read_is_found(self):
        self.at(T0)
        # The minute tick warmed the instance before setup-telegram stored the webhook secret
        self.bot.config()
        self.at(T0 + 300)
        self.assertEqual(webhook(self.bot, "the-new-secret")["statusCode"], 200)

    def test_a_wrong_token_reads_again_at_most_once_a_minute(self):
        self.at(T0)
        self.bot.config()
        self.at(T0 + 300)
        self.assertEqual(webhook(self.bot, "a-guess")["statusCode"], 403)
        reads = self.reads.call_count
        self.at(T0 + 330)
        self.assertEqual(webhook(self.bot, "another-guess")["statusCode"], 403)
        self.assertEqual(self.reads.call_count, reads)

    def test_the_right_token_reads_nothing_again(self):
        self.reads.side_effect = secrets_answering(["the-secret"])
        self.at(T0)
        self.assertEqual(webhook(self.bot, "the-secret")["statusCode"], 200)
        self.assertEqual(self.reads.call_count, 2)


if __name__ == "__main__":
    unittest.main()
