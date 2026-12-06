"""The gate Lambdas' shared clients (modules/stack/lambda/gate_common.py): the Telegram Bot API with its timeout, bounded
retry and typed error (a stubbed urlopen), the S3 JSON records (a stubbed client) and the plain-words failure reason
(the same categories as scripts/dev-worker/src/utils/OwnerErrorText.ts).

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import io
import json
import os
import re
import socket
import sys
import unittest
import urllib.error
from datetime import datetime, timezone
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import gate_common  # noqa: E402
from gate_common import StateConflict, StateStore, TelegramApi, TelegramError, owner_reason  # noqa: E402

sys.path.pop(0)

OWNER_ERROR_TEXT = os.path.join(
    os.path.dirname(__file__), "..", "..", "..", "..", "scripts", "dev-worker", "src", "utils", "OwnerErrorText.ts"
)
TOKEN = "123456:secret-token"


class Answer:
    """What urlopen returns: a context manager with read()."""

    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self):
        return self.body


def ok(result):
    return Answer(json.dumps({"ok": True, "result": result}).encode())


def http_error(status, description, retry_after=None):
    body = {"ok": False, "error_code": status, "description": description}
    if retry_after is not None:
        body["parameters"] = {"retry_after": retry_after}
    return urllib.error.HTTPError(
        f"https://api.telegram.org/bot{TOKEN}/sendMessage", status, description, {}, io.BytesIO(json.dumps(body).encode())
    )


class TelegramApiCalls(unittest.TestCase):
    def api(self, *answers):
        """A client whose urlopen gives `answers` in turn (an exception is raised); the calls and pauses are kept."""
        self.requests, self.pauses = [], []
        queue = list(answers)

        def urlopen(request, timeout):
            self.requests.append((request, timeout))
            answer = queue.pop(0)
            if isinstance(answer, BaseException):
                raise answer
            return answer

        return TelegramApi(TOKEN, 42, urlopen=urlopen, sleep=self.pauses.append)

    def test_a_call_posts_json_with_a_timeout_and_returns_the_result(self):
        api = self.api(ok({"message_id": 7}))
        self.assertEqual(api.call("sendMessage", {"chat_id": "42", "text": "hi"}), {"message_id": 7})
        request, timeout = self.requests[0]
        self.assertEqual(request.full_url, f"https://api.telegram.org/bot{TOKEN}/sendMessage")
        self.assertEqual(json.loads(request.data), {"chat_id": "42", "text": "hi"})
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(timeout, gate_common.TELEGRAM_TIMEOUT_SECONDS)
        self.assertEqual(api.chat_id, "42")

    def test_429_waits_for_retry_after_then_succeeds(self):
        api = self.api(http_error(429, "Too Many Requests: retry after 2", retry_after=2), ok(True))
        self.assertTrue(api.call("sendMessage", {}))
        self.assertEqual(self.pauses, [2])

    def test_a_long_retry_after_is_not_waited_for(self):
        api = self.api(http_error(429, "Too Many Requests", retry_after=60), ok(True))
        with self.assertRaises(TelegramError) as raised:
            api.call("sendMessage", {})
        self.assertEqual((raised.exception.status, self.pauses, len(self.requests)), (429, [], 1))

    def test_5xx_and_network_errors_are_retried_with_growing_pauses(self):
        refused = urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))
        api = self.api(http_error(502, "Bad Gateway"), refused, ok({"done": True}))
        self.assertEqual(api.call("editMessageReplyMarkup", {}), {"done": True})
        self.assertEqual(self.pauses, [0.5, 1.0])

    def test_after_the_last_attempt_a_typed_error_without_the_token(self):
        api = self.api(*(http_error(503, "Service Unavailable") for _ in range(3)))
        with self.assertRaises(TelegramError) as raised:
            api.call("sendMessage", {})
        error = raised.exception
        self.assertEqual((error.method, error.status, error.retryable), ("sendMessage", 503, True))
        self.assertEqual(len(self.requests), gate_common.TELEGRAM_ATTEMPTS)
        self.assertNotIn(TOKEN, str(error))
        self.assertIn("HTTP 503", str(error))
        self.assertEqual(owner_reason(error), "сервіс тимчасово недоступний (деталі в логах)")

    def test_a_refusal_is_not_retried(self):
        api = self.api(http_error(400, "Bad Request: message text is empty"), ok(True))
        with self.assertRaises(TelegramError) as raised:
            api.call("sendMessage", {})
        self.assertEqual((raised.exception.status, raised.exception.retryable), (400, False))
        self.assertIn("message text is empty", str(raised.exception))
        self.assertEqual(len(self.requests), 1)

    def test_a_timeout_is_not_retried(self):
        for timeout in (socket.timeout("timed out"), urllib.error.URLError(TimeoutError("timed out"))):
            with self.subTest(timeout=timeout):
                api = self.api(timeout, ok(True))
                with self.assertRaises(TelegramError) as raised:
                    api.call("sendMessage", {})
                self.assertEqual(len(self.requests), 1)
                self.assertEqual(owner_reason(raised.exception), "не відповіло вчасно (деталі в логах)")

    def test_a_token_not_in_the_bot_api_format_is_refused_before_any_request(self):
        for token in ("", "123456", "abc:def", "123:abc/../getMe", "123:abc\n", "123:abc?x=1", None, 123):
            with self.subTest(token=token):
                calls = []
                with self.assertRaises(TelegramError) as raised:
                    TelegramApi(token, 42, urlopen=lambda *args, **_: calls.append(args))
                self.assertEqual(calls, [])
                if token:
                    self.assertNotIn(str(token), str(raised.exception))

    def test_any_failure_of_the_request_is_a_typed_error_without_the_url(self):
        url = f"https://api.telegram.org/bot{TOKEN}/sendMessage"
        failures = (
            ValueError(f"unknown url type: {url}"),
            RuntimeError(url),
            urllib.error.URLError(f"cannot reach {url}"),
            ConnectionResetError(f"reset by peer at {url}"),
        )
        for failure in failures:
            with self.subTest(failure=type(failure).__name__):
                api = self.api(*([failure] * gate_common.TELEGRAM_ATTEMPTS))
                with self.assertRaises(TelegramError) as raised:
                    api.call("sendMessage", {})
                self.assertNotIn(TOKEN, str(raised.exception))
                self.assertIsNone(raised.exception.__cause__)

    def test_an_answer_that_is_not_ok_is_an_error(self):
        api = self.api(Answer(b'{"ok": false, "description": "chat not found"}'))
        with self.assertRaises(TelegramError) as raised:
            api.call("sendMessage", {})
        self.assertIn("chat not found", str(raised.exception))

    def test_call_quietly_logs_and_returns_none(self):
        api = self.api(*(http_error(500, "Internal Server Error") for _ in range(3)))
        with mock.patch("builtins.print") as printed:
            self.assertIsNone(api.call_quietly("sendMessage", {}))
        self.assertIn("telegram sendMessage failed", str(printed.call_args_list[-1].args[0]))

    def test_payloads_are_the_gates_bodies(self):
        markup = {"inline_keyboard": [[{"text": "✅", "callback_data": "gate:x:ok"}]]}
        self.assertEqual(
            TelegramApi.plain("42", "hi"), {"chat_id": "42", "text": "hi", "disable_web_page_preview": True}
        )
        self.assertEqual(
            TelegramApi.plain("42", "hi", reply_markup=markup),
            {"chat_id": "42", "text": "hi", "disable_web_page_preview": True, "reply_markup": markup},
        )
        self.assertEqual(
            TelegramApi.html("42", "<b>x</b>"),
            {"chat_id": "42", "text": "<b>x</b>", "parse_mode": "HTML", "disable_web_page_preview": True},
        )
        self.assertEqual(
            TelegramApi.reply("42", "ok", 9),
            {
                "chat_id": "42",
                "text": "ok",
                "reply_parameters": {"message_id": 9, "allow_sending_without_reply": True},
            },
        )
        self.assertEqual(TelegramApi.callback_answer("q"), {"callback_query_id": "q"})
        self.assertEqual(TelegramApi.callback_answer("q", "Запущено"), {"callback_query_id": "q", "text": "Запущено"})
        self.assertEqual(
            TelegramApi.no_buttons("42", 9),
            {"chat_id": "42", "message_id": 9, "reply_markup": {"inline_keyboard": []}},
        )


class ClientError(Exception):
    """botocore's ClientError shape: a response with the error code and the HTTP status."""

    def __init__(self, code, status):
        self.response = {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}
        super().__init__(f"An error occurred ({code}) when calling the operation")


class StateStoreRecords(unittest.TestCase):
    def setUp(self):
        self.s3 = mock.MagicMock(name="s3")
        self.store = StateStore(self.s3, "bucket")

    def test_read_gives_the_value_etag_and_last_modified(self):
        modified = datetime(2026, 12, 5, tzinfo=timezone.utc)
        self.s3.get_object.return_value = {"Body": io.BytesIO(b'{"a": 1}'), "ETag": '"e1"', "LastModified": modified}
        stored = self.store.read("state/x.json")
        self.assertEqual((stored.value, stored.etag, stored.last_modified), ({"a": 1}, '"e1"', modified))
        self.s3.get_object.assert_called_once_with(Bucket="bucket", Key="state/x.json")

    def test_a_missing_record_is_none(self):
        for error in (ClientError("NoSuchKey", 404), Exception("An error occurred (NoSuchKey) when calling GetObject")):
            with self.subTest(error=error):
                self.s3.get_object.side_effect = error
                self.assertIsNone(self.store.read("k"))

    def test_access_denied_is_missing_only_when_asked(self):
        self.s3.get_object.side_effect = ClientError("AccessDenied", 403)
        with self.assertRaises(ClientError):
            self.store.read("k")
        self.assertIsNone(StateStore(self.s3, "bucket", access_denied_is_missing=True).read("k"))

    def test_a_failed_read_raises_and_get_falls_back(self):
        self.s3.get_object.side_effect = ClientError("SlowDown", 503)
        with self.assertRaises(ClientError):
            self.store.read("k")
        with mock.patch("builtins.print") as printed:
            self.assertEqual(self.store.get("k", default={}), {})
        printed.assert_called_once()
        self.s3.get_object.side_effect = None
        self.s3.get_object.return_value = {"Body": io.BytesIO(b"not json")}
        with self.assertRaises(ValueError):
            self.store.read("k")

    def test_put_writes_json_with_one_condition(self):
        self.s3.put_object.return_value = {"ETag": '"e2"'}
        self.assertEqual(self.store.put("k", {"a": "ї"}, if_match='"e1"'), '"e2"')
        args = self.s3.put_object.call_args.kwargs
        self.assertEqual((args["Bucket"], args["Key"], args["IfMatch"]), ("bucket", "k", '"e1"'))
        self.assertNotIn("IfNoneMatch", args)
        self.assertEqual(json.loads(args["Body"]), {"a": "ї"})
        self.store.put("k", {"a": "ї"}, if_none_match=True, ensure_ascii=False)
        args = self.s3.put_object.call_args.kwargs
        self.assertEqual(args["IfNoneMatch"], "*")
        self.assertNotIn("IfMatch", args)
        self.assertIn("ї".encode(), args["Body"])
        self.store.put("k", {})
        self.assertEqual(set(self.s3.put_object.call_args.kwargs), {"Bucket", "Key", "Body"})

    def test_a_lost_condition_is_a_conflict_other_failures_raise(self):
        for error in (ClientError("PreconditionFailed", 412), ClientError("ConditionalRequestConflict", 409)):
            with self.subTest(error=error):
                self.s3.put_object.side_effect = error
                with self.assertRaises(StateConflict):
                    self.store.put("k", {}, if_match='"e1"')
        self.s3.put_object.side_effect = ClientError("AccessDenied", 403)
        with self.assertRaises(ClientError):
            self.store.put("k", {})

    def test_delete(self):
        self.store.delete("k")
        self.s3.delete_object.assert_called_once_with(Bucket="bucket", Key="k")


class OwnerReason(unittest.TestCase):
    def test_categories(self):
        cases = [
            (TimeoutError("timed out"), "не відповіло вчасно"),
            (Exception("Read timeout on endpoint URL"), "не відповіло вчасно"),
            (urllib.error.URLError("[Errno -2] Name or service not known"), "обрив зв'язку"),
            (Exception("Could not connect to the endpoint URL: https://ecs…"), "обрив зв'язку"),
            (ClientError("ThrottlingException", 400), "забагато запитів, ліміт"),
            ("HTTP 429 Too Many Requests", "забагато запитів, ліміт"),
            ("529 overloaded_error", "сервіс перевантажений"),
            ("HTTP 503 Service Unavailable", "сервіс тимчасово недоступний"),
            (ClientError("AccessDeniedException", 400), "немає доступу"),
            (ClientError("NoSuchKey", 404), "не знайдено"),
            ("ENOSPC: no space left on device", "закінчилось місце на диску"),
            ("prompt is too long", "контекст переповнений: стисни його через /compact"),
            (["first", "socket hang up"], "обрив зв'язку"),
            ("[ede_diagnostic] result_type=user stop_reason=tool_use", gate_common.UNKNOWN_REASON),
            (ValueError("unknown kind x"), gate_common.UNKNOWN_REASON),
            (None, gate_common.UNKNOWN_REASON),
        ]
        for error, reason in cases:
            with self.subTest(error=error):
                self.assertEqual(owner_reason(error), f"{reason} (деталі в логах)")

    def test_the_same_reasons_as_the_worker(self):
        with open(OWNER_ERROR_TEXT, encoding="utf-8") as handle:
            source = handle.read()
        table = source[source.index("const REASONS") : source.index("UNKNOWN_REASON =")]
        reasons = [single or double for single, double in re.findall(r",\s*(?:'([^']*)'|\"([^\"]*)\"),?\s*\]", table)]
        self.assertEqual([reason for _pattern, reason in gate_common.OWNER_REASONS], reasons)
        self.assertIn(f"UNKNOWN_REASON = '{gate_common.UNKNOWN_REASON}'", source)
        self.assertIn(gate_common.OWNER_REASON_SUFFIX.strip(), source)


if __name__ == "__main__":
    unittest.main()
