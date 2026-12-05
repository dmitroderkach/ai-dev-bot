"""Dev worker bot (docs/DEV_WORKER.md).

Two entry points:
- Telegram webhook (Lambda Function URL): /up starts the dev-worker ECS task, /down stops it, any other message
  (text, photo, voice, audio, file with its caption) goes to the worker's SQS FIFO queue and starts the worker when
  it is not running. While a stopped worker is still saving its session, the start is deferred to its STOPPED event
  (marker state/pending-start.json in the state bucket). Only requests with the webhook secret token from the owner's chat are served.
  A button pressed under a worker message (callback_query: questions, plan approval, permission prompts, /mode) is
  acknowledged and queued for the running worker; with no worker running it only gets a notice.
- EventBridge schedule (every minute): scheduled tasks of the owner that are due (state/scheduled/, written by the
  worker's `schedule` command) go to the worker as messages, starting it when needed; then the idle watchdog.
- EventBridge "ECS Task State Change" (STOPPED) of the dev-worker cluster: a stop the worker did not report itself
  (exit code other than 0 / REPORTED_EXIT_CODE, failed start, killed task) is reported in the chat.

The gate of the dev worker's infrastructure changes (terraform/dev_worker_ops.tf): ✅ / 🚫 under a message of tf-plan
(a plan of main) or of the dev-ops Lambda (publishing an image as :latest, setting the bot up) is handled here, not by the worker. The
pressed message must be the one recorded in the ops bucket, unedited and with the same buttons, and not older than an
hour; the decision is written once, then ✅ starts tf-apply / image-publish in CodeBuild.

Candidate mode (candidate.tf, docs/DEV_WORKER.md "Candidate test"): ✅ under a dev-ops test request points the candidate
task definition and the candidate fast lane at the approved image (by digest) and writes state/candidate.json; while it
is on, worker starts use the candidate task definition and the fast lane's messages go to the candidate function. Off
on /down or an hour without a candidate worker.

Statuses go to the chat through the Bot API. Always answers Telegram with 200, so it never retries an update.
"""

import hashlib
import html
import json
import os
import re
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import boto3
from botocore.exceptions import ClientError

ecs = boto3.client("ecs")
sqs = boto3.client("sqs")
s3 = boto3.client("s3")
secrets = boto3.client("secretsmanager")
codebuild = boto3.client("codebuild")
lambda_client = boto3.client("lambda")
ecr = boto3.client("ecr")
# Every PutObject through this client writes only when the key does not exist yet (If-None-Match: *, set on the
# request itself, so it does not depend on the runtime's boto3 version)
s3_once = boto3.client("s3")
s3_once.meta.events.register(
    "before-sign.s3.PutObject", lambda request, **_: request.headers.__setitem__("If-None-Match", "*")
)

CLUSTER_ARN = os.environ["CLUSTER_ARN"]
TASK_DEFINITION_ARN = os.environ["TASK_DEFINITION_ARN"]
CONTAINER_NAME = os.environ.get("CONTAINER_NAME", "dev-worker")
SUBNET_IDS = [s for s in os.environ["SUBNET_IDS"].split(",") if s]
SECURITY_GROUP_IDS = [s for s in os.environ["SECURITY_GROUP_IDS"].split(",") if s]
QUEUE_URL = os.environ["QUEUE_URL"]
STATE_BUCKET = os.environ["STATE_BUCKET"]
ONCALL_SECRET_ARN = os.environ["ONCALL_SECRET_ARN"]
DEV_SECRET_ARN = os.environ["DEV_SECRET_ARN"]
# Exit code of a failure the worker has already reported (scripts/dev-worker/worker.mjs)
REPORTED_EXIT_CODES = {0, 10}
# Text of a replied-to message passed to the worker (an on-call report is up to ~4000 chars per Telegram message)
REPLY_MAX_CHARS = 8000
STARTED_BY = "telegram"
META_KEY = "state/meta.json"
# Written by the worker: {lastAnswerAt, turnActive, stopping} (scripts/dev-worker/worker.mjs)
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
# The worker's progress record (session-state.mjs progressRecord): while it is in a turn, the fast lane answers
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
}
# A settings change for a running worker (hand_over "control"; scripts/dev-worker/settings.mjs validControl, which the
# worker applies after its own check): these keys only, short string values; effort may be null (the default)
CONTROL_KEYS = {"model", "effort", "mode", "timeZone", "voiceMode", "voiceName", "voiceModel", "stopTask"}
# stopTask: the id of the worker's background task to stop (/background in the fast lane)
CONTROL_TASK_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CONTROL_VALUE_MAX = 100
# Tasks the owner scheduled (scripts/dev-worker/scheduled-tasks.mjs): one-off {id, dueAt (UTC ISO), timeZone, text,
# createdAt}, or a series with `repeat` (scripts/dev-worker/recurrence.mjs; state draft / active / paused)
SCHEDULED_PREFIX = "state/scheduled/"
# The owner's working time zone (both lanes' /timezone): a series runs at its wall-clock time in the current one
SETTINGS_KEY = "state/settings.json"
META_KEY = "state/meta.json"
DEFAULT_TIME_ZONE = "Europe/Warsaw"
# A series the owner did not confirm (✅ Створити) within a day is dropped
DRAFT_TTL_SECONDS = 24 * 3600
WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
# Most occurrences looked at for one answer (recurrence.mjs MAX_STEPS)
RECURRENCE_MAX_STEPS = 20000
# Gate (terraform/dev_worker_ops.tf)
OPS_BUCKET = os.environ.get("OPS_BUCKET", "")
TF_APPLY_PROJECT = os.environ.get("TF_APPLY_PROJECT", "")
IMAGE_PUBLISH_PROJECT = os.environ.get("IMAGE_PUBLISH_PROJECT", "")
TELEGRAM_SETUP_PROJECT = os.environ.get("TELEGRAM_SETUP_PROJECT", "")
GITHUB_GATE_PROJECT = os.environ.get("GITHUB_GATE_PROJECT", "")
# The fast lane (docs/DEV_WORKER.md, "Fast lane"): messages while the working worker is not running go to its queue and
# wake it; it hands long tasks over with the action hand_over. Empty: everything goes to the worker as before.
FAST_LANE_FUNCTION = os.environ.get("FAST_LANE_FUNCTION", "")
FAST_LANE_QUEUE_URL = os.environ.get("FAST_LANE_QUEUE_URL", "")
# Candidate mode (candidate.tf): empty in a stack without it
CANDIDATE_TASK_DEFINITION_ARN = os.environ.get("CANDIDATE_TASK_DEFINITION_ARN", "")
CANDIDATE_FAST_LANE_FUNCTION = os.environ.get("CANDIDATE_FAST_LANE_FUNCTION", "")
CANDIDATE_FAST_LANE_QUEUE_URL = os.environ.get("CANDIDATE_FAST_LANE_QUEUE_URL", "")
CANDIDATES_REPO = os.environ.get("CANDIDATES_REPO", "")
CANDIDATES_REPO_URL = os.environ.get("CANDIDATES_REPO_URL", "")
CANDIDATE_WORKER_TAG = os.environ.get("CANDIDATE_WORKER_TAG", "dev-worker-candidate")
CANDIDATE_KEY = "state/candidate.json"
# Candidate mode ends this long after the last candidate worker stopped (or after ✅, when none started)
CANDIDATE_IDLE_SECONDS = 3600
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
GATE_DATA = re.compile(r"^gate:([0-9a-f-]{36}):(ok|no)$")
GATE_TTL_SECONDS = 3600

_config = None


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
    return _config


def bot_api(method, payload):
    """Call the Bot API; never raises (a status that does not arrive must not fail the command)."""
    cfg = config()
    request = urllib.request.Request(
        f"https://api.telegram.org/bot{cfg['bot_token']}/{method}",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            response.read()
    except Exception as error:
        print(f"telegram {method} failed: {error}")


def say(text):
    bot_api("sendMessage", {"chat_id": config()["chat_id"], "text": text, "disable_web_page_preview": True})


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
            f"Контекст:<blockquote expandable>{html.escape(clip(context, HANDOVER_CONTEXT_MAX))}</blockquote>"
        )
    bot_api(
        "sendMessage",
        {
            "chat_id": config()["chat_id"],
            "text": "\n".join(parts),
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        },
    )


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
    return (task or "без назви"), context


def worker_tasks():
    """Tasks of the worker that are starting or running: [{arn, lastStatus}]."""
    arns = ecs.list_tasks(cluster=CLUSTER_ARN, desiredStatus="RUNNING").get("taskArns", [])
    if not arns:
        return []
    tasks = ecs.describe_tasks(cluster=CLUSTER_ARN, tasks=arns).get("tasks", [])
    return [
        {"arn": t["taskArn"], "lastStatus": t.get("lastStatus", ""), "startedAt": t.get("startedAt")} for t in tasks
    ]


def worker_stopping():
    """True while a stopped worker task is still shutting down (saving its session to S3)."""
    arns = ecs.list_tasks(cluster=CLUSTER_ARN, desiredStatus="STOPPED").get("taskArns", [])
    if not arns:
        return False
    tasks = ecs.describe_tasks(cluster=CLUSTER_ARN, tasks=arns).get("tasks", [])
    return any(t.get("lastStatus") != "STOPPED" for t in tasks)


_candidate_cache = {}


def candidate():
    """The candidate mode record (state/candidate.json) while it is on, else None; read once per invocation."""
    if not CANDIDATE_TASK_DEFINITION_ARN:
        return None
    if "record" not in _candidate_cache:
        record = None
        try:
            record = json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=CANDIDATE_KEY)["Body"].read())
        except Exception as error:
            if not any(code in repr(error) for code in ("NoSuchKey", "AccessDenied", "Not Found")):
                print(f"candidate record: {error!r}")
        _candidate_cache["record"] = record if isinstance(record, dict) and record.get("digest") else None
    return _candidate_cache["record"]


def write_candidate(record):
    s3.put_object(Bucket=STATE_BUCKET, Key=CANDIDATE_KEY, Body=json.dumps(record).encode())
    _candidate_cache["record"] = record


def candidate_off(note):
    """Back to :latest: the record goes, the fast lane's messages go to the regular function again."""
    s3.delete_object(Bucket=STATE_BUCKET, Key=CANDIDATE_KEY)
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
    """The digest the candidate task definition's tag points at now (None when the tag is missing)."""
    try:
        details = ecr.describe_images(repositoryName=CANDIDATES_REPO, imageIds=[{"imageTag": CANDIDATE_WORKER_TAG}])
        images = details.get("imageDetails") or []
        return images[0].get("imageDigest") if images else None
    except Exception as error:
        if "ImageNotFound" not in repr(error):
            raise
        return None


def candidate_activate(record):
    """✅ under a test request: the approved worker image gets the tag the candidate task definition runs, the candidate
    fast lane runs the approved Lambda image (both by the digests recorded with the request), candidate mode on.
    Returns the text for the owner."""
    image = ecr.batch_get_image(
        repositoryName=CANDIDATES_REPO,
        imageIds=[{"imageDigest": record["digest"]}],
        acceptedMediaTypes=[
            "application/vnd.oci.image.index.v1+json",
            "application/vnd.docker.distribution.manifest.list.v2+json",
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.v2+json",
        ],
    )["images"]
    if not image:
        raise ValueError(f"image {record['digest'][:19]} is gone from {CANDIDATES_REPO}")
    manifest = image[0]
    try:
        ecr.put_image(
            repositoryName=CANDIDATES_REPO,
            imageManifest=manifest["imageManifest"],
            imageManifestMediaType=manifest.get("imageManifestMediaType", "application/vnd.oci.image.index.v1+json"),
            imageTag=CANDIDATE_WORKER_TAG,
        )
    except Exception as error:
        # The tag already points at this image (a second test of the same candidate)
        if "ImageAlreadyExists" not in repr(error):
            raise
    lambda_client.update_function_code(
        FunctionName=CANDIDATE_FAST_LANE_FUNCTION, ImageUri=f"{CANDIDATES_REPO_URL}@{record['lambda_digest']}"
    )
    now = int(time.time())
    write_candidate(
        {
            "tag": record["tag"],
            "digest": record["digest"],
            "lambda_digest": record["lambda_digest"],
            "since": now,
            "until": now + CANDIDATE_IDLE_SECONDS,
        }
    )
    running = any(t["lastStatus"] in ("RUNNING", "PROVISIONING", "PENDING") for t in worker_tasks())
    return (
        f"🧪 Тестовий режим: кандидат {record['tag']}. Швидка лінія вже на ньому"
        + (
            "; робочий воркер зараз працює з :latest: /down, потім /up підніме кандидата."
            if running
            else "; /up підніме робочий воркер із нього."
        )
        + " Вимкнеться на /down або через годину без воркера."
    )


def candidate_tick():
    """Minute tick: candidate mode ends an hour after the last candidate worker stopped (none running)."""
    record = candidate()
    if record and time.time() > record.get("until", 0) and not worker_tasks():
        candidate_off(f"🧪 Тестовий режим вимкнено (година без воркера): знову :latest, кандидат {record.get('tag')}")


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
            say(f"🔴 Не вдалося перевірити образ кандидата: {error}")
            return False
        if current != record["digest"]:
            candidate_off(
                f"🔴 Образ кандидата змінився після ✅ ({(current or 'немає')[:19]} замість {record['digest'][:19]}): "
                "тестовий режим вимкнено, воркер не піднімаю. Попроси новий запит dev-ops test."
            )
            return False
        task_definition = CANDIDATE_TASK_DEFINITION_ARN
        environment.append({"name": "CANDIDATE_TAG", "value": record.get("tag", "")})
        write_candidate({**record, "until": int(time.time()) + CANDIDATE_IDLE_SECONDS})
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
            say(f"🔴 Не вдалося підняти робочий воркер: {reason or 'ECS не створив таск'}")
            return False
        mark_starting()
        if record:
            say(f"🧪 Робочий воркер піднімається з кандидата {record.get('tag')}")
        return True
    except Exception as error:
        say(f"🔴 Не вдалося підняти робочий воркер: {error}")
        return False


def update_progress_worker(state, *, unless_fresh_running=False, only_if=None):
    """Set the progress record's worker state (`starting` / `stopped`), keeping its other fields; best effort. The record
    is the worker's: the write is conditional (the ETag read, or none when it did not exist), so a record the worker
    wrote in the meantime is never overwritten (on a conflict nothing is written). `unless_fresh_running`: leave a fresh
    `running` record alone; `only_if`: write only when the record's state is one of these. True when written."""
    try:
        etag = None
        try:
            stored = s3.get_object(Bucket=STATE_BUCKET, Key=PROGRESS_KEY)
            etag = stored.get("ETag")
            progress = json.loads(stored["Body"].read())
        except Exception as error:
            # Only a missing record means "none yet": a failed read must not be written over. dev-bot may not list the
            # bucket there, so S3 reports a missing record as AccessDenied rather than NoSuchKey; either way the write
            # below is IfNoneMatch: *, which never replaces a record that does exist
            if not any(code in repr(error) for code in ("NoSuchKey", "AccessDenied")):
                raise
            progress = {}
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
        condition = {"IfMatch": etag} if etag else {"IfNoneMatch": "*"}
        s3.put_object(Bucket=STATE_BUCKET, Key=PROGRESS_KEY, Body=json.dumps(record).encode(), **condition)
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


def mark_starting():
    """The progress record says the worker is being started (the pinned status shows it as such, the fast lane's note
    too), unless a fresh record says a worker is running; then the pinned status is redrawn."""
    if update_progress_worker("starting", unless_fresh_running=True):
        refresh_status()


def mark_stopped():
    """The worker's task stopped: a record still saying running or starting (a crash, a kill, a failed start: the worker
    wrote no `stopped` itself) says stopped now, and the pinned status is redrawn."""
    if update_progress_worker("stopped", only_if=("running", "starting")):
        refresh_status()


def request_start_after_stop(up_at):
    """A worker is still stopping: start a new one once it has stopped (its STOPPED event, see task_stopped)."""
    try:
        existing = json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=PENDING_START_KEY)["Body"].read())
        up_at = min(up_at, int(existing.get("up_at", up_at)))
    except Exception:
        pass
    s3.put_object(Bucket=STATE_BUCKET, Key=PENDING_START_KEY, Body=json.dumps({"up_at": up_at}).encode())
    # It may have stopped between the check and the write: then its event saw no request, so start now (its STOPPED
    # event may still come after this start: task_stopped then names it the previous worker)
    if not worker_stopping() and not worker_tasks():
        start_pending("🛠 Попередній робочий воркер уже зупинився: піднімаю новий…")


def start_pending(announcement="🛠 Піднімаю новий робочий воркер…"):
    """Start the worker for a pending request, if there is one (exactly once: the request is deleted first)."""
    try:
        pending = json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=PENDING_START_KEY)["Body"].read())
    except Exception:
        return False
    s3.delete_object(Bucket=STATE_BUCKET, Key=PENDING_START_KEY)
    say(announcement)
    return start_worker(int(pending.get("up_at", time.time())))


def up(message):
    tasks = worker_tasks()
    if tasks:
        running = any(t["lastStatus"] == "RUNNING" for t in tasks)
        say("🛠 Робочий воркер уже працює" if running else "🛠 Робочий воркер уже піднімається")
        return
    if worker_stopping():
        # A new task would restore the state before the stopping one has saved it: start after it stops
        say("🛠 Попередній робочий воркер ще вимикається: підніму новий, щойно він зупиниться")
        request_start_after_stop(message.get("date", int(time.time())))
        return
    say("🛠 Піднімаю робочий воркер…")
    start_worker(message.get("date", int(time.time())))


def down():
    tasks = worker_tasks()
    if not tasks:
        say("😴 Робочий воркер і так не запущений")
    else:
        say("😴 Зупиняю робочий воркер, зберігаю контекст…")
        for task in tasks:
            # SIGTERM: the worker saves the session to S3, reports and exits (stopTimeout 120 s)
            ecs.stop_task(cluster=CLUSTER_ARN, task=task["arn"], reason="/down from Telegram")
    record = candidate()
    if record:
        candidate_off(f"🧪 Тестовий режим вимкнено: наступний /up знову з :latest (кандидат {record.get('tag')})")


def attachments_of(message):
    """Photos, voice, audio and files of a message: the worker downloads them through the Bot API."""
    found = []
    if message.get("photo"):
        # Sizes ascending: the last one is the original resolution
        found.append({"kind": "photo", "file_id": message["photo"][-1]["file_id"], "mime_type": "image/jpeg"})
    for kind in ("voice", "audio", "document"):
        item = message.get(kind)
        if item:
            found.append(
                {
                    "kind": kind,
                    "file_id": item["file_id"],
                    "file_name": item.get("file_name"),
                    "mime_type": item.get("mime_type"),
                    # Seconds of a voice / audio message: bounds the transcript's length (transcript-guard.mjs)
                    **({"duration": item["duration"]} if isinstance(item.get("duration"), int) else {}),
                }
            )
    return found


def context_of(message):
    """What the message answers or carries over: the replied-to message (and the quoted part) and a forward's origin."""
    context = {}
    reply = message.get("reply_to_message")
    if reply:
        context["reply_to"] = {
            "text": (reply.get("text") or reply.get("caption") or "")[:REPLY_MAX_CHARS],
            "from_bot": bool((reply.get("from") or {}).get("is_bot")),
            "date": reply.get("date", 0),
            "message_id": reply.get("message_id"),
            "attachments": [a["kind"] for a in attachments_of(reply)],
            # The attachments themselves (file ids stay valid): the worker downloads photos and files again for Claude;
            # a voice message is not transcribed again: the worker keeps transcripts by message id
            "files": attachments_of(reply),
        }
        quote = (message.get("quote") or {}).get("text")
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
        progress = json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=PROGRESS_KEY)["Body"].read())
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
        marker = json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=FAST_LANE_BUSY_KEY)["Body"].read())
        updated = datetime.fromisoformat(str(marker["updatedAt"]).replace("Z", "+00:00"))
        return 0 <= time.time() - updated.timestamp() <= FAST_LANE_BUSY_FRESH_SECONDS
    except Exception as error:
        # No marker is the usual case; without s3:ListBucket S3 reports a missing key as AccessDenied (403)
        if not any(code in str(error) for code in ("NoSuchKey", "Not Found", "AccessDenied", "403")):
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
            say("🛠 Попередній робочий воркер ще вимикається: підніму новий і передам повідомлення")
            request_start_after_stop(message.get("date", int(time.time())))
        else:
            say("🛠 Робочий воркер не був запущений: піднімаю, передам повідомлення, щойно підніметься")
            if not start_worker(message.get("date", int(time.time()))):
                return
        tasks = [{"lastStatus": "PROVISIONING"}]
        announced = True
    else:
        announced = False
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps(message_body(message, text, attachments)),
        MessageGroupId=str(message["chat"]["id"]),
        MessageDeduplicationId=str(message["message_id"]),
    )
    if not announced and not any(t["lastStatus"] == "RUNNING" for t in tasks):
        say("📥 Отримав, передам, щойно підніметься")


def agents_command(message, text, attachments):
    """`/agents` (owner, 2026-12-04): the subagent list with its switch buttons and the subagent view need the worker's
    live session, so a running worker gets the command straight into its queue (not through the fast lane, and without
    a "handed over" line: its list follows at once); with no running worker dev-bot answers itself (no subagents).
    Never starts a worker."""
    if any(t["lastStatus"] == "RUNNING" for t in worker_tasks()):
        sqs.send_message(
            QueueUrl=QUEUE_URL,
            MessageBody=json.dumps(message_body(message, text, attachments)),
            MessageGroupId=str(message["chat"]["id"]),
            MessageDeduplicationId=str(message["message_id"]),
        )
        return
    say("🤖 Робочий воркер не запущений: субагентів немає")


def gate_problem(record, message):
    """Why the pressed message must not start anything (None when it is the recorded request, as it was sent)."""
    if not record:
        return "Запит не знайдено"
    same = (
        record.get("message_id") == message.get("message_id")
        and not message.get("edit_date")
        and message.get("text") == record.get("text")
        and (message.get("reply_markup") or {}) == (record.get("reply_markup") or {})
    )
    if not same:
        return "Повідомлення не збігається із запитом: нічого не запускаю"
    if time.time() - record.get("created_at", 0) > GATE_TTL_SECONDS:
        return "Запит застарів (понад годину): попроси воркера зробити новий"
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
    else:
        raise ValueError(f"unknown kind {record['kind']}")
    build = codebuild.start_build(
        projectName=project,
        environmentVariablesOverride=[{"name": k, "value": v, "type": "PLAINTEXT"} for k, v in env.items()],
    )
    return build["build"]["id"]


def gate(query, request_id, decision):
    """✅ / 🚫 under a gated request (a plan of tf-plan, an image to publish): checked here, never by the worker."""
    message = query.get("message") or {}
    chat_id = config()["chat_id"]

    def answer(text):
        bot_api("answerCallbackQuery", {"callback_query_id": query["id"], "text": text})

    def reply(text):
        bot_api(
            "sendMessage",
            {
                "chat_id": chat_id,
                "text": text,
                "reply_parameters": {"message_id": message.get("message_id"), "allow_sending_without_reply": True},
            },
        )

    record = None
    try:
        record = json.loads(s3.get_object(Bucket=OPS_BUCKET, Key=f"gate/{request_id}.json")["Body"].read())
    except Exception as error:
        print(f"gate {request_id}: no record ({error})")
    problem = gate_problem(record, message)
    if problem:
        print(f"gate {request_id}: refused: {problem}")
        answer(problem)
        return {"statusCode": 200, "body": "refused"}
    # Once: a second press (or a retried update) finds the decision already written
    try:
        s3_once.put_object(
            Bucket=OPS_BUCKET,
            Key=f"gate/{request_id}.decision.json",
            Body=json.dumps({"decision": decision, "at": int(time.time()), "user": (query.get("from") or {}).get("id")}),
        )
    except ClientError as error:
        # 412: already written; 409: written at the same moment by a parallel press
        if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") in (409, 412):
            answer("Вже вирішено")
            return {"statusCode": 200, "body": "decided"}
        raise
    # The buttons go; the message stays as the record of the request
    bot_api(
        "editMessageReplyMarkup",
        {"chat_id": chat_id, "message_id": message["message_id"], "reply_markup": {"inline_keyboard": []}},
    )
    if decision == "no":
        answer("Відхилено")
        reply("🚫 Відхилено")
        return {"statusCode": 200, "body": "rejected"}
    if record["kind"] == "test":
        # Candidate mode: no build, dev-bot switches the candidate resources itself (candidate.tf)
        try:
            text = candidate_activate(record)
        except Exception as error:
            print(f"gate {request_id}: candidate failed: {error!r}")
            answer("Не вдалося")
            reply(f"🔴 Тестовий режим не ввімкнено: {error}")
            return {"statusCode": 200, "body": "candidate failed"}
        answer("Тестовий режим")
        reply(text)
        refresh_status()
        return {"statusCode": 200, "body": "candidate"}
    try:
        build_id = start_gated_build(record)
    except Exception as error:
        print(f"gate {request_id}: start failed: {error!r}")
        answer("Не вдалося запустити")
        reply(f"🔴 Не вдалося запустити: {error}")
        return {"statusCode": 200, "body": "start failed"}
    answer("Запущено")
    what = {
        "tf": "Застосовую план",
        "image": f"Збираю і публікую {record.get('image')}:latest",
        "telegram": "Налаштовую бота",
        "merge": f"Мерджу PR #{record.get('pr')}",
        "release": f"Створюю тег v{record.get('version')} і публікую реліз",
    }.get(record["kind"], "Запускаю")
    reply(f"▶️ {what}… Результат прийде сюди (CodeBuild {build_id.split(':')[-1][:8]})")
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
        bot_api("answerCallbackQuery", {"callback_query_id": query["id"]})
        to_fast_lane(
            {
                "callback": {"data": query.get("data", ""), "message_id": query["message"]["message_id"]},
                "date": int(time.time()),
            },
            chat_id,
            f"callback-{query['id']}",
        )
        return {"statusCode": 200, "body": "fast lane"}
    running = any(t["lastStatus"] == "RUNNING" for t in worker_tasks())
    answer = {"callback_query_id": query["id"]}
    if not running:
        # The question it answers went away with the worker's run
        answer["text"] = "Робочий воркер не запущений: /up"
    bot_api("answerCallbackQuery", answer)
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
    cfg = config()
    if not cfg["webhook_secret"] or headers.get("x-telegram-bot-api-secret-token") != cfg["webhook_secret"]:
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
    text = (message.get("text") or message.get("caption") or "").strip()
    attachments = attachments_of(message)
    if not text and not attachments:
        say("Такий тип повідомлень не підтримую: текст, фото, голосові, аудіо або файли")
        return {"statusCode": 200, "body": "ok"}
    command = text.split()[0].split("@")[0].lower() if text and not attachments else ""
    if command == "/up":
        up(message)
    elif command == "/down":
        down()
    elif command == "/start":
        say(
            "Пиши сюди: на звичайні питання відповідає швидкий помічник, довгі задачі він передає робочому воркеру. "
            "/up — підняти робочий воркер, /down — зупинити його; "
            "/mode — режим (bypass, auto, manual, plan), /model, /effort, /agents — субагенти, /plans — збережені плани, "
            "/compact — стиснути контекст, /context — ліміти, /background — фонові задачі, /voice — голос, "
            "/timezone — таймзона, /scheduled — заплановані задачі, /status — закріпити статус."
        )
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
        return "немає"


def task_stopped(event):
    detail = event.get("detail") or {}
    if detail.get("lastStatus") != "STOPPED":
        return {"statusCode": 200, "body": "not stopped"}
    containers = detail.get("containers") or []
    exit_code = next((c.get("exitCode") for c in containers if c.get("name") == CONTAINER_NAME), None)
    if exit_code not in REPORTED_EXIT_CODES:
        report_unexpected_stop(detail, containers, exit_code)
    else:
        # The worker said why it stops and that the context is saved; only now is the task really stopped. A new worker
        # may already be starting (a message while this one was stopping): then this is the previous one
        say("😴 Попередній робочий воркер зупинено" if worker_tasks() else "😴 Робочий воркер зупинено")
    # Candidate mode lasts an hour after its last worker stopped
    record = candidate()
    if record:
        write_candidate({**record, "until": int(time.time()) + CANDIDATE_IDLE_SECONDS})
    # No worker runs any more: a record that still says running or starting (the worker did not write `stopped`
    # itself) says stopped, and the pinned status shows it
    if not worker_tasks():
        mark_stopped()
        # A start requested while this task was saving its session
        if not worker_tasks():
            start_pending()
    return {"statusCode": 200, "body": "handled"}


def report_unexpected_stop(detail, containers, exit_code):
    reason = detail.get("stoppedReason") or detail.get("stopCode") or "невідома причина"
    container_reason = next((c.get("reason") for c in containers if c.get("reason")), "")
    parts = [reason]
    if container_reason:
        parts.append(container_reason)
    if exit_code is not None:
        parts.append(f"exit code {exit_code}")
    say(f"🔴 Робочий воркер несподівано зупинився ({'; '.join(parts)}). Контекст останнього збереження: {last_save_time()}")


def read_json(key):
    try:
        return json.loads(s3.get_object(Bucket=STATE_BUCKET, Key=key)["Body"].read())
    except Exception:
        return None


def idle_watch():
    """
    Scheduled: once the worker is still up IDLE_ALERT_MINUTES after its last answer with no turn running, warn the owner
    and tell the worker (its Claude stops the orphaned background tasks); again every IDLE_ALERT_MINUTES while it stays so.
    """
    running = [t for t in worker_tasks() if t["lastStatus"] == "RUNNING" and t["startedAt"]]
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
    s3.put_object(Bucket=STATE_BUCKET, Key=IDLE_ALERT_KEY, Body=json.dumps({"lastAnswerAt": last, "at": now}))
    say(
        f"🟡 Робочий воркер працює вже {int(minutes)} хв після останньої відповіді, а задачі в роботі немає: "
        "можливо, висить фонова задача, що не дає йому заснути. Передав воркеру: осиротілі фонові задачі він "
        "зупинить сам і засне. /background — подивитись, /down — зупинити"
    )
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
    """UTC datetime -> "2026-12-08T08:00:00Z" (recurrence.mjs isoSeconds)."""
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_instant(value):
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def wall_to_utc(day, clock, zone):
    """The UTC instant of wall-clock `clock` ("HH:MM") on local date `day` in `zone`; fold=0, as recurrence.mjs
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
    """Occurrence dates of a rule, ascending, from its start up to `until` (recurrence.mjs occurrenceDays)."""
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
    skipping `exceptions`: (date ISO, UTC datetime) or None (recurrence.mjs nextOccurrence)."""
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
    """The minute tick for one series at `now` (UTC datetime) in the owner's current `zone` (recurrence.mjs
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


def due_series(key, stored, task, now, zone):
    """One series record of state/scheduled/: expire an old draft, re-time it for a changed zone, or run it (the
    record is rewritten first, conditionally on the ETag read: a retried or overlapping tick, or a change the fast lane
    made meanwhile, fails the write and sends nothing). Returns 1 when it ran."""
    etag = stored.get("ETag")
    if task.get("state") == "draft":
        created = parse_instant(task.get("createdAt") or "1970-01-01T00:00:00Z")
        if (now - created).total_seconds() > DRAFT_TTL_SECONDS:
            s3.delete_object(Bucket=STATE_BUCKET, Key=key)
        elif not task.get("announcedAt") and FAST_LANE_FUNCTION:
            # A draft the worker wrote (the fast lane announces its own at once): the fast lane renders the rule and
            # sends the owner the confirm / cancel buttons; marked first, so a failed send is not repeated every minute
            # (the draft still shows in /scheduled with the same buttons)
            marked = {**task, "announcedAt": iso_seconds(now)}
            s3.put_object(
                Bucket=STATE_BUCKET, Key=key, Body=json.dumps(marked, ensure_ascii=False).encode(), IfMatch=etag
            )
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
        written = s3.put_object(
            Bucket=STATE_BUCKET, Key=key, Body=json.dumps(task, ensure_ascii=False).encode(), IfMatch=etag
        )
        etag = written.get("ETag", etag)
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
        s3.delete_object(Bucket=STATE_BUCKET, Key=key)
    else:
        s3.put_object(
            Bucket=STATE_BUCKET, Key=key, Body=json.dumps(result["record"], ensure_ascii=False).encode(), IfMatch=etag
        )
    if not result["fire"]:
        return 0
    after = result["record"]
    missed = result["missed"]
    text = str(task.get("text", ""))
    extra = f" (пропущено повторів: {missed})" if missed else ""
    say(f"⏰ 🔁 Регулярна задача{extra}: {text[:300]}")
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
            stored = s3.get_object(Bucket=STATE_BUCKET, Key=item["Key"])
            task = json.loads(stored["Body"].read())
        except Exception:
            continue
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
        # Removed before it is sent: a retried invocation never sends it twice
        s3.delete_object(Bucket=STATE_BUCKET, Key=item["Key"])
        text = str(task.get("text", ""))[:4000]
        task_zone = task.get("timeZone") or "UTC"
        say(f"⏰ Запланована задача: {text[:300]}")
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

    The task is not in the event: anyone can invoke this function directly (the Function URL needs a public
    lambda:InvokeFunction grant, and the provider cannot add its InvokedViaFunctionUrl condition), so the event only
    names an object under fast-lane/handover/ that the fast lane wrote (only its role and the worker task's can write
    there). The object is deleted as soon as it is read, and taken only while fresh."""
    key = str(event.get("key") or "")
    if not HANDOVER_KEY.fullmatch(key):
        return {"handed_over": False, "error": "bad key"}
    try:
        stored = s3.get_object(Bucket=STATE_BUCKET, Key=key)
        request = json.loads(stored["Body"].read())
    except Exception as error:
        print(f"hand-over {key}: {error}")
        return {"handed_over": False, "error": "unreadable"}
    s3.delete_object(Bucket=STATE_BUCKET, Key=key)
    now = int(time.time())
    if now - stored["LastModified"].timestamp() > HANDOVER_MAX_AGE_SECONDS:
        return {"handed_over": False, "error": "stale"}
    if "control" in request:
        return hand_over_control(request)
    # A stop, or a command meant only for a running worker (`start: false`, e.g. /compact sent to it): never start a
    # worker for it, and never leave it in the queue for a later one
    only_running = request.get("interrupt") is True or request.get("start") is False
    # One snapshot of the worker's tasks for both decisions (queue only for a running worker; start one or not)
    tasks = worker_tasks()
    if only_running and not tasks:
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
    if tasks or only_running:
        say_task("🛠 Передано робочому воркеру:", task, context)
        return {"handed_over": True, "running": True}
    if worker_stopping():
        say_task("🛠 Довга задача: підніму робочий воркер, щойно попередній зупиниться", task, context)
        request_start_after_stop(since)
        return {"handed_over": True, "pending": True}
    say_task("🛠 Довга задача: піднімаю робочий воркер…", task, context)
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
    return dict(control)


def hand_over_control(request):
    """A settings change the owner made in the fast lane for the worker (/model, /effort, /mode with the lane switch,
    /timezone, /voice): the fast lane already wrote it to state/settings.json, which a worker reads at start, so it is
    queued only for a worker that runs now (applied to its live session) and never starts one. Nothing is said in the
    chat: the fast lane confirms the change itself."""
    control = valid_control(request.get("control"))
    if not control:
        print(f"hand-over control rejected: {str(request.get('control'))[:300]}")
        return {"handed_over": False, "error": "bad control"}
    if not worker_tasks():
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


def handler(event, _context):
    # The candidate record is read at most once per invocation
    _candidate_cache.clear()
    # Direct invocation by the fast lane (anyone can invoke this function directly: hand_over trusts only the S3 object
    # the event names); a webhook event never has a top-level "action"
    if event.get("action") == "hand_over" and "requestContext" not in event:
        return hand_over(event)
    if event.get("source") == "aws.ecs":
        return task_stopped(event)
    if event.get("source") == "aws.events" and event.get("detail-type") == "Scheduled Event":
        try:
            fired = due_tasks()
        except Exception as error:
            print(f"scheduled tasks failed: {error}")
            fired = 0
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
