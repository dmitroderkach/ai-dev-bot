"""Candidate mode (modules/stack/candidate.tf, docs/DEV_WORKER.md "Candidate test"): dev-ops' test request and dev-bot's
✅, routing, starts and expiry, with stubbed AWS and Telegram clients.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import importlib
import io
import json
import os
import sys
import time
import types
import unittest
from datetime import datetime, timezone
from unittest import mock

LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
TAG = "dev-worker-refactor-v1-20261205202735"
DIGEST = "sha256:" + "a" * 64
LAMBDA_DIGEST = "sha256:" + "b" * 64
REPO_URL = "123.dkr.ecr.eu-central-1.amazonaws.com/p-prod-image-candidates"
RECORD = ("ops", "gate/candidate.json")
# The task definitions as dev-bot gets them (family, no revision: dev_worker.tf, candidate.tf)
WORKER_TD = "arn:aws:ecs:eu-central-1:123456789012:task-definition/p-prod-dev-worker"
CANDIDATE_TD = "arn:aws:ecs:eu-central-1:123456789012:task-definition/p-prod-dev-worker-candidate"
BOT_ENV = {
    "CLUSTER_ARN": "cluster",
    "TASK_DEFINITION_ARN": WORKER_TD,
    "SUBNET_IDS": "subnet",
    "SECURITY_GROUP_IDS": "sg",
    "QUEUE_URL": "worker-queue",
    "STATE_BUCKET": "bucket",
    "ONCALL_SECRET_ARN": "oncall",
    "DEV_SECRET_ARN": "dev",
    "FAST_LANE_FUNCTION": "fast-lane",
    "FAST_LANE_QUEUE_URL": "fast-lane-queue",
    "OPS_BUCKET": "ops",
    "CANDIDATE_TASK_DEFINITION_ARN": CANDIDATE_TD,
    "CANDIDATE_FAST_LANE_FUNCTION": "fast-lane-candidate",
    "CANDIDATE_FAST_LANE_QUEUE_URL": "fast-lane-candidate-queue",
    "CANDIDATE_REPO": "p-prod-dev-worker-candidate",
    "CANDIDATE_IMAGE_TAG": "candidate",
    "CANDIDATE_RECORD_KEY": "gate/candidate.json",
    "IMAGE_CANDIDATE_PROJECT": "p-prod-image-candidate",
}


def load(module_name, env):
    """Import a Lambda module with stub boto3 clients (one MagicMock per service name)."""
    clients = {}

    def client(name, **_kwargs):
        clients.setdefault(name, mock.MagicMock(name=name))
        return clients[name]

    stubs = {"boto3": types.SimpleNamespace(client=client)}
    if "botocore.exceptions" not in sys.modules:

        class ClientError(Exception):
            pass

        stubs["botocore"] = types.ModuleType("botocore")
        stubs["botocore.exceptions"] = types.SimpleNamespace(ClientError=ClientError)
    with mock.patch.dict(sys.modules, stubs), mock.patch.dict(os.environ, env, clear=False):
        sys.path.insert(0, LAMBDA_DIR)
        try:
            sys.modules.pop(module_name, None)
            module = importlib.import_module(module_name)
        finally:
            sys.path.remove(LAMBDA_DIR)
    return module, clients


class StateBucket:
    """S3 objects in memory, by (bucket, key): the candidate record must be in the ops bucket."""

    def __init__(self, s3):
        self.objects = {}
        s3.get_object.side_effect = self.get
        s3.put_object.side_effect = self.put
        s3.delete_object.side_effect = self.delete

    def get(self, Bucket, Key, **_):
        if (Bucket, Key) not in self.objects:
            raise Exception("An error occurred (NoSuchKey) when calling the GetObject operation")
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)])}

    def put(self, Bucket, Key, Body, **_):
        self.objects[(Bucket, Key)] = Body if isinstance(Body, bytes) else Body.encode()
        return {}

    def delete(self, Bucket, Key, **_):
        self.objects.pop((Bucket, Key), None)
        return {}

    def candidate(self):
        raw = self.objects.get(RECORD)
        return json.loads(raw) if raw else None


TASK_ARN = "arn:aws:ecs:eu-central-1:123456789012:task/p-prod-dev-worker/0123456789abcdef0123456789abcdef"


class PreconditionFailed(Exception):
    """A lost conditional S3 write, as botocore raises it."""

    response = {"Error": {"Code": "PreconditionFailed"}, "ResponseMetadata": {"HTTPStatusCode": 412}}


def candidate_record(until_offset=3600):
    now = int(time.time())
    return {"tag": TAG, "digest": DIGEST, "lambda_digest": LAMBDA_DIGEST, "since": now, "until": now + until_offset}


class DevBotCandidate(unittest.TestCase):
    def setUp(self):
        self.bot, self.clients = load("dev_bot", BOT_ENV)
        self.bot.say = mock.MagicMock(name="say")
        self.bot.bot_api = mock.MagicMock(name="bot_api")
        self.bot.config = mock.MagicMock(return_value={"chat_id": "1", "webhook_secret": "s"})
        self.state = StateBucket(self.clients["s3"])
        self.bot._candidate_cache.clear()

    def turn_on(self, **kwargs):
        self.state.objects[RECORD] = json.dumps(candidate_record(**kwargs)).encode()
        self.bot._candidate_cache.clear()

    def test_a_record_in_the_state_bucket_is_ignored(self):
        # The worker can write the state bucket: candidate mode is decided only by the ops bucket's record
        self.state.objects[("bucket", "state/candidate.json")] = json.dumps(candidate_record()).encode()
        self.state.objects[("bucket", "gate/candidate.json")] = json.dumps(candidate_record()).encode()
        self.assertIsNone(self.bot.candidate())
        self.assertEqual(self.bot.fast_lane_function(), "fast-lane")

    def test_without_the_record_everything_is_regular(self):
        self.assertEqual(self.bot.fast_lane_function(), "fast-lane")
        self.assertEqual(self.bot.fast_lane_queue(), "fast-lane-queue")

    def test_in_candidate_mode_the_fast_lane_messages_go_to_the_candidate_function(self):
        self.turn_on()
        self.bot.to_fast_lane({"text": "hi"}, "1", "m1")
        sent = self.clients["sqs"].send_message.call_args.kwargs
        self.assertEqual(sent["QueueUrl"], "fast-lane-candidate-queue")
        invoked = self.clients["lambda"].invoke.call_args.kwargs
        self.assertEqual(invoked["FunctionName"], "fast-lane-candidate")

    def test_a_candidate_start_runs_the_candidate_task_definition_with_its_tag(self):
        self.turn_on()
        self.clients["ecr"].describe_images.return_value = {"imageDetails": [{"imageDigest": DIGEST}]}
        self.clients["ecs"].run_task.return_value = {"tasks": [{"taskArn": "t"}], "failures": []}
        self.bot.mark_starting = mock.MagicMock()
        self.assertTrue(self.bot.start_worker(100))
        call = self.clients["ecs"].run_task.call_args.kwargs
        self.assertEqual(call["taskDefinition"], CANDIDATE_TD)
        checked = self.clients["ecr"].describe_images.call_args.kwargs
        self.assertEqual(
            checked, {"repositoryName": "p-prod-dev-worker-candidate", "imageIds": [{"imageTag": "candidate"}]}
        )
        environment = call["overrides"]["containerOverrides"][0]["environment"]
        self.assertIn({"name": "CANDIDATE_TAG", "value": TAG}, environment)
        self.assertIn({"name": "UP_AT", "value": "100"}, environment)

    def test_candidate_mode_ended_meanwhile_starts_the_regular_worker(self):
        """The tick ended candidate mode between this start's read of the record and its write: the regular worker."""
        self.turn_on()
        self.clients["ecr"].describe_images.return_value = {"imageDetails": [{"imageDigest": DIGEST}]}
        self.clients["ecs"].run_task.return_value = {"tasks": [{"taskArn": "t"}], "failures": []}
        self.bot.mark_starting = mock.MagicMock()
        self.bot.candidate()
        del self.state.objects[RECORD]
        self.assertTrue(self.bot.start_worker(100))
        call = self.clients["ecs"].run_task.call_args.kwargs
        self.assertNotEqual(call["taskDefinition"], CANDIDATE_TD)
        environment = call["overrides"]["containerOverrides"][0]["environment"]
        self.assertEqual([entry["name"] for entry in environment], ["UP_AT"])
        self.assertFalse([c for c in self.bot.say.call_args_list if "candidate" in c.args[0].lower()])

    def test_a_moved_candidate_tag_is_refused_and_ends_candidate_mode(self):
        self.turn_on()
        self.clients["ecr"].describe_images.return_value = {"imageDetails": [{"imageDigest": "sha256:" + "c" * 64}]}
        self.assertFalse(self.bot.start_worker(100))
        self.clients["ecs"].run_task.assert_not_called()
        self.assertIsNone(self.state.candidate())
        self.assertIn("The candidate image changed after ✅", self.bot.say.call_args_list[0].args[0])

    def test_a_regular_start_runs_the_worker_task_definition(self):
        self.clients["ecs"].run_task.return_value = {"tasks": [{"taskArn": "t"}], "failures": []}
        self.bot.mark_starting = mock.MagicMock()
        self.assertTrue(self.bot.start_worker(100))
        call = self.clients["ecs"].run_task.call_args.kwargs
        self.assertEqual(call["taskDefinition"], WORKER_TD)
        names = [e["name"] for e in call["overrides"]["containerOverrides"][0]["environment"]]
        self.assertEqual(names, ["UP_AT"])
        self.clients["ecr"].describe_images.assert_not_called()

    def gate_request(self):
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
        return request, query

    def test_the_owner_ok_starts_image_candidate_with_the_approved_digests(self):
        request, query = self.gate_request()
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p-prod-image-candidate:abc"}}
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        result = self.bot.gate(query, request["id"], "ok")
        self.assertEqual(result["body"], "started")
        build = self.clients["codebuild"].start_build.call_args.kwargs
        self.assertEqual(build["projectName"], "p-prod-image-candidate")
        env = {item["name"]: item["value"] for item in build["environmentVariablesOverride"]}
        self.assertEqual(
            env,
            {
                "TAG": TAG,
                "DIGEST": DIGEST,
                "LAMBDA_DIGEST": LAMBDA_DIGEST,
                "REQUEST_ID": request["id"],
                # The build's result line in the owner's language
                "GATE_LANGUAGE": "en",
            },
        )
        # dev-bot itself neither retags nor moves the function: the gate executor does, by digest
        self.clients["ecr"].put_image.assert_not_called()
        self.clients["lambda"].update_function_code.assert_not_called()
        self.assertIsNone(self.state.candidate())

    def test_the_owner_ok_while_a_regular_worker_runs_says_the_next_start_is_the_candidate(self):
        request, query = self.gate_request()
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p-prod-image-candidate:abc"}}
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        self.bot.gate(query, request["id"], "ok")
        replies = [c.args[1]["text"] for c in self.bot.bot_api.call_args_list if c.args[0] == "sendMessage"]
        self.assertIn("the next start is the candidate", replies[-1])
        self.assertIn("/down, then /up", replies[-1])

    def test_the_owner_ok_in_ukrainian_starts_the_build_in_ukrainian(self):
        request, query = self.gate_request()
        self.state.objects[("bucket", "state/settings.json")] = json.dumps({"shared": {"language": "uk"}}).encode()
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p-prod-image-candidate:abc"}}
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        # The language is read once per invocation: a fresh one here
        self.bot._language_cache.clear()
        self.bot.gate(query, request["id"], "ok")
        build = self.clients["codebuild"].start_build.call_args.kwargs
        env = {item["name"]: item["value"] for item in build["environmentVariablesOverride"]}
        self.assertEqual(env["GATE_LANGUAGE"], "uk")
        replies = [c.args[1]["text"] for c in self.bot.bot_api.call_args_list if c.args[0] == "sendMessage"]
        self.assertIn("з кандидата підніметься наступний старт", replies[-1])
        self.assertIn("/down, потім /up", replies[-1])

    def test_the_owner_ok_without_a_worker_says_nothing_about_down(self):
        request, query = self.gate_request()
        self.clients["codebuild"].start_build.return_value = {"build": {"id": "p-prod-image-candidate:abc"}}
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.gate(query, request["id"], "ok")
        replies = [c.args[1]["text"] for c in self.bot.bot_api.call_args_list if c.args[0] == "sendMessage"]
        self.assertNotIn("/down", replies[-1])

    def started_candidate(self):
        self.turn_on()
        self.state.objects[RECORD] = json.dumps({**self.state.candidate(), "started": 1}).encode()
        self.bot._candidate_cache.clear()

    def test_down_ends_candidate_mode_once_a_candidate_worker_started(self):
        self.started_candidate()
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        self.bot.down()
        self.clients["ecs"].stop_task.assert_called_once()
        self.assertIsNone(self.state.candidate())
        self.assertEqual(self.bot.fast_lane_function(), "fast-lane")

    def test_down_after_a_candidate_worker_stopped_on_its_own_ends_candidate_mode(self):
        self.started_candidate()
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.down()
        self.assertIsNone(self.state.candidate())

    def test_ok_then_down_then_up_keeps_candidate_mode_and_starts_the_candidate(self):
        # ✅ while a :latest worker runs, then /down (no candidate worker ran yet): candidate mode stays
        self.turn_on()
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        self.bot.down()
        self.clients["ecs"].stop_task.assert_called_once()
        self.assertIsNotNone(self.state.candidate())
        self.assertEqual(self.bot.say.call_args.args[0], f"🧪 Test mode stays: the next /up starts candidate {TAG}")
        # Then /up: the candidate task definition, and from now on /down ends the mode
        self.bot._candidate_cache.clear()
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.worker_stopping = mock.MagicMock(return_value=False)
        self.bot.mark_starting = mock.MagicMock()
        self.clients["ecr"].describe_images.return_value = {"imageDetails": [{"imageDigest": DIGEST}]}
        self.clients["ecs"].run_task.return_value = {"tasks": [{"taskArn": "t2"}], "failures": []}
        self.bot.up({"date": 100})
        self.assertEqual(self.clients["ecs"].run_task.call_args.kwargs["taskDefinition"], CANDIDATE_TD)
        self.assertTrue(self.state.candidate()["started"])
        self.bot._candidate_cache.clear()
        self.bot.down()
        self.assertIsNone(self.state.candidate())

    def test_down_ends_candidate_mode_when_a_candidate_worker_runs_without_the_started_mark(self):
        # A record written before `started` existed (the owner's /down of 2026-12-06 01:11): the running task's task
        # definition family says a candidate worker ran
        self.turn_on()
        self.bot.worker_tasks = mock.MagicMock(
            return_value=[{"lastStatus": "RUNNING", "arn": "t", "taskDefinitionArn": CANDIDATE_TD + ":7"}]
        )
        self.bot.stopping_tasks = mock.MagicMock(return_value=[])
        self.bot.down()
        self.clients["ecs"].stop_task.assert_called_once()
        self.assertIsNone(self.state.candidate())
        self.assertEqual(
            self.bot.say.call_args.args[0], f"🧪 Test mode off: the next /up is :latest again (candidate {TAG})"
        )

    def test_down_ends_candidate_mode_when_a_candidate_worker_is_still_stopping(self):
        self.turn_on()
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.clients["ecs"].list_tasks.return_value = {"taskArns": [TASK_ARN]}
        self.clients["ecs"].describe_tasks.return_value = {
            "tasks": [{"taskArn": TASK_ARN, "lastStatus": "DEPROVISIONING", "taskDefinitionArn": CANDIDATE_TD + ":7"}]
        }
        self.bot.down()
        self.clients["ecs"].list_tasks.assert_called_once_with(cluster="cluster", desiredStatus="STOPPED")
        self.assertIsNone(self.state.candidate())

    def test_down_keeps_candidate_mode_while_only_latest_workers_ran(self):
        self.turn_on()
        self.bot.worker_tasks = mock.MagicMock(
            return_value=[{"lastStatus": "RUNNING", "arn": "t", "taskDefinitionArn": WORKER_TD + ":12"}]
        )
        self.clients["ecs"].list_tasks.return_value = {"taskArns": [TASK_ARN]}
        # A candidate task of an earlier candidate mode that has fully stopped does not count
        self.clients["ecs"].describe_tasks.return_value = {
            "tasks": [{"taskArn": TASK_ARN, "lastStatus": "STOPPED", "taskDefinitionArn": CANDIDATE_TD + ":6"}]
        }
        self.bot.down()
        self.assertIsNotNone(self.state.candidate())
        self.assertIn("Test mode stays", self.bot.say.call_args.args[0])

    def test_an_unreadable_stopping_list_falls_back_to_the_running_tasks(self):
        self.turn_on()
        self.bot.worker_tasks = mock.MagicMock(
            return_value=[{"lastStatus": "RUNNING", "arn": "t", "taskDefinitionArn": CANDIDATE_TD + ":7"}]
        )
        self.clients["ecs"].list_tasks.side_effect = Exception("An error occurred (ThrottlingException)")
        with mock.patch("builtins.print"):
            self.bot.down()
        self.assertIsNone(self.state.candidate())

    def test_task_family(self):
        self.assertEqual(self.bot.task_family(CANDIDATE_TD), "p-prod-dev-worker-candidate")
        self.assertEqual(self.bot.task_family(CANDIDATE_TD + ":7"), "p-prod-dev-worker-candidate")
        self.assertEqual(self.bot.task_family("p-prod-dev-worker:3"), "p-prod-dev-worker")
        self.assertEqual(self.bot.task_family(None), "")

    def test_down_in_ukrainian(self):
        self.turn_on()
        self.bot.language = mock.MagicMock(return_value="uk")
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        self.bot.stopping_tasks = mock.MagicMock(return_value=[])
        self.bot.down()
        said = [call.args[0] for call in self.bot.say.call_args_list]
        self.assertEqual(
            said,
            [
                "😴 Зупиняю робочий воркер, зберігаю контекст…",
                f"🧪 Тестовий режим лишається: наступний /up — з кандидата {TAG}",
            ],
        )

    def test_down_without_any_worker_before_a_candidate_start_keeps_candidate_mode(self):
        self.turn_on()
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.down()
        self.assertIsNotNone(self.state.candidate())
        self.clients["ecs"].stop_task.assert_not_called()

    def test_a_failed_candidate_start_does_not_mark_it_started(self):
        self.turn_on()
        self.clients["ecr"].describe_images.return_value = {"imageDetails": [{"imageDigest": DIGEST}]}
        self.clients["ecs"].run_task.return_value = {"tasks": [], "failures": [{"reason": "RESOURCE:MEMORY"}]}
        with mock.patch("builtins.print"):
            self.assertFalse(self.bot.start_worker(100))
        self.assertNotIn("started", self.state.candidate())

    def test_a_regular_start_writes_no_candidate_record(self):
        self.clients["ecs"].run_task.return_value = {"tasks": [{"taskArn": "t"}], "failures": []}
        self.bot.mark_starting = mock.MagicMock()
        self.assertTrue(self.bot.start_worker(100))
        self.assertIsNone(self.state.candidate())

    def test_the_tick_keeps_candidate_mode_while_the_last_worker_is_still_stopping(self):
        """A candidate worker that ran longer than the hour stops: while it saves its session it is no running task, and
        its stop (task_stopped) starts the hour again; the tick in between ends nothing."""
        self.turn_on(until_offset=-1)
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.worker_stopping = mock.MagicMock(return_value=True)
        self.bot.candidate_tick()
        self.assertIsNotNone(self.state.candidate())
        self.bot.say.assert_not_called()

    def test_the_tick_ends_candidate_mode_an_hour_after_the_last_worker(self):
        self.turn_on(until_offset=-1)
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.worker_stopping = mock.MagicMock(return_value=False)
        self.bot.candidate_tick()
        self.assertIsNone(self.state.candidate())
        self.assertIn("an hour without a worker", self.bot.say.call_args.args[0])

    def test_the_tick_keeps_candidate_mode_while_a_worker_runs_or_before_the_hour(self):
        self.turn_on(until_offset=-1)
        self.bot.worker_tasks = mock.MagicMock(return_value=[{"lastStatus": "RUNNING", "arn": "t"}])
        self.bot.candidate_tick()
        self.assertIsNotNone(self.state.candidate())
        self.turn_on(until_offset=600)
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.candidate_tick()
        self.assertIsNotNone(self.state.candidate())

    def test_a_stopped_worker_starts_the_hour_again(self):
        self.turn_on(until_offset=5)
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.mark_stopped = mock.MagicMock()
        self.bot.start_pending = mock.MagicMock()
        self.clients["ecs"].describe_tasks.return_value = {
            "tasks": [{"taskArn": TASK_ARN, "lastStatus": "STOPPED", "containers": [{"name": "dev-worker", "exitCode": 0}]}]
        }
        self.bot.task_stopped({"detail": {"lastStatus": "STOPPED", "taskArn": TASK_ARN}})
        self.assertGreater(self.state.candidate()["until"], time.time() + 3500)

    def test_a_candidate_record_write_is_conditional_and_retried_once_over_a_fresh_read(self):
        self.turn_on()
        etags = iter(["v1", "v2", "v3"])
        get = self.clients["s3"].get_object.side_effect

        def get_with_etag(**kwargs):
            return {**get(**kwargs), "ETag": next(etags)}

        conflicts = [PreconditionFailed("An error occurred (PreconditionFailed)")]
        put = self.clients["s3"].put_object.side_effect

        def put_once_conflicting(**kwargs):
            if conflicts:
                raise conflicts.pop()
            return put(**kwargs)

        self.clients["s3"].get_object.side_effect = get_with_etag
        self.clients["s3"].put_object.side_effect = put_once_conflicting
        with mock.patch("builtins.print"):
            written = self.bot.write_candidate({"started": 5})
        self.assertEqual(written["started"], 5)
        self.assertEqual(self.state.candidate()["started"], 5)
        conditions = [call.kwargs.get("IfMatch") for call in self.clients["s3"].put_object.call_args_list]
        self.assertEqual(conditions, ["v1", "v2"])

    def test_a_candidate_record_that_keeps_changing_is_not_overwritten(self):
        self.turn_on()
        self.clients["s3"].put_object.side_effect = PreconditionFailed("An error occurred (PreconditionFailed)")
        with mock.patch("builtins.print"), self.assertRaises(self.bot.StateConflict):
            self.bot.write_candidate({"until": 1})
        self.assertEqual(self.clients["s3"].put_object.call_count, 2)

    def test_a_candidate_record_removed_meanwhile_stays_removed(self):
        self.assertIsNone(self.bot.write_candidate({"until": 1}))
        self.assertIsNone(self.state.candidate())
        self.clients["s3"].put_object.assert_not_called()


class DevOpsTest(unittest.TestCase):
    def setUp(self):
        env = {
            "TF_PLAN_PROJECT": "plan",
            "IMAGE_BUILD_PROJECT": "build",
            "OPS_BUCKET": "ops",
            "ONCALL_SECRET_ARN": "oncall",
            "GITHUB_REPO": "example-owner/example-project",
            "CANDIDATES_REPO_URL": REPO_URL,
            "CANDIDATES_REPO": "p-prod-image-candidates",
        }
        self.ops, self.clients = load("dev_ops", env)
        self.ops.ask_owner = mock.MagicMock(return_value="request-id")
        # What `build` recorded, its build, the commit's checks (test_dev_ops_checks.py covers each refusal)
        record = {"tag": TAG, "sha": "d" * 40, "subject": "Refactor", "build_id": "build:1"}
        self.clients["s3"].get_object.side_effect = lambda Bucket, Key: {"Body": io.BytesIO(json.dumps(record).encode())}
        start, end = datetime(2026, 12, 5, 20, 0, tzinfo=timezone.utc), datetime(2026, 12, 5, 21, 0, tzinfo=timezone.utc)
        self.clients["codebuild"].batch_get_builds.return_value = {
            "builds": [{"buildStatus": "SUCCEEDED", "startTime": start, "endTime": end}]
        }
        self.ops.github = lambda path: (
            {"check_runs": [{"name": "lint", "status": "completed", "conclusion": "success"}]}
            if "/check-runs" in path
            else {"workflow_runs": []}
        )

    def images(self, found):
        def describe(repositoryName, imageIds):
            tag = imageIds[0]["imageTag"]
            if tag not in found:
                raise Exception("An error occurred (ImageNotFoundException) when calling the DescribeImages operation")
            return {"imageDetails": [found[tag]]}

        self.clients["ecr"].describe_images.side_effect = describe

    def test_a_test_request_records_both_digests(self):
        pushed = datetime(2026, 12, 5, 20, 27, tzinfo=timezone.utc)
        self.images(
            {
                TAG: {"imageDigest": DIGEST, "imagePushedAt": pushed},
                f"{TAG}-lambda": {"imageDigest": LAMBDA_DIGEST, "imagePushedAt": pushed},
            }
        )
        result = self.ops.handler({"action": "test", "image": "dev-worker", "tag": TAG}, None)
        self.assertEqual(
            result, {"request_id": "request-id", "tag": TAG, "digest": DIGEST, "sha": "d" * 40, "checks": "green (1)"}
        )
        kind, sha, text, button, extra = self.ops.ask_owner.call_args.args
        self.assertEqual((kind, sha, button), ("test", DIGEST, "✅ Test"))
        self.assertTrue(text.startswith(f"🧪 Try the worker and the fast lane on candidate {TAG}?"), text)
        self.assertEqual(extra, {"tag": TAG, "digest": DIGEST, "lambda_digest": LAMBDA_DIGEST, "commit": "d" * 40})
        self.assertIn(TAG, text)
        self.assertIn("2026-12-05 20:27 UTC", text)

    def test_a_missing_lambda_variant_is_refused(self):
        self.images({TAG: {"imageDigest": DIGEST}})
        result = self.ops.handler({"action": "test", "image": "dev-worker", "tag": TAG}, None)
        self.assertIn(f"no image {TAG}-lambda", result["error"])
        self.ops.ask_owner.assert_not_called()

    def test_tags_that_are_not_candidates_are_refused(self):
        for tag in ("latest", "dev-worker-candidate", f"{TAG}-lambda", "dev-worker-../x", ""):
            with self.subTest(tag=tag):
                result = self.ops.handler({"action": "test", "image": "dev-worker", "tag": tag}, None)
                self.assertIn("error", result)
        result = self.ops.handler({"action": "test", "image": "runner", "tag": TAG}, None)
        self.assertIn("dev-worker", result["error"])
        self.clients["ecr"].describe_images.assert_not_called()


# A project on the template (template_repository set): no candidate test path (candidate.tf, image-build), so dev-bot and
# dev-ops get none of its environment (modules/stack/tests/gate_boundary.tftest.hcl checks the module side)
CANDIDATE_ENV = {name for name in BOT_ENV if name.startswith("CANDIDATE_")} | {"IMAGE_CANDIDATE_PROJECT"}
PROJECT_BOT_ENV = {name: value for name, value in BOT_ENV.items() if name not in CANDIDATE_ENV}
PROJECT_OPS_ENV = {
    "TF_PLAN_PROJECT": "plan",
    "OPS_BUCKET": "ops",
    "ONCALL_SECRET_ARN": "oncall",
    "GITHUB_REPO": "example-owner/example-project",
}


class DevBotWithoutCandidates(unittest.TestCase):
    """dev-bot of a project on the template: no candidate mode, whatever a record says; a test request is refused."""

    def setUp(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            for name in CANDIDATE_ENV:
                os.environ.pop(name, None)
            self.bot, self.clients = load("dev_bot", PROJECT_BOT_ENV)
        self.bot.say = mock.MagicMock(name="say")
        self.bot.bot_api = mock.MagicMock(name="bot_api")
        self.bot.config = mock.MagicMock(return_value={"chat_id": "1", "webhook_secret": "s"})
        self.state = StateBucket(self.clients["s3"])
        self.bot._candidate_cache.clear()
        # A record in the ops bucket (left from before, or written by anyone): it means nothing here
        self.state.objects[RECORD] = json.dumps(candidate_record(until_offset=-60)).encode()

    def test_no_candidate_mode_and_the_regular_routes(self):
        self.assertIsNone(self.bot.candidate())
        self.assertEqual((self.bot.fast_lane_function(), self.bot.fast_lane_queue()), ("fast-lane", "fast-lane-queue"))
        self.bot.to_fast_lane({"text": "hi"}, "1", "m1")
        self.assertEqual(self.clients["sqs"].send_message.call_args.kwargs["QueueUrl"], "fast-lane-queue")
        self.assertEqual(self.clients["lambda"].invoke.call_args.kwargs["FunctionName"], "fast-lane")

    def test_starts_down_and_the_tick_never_touch_candidates(self):
        self.clients["ecs"].run_task.return_value = {"tasks": [{"taskArn": "t"}], "failures": []}
        self.bot.mark_starting = mock.MagicMock()
        self.assertTrue(self.bot.start_worker(100))
        call = self.clients["ecs"].run_task.call_args.kwargs
        self.assertEqual(call["taskDefinition"], WORKER_TD)
        self.assertEqual([e["name"] for e in call["overrides"]["containerOverrides"][0]["environment"]], ["UP_AT"])
        self.bot.worker_tasks = mock.MagicMock(return_value=[])
        self.bot.candidate_tick()
        self.bot.down()
        self.clients["ecr"].describe_images.assert_not_called()
        # Neither read nor removed: the record is not this stack's
        read = [call.kwargs.get("Key") for call in self.clients["s3"].get_object.call_args_list]
        self.assertNotIn("gate/candidate.json", read)
        self.assertIsNotNone(self.state.candidate())
        self.assertFalse(any("🧪" in str(c.args[0]) for c in self.bot.say.call_args_list))

    def test_a_test_request_is_refused_without_starting_anything(self):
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
        with mock.patch("builtins.print"):
            result = self.bot.gate(query, request["id"], "ok")
        self.assertEqual(result["body"], "start failed")
        self.clients["codebuild"].start_build.assert_not_called()
        replies = [c.args[1]["text"] for c in self.bot.bot_api.call_args_list if c.args[0] == "sendMessage"]
        self.assertEqual(len(replies), 1)
        self.assertTrue(replies[0].startswith("🔴 Could not start: "), replies)
        # The decision stays written (once): the same button never starts anything later either
        self.assertIn(("ops", f"gate/{request['id']}.decision.json"), self.state.objects)


class DevOpsWithoutCandidates(unittest.TestCase):
    """dev-ops of a project on the template: build and test answer that candidates are off here, and start nothing."""

    def setUp(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            for name in ("IMAGE_BUILD_PROJECT", "CANDIDATES_REPO_URL", "CANDIDATES_REPO"):
                os.environ.pop(name, None)
            self.ops, self.clients = load("dev_ops", PROJECT_OPS_ENV)
        self.ops.ask_owner = mock.MagicMock(return_value="request-id")
        self.ops.github = mock.MagicMock(name="github")

    def test_build_and_test_answer_that_candidates_are_off(self):
        for event in (
            {"action": "build", "image": "dev-worker", "ref": "main"},
            {"action": "build", "image": "runner"},
            {"action": "test", "image": "dev-worker", "tag": TAG},
        ):
            with self.subTest(event=event):
                result = self.ops.handler(event, None)
                self.assertEqual(result["candidates"], "off")
                self.assertTrue(result["error"].startswith("Candidate images are off in this project"), result)
        self.clients["codebuild"].start_build.assert_not_called()
        self.clients["ecr"].describe_images.assert_not_called()
        self.clients["s3"].put_object.assert_not_called()
        self.ops.github.assert_not_called()
        self.ops.ask_owner.assert_not_called()

    def test_in_ukrainian(self):
        self.ops._language_cache["value"] = "uk"
        result = self.ops.build_image({"image": "dev-worker"})
        self.assertTrue(result["error"].startswith("Образи-кандидати в цьому проєкті вимкнені"), result)


if __name__ == "__main__":
    unittest.main()
