"""Dev worker bot (docs/DEV_WORKER.md).

Two entry points:
- Telegram webhook (Lambda Function URL): /up starts the dev-worker ECS task, /down stops it, any other message
  (text, photo, voice, audio, file with its caption; a checklist, poll, location, venue, contact or dice as text, see
  text_of) goes to the worker's SQS FIFO queue and starts the worker when it is not running. While a stopped worker is
  still saving its session, the start is deferred to its STOPPED event (marker state/pending-start.json in the state
  bucket). Only requests with the webhook secret token from the owner's chat are served.
  A button pressed under a worker message (callback_query: questions, plan approval, permission prompts, /mode) is
  acknowledged and queued for the running worker; with no worker running it only gets a notice.
- EventBridge schedule (every minute): scheduled tasks of the owner that are due (state/scheduled/, written by the
  worker's `schedule` command) go to the worker as messages, starting it when needed; then the idle watchdog.
- EventBridge "ECS Task State Change" (STOPPED) of the dev-worker cluster: a stop the worker did not report itself
  (exit code other than 0 / REPORTED_EXIT_CODE, failed start, killed task) is reported in the chat. The event only
  names the task: what is said comes from ECS's own description of it (stopped_task).

The gate of the dev worker's infrastructure changes (terraform/dev_worker_ops.tf): ✅ / 🚫 under a message of tf-plan
(a plan of main) or of the dev-ops Lambda (publishing an image as :latest, setting the bot up) is handled here, not by the worker. The
pressed message must be the one recorded in the ops bucket, unedited and with the same buttons, and not older than an
hour; the decision is written once, then ✅ starts tf-apply / image-publish in CodeBuild.

Candidate mode (candidate.tf, docs/DEV_WORKER.md "Candidate test"): ✅ under a dev-ops test request starts image-candidate,
which copies the approved digests into the protected candidate repository, moves the candidate fast lane and writes the
record into the ops bucket (gate/candidate.json); while it is on, worker starts use the candidate task definition (its
protected tag checked against the record first) and the fast lane's messages go to the candidate function. Off on /down
once a candidate worker has started (the record's `started` mark, or a running / stopping task of the candidate task
definition family; a /down before that keeps it), or an hour without a worker. Only where the worker is built from this
repository (CANDIDATE_* set; the template's own stack): elsewhere candidate() is always None and a test request is
refused.

The worker on Hetzner (worker_backend = "hetzner", WORKER_BACKEND; hetzner_worker.py): the same flows on a Hetzner Cloud
server per run instead of an ECS task. A start claims the run (a conditional write of hetzner/run.json in the ops
bucket) and creates the server, /down shuts it down, and the minute tick does what the STOPPED event does on ECS: it
deletes servers that are off, without a heartbeat, past the run's maximum or not the current run's, and reports the
unexpected ends; every other function sees the server through the same task views (worker_tasks, stopping_tasks).

- SNS (alarms.tf): a CloudWatch alarm of the project changed its state; one plain-words line goes to the chat, checked
  against the alarm itself and said once per state change (alarm_line).

Only the Telegram webhook comes from outside the account: the public lambda:InvokeFunction grant holds only for calls
through the Function URL (dev_worker.tf), and those are served only with the webhook secret. Every other entry point is
still checked as if anyone could invoke it with any event: an event only names something (an S3 object, an ECS task,
an alarm) that is read from its source, and its own text never reaches the chat.

Statuses go to the chat through the Bot API (gate_common.TelegramApi), in the owner's language (/language: `shared.language`
of the worker's state/settings.json, English by default; the phrases in gate_messages.py), which also goes to
the gate builds started here (GATE_LANGUAGE). Always answers Telegram with 200, so it never retries an update.
"""

import hashlib
import html
import json
import os
import re
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import boto3

from gate_common import StateConflict, StateStore, TelegramApi, TelegramError, owner_reason
from gate_messages import LANGUAGE_ENV, is_language, settings_language, t

ecs = boto3.client("ecs")
sqs = boto3.client("sqs")
s3 = boto3.client("s3")
secrets = boto3.client("secretsmanager")
codebuild = boto3.client("codebuild")
lambda_client = boto3.client("lambda")
ecr = boto3.client("ecr")
cloudwatch = boto3.client("cloudwatch")
# Every PutObject through this client writes only when the key does not exist yet (If-None-Match: *, set on the
# request itself, so it does not depend on the runtime's boto3 version)
s3_once = boto3.client("s3")
s3_once.meta.events.register(
    "before-sign.s3.PutObject", lambda request, **_: request.headers.__setitem__("If-None-Match", "*")
)

# Where the worker runs (worker_backend; docs/DEV_WORKER.md, "Backends"): an ECS task (the default), or a Hetzner Cloud
# server per run (hetzner_worker.py; the ECS task definition still gives its image, environment and secrets)
WORKER_BACKEND = os.environ.get("WORKER_BACKEND", "ecs")
HETZNER = WORKER_BACKEND == "hetzner"
if HETZNER:
    import hetzner_cloud_init
    import hetzner_worker

    HETZNER_SECRET_ARN = os.environ["HETZNER_SECRET_ARN"]
    HETZNER_SETTINGS = hetzner_worker.settings_from_environment()
    rolesanywhere = boto3.client("rolesanywhere")

CLUSTER_ARN = os.environ["CLUSTER_ARN"]
TASK_DEFINITION_ARN = os.environ["TASK_DEFINITION_ARN"]
CONTAINER_NAME = os.environ.get("CONTAINER_NAME", "dev-worker")
SUBNET_IDS = [s for s in os.environ["SUBNET_IDS"].split(",") if s]
SECURITY_GROUP_IDS = [s for s in os.environ["SECURITY_GROUP_IDS"].split(",") if s]
QUEUE_URL = os.environ["QUEUE_URL"]
STATE_BUCKET = os.environ["STATE_BUCKET"]
ONCALL_SECRET_ARN = os.environ["ONCALL_SECRET_ARN"]
DEV_SECRET_ARN = os.environ["DEV_SECRET_ARN"]
# Exit code of a failure the worker has already reported (scripts/dev-worker/src/constants/worker.ts REPORTED_EXIT_CODE)
REPORTED_EXIT_CODES = {0, 10}
# Text of a replied-to message passed to the worker (an on-call report is up to ~4000 chars per Telegram message)
REPLY_MAX_CHARS = 8000
STARTED_BY = "telegram"
META_KEY = "state/meta.json"
# Written by the worker: {lastAnswerAt, turnActive, stopping} (scripts/dev-worker/src/lanes/worker/WorkerActivity.ts)
ACTIVITY_KEY = "state/activity.json"
# Last answer the watchdog warned about, so it warns once per answer
IDLE_ALERT_KEY = "state/idle-alert.json"
# Above the worker's 10-minute idle stop, so a worker going to sleep is never warned about
IDLE_ALERT_MINUTES = int(os.environ.get("IDLE_ALERT_MINUTES", "15"))
# Start requested while a stopped worker was still saving: consumed by the STOPPED event of that task
PENDING_START_KEY = "state/pending-start.json"
# Hand-overs of the fast lane (hand_over): one object per task, written by the fast lane, read once by dev-bot
HANDOVER_KEY = re.compile(r"fast-lane/handover/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json")
HANDOVER_MAX_AGE_SECONDS = 600
# A task of the worker's cluster, as a STOPPED event names it (the rest of the event is read from ECS)
TASK_ARN = re.compile(r"arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task/[A-Za-z0-9_-]+/[0-9a-f]{32}")
# The worker's progress record (scripts/dev-worker/src/utils/state/ProgressRecord.ts progressRecord): while it is in a
# turn, the fast lane answers
PROGRESS_KEY = "state/progress.json"
# An older record is no evidence of a running turn: the message goes to the worker
PROGRESS_FRESH_SECONDS = 15 * 60
# The fast lane's marker while it handles a message (written when it takes one, deleted when its answer is sent): later
# messages go to it too, so it hands them over in order (a message it holds is never overtaken by a newer one sent
# straight to the worker)
FAST_LANE_BUSY_KEY = "fast-lane/busy.json"
# An older marker is left over (the fast lane died or timed out): not busy
FAST_LANE_BUSY_FRESH_SECONDS = 120
# Settings and state commands: the fast lane always handles them (both lanes, a lane switch in the buttons), whether
# the worker runs or not. /agents needs the worker's live session: dev-bot gives it to a running worker directly
# (agents_command) and answers it itself otherwise. /compact has a
# lane switch too (the fast lane compacts its own session, or passes it to the worker).
FAST_LANE_COMMANDS = {
    "/model",
    "/effort",
    "/mode",
    "/timezone",
    "/voice",
    "/scheduled",
    "/plans",
    "/status",
    "/background",
    "/context",
    "/compact",
    "/language",
}
# A settings change for a running worker (hand_over "control"; scripts/dev-worker/src/utils/Settings.ts validControl,
# which the worker applies after its own check): these keys only, short string values; effort may be null (the default);
# language (/language) only a chat language of gate_messages.MESSAGES
CONTROL_KEYS = {"model", "effort", "mode", "timeZone", "voiceMode", "voiceName", "voiceModel", "stopTask", "language"}
# stopTask: the id of the worker's background task to stop (/background in the fast lane)
CONTROL_TASK_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CONTROL_VALUE_MAX = 100
# Tasks the owner scheduled (scripts/dev-worker/src/utils/schedule/ScheduledRecords.ts): one-off {id, dueAt (UTC ISO),
# timeZone, text, createdAt}, or a series with `repeat` (scripts/dev-worker/src/utils/Recurrence.ts; state draft /
# active / paused)
SCHEDULED_PREFIX = "state/scheduled/"
# The owner's working time zone (both lanes' /timezone): a series runs at its wall-clock time in the current one; the
# chat language (/language, shared.language): the language of every line said here
SETTINGS_KEY = "state/settings.json"
DEFAULT_TIME_ZONE = "Europe/Warsaw"
# A series the owner did not confirm (its ✅ button) within a day is dropped
DRAFT_TTL_SECONDS = 24 * 3600
WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
# Most occurrences looked at for one answer (Recurrence.ts MAX_STEPS)
RECURRENCE_MAX_STEPS = 20000
# Gate (terraform/dev_worker_ops.tf)
OPS_BUCKET = os.environ.get("OPS_BUCKET", "")
TF_APPLY_PROJECT = os.environ.get("TF_APPLY_PROJECT", "")
IMAGE_PUBLISH_PROJECT = os.environ.get("IMAGE_PUBLISH_PROJECT", "")
TELEGRAM_SETUP_PROJECT = os.environ.get("TELEGRAM_SETUP_PROJECT", "")
GITHUB_GATE_PROJECT = os.environ.get("GITHUB_GATE_PROJECT", "")
# Template updates (dev_worker_ops.tf, template-apply): started only for a gate record of the kind template_update,
# which only dev-ops writes (action template_merge); empty: template updates are off
TEMPLATE_APPLY_PROJECT = os.environ.get("TEMPLATE_APPLY_PROJECT", "")
# The fast lane (docs/DEV_WORKER.md, "Fast lane"): messages while the working worker is not running go to its queue and
# wake it; it hands long tasks over with the action hand_over. Empty: everything goes to the worker as before.
FAST_LANE_FUNCTION = os.environ.get("FAST_LANE_FUNCTION", "")
FAST_LANE_QUEUE_URL = os.environ.get("FAST_LANE_QUEUE_URL", "")
# Candidate mode (candidate.tf): empty in a stack without it
CANDIDATE_TASK_DEFINITION_ARN = os.environ.get("CANDIDATE_TASK_DEFINITION_ARN", "")
CANDIDATE_FAST_LANE_FUNCTION = os.environ.get("CANDIDATE_FAST_LANE_FUNCTION", "")
CANDIDATE_FAST_LANE_QUEUE_URL = os.environ.get("CANDIDATE_FAST_LANE_QUEUE_URL", "")
# The protected repository the candidate task definition runs from (only image-candidate pushes to it)
CANDIDATE_REPO = os.environ.get("CANDIDATE_REPO", "")
CANDIDATE_IMAGE_TAG = os.environ.get("CANDIDATE_IMAGE_TAG", "candidate")
IMAGE_CANDIDATE_PROJECT = os.environ.get("IMAGE_CANDIDATE_PROJECT", "")
# The record lives in the ops bucket next to the gate records: no role outside the gate can write it
CANDIDATE_KEY = os.environ.get("CANDIDATE_RECORD_KEY", "gate/candidate.json")
# Candidate mode ends this long after the last candidate worker stopped (or after ✅, when none started)
CANDIDATE_IDLE_SECONDS = 3600
# A conditional write of the candidate record that lost is retried once over the record read again
CANDIDATE_WRITE_ATTEMPTS = 2
# Buttons the fast lane sent: their callback_data starts with this, the rest are the worker's
FAST_LANE_CALLBACK_PREFIX = "f|"
# Service messages of a private chat with the bot: never forwarded, never answered
SERVICE_MESSAGE_KEYS = (
    "pinned_message",
    "message_auto_delete_timer_changed",
    "new_chat_photo",
    "delete_chat_photo",
    "new_chat_title",
    "users_shared",
    "chat_shared",
    "write_access_allowed",
)
# Telegram message types dev-bot does not read, by the message's key: their names in the reply that refuses one
UNSUPPORTED_KIND_NAMES = {
    "sticker": "update.kind.sticker",
    "video_note": "update.kind.video_note",
    "video": "update.kind.video",
    "animation": "update.kind.animation",
    "story": "update.kind.story",
    "game": "update.kind.game",
    "invoice": "update.kind.invoice",
    "paid_media": "update.kind.paid_media",
    "giveaway": "update.kind.giveaway",
}
# Rich messages (Bot API, "Rich messages"): blocks without quotable text, and the keys of an unknown block or rich text
# that may hold text (a future type is read through them instead of refusing the message)
RICH_SILENT_BLOCKS = ("divider", "anchor", "buttons")
RICH_QUOTATION_BLOCKS = ("blockquote", "expandable_blockquote", "pullquote")
RICH_TEXT_KEYS = ("text", "summary", "caption", "credit", "expression", "alternative_text")
# Parts of a message that are no content of its own: the generic fallback never reads text from them (the replied-to
# message, the quote, the sender, the buttons under it, …)
NOT_CONTENT_KEYS = (
    "from",
    "chat",
    "sender_chat",
    "sender_business_bot",
    "via_bot",
    "reply_to_message",
    "external_reply",
    "quote",
    "reply_to_story",
    "forward_origin",
    "reply_markup",
    "link_preview_options",
    "entities",
    "caption_entities",
)
GATE_DATA = re.compile(r"^gate:([0-9a-f-]{36}):(ok|no)$")
GATE_TTL_SECONDS = 3600
# Alarms (alarms.tf): the topic that delivers them and the names of this project's alarms; empty: alarms are off
ALARM_TOPIC_ARN = os.environ.get("ALARM_TOPIC_ARN", "")
ALARM_NAME_PREFIX = os.environ.get("ALARM_NAME_PREFIX", "")
# An alarm whose state changed longer ago than this is no news (a replayed or forged event): nothing is said
ALARM_MAX_AGE_SECONDS = 3600
ALARM_DESCRIPTION_MAX = 300
# One marker per alarm state change said in the chat (state/alarms/<name>@<UTC time of the change>, written once)
ALARM_MARKER_PREFIX = "state/alarms/"
# The states the owner hears about (alarms.tf sends no INSUFFICIENT_DATA): icon and catalogue key. An OK is news only
# after an ALARM (a new alarm goes INSUFFICIENT_DATA → OK once its metric has data)
ALARM_STATES = {"ALARM": ("🚨", "alarm.state.alarm"), "OK": ("✅", "alarm.state.ok")}
# What the owner reads for the alarms of alarms.tf, by the alarm's name after the prefix (in the chat language); any other
# alarm of the project: its own description
ALARM_PROCESS_ERRORS = {"worker-errors": "alarm.process.worker", "fast-lane-errors": "alarm.process.fast-lane"}
ALARM_LAMBDA_ERRORS = {
    "dev-bot-lambda-errors": "alarm.lambda.dev-bot",
    "dev-ops-lambda-errors": "alarm.lambda.dev-ops",
    "fast-lane-lambda-errors": "alarm.lambda.fast-lane",
}

# dev-bot may not list the buckets: a missing record reads as AccessDenied there
state_store = StateStore(s3, STATE_BUCKET, access_denied_is_missing=True)
ops_store = StateStore(s3, OPS_BUCKET, access_denied_is_missing=True)
# Gate decisions: written once (s3_once adds If-None-Match: *), a second write is a StateConflict
gate_decisions = StateStore(s3_once, OPS_BUCKET)

_config = None
_telegram = None
_language_cache = {}


def language():
    """The owner's chat language (/language: `shared.language` of state/settings.json), read once per
    invocation; English when the file is missing, unreadable or names no known language."""
    if "value" not in _language_cache:
        _language_cache["value"] = settings_language(state_store.get(SETTINGS_KEY))
    return _language_cache["value"]


def msg(key, **params):
    """The catalogue phrase `key` (gate_messages.py) in the chat language."""
    return t(language(), key, **params)


def reason_of(error):
    """gate_common.owner_reason in the chat language."""
    return owner_reason(error, language())


def config():
    """Bot token, owner chat id and webhook secret (cached per Lambda instance)."""
    global _config
    if _config is None:
        oncall = json.loads(secrets.get_secret_value(SecretId=ONCALL_SECRET_ARN)["SecretString"])
        dev = json.loads(secrets.get_secret_value(SecretId=DEV_SECRET_ARN)["SecretString"])
        _config = {
            "bot_token": oncall["telegram_bot_token"],
            "chat_id": str(oncall["telegram_chat_id"]),
            "webhook_secret": dev.get("telegram_webhook_secret", ""),
        }
        _config_read_at["at"] = time.time()
    return _config


# A request whose secret token does not match makes dev-bot read its secrets again, at most this often (a stranger's
# requests cannot make it read them more)
CONFIG_REREAD_SECONDS = 60
_config_read_at = {}


def config_reread():
    """config() read again when the last read is older than CONFIG_REREAD_SECONDS, else the cached one."""
    global _config, _telegram
    now = time.time()
    if now - _config_read_at.get("at", 0) >= CONFIG_REREAD_SECONDS:
        _config_read_at["at"] = now
        _config, _telegram = None, None
    return config()


def telegram():
    """The Bot API client for the owner's chat (one per Lambda instance)."""
    global _telegram
    if _telegram is None:
        cfg = config()
        _telegram = TelegramApi(cfg["bot_token"], cfg["chat_id"])
    return _telegram


def bot_api(method, payload):
    """Call the Bot API; never raises for the call itself (a status that does not arrive must not fail the command),
    nor for a token not in the Bot API format (logged without it)."""
    try:
        api = telegram()
    except TelegramError as error:
        print(error)
        return
    api.call_quietly(method, payload)


def say(text):
    bot_api("sendMessage", TelegramApi.plain(config()["chat_id"], text))


# A hand-over in the chat: the whole task and the fast lane's context, folded when long (Telegram's message limit is
# 4096 characters)
HANDOVER_TASK_MAX = 3000
HANDOVER_CONTEXT_MAX = 800
HANDOVER_CONTEXT_RE = re.compile(r"\[Context from the fast lane[^:]*: (.*)\]\s*$", re.S)


def clip(text, limit):
    text = str(text or "").strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


def say_task(head, task, context=None):
    """`head`, then the whole task (and the fast lane's context) in expandable quotes, so the owner sees all of it."""
    parts = [html.escape(head), f"<blockquote expandable>{html.escape(clip(task, HANDOVER_TASK_MAX))}</blockquote>"]
    if context:
        parts.append(
            f"{html.escape(msg('handover.context'))}<blockquote expandable>"
            f"{html.escape(clip(context, HANDOVER_CONTEXT_MAX))}</blockquote>"
        )
    bot_api("sendMessage", TelegramApi.html(config()["chat_id"], "\n".join(parts)))


def handover_task_and_context(reason, text):
    """The task to show (the fast lane's reason: the whole task since it sends it; the message's "Task:" part
    otherwise) and the fast lane's context note from the message text, if any."""
    text = str(text or "")
    found = HANDOVER_CONTEXT_RE.search(text)
    context = found.group(1).strip() if found else None
    body = text[: found.start()] if found else text
    body = body.strip()
    if body.startswith("Task:"):
        body = body[len("Task:") :].strip()
    task = body if len(body) > len(reason) else reason
    return (task or msg("handover.untitled")), context


def task_view(task):
    """What dev-bot uses of an ECS task: {arn, lastStatus, startedAt, taskDefinitionArn}."""
    return {
        "arn": task.get("taskArn"),
        "lastStatus": task.get("lastStatus", ""),
        "startedAt": task.get("startedAt"),
        "taskDefinitionArn": task.get("taskDefinitionArn", ""),
    }


def worker_tasks():
    """Tasks of the worker that are starting or running: [task_view] (on Hetzner the current run's server)."""
    if HETZNER:
        snapshot = hetzner_snapshot()
        hetzner_clear_done_down(snapshot)
        return hetzner_worker.views(snapshot["servers"], snapshot["run"], time.time(), snapshot["progress"])[0]
    arns = ecs.list_tasks(cluster=CLUSTER_ARN, desiredStatus="RUNNING").get("taskArns", [])
    if not arns:
        return []
    tasks = ecs.describe_tasks(cluster=CLUSTER_ARN, tasks=arns).get("tasks", [])
    return [task_view(t) for t in tasks]


def stopping_tasks():
    """Tasks of the worker that were stopped and are still shutting down (saving the session to S3): [task_view] (on
    Hetzner the servers of a stop under way, or of a previous run not yet deleted)."""
    if HETZNER:
        snapshot = hetzner_snapshot()
        return hetzner_worker.views(snapshot["servers"], snapshot["run"], time.time(), snapshot["progress"])[1]
    arns = ecs.list_tasks(cluster=CLUSTER_ARN, desiredStatus="STOPPED").get("taskArns", [])
    if not arns:
        return []
    tasks = ecs.describe_tasks(cluster=CLUSTER_ARN, tasks=arns).get("tasks", [])
    return [task_view(t) for t in tasks if t.get("lastStatus") != "STOPPED"]


def worker_stopping():
    """True while a stopped worker task is still shutting down (saving its session to S3)."""
    return bool(stopping_tasks())


def task_family(arn):
    """The family of a task definition ARN (…:task-definition/<family>:<revision>, or without the revision)."""
    name = str(arn or "").rsplit("/", 1)[-1]
    family, _, revision = name.rpartition(":")
    return family if family and revision.isdigit() else name


_candidate_cache = {}


def candidate():
    """The candidate mode record (gate/candidate.json in the ops bucket) while it is on, else None; read once per
    invocation."""
    if not CANDIDATE_TASK_DEFINITION_ARN:
        return None
    if "record" not in _candidate_cache:
        record = None
        try:
            stored = ops_store.read(CANDIDATE_KEY)
            record = stored.value if stored else None
        except Exception as error:
            print(f"candidate record: {error!r}")
        _candidate_cache["record"] = record if isinstance(record, dict) and record.get("digest") else None
    return _candidate_cache["record"]


def write_candidate(changes):
    """Merge `changes` into the candidate record, conditionally on the version read (image-candidate or a parallel
    invocation may rewrite or remove it meanwhile): on a conflict the record is read again and the merge retried once,
    then StateConflict. A record that is gone stays gone (candidate mode ended meanwhile). Returns the record written,
    or None."""
    for attempt in range(1, CANDIDATE_WRITE_ATTEMPTS + 1):
        stored = ops_store.read(CANDIDATE_KEY)
        record = stored.value if stored else None
        if not isinstance(record, dict) or not record.get("digest"):
            _candidate_cache["record"] = None
            return None
        updated = {**record, **changes}
        try:
            ops_store.put(CANDIDATE_KEY, updated, if_match=stored.etag)
        except StateConflict:
            if attempt == CANDIDATE_WRITE_ATTEMPTS:
                raise
            print(f"candidate record changed meanwhile: read again (attempt {attempt} of {CANDIDATE_WRITE_ATTEMPTS})")
            continue
        _candidate_cache["record"] = updated
        return updated
    return None


def candidate_off(note):
    """Back to :latest: the record goes, the fast lane's messages go to the regular function again."""
    ops_store.delete(CANDIDATE_KEY)
    _candidate_cache["record"] = None
    say(note)
    refresh_status()


def fast_lane_function():
    record = candidate()
    return CANDIDATE_FAST_LANE_FUNCTION if record and CANDIDATE_FAST_LANE_FUNCTION else FAST_LANE_FUNCTION


def fast_lane_queue():
    record = candidate()
    return CANDIDATE_FAST_LANE_QUEUE_URL if record and CANDIDATE_FAST_LANE_QUEUE_URL else FAST_LANE_QUEUE_URL


def candidate_image_digest():
    """The digest the candidate task definition's tag (protected repository) points at now (None when it is missing)."""
    try:
        details = ecr.describe_images(repositoryName=CANDIDATE_REPO, imageIds=[{"imageTag": CANDIDATE_IMAGE_TAG}])
        images = details.get("imageDetails") or []
        return images[0].get("imageDigest") if images else None
    except Exception as error:
        if "ImageNotFound" not in repr(error):
            raise
        return None


def candidate_reply(record):
    """What the owner reads under ✅ of a test request (image-candidate reports the result itself)."""
    running = any(t["lastStatus"] in ("RUNNING", "PROVISIONING", "PENDING") for t in worker_tasks())
    # A worker already running stays on :latest; the next start is the candidate one (a /down before any candidate
    # worker ran keeps candidate mode, see down)
    return msg("candidate.copying_while_running" if running else "candidate.copying", tag=record.get("tag"))


def candidate_tick():
    """Minute tick: candidate mode ends an hour after the last candidate worker stopped (none running, none still
    shutting down: a worker that ran longer than the hour is stopping, and its stop starts the hour again)."""
    record = candidate()
    if record and time.time() > record.get("until", 0) and not worker_tasks() and not worker_stopping():
        candidate_off(msg("candidate.off_idle", tag=record.get("tag")))


def start_worker(up_at):
    """Run the worker task (the candidate one in candidate mode); messages sent before `up_at` (unix seconds) are skipped
    by it. True on success."""
    record = candidate()
    task_definition, environment = TASK_DEFINITION_ARN, [{"name": "UP_AT", "value": str(up_at)}]
    if record:
        # Only the image the owner approved: the tag may have been moved since (image-build runs branch code)
        try:
            current = candidate_image_digest()
        except Exception as error:
            print(f"candidate image check failed: {error!r}")
            say(msg("candidate.check_failed", reason=reason_of(error)))
            return False
        if current != record["digest"]:
            candidate_off(
                msg(
                    "candidate.image_changed",
                    current=(current or msg("candidate.image_missing"))[:19],
                    approved=record["digest"][:19],
                )
            )
            return False
        # Candidate mode may have ended meanwhile (the tick, image-candidate): then the regular worker starts
        if write_candidate({"until": int(time.time()) + CANDIDATE_IDLE_SECONDS}):
            task_definition = CANDIDATE_TASK_DEFINITION_ARN
            environment.append({"name": "CANDIDATE_TAG", "value": record.get("tag", "")})
        else:
            record = None
    if HETZNER:
        candidate_tag = next((e["value"] for e in environment if e["name"] == "CANDIDATE_TAG"), "")
        started, run_id = hetzner_start(up_at, task_definition, candidate_tag)
        if not started:
            return False
        if run_id is None:
            # Another start claimed the run meanwhile: that worker gets this message too
            return True
        mark_starting(starting_run=run_id)
        if record:
            candidate_started(record)
            say(msg("candidate.starting", tag=record.get("tag")))
        return True
    try:
        response = ecs.run_task(
            cluster=CLUSTER_ARN,
            taskDefinition=task_definition,
            launchType="FARGATE",
            count=1,
            startedBy=STARTED_BY,
            # The task carries the task definition's tags (Project): its Fargate cost counts in the project budget
            propagateTags="TASK_DEFINITION",
            networkConfiguration={
                "awsvpcConfiguration": {
                    "subnets": SUBNET_IDS,
                    "securityGroups": SECURITY_GROUP_IDS,
                    "assignPublicIp": "ENABLED",
                }
            },
            overrides={
                "containerOverrides": [
                    {
                        "name": CONTAINER_NAME,
                        # Messages sent before this start (left in the queue) are skipped by the worker; CANDIDATE_TAG:
                        # the pinned status shows 🧪
                        "environment": environment,
                    }
                ]
            },
        )
        failures = response.get("failures") or []
        if failures or not response.get("tasks"):
            reason = "; ".join(f"{f.get('reason')} {f.get('detail') or ''}".strip() for f in failures)
            print(f"worker start failed: {reason or 'no task and no failure'}: {json.dumps(failures, default=str)}")
            say(msg("worker.start_failed", reason=ecs_reason(reason)))
            return False
    except Exception as error:
        print(f"worker start failed: {error!r}")
        say(msg("worker.start_failed", reason=reason_of(error)))
        return False
    mark_starting()
    if record:
        candidate_started(record)
        say(msg("candidate.starting", tag=record.get("tag")))
    return True


def candidate_started(record):
    """The first candidate worker of this candidate mode started: from now on /down ends the mode (before that a /down
    only stops a worker still on :latest). Best effort: without the mark the minute tick still ends it."""
    if record.get("started"):
        return
    try:
        write_candidate({"started": int(time.time())})
    except Exception as error:
        print(f"candidate started mark: {error!r}")


# ------------------------------------------------------------------------------------------------ Hetzner backend
# worker_backend = "hetzner" (hetzner_worker.py: the API, the certificates, the decisions). Every look at the worker is
# one snapshot per invocation (the servers, then the run record, then the progress record), read again after a write.

_hetzner_cache = {}
_hetzner_secret = {}


def hetzner_secret():
    """The Hetzner secret (hcloud_token, ca_private_key), read once per Lambda instance; only dev-bot reads it."""
    if "value" not in _hetzner_secret:
        _hetzner_secret["value"] = json.loads(secrets.get_secret_value(SecretId=HETZNER_SECRET_ARN)["SecretString"])
    return _hetzner_secret["value"]


def hetzner_api():
    if "api" not in _hetzner_secret:
        _hetzner_secret["api"] = hetzner_worker.HetznerApi(hetzner_secret()["hcloud_token"])
    return _hetzner_secret["api"]


def hetzner_snapshot(refresh=False):
    """{servers, run, etag, progress}: the servers listed first, so a server's run is the record read after it or an
    ended one (a server is created only after its run's claim)."""
    if refresh or "snapshot" not in _hetzner_cache:
        servers = hetzner_api().servers(HETZNER_SETTINGS["name_prefix"])
        stored = ops_store.read(hetzner_worker.RUN_KEY)
        _hetzner_cache["snapshot"] = {
            "servers": servers,
            "run": stored.value if stored else None,
            "etag": stored.etag if stored else None,
            "progress": state_store.get(PROGRESS_KEY),
        }
    return _hetzner_cache["snapshot"]


def hetzner_clear_done_down(snapshot):
    """A /down the worker stopped for is cleared from the run record whenever dev-bot looks at the worker (every
    message routed to a parked worker's queue looks first, and only a message in the queue wakes it), not only by the
    minute tick, which may miss a stop and a wake that both fall between two ticks. Conditional over the snapshot; a
    conflict or a failed write is left to the next look (the tick clears it too)."""
    run = snapshot["run"]
    if not hetzner_worker.down_done(run, snapshot["progress"]):
        return
    try:
        ops_store.put(hetzner_worker.RUN_KEY, hetzner_worker.without_down(run), if_match=snapshot["etag"])
    except Exception as error:
        print(f"hetzner: clearing the done /down of run {run.get('id')}: {error!r} (the next look clears it)")
    _hetzner_cache.clear()


def hetzner_ca():
    """The CA: its certificate from the trust anchor (the one IAM trusts), its key from the Hetzner secret."""
    anchor = rolesanywhere.get_trust_anchor(trustAnchorId=HETZNER_SETTINGS["trust_anchor_arn"].rsplit("/", 1)[-1])
    certificate = anchor["trustAnchor"]["source"]["sourceData"]["x509CertificateData"]
    return hetzner_worker.load_ca(certificate, hetzner_secret()["ca_private_key"])


def hetzner_end_run(run_id, outcome):
    """End run `run_id` after a failed start (conditional over the record read; a record of another run is left)."""
    stored = ops_store.read(hetzner_worker.RUN_KEY)
    run = stored.value if stored else None
    if not run or run.get("id") != run_id or run.get("state") == "ended":
        return
    ops_store.put(
        hetzner_worker.RUN_KEY,
        {**run, "state": "ended", "outcome": outcome, "endedAt": int(time.time())},
        if_match=stored.etag,
    )


def hetzner_start(up_at, task_definition, candidate_tag):
    """Start a run on a new server: (started, run id). (True, None) when a run already starts or runs (another start
    claimed it first), or a previous one is still stopping (the start is then pending). The run is claimed by a
    conditional write before anything is created; the server's id is merged in after."""
    # A finished run (its server off) is ended and its server deleted first; no pending start from inside
    hetzner_tick(consume_pending=False)
    snapshot = hetzner_snapshot(refresh=True)
    run = snapshot["run"]
    if not hetzner_worker.claimable(run, snapshot["servers"]):
        if not (hetzner_worker.active(run) and run.get("state") == "starting"):
            # A previous run is still stopping (a race with the caller's own check): started once it is off
            pending = state_store.get(PENDING_START_KEY) or {}
            state_store.put(PENDING_START_KEY, {"up_at": min(up_at, int(pending.get("up_at", up_at)))})
        return True, None
    run_id = hetzner_worker.new_run_id()
    now = int(time.time())
    record = {
        "id": run_id,
        "state": "starting",
        "createdAt": now,
        "upAt": int(up_at),
        "taskDefinitionArn": task_definition,
        "candidateTag": candidate_tag,
        "serverId": None,
        # Certificates of the run before it that the CRL does not hold yet: they stay pending
        "revoke": (run or {}).get("revoke") or [],
    }
    try:
        ops_store.put(hetzner_worker.RUN_KEY, record, if_match=snapshot["etag"], if_none_match=not snapshot["etag"])
    except StateConflict:
        print("hetzner: another start claimed the run meanwhile")
        _hetzner_cache.clear()
        return True, None
    _hetzner_cache.clear()
    settings = HETZNER_SETTINGS
    server = None
    try:
        definition = ecs.describe_task_definition(taskDefinition=task_definition)["taskDefinition"]
        launch_settings = hetzner_cloud_init.run_settings(
            definition, settings, run_id=run_id, up_at=up_at, billed_since=now, candidate_tag=candidate_tag
        )
        until = now + int(settings["max_run_seconds"]) + hetzner_worker.CERTIFICATE_MARGIN_SECONDS
        ca = hetzner_ca()
        issued = {
            role: hetzner_worker.issue_certificate(
                ca, hetzner_worker.certificate_subject(settings["name_prefix"], role, run_id), until
            )
            for role in ("host", "worker")
        }
        user_data = hetzner_cloud_init.user_data(launch_settings, {role: cert[:2] for role, cert in issued.items()})
        api = hetzner_api()
        firewall = api.firewall(settings["name_prefix"])
        server, location = api.create_server(
            hetzner_worker.server_request(settings["name_prefix"], run_id, settings, user_data, firewall),
            settings["locations"],
        )
    except Exception as error:
        print(f"worker start failed: {error!r}")
        try:
            hetzner_end_run(run_id, "start_failed")
        except Exception as end_error:
            print(f"hetzner: run {run_id} not ended: {end_error!r} (the tick ends it)")
        say(msg("worker.start_failed", reason=reason_of(error)))
        return False, None
    print(f"hetzner: run {run_id} on server {server['id']} ({settings['server_type']}, {location})")
    details = {
        "serverId": server["id"],
        "location": location,
        "serials": [cert[2] for cert in issued.values()],
        "certificatesUntil": until,
    }
    for _attempt in range(2):
        stored = ops_store.read(hetzner_worker.RUN_KEY)
        current = stored.value if stored else None
        if not current or current.get("id") != run_id:
            # Another run was claimed meanwhile (this one ended and a new one began): not this run's server any more
            print(f"hetzner: run {run_id} is no longer the current one: deleting its server {server['id']}")
            hetzner_api().delete(server["id"])
            return False, None
        if current.get("state") == "ended":
            # Ended meanwhile because its server took longer than the creation grace: taken back with it (the hour is
            # paid; a new start would bill another)
            print(f"hetzner: run {run_id} ended before its server {server['id']} was recorded: taken back")
            current = {key: value for key, value in current.items() if key not in ("outcome", "endedAt")}
            current["state"] = "starting"
        try:
            ops_store.put(hetzner_worker.RUN_KEY, {**current, **details}, if_match=stored.etag)
            if (current.get("recovery") or {}).get("heldOff"):
                # /down came while the server was being created: it stays off, held to its backstop
                hetzner_poweroff(server["id"])
            break
        except StateConflict:
            # /down meanwhile: its state stays, the server's id is merged into it
            continue
    _hetzner_cache.clear()
    return True, run_id


def hetzner_down():
    """/down. A worker that runs gets it through its queue (a `down` message: it stops, saves, says so, and its server
    stays, parked, to its billed hour; the run record notes when, and the tick shuts the server down if the worker has
    not stopped within STOP_GRACE_SECONDS). A worker not started yet: its server is powered off and held to its backstop
    (hetzner_worker.down_hold; a message or /up powers it on again). Returns when a held server is let go (unix seconds),
    or None."""
    for _attempt in range(2):
        snapshot = hetzner_snapshot(refresh=True)
        run = snapshot["run"]
        if not run or run.get("state") != "starting":
            return None
        now = int(time.time())
        state, _updated = hetzner_worker.worker_progress(snapshot["progress"], run)
        if state in ("starting", "running"):
            try:
                ops_store.put(hetzner_worker.RUN_KEY, {**run, "downRequestedAt": now}, if_match=snapshot["etag"])
            except StateConflict:
                continue
            sqs.send_message(
                QueueUrl=QUEUE_URL,
                MessageBody=json.dumps({"down": True, "date": now}),
                MessageGroupId=str(config()["chat_id"]),
                MessageDeduplicationId=f"down-{run['id']}-{now}",
            )
            _hetzner_cache.clear()
            return None
        plan = hetzner_worker.down_hold(run, snapshot["servers"], now)
        try:
            ops_store.put(hetzner_worker.RUN_KEY, plan["run"], if_match=snapshot["etag"])
        except StateConflict:
            continue
        for server_id in plan["poweroff"]:
            hetzner_poweroff(server_id)
        _hetzner_cache.clear()
        own = hetzner_worker.run_servers(snapshot["servers"], run)
        return hetzner_worker.billed_edge(own[0]["created"], now) - hetzner_worker.PARK_BACKSTOP_SECONDS if own else None
    return None


def hetzner_poweroff(server_id):
    """Held off: a hard power-off; a failure is sent again by the tick."""
    try:
        hetzner_api().poweroff(server_id)
    except Exception as error:
        print(f"hetzner: poweroff of {server_id}: {error!r} (sent again by the tick)")


def hetzner_sync_crl(pending):
    """The trust anchor's CRL with `pending` ([{serial, until}]) in it; raises when it could not be written."""
    ca = hetzner_ca()
    for _attempt in range(2):
        stored = ops_store.read(hetzner_worker.REVOKED_KEY)
        record = stored.value if stored else {}
        now = int(time.time())
        entries = hetzner_worker.revoked_entries(record, pending, now)
        crl = hetzner_worker.revocation_list(ca, entries, now)
        crl_id = record.get("crlId")
        if crl_id:
            rolesanywhere.update_crl(crlId=crl_id, crlData=crl)
        else:
            crl_id = rolesanywhere.import_crl(
                name=f"{HETZNER_SETTINGS['name_prefix']}-dev-worker",
                crlData=crl,
                enabled=True,
                trustAnchorArn=HETZNER_SETTINGS["trust_anchor_arn"],
                tags=[{"key": "Project", "value": HETZNER_SETTINGS["project"]}],
            )["crl"]["crlId"]
        try:
            ops_store.put(
                hetzner_worker.REVOKED_KEY,
                {"crlId": crl_id, "entries": entries},
                if_match=stored.etag if stored else None,
                if_none_match=not stored,
            )
            return
        except StateConflict:
            continue
    raise StateConflict("the revoked record changed twice meanwhile")


def hetzner_revoke_pending():
    """Every tick: an ended run's certificates still waiting in its record (`revoke`) go into the CRL, then leave the
    record; a failure is tried again on the next tick, and after REVOKE_REPORT_AFTER failures one 🔴 says so. A run that
    is recovered on its server keeps its certificates (nothing waits)."""
    stored = ops_store.read(hetzner_worker.RUN_KEY)
    run = stored.value if stored else None
    pending = (run or {}).get("revoke") or []
    if not pending:
        return
    try:
        hetzner_sync_crl(pending)
    except Exception as error:
        failures = int(run.get("revokeFailures") or 0) + 1
        print(f"hetzner: certificates of run {run.get('id')} not revoked ({failures}): {error!r} (tried again)")
        try:
            ops_store.put(hetzner_worker.RUN_KEY, {**run, "revokeFailures": failures}, if_match=stored.etag)
        except StateConflict:
            return
        if failures == hetzner_worker.REVOKE_REPORT_AFTER:
            hours = max(1, int((max(item.get("until", 0) for item in pending) - time.time()) // 3600))
            say(msg("hetzner.revoke_failed", count=failures, hours=hours, reason=reason_of(error)))
        _hetzner_cache.clear()
        return
    try:
        ops_store.put(
            hetzner_worker.RUN_KEY, {**run, "revoke": [], "revokeFailures": 0}, if_match=stored.etag
        )
    except StateConflict:
        print("hetzner: the run record changed meanwhile: its revocation is confirmed on the next tick")
    _hetzner_cache.clear()


def hetzner_clock(moment):
    """hh:mm of a unix time in the owner's working zone."""
    return datetime.fromtimestamp(moment, ZoneInfo(owner_zone())).strftime("%H:%M")


def hetzner_held_until(now):
    """When the current run's server would be let go if its worker stopped now (the park's end), or None."""
    snapshot = hetzner_snapshot()
    own = hetzner_worker.run_servers(snapshot["servers"], snapshot["run"])
    if not own:
        return None
    end = hetzner_worker.billed_edge(own[0]["created"], now) - hetzner_worker.PARK_LEAD_SECONDS
    return end if now < end else None


def hetzner_wake():
    """A message for a parked worker's server: its next look at the queue starts the worker again there."""
    now = int(time.time())
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps({"wake": True, "date": now}),
        MessageGroupId=str(config()["chat_id"]),
        MessageDeduplicationId=f"wake-{now}",
    )


def hetzner_queue_waits():
    """Messages wait in the worker's queue (an approximate count; best effort: False when it cannot be read)."""
    try:
        attributes = sqs.get_queue_attributes(QueueUrl=QUEUE_URL, AttributeNames=["ApproximateNumberOfMessages"])
        return int((attributes.get("Attributes") or {}).get("ApproximateNumberOfMessages") or 0) > 0
    except Exception as error:
        print(f"hetzner: queue count: {error!r}")
        return False


def hetzner_line(line):
    """A line of hetzner_worker's plans: its params, a reason by its catalogue key, a time as hh:mm in the owner's zone."""
    key, params = line
    params = dict(params)
    if "reason" in params:
        params["reason"] = msg(params["reason"], **(params.pop("reason_params", None) or {}))
    if "until" in params:
        params["until"] = hetzner_clock(params["until"])
    return msg(key, **params, saved=last_save_time())


def hetzner_recover(server_id, action):
    """One attempt on the same server (power it on, or reset it); a failure is the next look's to retry."""
    try:
        (hetzner_api().poweron if action == "poweron" else hetzner_api().reset)(server_id)
    except Exception as error:
        print(f"hetzner: {action} of {server_id}: {error!r} (the next look tries again)")


def hetzner_retry():
    """A message or /up while the current run's server is held (its attempts spent): one more attempt on the same
    server, claimed by a conditional write (two at once: one attempt). True when one was made."""
    snapshot = hetzner_snapshot(refresh=True)
    run = snapshot["run"]
    own = hetzner_worker.run_servers(snapshot["servers"], run)
    plan = hetzner_worker.retry_record(run, own[0] if own else None, time.time())
    if plan is None:
        return False
    try:
        ops_store.put(hetzner_worker.RUN_KEY, plan["run"], if_match=snapshot["etag"])
    except StateConflict:
        print("hetzner: a retry was claimed meanwhile")
        _hetzner_cache.clear()
        return False
    _hetzner_cache.clear()
    for server_id, action in plan["recover"]:
        hetzner_recover(server_id, action)
    return True


def hetzner_hold():
    """/down while the run's server is being brought back: no more attempts; the server stays to its backstop."""
    snapshot = hetzner_snapshot(refresh=True)
    run = snapshot["run"]
    recovery = (run or {}).get("recovery")
    if not recovery or recovery.get("gaveUp"):
        return
    try:
        ops_store.put(
            hetzner_worker.RUN_KEY, {**run, "recovery": {**recovery, "gaveUp": True}}, if_match=snapshot["etag"]
        )
    except StateConflict:
        print("hetzner: the run changed meanwhile: /down's hold not written")
    _hetzner_cache.clear()


def hetzner_tick(consume_pending=True, announcement=None):
    """The minute tick's look at the servers (hetzner_worker.plan_tick): the run record first (conditional; another
    actor changed it meanwhile: nothing now, the next look decides), then the deletions, the shutdowns and their lines;
    an ended run: its certificates revoked, the progress record stopped; then a pending start once every server is
    off."""
    snapshot = hetzner_snapshot(refresh=True)
    now = time.time()
    plan = hetzner_worker.plan_tick(
        snapshot["run"], snapshot["servers"], snapshot["progress"], now, int(HETZNER_SETTINGS["max_run_seconds"])
    )
    run = snapshot["run"]
    if plan["run"] is not None:
        try:
            ops_store.put(hetzner_worker.RUN_KEY, plan["run"], if_match=snapshot["etag"])
        except StateConflict:
            print("hetzner: the run record changed meanwhile: the next look decides")
            _hetzner_cache.clear()
            return
        run = plan["run"]
    api = hetzner_api()
    deleted = set()
    for server_id, line in plan["delete"]:
        try:
            api.delete(server_id)
            deleted.add(server_id)
        except Exception as error:
            print(f"hetzner: delete of {server_id}: {error!r} (the next look deletes it)")
            continue
        if line:
            say(hetzner_line(line))
    for server_id in plan["shutdown"]:
        try:
            api.shutdown(server_id)
        except Exception as error:
            print(f"hetzner: shutdown of {server_id}: {error!r} (sent again by the next look)")
    for server_id, action in plan["recover"]:
        hetzner_recover(server_id, action)
    for server_id in plan["poweroff"]:
        hetzner_poweroff(server_id)
    for line in plan["say"]:
        if line:
            say(hetzner_line(line))
    _hetzner_cache.clear()
    state, _updated = hetzner_worker.worker_progress(snapshot["progress"], run)
    if hetzner_worker.active(run) and not run.get("recovery") and state in ("starting", "running") and consume_pending:
        # The parked server woke its worker for a message dev-bot had already counted as for a new run: that worker
        # reads the queue, no other one is started for it
        if state_store.get(PENDING_START_KEY) is not None:
            print("hetzner: the woken worker takes the pending start's messages")
            state_store.delete(PENDING_START_KEY)
    if plan["ended"]:
        if plan["run"].get("outcome") == "stopped" and hetzner_queue_waits():
            # A message came as the parked server was let go: a new run for it (the stopping path)
            pending = state_store.get(PENDING_START_KEY) or {}
            up_at = int(plan["run"].get("upAt") or time.time())
            state_store.put(PENDING_START_KEY, {"up_at": min(up_at, int(pending.get("up_at", up_at)))})
        # Candidate mode lasts an hour after its last worker stopped (task_stopped on ECS)
        if candidate():
            write_candidate({"until": int(time.time()) + CANDIDATE_IDLE_SECONDS})
        mark_stopped()
    # An ended run's certificates into the CRL: now, and on every tick until it holds them
    hetzner_revoke_pending()
    remaining = [server for server in snapshot["servers"] if server["id"] not in deleted]
    if consume_pending and hetzner_worker.claimable(run, remaining):
        start_pending(announcement)


# What ECS says about a failed start or an unexpected stop (RunTask failures, stoppedReason, stopCode, a container's
# reason), in plain words for the chat (catalogue keys); the first match wins, the raw text goes to the log
ECS_REASONS = [
    (re.compile(r"RESOURCE:|capacity is unavailable|insufficient capacity|no container instances", re.I), "ecs.no_capacity"),
    (re.compile(r"\bspot\b|SpotInterruption|TerminationNotice", re.I), "ecs.spot"),
    (re.compile(r"pull secrets|secretsmanager|ssm parameter", re.I), "ecs.secrets"),
    (re.compile(r"CannotPullContainer|pull image|pull registry auth|ImagePull|manifest unknown", re.I), "ecs.image_pull"),
    (re.compile(r"OutOfMemory|out of memory|\bOOM|memory usage", re.I), "ecs.out_of_memory"),
    (re.compile(r"network interface|(?-i:\bENI\b)|ResourceInitializationError", re.I), "ecs.task_setup"),
    (re.compile(r"/down from Telegram", re.I), "ecs.down_timeout"),
    (re.compile(r"stopped by user|UserInitiated", re.I), "ecs.stopped_by_user"),
    (re.compile(r"scaling activity|deployment|ServiceSchedulerInitiated|scheduler", re.I), "ecs.scheduler"),
    (re.compile(r"maintenance|retire", re.I), "ecs.maintenance"),
    (re.compile(r"CannotStartContainer|TaskFailedToStart|failed to start", re.I), "ecs.start_failed"),
    (re.compile(r"Essential container .*exited|EssentialContainerExited", re.I), "ecs.process_failed"),
]


def ecs_reason(text):
    """A plain-words reason for an ECS failure text (owner_reason when no ECS pattern matches); never the raw text."""
    text = str(text or "")
    found = next((key for pattern, key in ECS_REASONS if pattern.search(text)), None)
    return msg("reason.with_details", reason=msg(found)) if found else reason_of(text)


def update_progress_worker(state, *, unless_fresh_running=False, only_if=None, starting_run=None):
    """Set the progress record's worker state (`starting` / `stopped`), keeping its other fields; best effort. The record
    is the worker's: the write is conditional (the ETag read, or none when it did not exist), so a record the worker
    wrote in the meantime is never overwritten (on a conflict nothing is written). `unless_fresh_running`: leave a fresh
    `running` record alone; `only_if`: write only when the record's state is one of these. `starting_run` (Hetzner):
    marks the record as dev-bot's for that run (`startingRun`), so it is never taken for the worker's own (the worker
    writes its whole record, without it). True when written."""
    try:
        # Only a missing record means "none yet": a failed read raises and is never written over. dev-bot may not list
        # the bucket there, so S3 reports a missing record as AccessDenied rather than NoSuchKey; either way the write
        # below is IfNoneMatch: *, which never replaces a record that does exist
        stored = state_store.read(PROGRESS_KEY)
        etag = stored.etag if stored else None
        progress = stored.value if stored else {}
        if not isinstance(progress, dict):
            progress = {}
        if only_if is not None and progress.get("worker") not in only_if:
            return False
        if unless_fresh_running and progress.get("worker") == "running":
            updated = datetime.fromisoformat(str(progress.get("updatedAt")).replace("Z", "+00:00"))
            if 0 <= time.time() - updated.timestamp() <= PROGRESS_FRESH_SECONDS:
                return False
        now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        record = {**progress, "worker": state, "turnActive": False, "awaitingAnswer": False, "updatedAt": now}
        if starting_run:
            record["startingRun"] = starting_run
        state_store.put(PROGRESS_KEY, record, if_match=etag, if_none_match=not etag)
        return True
    except Exception as error:
        print(f"progress record ({state}): {error!r}")
        return False


def refresh_status():
    """Ask the fast lane to redraw the pinned status from S3 (its {"action": "refresh_status"} invocation), so the
    owner sees a starting or stopped worker at once; best effort."""
    if not FAST_LANE_FUNCTION:
        return
    try:
        lambda_client.invoke(
            FunctionName=fast_lane_function(),
            InvocationType="Event",
            Payload=json.dumps({"action": "refresh_status"}).encode(),
        )
    except Exception as error:
        print(f"status refresh: {error!r}")


def mark_starting(starting_run=None):
    """The progress record says the worker is being started (the pinned status shows it as such, the fast lane's note
    too), unless a fresh record says a worker is running; then the pinned status is redrawn."""
    if update_progress_worker("starting", unless_fresh_running=True, starting_run=starting_run):
        refresh_status()


def mark_stopped():
    """The worker's task stopped: a record still saying running or starting (a crash, a kill, a failed start: the worker
    wrote no `stopped` itself) says stopped now, and the pinned status is redrawn."""
    if update_progress_worker("stopped", only_if=("running", "starting")):
        refresh_status()


def request_start_after_stop(up_at):
    """A worker is still stopping: start a new one once it has stopped (its STOPPED event, see task_stopped)."""
    try:
        existing = state_store.get(PENDING_START_KEY) or {}
        up_at = min(up_at, int(existing.get("up_at", up_at)))
    except Exception:
        pass
    state_store.put(PENDING_START_KEY, {"up_at": up_at})
    if HETZNER:
        # No stop event on Hetzner: the tick's look ends a run whose server is off and starts the pending one once
        # every server of the project is off (now, or at the next minute)
        hetzner_tick(announcement=msg("worker.previous_stopped_starting"))
        return
    # It may have stopped between the check and the write: then its event saw no request, so start now (its STOPPED
    # event may still come after this start: task_stopped then names it the previous worker)
    if not worker_stopping() and not worker_tasks():
        start_pending(msg("worker.previous_stopped_starting"))


def start_pending(announcement=None):
    """Start the worker for a pending request, if there is one (exactly once: the request is deleted first)."""
    pending = state_store.get(PENDING_START_KEY)
    if pending is None:
        return False
    state_store.delete(PENDING_START_KEY)
    say(announcement or msg("worker.starting_new"))
    return start_worker(int(pending.get("up_at", time.time())))


def up(message):
    tasks = worker_tasks()
    if HETZNER and tasks and all(task.get("parked") for task in tasks):
        # Asleep on its server for the rest of its billed hour: woken there, no new server
        hetzner_wake()
        say(msg("hetzner.waking"))
        return
    if HETZNER and any(task.get("held") for task in tasks):
        # Its attempts spent, the server held to its billed hour: one more attempt on it, no new server
        say(msg("hetzner.retrying" if hetzner_retry() else "up.starting_already"))
        return
    if tasks:
        running = any(t["lastStatus"] == "RUNNING" for t in tasks)
        say(msg("up.running" if running else "up.starting_already"))
        return
    if worker_stopping():
        # A new task would restore the state before the stopping one has saved it: start after it stops
        say(msg("up.previous_stopping"))
        request_start_after_stop(message.get("date", int(time.time())))
        return
    say(msg("up.starting"))
    start_worker(message.get("date", int(time.time())))


def candidate_ran(record, tasks):
    """A candidate worker ran in this candidate mode: the record says so (`started`), or a worker task that runs or is
    still stopping has the candidate task definition's family (a record written before `started` existed, or a lost
    mark: the owner's /down of 2026-12-06 01:11 kept the mode while a candidate worker ran). `tasks`: the running ones,
    as listed before they were stopped."""
    if record.get("started"):
        return True
    family = task_family(CANDIDATE_TASK_DEFINITION_ARN)
    try:
        seen = list(tasks) + stopping_tasks()
    except Exception as error:
        print(f"stopping tasks: {error!r}")
        seen = list(tasks)
    return any(task_family(task.get("taskDefinitionArn")) == family for task in seen)


def down():
    tasks = worker_tasks()
    parked = HETZNER and bool(tasks) and all(task.get("parked") for task in tasks)
    recovering = HETZNER and any(task.get("recovering") or task.get("held") for task in tasks)
    if parked:
        # Asleep already; its server stays to the end of its billed hour (a new one would bill another)
        say(msg("hetzner.parked_down", time=hetzner_clock(tasks[0]["parkedUntil"])))
    elif recovering:
        # Being brought back (or held): no more attempts, the server stays to its billed hour's backstop
        hetzner_hold()
        say(msg("hetzner.parked_down", time=hetzner_clock(tasks[0]["heldUntil"])))
    elif not tasks:
        say(msg("down.not_running"))
    elif HETZNER:
        # Through the worker's queue (its server stays, parked, to its billed hour), or, before the worker started, its
        # server powered off and held to its backstop
        held = hetzner_held_until(time.time())
        held_off = hetzner_down()
        if held_off:
            say(msg("hetzner.down_held", time=hetzner_clock(held_off)))
        else:
            say(msg("hetzner.down", time=hetzner_clock(held)) if held else msg("down.stopping"))
    else:
        say(msg("down.stopping"))
        for task in [] if HETZNER else tasks:
            # SIGTERM: the worker saves the session to S3, reports and exits (stopTimeout 120 s)
            ecs.stop_task(cluster=CLUSTER_ARN, task=task["arn"], reason="/down from Telegram")
    record = candidate()
    if record and candidate_ran(record, tasks):
        candidate_off(msg("candidate.off_down", tag=record.get("tag")))
    elif record:
        # No candidate worker ran yet (✅ while a worker ran with :latest, then /down to switch): the mode stays
        say(msg("candidate.stays", tag=record.get("tag")))


def attachments_of(message):
    """Photos, voice, audio and files of a message (the "file" kinds of READ_KINDS): the worker downloads them through
    the Bot API."""
    found = []
    for kind, _name, read in READ_KINDS:
        item = message.get(kind)
        if read != "file" or not item:
            continue
        if kind == "photo":
            # Sizes ascending: the last one is the original resolution
            found.append({"kind": "photo", "file_id": item[-1]["file_id"], "mime_type": "image/jpeg"})
        else:
            found.append(
                {
                    "kind": kind,
                    "file_id": item["file_id"],
                    "file_name": item.get("file_name"),
                    "mime_type": item.get("mime_type"),
                    # Seconds of a voice / audio message: bounds the transcript's length (scripts/dev-worker/src/utils/TranscriptGuard.ts)
                    **({"duration": item["duration"]} if isinstance(item.get("duration"), int) else {}),
                }
            )
    return found


def checklist_text(checklist):
    """📋 title, then one "- [x] / - [ ] task" line per task (Bot API 9.1: a task is done when it has a completion)."""
    lines = [f"📋 Checklist: {checklist.get('title') or ''}".rstrip()]
    for task in checklist.get("tasks") or []:
        if isinstance(task, dict):
            done = bool(task.get("completion_date") or task.get("completed_by_user") or task.get("completed_by_chat"))
            lines.append(f"- [{'x' if done else ' '}] {task.get('text') or ''}".rstrip())
    return "\n".join(lines)


def poll_text(poll):
    kind = "Quiz" if poll.get("type") == "quiz" else "Poll"
    options = [f"- {o.get('text') or ''}" for o in poll.get("options") or [] if isinstance(o, dict)]
    return "\n".join([f"📊 {kind}: {poll.get('question') or ''}", *options])


def place_text(message):
    venue, location = message.get("venue"), message.get("location")
    if isinstance(venue, dict):
        where = venue.get("location") or {}
        name = ", ".join(filter(None, [venue.get("title"), venue.get("address")]))
        return f"📍 Venue: {name} ({where.get('latitude')}, {where.get('longitude')})"
    return f"📍 Location: {location.get('latitude')}, {location.get('longitude')}"


def contact_text(contact):
    name = " ".join(filter(None, [contact.get("first_name"), contact.get("last_name")]))
    return f"👤 Contact: {', '.join(filter(None, [name, contact.get('phone_number')]))}"


def rich_text(value):
    """A RichText as plain text: a string as it is, an array concatenated, a styled wrapper (bold, a mention, …)
    unwrapped to its text; a link keeps its URL after the text; buttons and anchors are no text."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "".join(rich_text(item) for item in value)
    if not isinstance(value, dict) or value.get("type") in ("button", "anchor"):
        return ""
    inner = next((rich_text(value[key]) for key in RICH_TEXT_KEYS if value.get(key)), "")
    url = value.get("url") if value.get("type") == "url" else None
    if isinstance(url, str) and url and url != inner:
        return f"{inner} ({url})" if inner else url
    return inner


def rich_caption(caption):
    """A RichBlockCaption (text, then credit) or a table's caption (a RichText): its non-empty lines."""
    if isinstance(caption, dict) and "type" not in caption:
        return [line for line in (rich_text(caption.get("text")), rich_text(caption.get("credit"))) if line]
    return [line for line in [rich_text(caption)] if line]


def rich_item_prefix(item):
    """A list item's mark: its checkbox, then its label ("1." / "a." of an ordered list as given, "- " for a bullet)."""
    box = ("[x] " if item.get("is_checked") else "[ ] ") if item.get("has_checkbox") else ""
    label = str(item.get("label") or "").strip()
    if label and label[-1].isalnum():
        label += "."
    return (f"{label} " if label and any(c.isalnum() for c in label) else "- ") + box


def rich_unknown(part):
    """A block of a type this code does not know: the texts under its text-like keys and its nested blocks, in order."""
    if isinstance(part, list):
        return [line for item in part for line in rich_unknown(item)]
    if not isinstance(part, dict):
        return []
    lines = []
    for key, value in part.items():
        if key == "blocks":
            lines += rich_blocks(value)
        elif key in RICH_TEXT_KEYS:
            lines += rich_caption(value)
        elif isinstance(value, (dict, list)):
            lines += rich_unknown(value)
    return lines


def rich_block(block):
    """One RichBlock as its lines: each quotable text of it (Bot API, ReplyParameters.quote_rich_texts) on its own line;
    list items marked, a quotation's lines start with "> ", a table row's cells joined by " | "."""
    if not isinstance(block, dict):
        return []
    kind = block.get("type")
    if kind in RICH_SILENT_BLOCKS:
        return []
    if kind in ("paragraph", "heading", "pre", "footer", "mathematical_expression"):
        return rich_caption(block.get("expression") if kind == "mathematical_expression" else block.get("text"))
    if kind == "list":
        lines = []
        for item in block.get("items") or []:
            if isinstance(item, dict):
                body = rich_blocks(item.get("blocks")) or [""]
                prefix = rich_item_prefix(item)
                lines += [(prefix + body[0]).rstrip(), *("  " + line for line in body[1:])]
        return lines
    if kind in RICH_QUOTATION_BLOCKS:
        body = rich_blocks(block.get("blocks")) + rich_caption(block.get("text"))
        credit = [f"— {line}" for line in rich_caption(block.get("credit"))]
        return [f"> {line}" for line in body + credit]
    if kind == "details":
        return rich_caption(block.get("summary")) + rich_blocks(block.get("blocks"))
    if kind == "table":
        rows = [
            " | ".join(rich_text(cell.get("text")) for cell in row if isinstance(cell, dict) and "text" in cell)
            for row in block.get("cells") or []
            if isinstance(row, list)
        ]
        return rich_caption(block.get("caption")) + [row for row in rows if row]
    if kind in ("collage", "slideshow"):
        return rich_blocks(block.get("blocks")) + rich_caption(block.get("caption"))
    if kind in ("photo", "video", "animation", "audio", "document", "voice_note", "map"):
        return rich_caption(block.get("caption"))
    return rich_unknown(block)


def rich_blocks(blocks):
    return [line for block in blocks for line in rich_block(block)] if isinstance(blocks, list) else []


def rich_message_text(rich):
    """A rich message (formatted text: headings, lists, quotations, tables, …) as plain text: its quotable texts joined
    by line feeds (the text a quote's position counts in, Bot API TextQuote.position), with list and quotation marks."""
    return "\n".join(rich_blocks(rich.get("blocks")))


def loose_text(message):
    """The last resort for a message of a type nothing above renders: the texts under text-like keys anywhere in its
    own parts (never the replied-to message, the sender or the buttons), so a new type with text is read, not refused."""
    parts = [value for key, value in message.items() if key not in NOT_CONTENT_KEYS and isinstance(value, (dict, list))]
    return "\n".join(line for line in rich_unknown(parts) if line.strip())


def dice_text(message):
    return f"🎲 Dice: {message['dice'].get('emoji') or '🎲'} {message['dice'].get('value')}"


# Every kind of message dev-bot reads, in the order it tries them: the message's key, the kind's name in the reply to a
# message it cannot read (catalogue), and how it is read: "text" (the string itself), "file" (an attachment the worker
# downloads, attachments_of) or a renderer of the message into text (text_of). Only these are read, and that reply lists
# exactly these: a new kind is one entry here.
READ_KINDS = (
    ("text", "update.read.text", "text"),
    ("caption", "update.read.caption", "text"),
    ("rich_message", "update.read.rich_text", lambda message: rich_message_text(message["rich_message"])),
    ("photo", "update.read.photo", "file"),
    ("voice", "update.read.voice", "file"),
    ("audio", "update.read.audio", "file"),
    ("document", "update.read.file", "file"),
    ("checklist", "update.read.checklist", lambda message: checklist_text(message["checklist"])),
    ("poll", "update.read.poll", lambda message: poll_text(message["poll"])),
    # A venue message carries its location too: the venue wins (place_text)
    ("venue", "update.read.place", place_text),
    ("location", "update.read.place", place_text),
    ("contact", "update.read.contact", lambda message: contact_text(message["contact"])),
    ("dice", "update.read.dice", dice_text),
)


def text_of(message):
    """The text of a message as the owner sees it: its text or caption, else a rendering of a message type without
    text (READ_KINDS: a rich message, a checklist, a poll, a location or venue, a contact, a dice roll), else any text
    found in its unknown parts; "" when there is none."""
    for kind, _name, read in READ_KINDS:
        value = message.get(kind)
        if read == "text" and isinstance(value, str) and value:
            return value
        if callable(read) and isinstance(value, dict):
            rendered = read(message)
            if rendered.strip():
                return rendered
    return loose_text(message)


def unsupported_reply(message):
    """The reply to a message dev-bot cannot read: that its type is not supported (named when it is a known Telegram
    type), then the kinds it reads (READ_KINDS, each name once)."""
    named = next((UNSUPPORTED_KIND_NAMES[key] for key in message if key in UNSUPPORTED_KIND_NAMES), None)
    head = msg("update.unsupported.named", kind=msg(named)) if named else msg("update.unsupported.other")
    kinds = ", ".join(dict.fromkeys(msg(name) for _kind, name, _read in READ_KINDS))
    return f"{head}\n{msg('update.supported', kinds=kinds)}"


def context_of(message):
    """What the message answers or carries over: the replied-to message (and the quoted part) and a forward's origin."""
    context = {}
    reply = message.get("reply_to_message")
    if reply:
        context["reply_to"] = {
            "text": text_of(reply)[:REPLY_MAX_CHARS],
            "from_bot": bool((reply.get("from") or {}).get("is_bot")),
            "date": reply.get("date", 0),
            "message_id": reply.get("message_id"),
            "attachments": [a["kind"] for a in attachments_of(reply)],
            # The attachments themselves (file ids stay valid): the worker downloads photos and files again for Claude;
            # a voice message is not transcribed again: the worker keeps transcripts by message id
            "files": attachments_of(reply),
        }
        quoted = message.get("quote") or {}
        # A quote chosen from a rich message may have an empty text: its quoted texts are in rich_texts
        quote = quoted.get("text") or "\n".join(rich_text(part) for part in quoted.get("rich_texts") or [])
        if quote:
            context["reply_to"]["quote"] = quote[:REPLY_MAX_CHARS]
    origin = message.get("forward_origin")
    if origin:
        sender = origin.get("sender_user") or {}
        context["forwarded_from"] = (
            " ".join(filter(None, [sender.get("first_name"), sender.get("last_name")]))
            + (" (bot)" if sender.get("is_bot") else "")
            or origin.get("sender_user_name")
            # MessageOriginChat (a group) has sender_chat, MessageOriginChannel has chat
            or (origin.get("sender_chat") or origin.get("chat") or {}).get("title")
            or origin.get("type", "unknown")
        )
    return context


def to_fast_lane(body, group, dedup):
    """Put a message (or a button press) into the fast lane's queue and wake it (one instance at a time: its own
    loop reads the queue, so a message sent while it answers joins the running answer)."""
    sqs.send_message(
        QueueUrl=fast_lane_queue(),
        MessageBody=json.dumps(body),
        MessageGroupId=group,
        MessageDeduplicationId=dedup,
    )
    lambda_client.invoke(
        FunctionName=fast_lane_function(), InvocationType="Event", Payload=json.dumps({"wake": True}).encode()
    )


def message_body(message, text, attachments):
    return {
        "text": text,
        "attachments": attachments,
        "date": message.get("date", 0),
        "message_id": message.get("message_id"),
        **context_of(message),
    }


def worker_routing_state():
    """The running worker's progress record, read once for routing: {"waits": the worker waits for the owner's answer
    (a question, a permission prompt, a plan review: that answer must reach the worker), "busy": it is in a turn}, both
    only from a fresh record; None when the record cannot be read (route as before: to the worker)."""
    try:
        stored = state_store.read(PROGRESS_KEY)
        progress = stored.value if stored else None
        if not isinstance(progress, dict):
            return None
        updated = datetime.fromisoformat(str(progress["updatedAt"]).replace("Z", "+00:00"))
        fresh = 0 <= time.time() - updated.timestamp() <= PROGRESS_FRESH_SECONDS
        return {
            "waits": fresh and progress.get("awaitingAnswer") is True,
            "busy": fresh and progress.get("turnActive") is True and progress.get("awaitingAnswer") is not True,
        }
    except Exception as error:
        print(f"progress record: {error}")
        return None


def fast_lane_busy():
    """True only when the fast lane's marker exists and is fresh: it still handles earlier messages. A missing marker,
    a stale one or any read error is False (the message is routed as if the fast lane were idle)."""
    try:
        # No marker is the usual case (None); without s3:ListBucket S3 reports a missing key as AccessDenied (403)
        stored = state_store.read(FAST_LANE_BUSY_KEY)
        if stored is None:
            return False
        updated = datetime.fromisoformat(str(stored.value["updatedAt"]).replace("Z", "+00:00"))
        return 0 <= time.time() - updated.timestamp() <= FAST_LANE_BUSY_FRESH_SECONDS
    except Exception as error:
        print(f"fast lane busy marker: {error}")
        return False


def forward(message, text, attachments):
    tasks = worker_tasks()
    running = any(t["lastStatus"] == "RUNNING" for t in tasks)
    if FAST_LANE_FUNCTION and not running:
        # The working worker is not running: the fast lane answers, and hands long tasks over (hand_over)
        to_fast_lane(
            message_body(message, text, attachments),
            str(message["chat"]["id"]),
            str(message["message_id"]),
        )
        return
    # The worker runs. The owner's decision (2026-11-16): every message goes to the fast lane, also while the worker
    # is free, and the fast lane hands over only what concerns the worker's work, so a free worker goes idle and stops
    # instead of staying up for the chat. Only an answer the worker waits for (a question, a permission prompt, a plan
    # review) goes straight to it; an unreadable record routes as before (to the worker).
    state = worker_routing_state() if FAST_LANE_FUNCTION else None
    to_fast = (state is not None and not state["waits"]) or (state is None and fast_lane_busy())
    if FAST_LANE_FUNCTION and to_fast:
        to_fast_lane(
            {**message_body(message, text, attachments), "workerBusy": bool(state and state["busy"])},
            str(message["chat"]["id"]),
            str(message["message_id"]),
        )
        return
    if not tasks:
        # Not running: start it for this message (it is delivered once the worker is ready)
        if worker_stopping():
            # Queue it and start a new worker once the stopping one has saved its session
            say(msg("forward.previous_stopping"))
            request_start_after_stop(message.get("date", int(time.time())))
        else:
            say(msg("forward.starting"))
            if not start_worker(message.get("date", int(time.time()))):
                return
        tasks = [{"lastStatus": "PROVISIONING"}]
        announced = True
    else:
        announced = False
        if HETZNER and any(t.get("held") for t in tasks) and hetzner_retry():
            say(msg("hetzner.retrying"))
            announced = True
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(message_body(message, text, attachments)),
        MessageGroupId=str(message["chat"]["id"]),
        MessageDeduplicationId=str(message["message_id"]),
    )
    if not announced and not any(t["lastStatus"] == "RUNNING" for t in tasks):
        say(msg("forward.queued"))


def agents_command(message, text, attachments):
    """`/agents` (owner, 2026-12-04): the subagent list with its switch buttons and the subagent view need the worker's
    live session, so a running worker gets the command straight into its queue (not through the fast lane, and without
    a "handed over" line: its list follows at once); with no running worker dev-bot answers itself (no subagents).
    Never starts a worker."""
    if any(t["lastStatus"] == "RUNNING" and not t.get("parked") for t in worker_tasks()):
        sqs.send_message(
            QueueUrl=QUEUE_URL,
            MessageBody=json.dumps(message_body(message, text, attachments)),
            MessageGroupId=str(message["chat"]["id"]),
            MessageDeduplicationId=str(message["message_id"]),
        )
        return
    say(msg("agents.no_worker"))


def gate_problem(record, message):
    """Why the pressed message must not start anything (None when it is the recorded request, as it was sent)."""
    if not record:
        return msg("gate.not_found")
    same = (
        record.get("message_id") == message.get("message_id")
        and not message.get("edit_date")
        and message.get("text") == record.get("text")
        and (message.get("reply_markup") or {}) == (record.get("reply_markup") or {})
    )
    if not same:
        return msg("gate.mismatch")
    if time.time() - record.get("created_at", 0) > GATE_TTL_SECONDS:
        return msg("gate.expired")
    return None


def start_gated_build(record):
    if record["kind"] == "tf":
        project, env = TF_APPLY_PROJECT, {"RUN_ID": record["id"]}
    elif record["kind"] == "image":
        project, env = IMAGE_PUBLISH_PROJECT, {"IMAGE": record["image"], "REF": record["sha"]}
    elif record["kind"] == "telegram":
        project, env = TELEGRAM_SETUP_PROJECT, {"REF": record["sha"]}
    elif record["kind"] == "merge":
        project, env = GITHUB_GATE_PROJECT, {"ACTION": "merge", "SHA": record["sha"], "PR": str(record["pr"])}
    elif record["kind"] == "release":
        project, env = GITHUB_GATE_PROJECT, {"ACTION": "release", "SHA": record["sha"], "VERSION": record["version"]}
    elif record["kind"] == "template_update":
        # The one kind that starts template-apply (it merges and applies the gate: nothing else may start it)
        if not TEMPLATE_APPLY_PROJECT:
            raise ValueError("template updates are off (no template-apply project)")
        project = TEMPLATE_APPLY_PROJECT
        env = {
            "PR": str(record["pr"]),
            "SHA": record["sha"],
            "VERSION": record["version"],
            "TAG_SHA": record["tag_sha"],
        }
    elif record["kind"] == "test":
        # Candidate mode (candidate.tf): image-candidate copies exactly these digests into the protected repository.
        # Only where the worker is built from this repository: elsewhere there is no image-candidate (and no candidate
        # mode), and a test request left from before is refused
        if not IMAGE_CANDIDATE_PROJECT:
            raise ValueError("candidate tests are off in this project (its worker comes from the template's releases)")
        project = IMAGE_CANDIDATE_PROJECT
        env = {
            "TAG": record["tag"],
            "DIGEST": record["digest"],
            "LAMBDA_DIGEST": record["lambda_digest"],
            "REQUEST_ID": record["id"],
        }
    else:
        raise ValueError(f"unknown kind {record['kind']}")
    # The build's chat lines in the owner's language (gate_messages.environment_language)
    env[LANGUAGE_ENV] = language()
    build = codebuild.start_build(
        projectName=project,
        environmentVariablesOverride=[{"name": k, "value": v, "type": "PLAINTEXT"} for k, v in env.items()],
    )
    return build["build"]["id"]


# A gate build runs one at a time (concurrent_build_limit 1): a ✅ while another build of the same project runs (two
# merges approved in a row) waits this many times, this many seconds apart, then says the request must come again
GATE_BUSY_RETRIES = 2
GATE_BUSY_WAIT_SECONDS = 4


def gate_busy(error):
    """CodeBuild refused a start because a build of the same project runs (the one-at-a-time limit)."""
    return "AccountLimitExceededException" in repr(error) or "Concurrent build limit" in str(error)


def start_gated_build_waiting(record):
    """start_gated_build, retried a little while another build of the same project runs."""
    for attempt in range(GATE_BUSY_RETRIES + 1):
        try:
            return start_gated_build(record)
        except Exception as error:
            if not gate_busy(error) or attempt == GATE_BUSY_RETRIES:
                raise
            print(f"gate {record.get('id')}: {record.get('kind')} build busy, waiting ({attempt + 1})")
            time.sleep(GATE_BUSY_WAIT_SECONDS)


def gate(query, request_id, decision):
    """✅ / 🚫 under a gated request (a plan of tf-plan, an image to publish): checked here, never by the worker."""
    message = query.get("message") or {}
    chat_id = config()["chat_id"]

    def answer(text):
        bot_api("answerCallbackQuery", TelegramApi.callback_answer(query["id"], text))

    def reply(text):
        bot_api("sendMessage", TelegramApi.reply(chat_id, text, message.get("message_id")))

    record = None
    try:
        stored = ops_store.read(f"gate/{request_id}.json")
        record = stored.value if stored else None
        if stored is None:
            print(f"gate {request_id}: no record")
    except Exception as error:
        print(f"gate {request_id}: no record ({error})")
    problem = gate_problem(record, message)
    if problem:
        print(f"gate {request_id}: refused: {problem}")
        answer(problem)
        return {"statusCode": 200, "body": "refused"}
    # Once: a second press (or a retried update) finds the decision already written
    try:
        gate_decisions.put(
            f"gate/{request_id}.decision.json",
            {"decision": decision, "at": int(time.time()), "user": (query.get("from") or {}).get("id")},
        )
    except StateConflict:
        # 412: already written; 409: written at the same moment by a parallel press
        answer(msg("gate.decided"))
        return {"statusCode": 200, "body": "decided"}
    # The buttons go; the message stays as the record of the request
    bot_api("editMessageReplyMarkup", TelegramApi.no_buttons(chat_id, message["message_id"]))
    if decision == "no":
        answer(msg("gate.rejected"))
        reply(msg("gate.rejected_reply"))
        return {"statusCode": 200, "body": "rejected"}
    try:
        build_id = start_gated_build_waiting(record)
    except Exception as error:
        print(f"gate {request_id}: start failed: {error!r}")
        if gate_busy(error):
            # Nothing started. The decision stays (written once) and the edited message cannot be approved again
            # (gate_problem): the request has to come as a new message
            answer(msg("gate.busy"))
            reply(msg("gate.busy_reply"))
            return {"statusCode": 200, "body": "busy"}
        answer(msg("gate.start_failed"))
        reply(msg("gate.start_failed_reply", reason=reason_of(error)))
        return {"statusCode": 200, "body": "start failed"}
    answer(msg("gate.started"))
    if record["kind"] == "test":
        reply(candidate_reply(record))
        return {"statusCode": 200, "body": "started"}
    if record["kind"] == "template_update":
        # template-apply sends the one message of the update (its result): nothing in between
        return {"statusCode": 200, "body": "started"}
    kind = record["kind"] if record["kind"] in ("tf", "image", "telegram", "merge", "release") else "other"
    what = msg(f"gate.what.{kind}", image=record.get("image"), pr=record.get("pr"), version=record.get("version"))
    reply(msg("gate.running", what=what, build=build_id.split(":")[-1][:8]))
    return {"statusCode": 200, "body": "started"}


def callback(query):
    """A button under a worker message: stop Telegram's spinner, then hand it to the running worker."""
    chat_id = str(((query.get("message") or {}).get("chat") or {}).get("id"))
    if chat_id != config()["chat_id"]:
        return {"statusCode": 200, "body": "ignored"}
    gated = GATE_DATA.match(query.get("data") or "")
    if gated:
        return gate(query, *gated.groups())
    if FAST_LANE_FUNCTION and (query.get("data") or "").startswith(FAST_LANE_CALLBACK_PREFIX):
        # A button of the fast lane's message: to its queue (it wakes and resolves the waiting question)
        bot_api("answerCallbackQuery", TelegramApi.callback_answer(query["id"]))
        to_fast_lane(
            {
                "callback": {"data": query.get("data", ""), "message_id": query["message"]["message_id"]},
                "date": int(time.time()),
            },
            chat_id,
            f"callback-{query['id']}",
        )
        return {"statusCode": 200, "body": "fast lane"}
    running = any(t["lastStatus"] == "RUNNING" and not t.get("parked") for t in worker_tasks())
    # The question it answers went away with the worker's run (also when it sleeps on its parked server)
    notice = None if running else msg("callback.no_worker")
    bot_api("answerCallbackQuery", TelegramApi.callback_answer(query["id"], notice))
    if not running:
        return {"statusCode": 200, "body": "no worker"}
    now = int(time.time())
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(
            {
                "callback": {"data": query.get("data", ""), "message_id": query["message"]["message_id"]},
                "date": now,
            }
        ),
        MessageGroupId=chat_id,
        MessageDeduplicationId=f"callback-{query['id']}",
    )
    return {"statusCode": 200, "body": "ok"}


def telegram_update(event):
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    token = headers.get("x-telegram-bot-api-secret-token")
    cfg = config()
    if not cfg["webhook_secret"] or token != cfg["webhook_secret"]:
        # The secret may have changed since this instance read it (setup-telegram stores a new webhook secret, and a
        # first setup always comes after the first apply warmed the Lambda): read again, at most once a minute
        cfg = config_reread()
        if not cfg["webhook_secret"] or token != cfg["webhook_secret"]:
            return {"statusCode": 403, "body": "forbidden"}
    body = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        import base64

        body = base64.b64decode(body).decode()
    update = json.loads(body)
    if update.get("callback_query"):
        return callback(update["callback_query"])
    message = update.get("message") or {}
    if str((message.get("chat") or {}).get("id")) != cfg["chat_id"]:
        return {"statusCode": 200, "body": "ignored"}
    # Telegram's service messages (a message pinned or unpinned, the auto-delete timer changed, …) are no request
    if any(key in message for key in SERVICE_MESSAGE_KEYS):
        return {"statusCode": 200, "body": "service message"}
    text = text_of(message).strip()
    attachments = attachments_of(message)
    if not text and not attachments:
        # Only the message's keys (no content): the next unknown type shows in the logs
        print(f"unsupported message: keys {sorted(message.keys())}")
        say(unsupported_reply(message))
        return {"statusCode": 200, "body": "ok"}
    # A command only from the message's own text (never from a checklist title or a poll question)
    own_text = (message.get("text") or "").strip()
    command = own_text.split()[0].split("@")[0].lower() if own_text and not attachments else ""
    if command == "/up":
        up(message)
    elif command == "/down":
        down()
    elif command == "/start":
        say(msg("start.help"))
    elif command == "/agents":
        agents_command(message, text, attachments)
    elif command in FAST_LANE_COMMANDS and FAST_LANE_FUNCTION:
        # Settings and state commands: the fast lane, even while the worker runs (it changes either lane's settings)
        to_fast_lane(
            message_body(message, text, attachments),
            str(message["chat"]["id"]),
            str(message["message_id"]),
        )
    else:
        forward(message, text, attachments)
    return {"statusCode": 200, "body": "ok"}


def last_save_time():
    try:
        saved = s3.head_object(Bucket=STATE_BUCKET, Key=META_KEY)["LastModified"]
        return saved.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    except Exception:
        return msg("stopped.never_saved")


def stopped_task(event):
    """The task a STOPPED event names, as ECS describes it now (only a task of the worker's cluster that has stopped),
    or None. Nothing else of the event is used: what is said comes from ECS."""
    detail = event.get("detail")
    arn = detail.get("taskArn") if isinstance(detail, dict) else None
    if not isinstance(arn, str) or not TASK_ARN.fullmatch(arn):
        print("stopped task: no task ARN in the event: ignored")
        return None
    tasks = ecs.describe_tasks(cluster=CLUSTER_ARN, tasks=[arn]).get("tasks") or []
    task = next((t for t in tasks if isinstance(t, dict) and t.get("taskArn") == arn), None)
    if not task or task.get("lastStatus") != "STOPPED":
        print(f"stopped task {arn}: ECS has it as {task.get('lastStatus') if task else 'missing'}: ignored")
        return None
    return task


def task_stopped(event):
    task = stopped_task(event)
    if task is None:
        return {"statusCode": 200, "body": "not stopped"}
    containers = [c for c in task.get("containers") or [] if isinstance(c, dict)]
    exit_code = next((c.get("exitCode") for c in containers if c.get("name") == CONTAINER_NAME), None)
    if not isinstance(exit_code, int) or isinstance(exit_code, bool):
        exit_code = None
    if exit_code not in REPORTED_EXIT_CODES:
        report_unexpected_stop(task, containers, exit_code)
    else:
        # The worker said why it stops and that the context is saved; only now is the task really stopped. A new worker
        # may already be starting (a message while this one was stopping): then this is the previous one
        say(msg("stopped.previous" if worker_tasks() else "stopped.worker"))
    # Candidate mode lasts an hour after its last worker stopped
    if candidate():
        write_candidate({"until": int(time.time()) + CANDIDATE_IDLE_SECONDS})
    # No worker runs any more: a record that still says running or starting (the worker did not write `stopped`
    # itself) says stopped, and the pinned status shows it
    if not worker_tasks():
        mark_stopped()
        # A start requested while this task was saving its session
        if not worker_tasks():
            start_pending()
    return {"statusCode": 200, "body": "handled"}


def report_unexpected_stop(task, containers, exit_code):
    """One plain-words line for a stop the worker did not report itself; ECS's own text goes to the log only, and the
    exit code only when it is a number."""
    container_reason = next((c.get("reason") for c in containers if c.get("reason")), "")
    # The container's reason first: it is the more specific one (e.g. OutOfMemoryError under "Essential container …")
    raw = "; ".join(str(part) for part in [container_reason, task.get("stoppedReason"), task.get("stopCode")] if part)
    print(f"unexpected stop of {task.get('taskArn')}: {raw or 'no reason'}; exit code {exit_code!r}")
    reason = ecs_reason(raw) if raw else msg("stopped.no_reason")
    numeric = isinstance(exit_code, int) and not isinstance(exit_code, bool)
    code = msg("stopped.exit_code", code=exit_code) if numeric else ""
    say(msg("stopped.unexpected", code=code, reason=reason, saved=last_save_time()))


def read_json(key):
    """A record of the state bucket, or None when it is missing or unreadable."""
    return state_store.get(key)


def idle_watch():
    """
    Scheduled: once the worker is still up IDLE_ALERT_MINUTES after its last answer with no turn running, warn the owner
    and tell the worker (its Claude stops the orphaned background tasks); again every IDLE_ALERT_MINUTES while it stays so.
    """
    running = [t for t in worker_tasks() if t["lastStatus"] == "RUNNING" and t["startedAt"] and not t.get("parked")]
    if not running:
        return {"status": "no worker"}
    activity = read_json(ACTIVITY_KEY) or {}
    last = activity.get("lastAnswerAt")
    if activity.get("stopping"):
        return {"status": "stopping"}
    if not last or activity.get("turnActive"):
        return {"status": "busy or unknown"}
    answered = datetime.fromisoformat(last.replace("Z", "+00:00"))
    # A new run writes its activity only once its session is restored: until then the file is the previous run's
    if answered < max(t["startedAt"] for t in running):
        return {"status": "starting"}
    minutes = (datetime.now(timezone.utc) - answered).total_seconds() / 60
    if minutes < IDLE_ALERT_MINUTES:
        return {"status": "recent answer"}
    # Round after round: again every IDLE_ALERT_MINUTES while nothing changes (a worker that does not answer)
    alert = read_json(IDLE_ALERT_KEY) or {}
    if alert.get("lastAnswerAt") == last and time.time() - alert.get("at", 0) < IDLE_ALERT_MINUTES * 60:
        return {"status": "already warned"}
    # Marked before the message: a failed mark (and EventBridge's retry of the invocation) never warns twice
    now = int(time.time())
    state_store.put(IDLE_ALERT_KEY, {"lastAnswerAt": last, "at": now})
    say(msg("idle.warning", minutes=int(minutes)))
    # The worker gets it too: Claude stops the orphaned background tasks, then the idle timer stops the worker
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(
            {"watchdog": "idle", "lastAnswerAt": last, "minutes": int(minutes), "date": now}
        ),
        MessageGroupId=str(config()["chat_id"]),
        MessageDeduplicationId=f"idle-watchdog-{last}-{now}",
    )
    return {"status": "warned"}


def owner_zone():
    """The owner's current working time zone (state/settings.json shared.timeZone, the old state/meta.json, else the
    default); an unknown zone falls back to the default."""
    settings = read_json(SETTINGS_KEY) or {}
    shared = settings.get("shared") if isinstance(settings, dict) else None
    zone = shared.get("timeZone") if isinstance(shared, dict) else None
    if not zone:
        meta = read_json(META_KEY) or {}
        zone = meta.get("timeZone") if isinstance(meta, dict) else None
    try:
        ZoneInfo(str(zone))
        return str(zone)
    except Exception:
        return DEFAULT_TIME_ZONE


def iso_seconds(moment):
    """UTC datetime -> "2026-12-08T08:00:00Z" (Recurrence.ts isoSeconds)."""
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_instant(value):
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def wall_to_utc(day, clock, zone):
    """The UTC instant of wall-clock `clock` ("HH:MM") on local date `day` in `zone`; fold=0, as Recurrence.ts
    wallToUtc: a time in a DST gap or overlap uses the offset in force before the switch."""
    hour, minute = (int(part) for part in clock.split(":"))
    local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=ZoneInfo(zone), fold=0)
    return local.astimezone(timezone.utc)


def month_day(year, month, day):
    """Day `day` (1-31, or -1 = last) of a month, clamped to the month's last day."""
    following = date(year + (month == 12), month % 12 + 1, 1)
    last = (following - timedelta(days=1)).day
    return date(year, month, last if day == -1 else min(day, last))


def occurrence_days(rule):
    """Occurrence dates of a rule, ascending, from its start up to `until` (Recurrence.ts occurrenceDays)."""
    start = date.fromisoformat(rule["start"])
    until = date.fromisoformat(rule["until"]) if rule.get("until") else None
    interval = int(rule.get("interval") or 1)
    for k in range(RECURRENCE_MAX_STEPS):
        if rule["freq"] == "daily":
            days = [start + timedelta(days=k * interval)]
        elif rule["freq"] == "weekly":
            monday = start - timedelta(days=start.weekday()) + timedelta(weeks=k * interval)
            days = [monday + timedelta(days=WEEKDAYS.index(d)) for d in rule["byWeekday"]]
        elif rule["freq"] == "monthly":
            index = start.month - 1 + k * interval
            days = [month_day(start.year + index // 12, index % 12 + 1, int(rule["byMonthDay"]))]
        else:
            days = [month_day(start.year + k * interval, start.month, start.day)]
        for day in days:
            if day < start:
                continue
            if until is not None and day > until:
                return
            yield day


def next_occurrence(rule, zone, after_date=None, not_before=None, exceptions=()):
    """The first occurrence after local date `after_date` (exclusive) and after the instant `not_before` (exclusive),
    skipping `exceptions`: (date ISO, UTC datetime) or None (Recurrence.ts nextOccurrence)."""
    after = date.fromisoformat(after_date) if after_date else None
    skip = set(exceptions or [])
    for day in occurrence_days(rule):
        if after is not None and day <= after:
            continue
        if day.isoformat() in skip:
            continue
        at = wall_to_utc(day, rule["time"], zone)
        if not_before is not None and at <= not_before:
            continue
        return day.isoformat(), at
    return None


def fire_series(record, now, zone):
    """The minute tick for one series at `now` (UTC datetime) in the owner's current `zone` (Recurrence.ts
    fireSeries): {fire, changed, finished, missed, record}. Drafts and paused series never fire; a changed zone re-times
    the next occurrence (after the last run's date and `anchorAt`); several past occurrences run once (`missed`)."""
    record = dict(record)
    if record.get("state") != "active":
        return {"fire": False, "changed": False, "finished": False, "missed": 0, "record": record}
    rule = record["repeat"]
    exceptions = record.get("exceptions") or []
    changed = False
    if record.get("dueZone") != zone:
        anchor = parse_instant(record["anchorAt"]) if record.get("anchorAt") else None
        upcoming = next_occurrence(rule, zone, record.get("lastFiredDate"), anchor, exceptions)
        if upcoming is None:
            return {"fire": False, "changed": True, "finished": True, "missed": 0, "record": record}
        record.update(dueAt=iso_seconds(upcoming[1]), dueDate=upcoming[0], dueZone=zone)
        changed = True
    if parse_instant(record["dueAt"]) > now:
        return {"fire": False, "changed": changed, "finished": False, "missed": 0, "record": record}
    missed = 0
    last_date = record["dueDate"]
    while True:
        later = next_occurrence(rule, zone, last_date, None, exceptions)
        if later is None or later[1] > now:
            break
        missed += 1
        last_date = later[0]
    fired = int(record.get("fired") or 0) + 1
    upcoming = next_occurrence(rule, zone, last_date, now, exceptions)
    finished = upcoming is None or (rule.get("count") is not None and fired >= int(rule["count"]))
    record.update(fired=fired, lastFiredDate=last_date, lastFiredAt=iso_seconds(now))
    if upcoming is not None:
        record.update(dueAt=iso_seconds(upcoming[1]), dueDate=upcoming[0], dueZone=zone)
    return {"fire": True, "changed": True, "finished": finished, "missed": missed, "record": record}


def send_scheduled(task, note, run_suffix=""):
    """Route a due task like the owner's message (to the fast lane, which answers or hands it over)."""
    message = {
        "date": int(time.time()),
        "chat": {"id": config()["chat_id"]},
        "message_id": f"scheduled-{task.get('id', 'task')}{run_suffix}",
    }
    forward(message, f"{note}\n\n{str(task.get('text', ''))[:4000]}", [])


def remove_due(key, task, etag):
    """Remove a due task before it is sent, claimed first by a conditional write over the version read: an overlapping
    tick (or a change the fast lane made meanwhile) loses the write (StateConflict) and sends nothing."""
    state_store.put(key, {**task, "firing": int(time.time())}, if_match=etag, ensure_ascii=False)
    state_store.delete(key)


def due_series(key, stored, task, now, zone):
    """One series record of state/scheduled/: expire an old draft, re-time it for a changed zone, or run it (the
    record is rewritten first, conditionally on the ETag read: a retried or overlapping tick, or a change the fast lane
    made meanwhile, fails the write and sends nothing). Returns 1 when it ran."""
    etag = stored.etag
    if task.get("state") == "draft":
        created = parse_instant(task.get("createdAt") or "1970-01-01T00:00:00Z")
        if (now - created).total_seconds() > DRAFT_TTL_SECONDS:
            state_store.delete(key)
        elif not task.get("announcedAt") and FAST_LANE_FUNCTION:
            # A draft the worker wrote (the fast lane announces its own at once): the fast lane renders the rule and
            # sends the owner the confirm / cancel buttons; marked first, so a failed send is not repeated every minute
            # (the draft still shows in /scheduled with the same buttons)
            marked = {**task, "announcedAt": iso_seconds(now)}
            state_store.put(key, marked, if_match=etag, ensure_ascii=False)
            lambda_client.invoke(
                FunctionName=fast_lane_function(),
                InvocationType="Event",
                Payload=json.dumps({"action": "confirm_series", "id": task.get("id")}).encode(),
            )
        return 0
    pending = task.get("pending")
    if isinstance(pending, dict) and not pending.get("announcedAt") and FAST_LANE_FUNCTION:
        # A change of a series the worker wrote (schedule update; the fast lane announces its own at once): the owner
        # gets the confirm / cancel buttons from the fast lane, as for a new draft; the series runs as before meanwhile
        task = {**task, "pending": {**pending, "announcedAt": iso_seconds(now)}}
        etag = state_store.put(key, task, if_match=etag, ensure_ascii=False) or etag
        lambda_client.invoke(
            FunctionName=fast_lane_function(),
            InvocationType="Event",
            Payload=json.dumps({"action": "confirm_series", "id": task.get("id")}).encode(),
        )
    result = fire_series(task, now, zone)
    if not result["changed"]:
        return 0
    if result["finished"]:
        # The last run (or a series with nothing left): removed before it is sent, as a one-off task
        remove_due(key, task, etag)
    else:
        state_store.put(key, result["record"], if_match=etag, ensure_ascii=False)
    if not result["fire"]:
        return 0
    after = result["record"]
    missed = result["missed"]
    text = str(task.get("text", ""))
    extra = msg("scheduled.missed", count=missed) if missed else ""
    say(msg("scheduled.series", missed=extra, text=text[:300]))
    missed_note = (
        f" {missed} earlier occurrence(s) came due while the scheduler was down and were skipped: this is one catch-up run."
        if missed
        else ""
    )
    ending = " It was the series' last occurrence." if result["finished"] else ""
    note = (
        f"[Scheduled task: recurring series {task.get('id', '?')} (run {after.get('fired')}), the owner's wall clock "
        f"{after.get('repeat', {}).get('time', '?')} in {zone}; it is due now.{missed_note}{ending} Do it as if the "
        f"owner had just written it.]"
    )
    send_scheduled(after, note, f"-{after.get('fired')}")
    return 1


def due_tasks():
    """Scheduled: every task of state/scheduled/ whose time has come goes to the fast lane as the owner's message; a
    series is rewritten with its next occurrence (or removed after its last), a one-off task removed."""
    fired = 0
    now_ts = time.time()
    now = datetime.fromtimestamp(now_ts, timezone.utc)
    zone = None
    listing = s3.list_objects_v2(Bucket=STATE_BUCKET, Prefix=SCHEDULED_PREFIX)
    for item in listing.get("Contents", []):
        try:
            stored = state_store.read(item["Key"])
        except Exception:
            continue
        task = stored.value if stored else None
        if not isinstance(task, dict):
            continue
        if task.get("repeat"):
            try:
                zone = zone or owner_zone()
                fired += due_series(item["Key"], stored, task, now, zone)
            except Exception as error:
                print(f"scheduled series {item['Key']}: {error!r}")
            continue
        try:
            due = parse_instant(task["dueAt"]).timestamp()
        except Exception:
            print(f"scheduled task {item['Key']}: bad dueAt")
            continue
        if due > now_ts:
            continue
        # Removed before it is sent: a retried invocation never sends it twice, an overlapping tick loses the claim
        try:
            remove_due(item["Key"], task, stored.etag)
        except StateConflict:
            print(f"scheduled task {item['Key']}: taken by another tick")
            continue
        text = str(task.get("text", ""))[:4000]
        task_zone = task.get("timeZone") or "UTC"
        say(msg("scheduled.task", text=text[:300]))
        note = (
            f"[Scheduled task: the owner set it at {task.get('createdAt', '?')} for {task['dueAt']} "
            f"({task_zone}); it is due now. Do it as if the owner had just written it.]"
        )
        send_scheduled(task, note)
        fired += 1
    return fired


def hand_over(event):
    """The fast lane hands a long task over: put it into the worker's queue (only dev-bot may write it: the permissions
    boundary keeps it ours, a message there is the owner's word), marked as handed over, and start the worker with
    UP_AT no later than the task's date, so the worker delivers it.

    The task is not in the event, which only names an object under fast-lane/handover/ that the fast lane wrote (only
    its role and the worker task's can write there): the event is never trusted, even though only in-account callers
    may invoke this function directly. The object is deleted as soon as it is read, and taken only while fresh."""
    key = str(event.get("key") or "")
    if not HANDOVER_KEY.fullmatch(key):
        return {"handed_over": False, "error": "bad key"}
    try:
        stored = state_store.read(key)
    except Exception as error:
        print(f"hand-over {key}: {error}")
        return {"handed_over": False, "error": "unreadable"}
    if stored is None:
        print(f"hand-over {key}: missing")
        return {"handed_over": False, "error": "unreadable"}
    request = stored.value
    state_store.delete(key)
    now = int(time.time())
    if stored.last_modified is None or now - stored.last_modified.timestamp() > HANDOVER_MAX_AGE_SECONDS:
        return {"handed_over": False, "error": "stale"}
    if "control" in request:
        return hand_over_control(request)
    # A stop, or a command meant only for a running worker (`start: false`, e.g. /compact sent to it): never start a
    # worker for it, and never leave it in the queue for a later one
    only_running = request.get("interrupt") is True or request.get("start") is False
    # One snapshot of the worker's tasks for both decisions (queue only for a running worker; start one or not)
    tasks = worker_tasks()
    # A worker asleep on its parked server (Hetzner) is not running for these: they would only wake it
    if only_running and not [t for t in tasks if not t.get("parked")]:
        print(f"hand-over {key}: only for a running worker, none runs: dropped")
        return {"handed_over": False, "running": False}
    message = request.get("message") or {}
    text = str(message.get("text") or "")[:20000]
    attachments = [a for a in (message.get("attachments") or []) if isinstance(a, dict) and a.get("file_id")]
    if not text and not attachments:
        return {"handed_over": False, "error": "empty"}
    since = max(now - HANDOVER_MAX_AGE_SECONDS, min(now, int(request.get("since") or now)))
    body = {
        "text": text,
        "attachments": attachments,
        "date": since,
        "message_id": message.get("message_id"),
        "handover": True,
    }
    if request.get("interrupt") is True:
        # The owner asked the busy worker to stop its current turn (the worker interrupts it on delivery)
        body["interrupt"] = True
    if message.get("spoken") is True:
        # The owner wrote it by voice (the fast lane transcribed it): the worker answers by voice too
        body["spoken"] = True
    for name in ("reply_to", "forwarded_from"):
        if message.get(name):
            body[name] = message[name]
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(body),
        MessageGroupId=config()["chat_id"],
        MessageDeduplicationId=f"handover-{since}-{hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()[:16]}",
    )
    # Every hand-over is shown in the chat, so the owner sees each task the worker gets this way
    # The whole task, not a clipped title (the owner, 2026-11-17, could not see what was handed over), folded
    reason = str(request.get("reason") or "").strip()
    task, context = handover_task_and_context(reason, message.get("text"))
    if tasks and all(t.get("parked") for t in tasks):
        # Asleep on its parked server: the message in its queue wakes it there
        say_task(msg("handover.starting"), task, context)
        return {"handed_over": True, "running": True}
    if HETZNER and any(t.get("held") for t in tasks):
        # Its attempts spent, the server held: one more attempt on it; the task waits in the queue
        say_task(msg("hetzner.retrying") if hetzner_retry() else msg("handover.to_worker"), task, context)
        return {"handed_over": True, "running": True}
    if tasks or only_running:
        say_task(msg("handover.to_worker"), task, context)
        return {"handed_over": True, "running": True}
    if worker_stopping():
        say_task(msg("handover.after_stop"), task, context)
        request_start_after_stop(since)
        return {"handed_over": True, "pending": True}
    say_task(msg("handover.starting"), task, context)
    return {"handed_over": True, "started": start_worker(since)}


def valid_control(control):
    """A settings change for the worker (CONTROL_KEYS: short strings; stopTask a task id), or None."""
    if not isinstance(control, dict) or not control:
        return None
    for key, value in control.items():
        if key == "effort" and value is None:
            continue
        if key not in CONTROL_KEYS or not isinstance(value, str) or not value or len(value) > CONTROL_VALUE_MAX:
            return None
        if key == "stopTask" and not CONTROL_TASK_ID.match(value):
            return None
        if key == "language" and not is_language(value):
            return None
    return dict(control)


def hand_over_control(request):
    """A settings change the owner made in the fast lane for the worker (/model, /effort, /mode with the lane switch,
    /timezone, /voice, /language): the fast lane already wrote it to state/settings.json, which a worker reads at start, so it is
    queued only for a worker that runs now (applied to its live session) and never starts one. Nothing is said in the
    chat: the fast lane confirms the change itself."""
    control = valid_control(request.get("control"))
    if not control:
        print(f"hand-over control rejected: {str(request.get('control'))[:300]}")
        return {"handed_over": False, "error": "bad control"}
    if not [t for t in worker_tasks() if not t.get("parked")]:
        return {"handed_over": False, "control": True, "running": False}
    now = int(time.time())
    body = {"text": "", "attachments": [], "date": now, "handover": True, "control": control}
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(body),
        MessageGroupId=config()["chat_id"],
        MessageDeduplicationId=f"control-{now}-{hashlib.sha256(json.dumps(control, sort_keys=True).encode()).hexdigest()[:16]}",
    )
    return {"handed_over": True, "control": True, "running": True}


def is_alarm_event(event):
    """An SNS delivery (alarms.tf); a webhook event never has top-level Records."""
    records = event.get("Records")
    return (
        "requestContext" not in event
        and isinstance(records, list)
        and bool(records)
        and all(isinstance(r, dict) and r.get("EventSource") == "aws:sns" for r in records)
    )


def alarm_events(event):
    """The alarm topic's deliveries: one plain-words line per alarm state change. The event only names an alarm and
    its state change (alarm_line checks both against the alarm itself); the words are the alarm's description
    (alarms.tf), never text from the event."""
    said = 0
    for record in event.get("Records") or []:
        try:
            line = alarm_line(record.get("Sns") or {})
        except Exception as error:
            print(f"alarm: {error!r}")
            continue
        if line:
            say(line)
            said += 1
    return {"alarms": said}


def alarm_time_ms(value):
    """Milliseconds since the epoch of an alarm's state change: the notification's StateChangeTime
    ("2026-12-05T20:00:00.123+0000") or DescribeAlarms' StateUpdatedTimestamp (a datetime); None when it is neither."""
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return None
    if not isinstance(value, datetime) or value.tzinfo is None:
        return None
    return round(value.timestamp() * 1000)


def alarm_line(sns):
    """The chat line of one SNS alarm notification, or None when it is not one to tell the owner about: the alarm must
    be this project's, in that state now, changed to it at the very moment the notification names (StateChangeTime ==
    StateUpdatedTimestamp) by an evaluation of its metric (StateReasonData), recently; and the line is said once per
    state change (a marker written first, If-None-Match), so a replayed notification says nothing."""
    if not ALARM_TOPIC_ARN or not ALARM_NAME_PREFIX or sns.get("TopicArn") != ALARM_TOPIC_ARN:
        print("alarm: not from the alarm topic: ignored")
        return None
    try:
        message = json.loads(sns.get("Message") or "")
    except ValueError:
        message = None
    if not isinstance(message, dict):
        print("alarm: not an alarm notification: ignored")
        return None
    name, new_state = str(message.get("AlarmName") or ""), str(message.get("NewStateValue") or "")
    if not name.startswith(ALARM_NAME_PREFIX) or new_state not in ALARM_STATES:
        print(f"alarm {name[:100]!r} ({new_state[:20]!r}): not ours or not a state to report: ignored")
        return None
    if new_state == "OK" and message.get("OldStateValue") != "ALARM":
        # Back to OK from INSUFFICIENT_DATA (a new alarm getting its first data): nothing fired, nothing to say
        print(f"alarm {name}: OK after {str(message.get('OldStateValue'))[:20]!r}, not after ALARM: ignored")
        return None
    alarms = cloudwatch.describe_alarms(AlarmNames=[name], AlarmTypes=["MetricAlarm"]).get("MetricAlarms") or []
    alarm = alarms[0] if alarms else None
    if not alarm or alarm.get("AlarmName") != name or alarm.get("StateValue") != new_state:
        print(f"alarm {name}: is {alarm.get('StateValue') if alarm else 'missing'}, not {new_state}: ignored")
        return None
    changed = alarm_time_ms(alarm.get("StateUpdatedTimestamp"))
    if changed is None or alarm_time_ms(message.get("StateChangeTime")) != changed:
        print(f"alarm {name}: the notification is not of its current state change ({changed}): ignored")
        return None
    if not alarm.get("StateReasonData"):
        print(f"alarm {name}: its state was not set by an evaluation of its metric (no StateReasonData): ignored")
        return None
    if time.time() * 1000 - changed > ALARM_MAX_AGE_SECONDS * 1000:
        print(f"alarm {name}: state changed at {alarm.get('StateUpdatedTimestamp')}, too long ago: ignored")
        return None
    stamp = datetime.fromtimestamp(changed / 1000, timezone.utc).isoformat(timespec="milliseconds")
    try:
        state_store.put(f"{ALARM_MARKER_PREFIX}{name}@{stamp}", {"state": new_state}, if_none_match=True)
    except StateConflict:
        print(f"alarm {name}: the state change of {stamp} was already said: ignored")
        return None
    icon, state = ALARM_STATES[new_state]
    return msg("alarm.line", icon=icon, description=alarm_words(alarm, name), state=msg(state))


def alarm_period_seconds(alarm):
    """The evaluation period of an alarm as DescribeAlarms gives it: its own, or its metric query's."""
    if isinstance(alarm.get("Period"), (int, float)) and alarm["Period"] > 0:
        return alarm["Period"]
    for metric in alarm.get("Metrics") or []:
        if isinstance(metric, dict) and isinstance(metric.get("Period"), (int, float)) and metric["Period"] > 0:
            return metric["Period"]
    return None


def alarm_words(alarm, name):
    """What the alarm watches, in the chat language for the alarms of alarms.tf (by its name; the threshold and period
    of the alarm itself); any other alarm of the project: its own description."""
    suffix = name[len(ALARM_NAME_PREFIX) :]
    if suffix in ALARM_LAMBDA_ERRORS:
        if HETZNER and suffix == "dev-bot-lambda-errors":
            # With the Hetzner backend dev-bot's errors include the Hetzner API's (the owner reads which one it may be)
            return msg("alarm.lambda.dev-bot.hetzner")
        return msg(ALARM_LAMBDA_ERRORS[suffix])
    threshold, period = alarm.get("Threshold"), alarm_period_seconds(alarm)
    if suffix in ALARM_PROCESS_ERRORS and isinstance(threshold, (int, float)) and period:
        return msg(
            "alarm.process_errors",
            process=msg(ALARM_PROCESS_ERRORS[suffix]),
            threshold=f"{threshold:g}",
            minutes=f"{period / 60:g}",
        )
    return clip(alarm.get("AlarmDescription") or suffix, ALARM_DESCRIPTION_MAX)


def handler(event, _context):
    # The candidate record and the chat language are read at most once per invocation
    _candidate_cache.clear()
    _language_cache.clear()
    _hetzner_cache.clear()
    # Direct invocation by the fast lane (hand_over trusts only the S3 object the event names); a webhook event never
    # has a top-level "action"
    if event.get("action") == "hand_over" and "requestContext" not in event:
        return hand_over(event)
    if is_alarm_event(event):
        return alarm_events(event)
    if event.get("source") == "aws.ecs":
        return task_stopped(event)
    if event.get("source") == "aws.events" and event.get("detail-type") == "Scheduled Event":
        try:
            fired = due_tasks()
        except Exception as error:
            print(f"scheduled tasks failed: {error}")
            fired = 0
        if HETZNER:
            # Before the candidate tick and the watchdog: they read the servers this look may delete
            try:
                hetzner_tick()
            except Exception as error:
                print(f"hetzner tick failed: {error!r}")
        try:
            candidate_tick()
        except Exception as error:
            print(f"candidate tick failed: {error!r}")
        return {"scheduled": fired, **idle_watch()}
    try:
        return telegram_update(event)
    except Exception as error:
        print(f"update failed: {error}")
        # 200: Telegram would otherwise retry the same update again and again
        return {"statusCode": 200, "body": "error"}
