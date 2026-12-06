"""What the gate's Lambdas share (dev_bot.py, dev_ops.py, oncall_schedule.py; packaged into each zip next to the
handler): the Telegram Bot API, the JSON records in S3 and the plain-words reason of a failure for the chat (its
words in gate_messages.py, packaged next to this file).

Standard library only; the boto3 clients are created by each Lambda and passed in (one place that talks to each
service, as in scripts/dev-worker/src/clients/, and the tests stub them).
"""

import json
import re
import socket
import time
import urllib.error
import urllib.request

from gate_messages import DEFAULT_LANGUAGE, t

# One Bot API call: its own timeout, at most this many attempts for a retryable failure (a refused connection, 429
# with retry_after, 5xx), the pauses between them growing from the base. A timeout is not retried: the request may have
# arrived (a retry would send the message twice), and dev-bot has 30 s for the whole update.
TELEGRAM_TIMEOUT_SECONDS = 10
TELEGRAM_ATTEMPTS = 3
TELEGRAM_RETRY_BASE_SECONDS = 0.5
# A longer retry_after than this is not waited for (the Lambda would time out): the call fails at once
TELEGRAM_RETRY_AFTER_MAX_SECONDS = 5
TELEGRAM_API = "https://api.telegram.org"
# A bot token as BotFather gives it (<bot id>:<secret>): nothing else ever goes into the request URL
TELEGRAM_TOKEN = re.compile(r"^\d+:[\w-]+$")


class TelegramError(Exception):
    """A Bot API call that failed after its last attempt (or was refused). The message never holds the bot token."""

    def __init__(self, method, description, *, status=None, retryable=False, retry_after=None):
        self.method = method
        self.description = description
        self.status = status
        self.retryable = retryable
        # Seconds Telegram asked to wait (429 parameters.retry_after)
        self.retry_after = retry_after
        super().__init__(f"telegram {method} failed: {f'HTTP {status} ' if status else ''}{description}")


class TelegramApi:
    """The Telegram Bot API for the owner's chat: `call` raises TelegramError after the last attempt, `call_quietly`
    logs and returns None (a status line that does not arrive must not fail the command). The payload builders give the
    exact bodies the gate sends (plain text, HTML, a reply, a button answer, buttons removed)."""

    def __init__(
        self,
        token,
        chat_id,
        *,
        timeout=TELEGRAM_TIMEOUT_SECONDS,
        attempts=TELEGRAM_ATTEMPTS,
        urlopen=None,
        sleep=None,
    ):
        # Checked before it ever reaches a URL (a character that is not part of a token could change the request);
        # the error never holds the token
        if not isinstance(token, str) or not TELEGRAM_TOKEN.fullmatch(token):
            raise TelegramError("init", "the bot token is not in the Bot API format (<bot id>:<secret>)")
        self.token = token
        self.chat_id = str(chat_id)
        self.timeout = timeout
        self.attempts = max(1, attempts)
        # Looked up at call time by default, so a test may patch urllib.request.urlopen / time.sleep
        self._urlopen = urlopen
        self._sleep = sleep

    def call(self, method, payload):
        """One Bot API method with a JSON body; its `result`, or TelegramError after the last attempt."""
        attempt = 1
        while True:
            try:
                return self._once(method, payload)
            except TelegramError as error:
                pause = self._pause(error, attempt)
                if pause is None:
                    raise
                print(f"{error} (attempt {attempt} of {self.attempts}, again in {pause:g} s)")
                (self._sleep or time.sleep)(pause)
                attempt += 1

    def call_quietly(self, method, payload):
        """`call`, never raising: a failure is logged, the result is None."""
        try:
            return self.call(method, payload)
        except TelegramError as error:
            print(error)
        except Exception as error:
            print(f"telegram {method} failed: {error!r}")
        return None

    def _scrub(self, text):
        """`text` without the bot token (an error's own words may quote the request)."""
        return str(text).replace(self.token, "<token>")

    def _pause(self, error, attempt):
        """Seconds to wait before the next attempt, or None when the failure is final."""
        if not error.retryable or attempt >= self.attempts:
            return None
        if error.retry_after is not None:
            return error.retry_after if error.retry_after <= TELEGRAM_RETRY_AFTER_MAX_SECONDS else None
        return TELEGRAM_RETRY_BASE_SECONDS * 2 ** (attempt - 1)

    def _once(self, method, payload):
        request = urllib.request.Request(
            f"{TELEGRAM_API}/bot{self.token}/{method}",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        opener = self._urlopen or urllib.request.urlopen
        try:
            with opener(request, timeout=self.timeout) as response:
                body = response.read()
        except urllib.error.HTTPError as error:
            raise self._refusal(method, error) from None
        except (TimeoutError, socket.timeout) as error:
            raise TelegramError(method, f"timed out after {self.timeout} s ({type(error).__name__})") from None
        except urllib.error.URLError as error:
            reason = error.reason
            if isinstance(reason, (TimeoutError, socket.timeout)):
                raise TelegramError(method, f"timed out after {self.timeout} s") from None
            raise TelegramError(method, self._scrub(f"network error: {reason}"), retryable=True) from None
        except OSError as error:
            description = self._scrub(f"network error: {type(error).__name__} {error}")
            raise TelegramError(method, description, retryable=True) from None
        except Exception as error:
            # Anything else urllib raises (e.g. http.client's errors) may name the URL, so the token: its type only
            raise TelegramError(method, f"request failed ({type(error).__name__})") from None
        try:
            answer = json.loads(body or b"{}")
        except ValueError:
            raise TelegramError(method, "the answer is not JSON") from None
        if not isinstance(answer, dict) or not answer.get("ok", False):
            description = answer.get("description", "not ok") if isinstance(answer, dict) else "not ok"
            raise TelegramError(method, str(description)[:300])
        return answer.get("result")

    @staticmethod
    def _refusal(method, error):
        """A TelegramError from an HTTP error answer: 429 (with its retry_after) and 5xx are retryable."""
        status = error.code
        description, retry_after = getattr(error, "reason", "") or "", None
        try:
            answer = json.loads(error.read() or b"{}")
            description = str(answer.get("description") or description)
            retry_after = (answer.get("parameters") or {}).get("retry_after")
        except Exception:
            pass
        valid_wait = status == 429 and isinstance(retry_after, (int, float)) and retry_after >= 0
        return TelegramError(
            method,
            str(description)[:300],
            status=status,
            retryable=status == 429 or status >= 500,
            retry_after=retry_after if valid_wait else None,
        )

    # ------------------------------------------------------------------ payloads

    @staticmethod
    def plain(chat_id, text, reply_markup=None):
        """A plain-text message without link previews (with buttons when `reply_markup` is given)."""
        payload = {"chat_id": chat_id, "text": text, "disable_web_page_preview": True}
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        return payload

    @staticmethod
    def html(chat_id, text):
        """A message in Telegram's HTML (the caller escapes what it interpolates), without link previews."""
        return {"chat_id": chat_id, "text": text, "parse_mode": "HTML", "disable_web_page_preview": True}

    @staticmethod
    def reply(chat_id, text, message_id):
        """A plain-text reply to `message_id` (sent anyway when that message is gone)."""
        return {
            "chat_id": chat_id,
            "text": text,
            "reply_parameters": {"message_id": message_id, "allow_sending_without_reply": True},
        }

    @staticmethod
    def callback_answer(query_id, text=None):
        """The answer that stops a pressed button's spinner (with a short notice when `text` is given)."""
        payload = {"callback_query_id": query_id}
        if text is not None:
            payload["text"] = text
        return payload

    @staticmethod
    def no_buttons(chat_id, message_id):
        """A message's inline buttons removed (editMessageReplyMarkup)."""
        return {"chat_id": chat_id, "message_id": message_id, "reply_markup": {"inline_keyboard": []}}


# ---------------------------------------------------------------------------------------------------- S3 records

# A missing object; with `access_denied_is_missing`, also AccessDenied: a role without s3:ListBucket on the prefix
# gets 403 AccessDenied for a key that does not exist
MISSING_CODES = ("NoSuchKey", "NotFound", "Not Found", "404")
ACCESS_DENIED_CODES = ("AccessDenied", "403")
# A conditional write that lost (IfMatch / IfNoneMatch): 412, or 409 for a concurrent conditional write
CONFLICT_CODES = ("PreconditionFailed", "ConditionalRequestConflict")
CONFLICT_STATUSES = (409, 412)


class StateConflict(Exception):
    """A conditional write lost: the record was changed (IfMatch) or already exists (IfNoneMatch) meanwhile."""


class StoredJson:
    """A JSON record as read: its value, ETag (for a conditional rewrite) and LastModified (None when not given)."""

    __slots__ = ("value", "etag", "last_modified")

    def __init__(self, value, etag=None, last_modified=None):
        self.value = value
        self.etag = etag
        self.last_modified = last_modified


def aws_error_code(error):
    """(code, HTTP status) of a botocore ClientError; ("", None) for anything else."""
    response = getattr(error, "response", None)
    if not isinstance(response, dict):
        return "", None
    code = str((response.get("Error") or {}).get("Code") or "")
    return code, (response.get("ResponseMetadata") or {}).get("HTTPStatusCode")


def _has_code(error, codes):
    code, status = aws_error_code(error)
    if code in codes or (status is not None and str(status) in codes):
        return True
    # A ClientError's text names its code ("An error occurred (NoSuchKey) when calling …"); so do the tests' stubs
    text = repr(error)
    return any(name in text for name in codes)


def is_conflict(error):
    """A lost conditional write (409 / 412 / PreconditionFailed)."""
    _code, status = aws_error_code(error)
    return status in CONFLICT_STATUSES or _has_code(error, CONFLICT_CODES)


class StateStore:
    """JSON records in one S3 bucket: read with the ETag, write (conditionally), delete. The only place that tells a
    missing record (None) from a failed read (raised) and a lost conditional write (StateConflict) from a failure."""

    def __init__(self, client, bucket, *, access_denied_is_missing=False):
        self.client = client
        self.bucket = bucket
        self.missing_codes = MISSING_CODES + (ACCESS_DENIED_CODES if access_denied_is_missing else ())

    def is_missing(self, error):
        return _has_code(error, self.missing_codes)

    def read(self, key):
        """The record, or None when it does not exist; a failed read or a body that is not JSON raises."""
        try:
            stored = self.client.get_object(Bucket=self.bucket, Key=key)
        except Exception as error:
            if self.is_missing(error):
                return None
            raise
        value = json.loads(stored["Body"].read())
        return StoredJson(value, stored.get("ETag"), stored.get("LastModified"))

    def get(self, key, default=None):
        """The record's value, or `default` when it is missing or unreadable (best effort: an unexpected failure is
        logged)."""
        try:
            stored = self.read(key)
        except Exception as error:
            print(f"state {self.bucket}/{key}: {error!r}")
            return default
        return default if stored is None else stored.value

    def put(self, key, value, *, if_match=None, if_none_match=False, ensure_ascii=True):
        """Write the record as JSON: only over the version read (`if_match`: its ETag) or only when it does not exist
        (`if_none_match`); StateConflict when that condition fails. Returns the new ETag (None when not given)."""
        condition = {"IfMatch": if_match} if if_match else ({"IfNoneMatch": "*"} if if_none_match else {})
        try:
            response = self.client.put_object(
                Bucket=self.bucket, Key=key, Body=json.dumps(value, ensure_ascii=ensure_ascii).encode(), **condition
            )
        except Exception as error:
            if is_conflict(error):
                raise StateConflict(f"{key}: changed meanwhile ({error})") from error
            raise
        return response.get("ETag") if isinstance(response, dict) else None

    def delete(self, key):
        self.client.delete_object(Bucket=self.bucket, Key=key)


# ---------------------------------------------------------------------------------------------------- owner text

# What the owner reads in the chat when something failed: a short reason in plain words, never the raw error (stack
# traces, SDK diagnostics, JSON bodies); the raw error goes to the log at the same place. The same categories, order and
# words as scripts/dev-worker/src/utils/OwnerErrorText.ts (first match wins), plus the Python spellings of the same
# failures (urllib / socket / botocore); the words are catalogue entries (gate_messages.py, reason.*).
OWNER_REASONS = [
    (re.compile(r"timed? ?out|ETIMEDOUT|AbortError|aborted", re.I), "reason.timeout"),
    (
        re.compile(
            r"ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network"
            r"|connection (?:refused|reset|aborted)|name or service not known|temporary failure in name resolution"
            r"|could not connect to the endpoint|URLError|ConnectionError",
            re.I,
        ),
        "reason.network",
    ),
    (re.compile(r"\b429\b|throttl|rate.?limit|too many requests", re.I), "reason.rate_limit"),
    (re.compile(r"\b529\b|overloaded", re.I), "reason.overloaded"),
    (re.compile(r"\b5\d\d\b|unavailable|bad gateway|internal server error", re.I), "reason.unavailable"),
    (
        re.compile(r"\b40[13]\b|AccessDenied|Unauthorized|Forbidden|permission|not authorized|authentication", re.I),
        "reason.access_denied",
    ),
    (re.compile(r"\b404\b|NoSuchKey|not found|ENOENT|no such file", re.I), "reason.not_found"),
    (re.compile(r"ENOSPC|no space left", re.I), "reason.disk_full"),
    (re.compile(r"prompt is too long|context (?:length|window)", re.I), "reason.context_full"),
]
UNKNOWN_REASON = "reason.unknown"


def owner_reason(error, lang=DEFAULT_LANGUAGE):
    """A short reason for the chat in `lang` from an exception, an error's text or a list of them; never the raw
    error."""
    if isinstance(error, (list, tuple)):
        text = " ".join(str(item) for item in error)
    elif isinstance(error, BaseException):
        text = f"{type(error).__name__} {error}"
    else:
        text = "" if error is None else str(error)
    found = next((key for pattern, key in OWNER_REASONS if pattern.search(text)), UNKNOWN_REASON)
    return t(lang, "reason.with_details", reason=t(lang, found))
