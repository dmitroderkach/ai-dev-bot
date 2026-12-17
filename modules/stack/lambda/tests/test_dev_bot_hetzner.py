"""dev-bot's Hetzner backend (lambda/hetzner_worker.py, worker_backend = "hetzner") with a stubbed Hetzner API, an
in-memory S3 with ETags and conditional writes, and stubbed boto3 clients: the lifecycle's decisions (plan_tick) rule by
rule, the certificates, and the interleavings of the race audit (docs/DEV_WORKER.md, "The worker on Hetzner: the
lifecycle"): two starts at once, a start against the minute tick and /down, the worker's own stop against the deletion,
a start while a deletion runs, a /down while the server is being created.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import datetime
import importlib
import io
import json
import os
import sys
import types
import unittest
from unittest import mock

LAMBDA_DIR = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, LAMBDA_DIR)

import hetzner_worker  # noqa: E402

NOW = 1_800_000_000
PREFIX = "example-project-prod"
TASK_DEFINITION = "arn:aws:ecs:eu-central-1:123456789012:task-definition/example-project-prod-dev-worker"
REGISTRY = "123456789012.dkr.ecr.eu-central-1.amazonaws.com"
SETTINGS = {
    "project": "example-project",
    "name_prefix": PREFIX,
    "region": "eu-central-1",
    "server_type": "cpx42",
    "image": "docker-ce",
    "locations": ["nbg1", "fsn1", "hel1"],
    "max_run_seconds": 72 * 3600,
    "container": "dev-worker",
    "registry": REGISTRY,
    "trust_anchor_arn": "arn:aws:rolesanywhere:eu-central-1:123456789012:trust-anchor/ta-id",
    "profile_arn": "arn:aws:rolesanywhere:eu-central-1:123456789012:profile/pr-id",
    "host_role_arn": "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-host-role",
    "worker_role_arn": "arn:aws:iam::123456789012:role/example-project-prod-dev-worker-hetzner-role",
    "session_seconds": 3600,
}
DEFINITION = {
    "taskDefinition": {
        "containerDefinitions": [
            {
                "name": "dev-worker",
                "image": f"{REGISTRY}/example-project-prod-dev-worker:latest",
                "stopTimeout": 120,
                "environment": [{"name": "QUEUE_URL", "value": "worker-queue"}],
                "secrets": [
                    {
                        "name": "TELEGRAM_BOT_TOKEN",
                        "valueFrom": "arn:aws:secretsmanager:eu-central-1:123456789012:secret:x-oncall-AbCdEf:telegram_bot_token::",
                    }
                ],
                "logConfiguration": {"options": {"awslogs-group": "/ecs/example-project-prod-dev-worker"}},
            }
        ]
    }
}


def make_ca():
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "example-project dev worker CA")])
    moment = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(moment - datetime.timedelta(days=1))
        .not_valid_after(moment + datetime.timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    return certificate.public_bytes(serialization.Encoding.PEM).decode(), key_pem


CA_CERTIFICATE, CA_KEY = make_ca()


class S3Error(Exception):
    def __init__(self, code, status):
        super().__init__(f"An error occurred ({code})")
        self.response = {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}


class FakeS3:
    """Objects with ETags; IfMatch / IfNoneMatch as S3 does them (412)."""

    def __init__(self):
        self.objects = {}
        self.version = 0

    def get_object(self, Bucket, Key):
        if (Bucket, Key) not in self.objects:
            raise S3Error("NoSuchKey", 404)
        body, etag = self.objects[(Bucket, Key)]
        return {"Body": io.BytesIO(body), "ETag": etag, "LastModified": datetime.datetime.now(datetime.timezone.utc)}

    def put_object(self, Bucket, Key, Body, IfMatch=None, IfNoneMatch=None):
        existing = self.objects.get((Bucket, Key))
        if IfNoneMatch == "*" and existing:
            raise S3Error("PreconditionFailed", 412)
        if IfMatch and (not existing or existing[1] != IfMatch):
            raise S3Error("PreconditionFailed", 412)
        self.version += 1
        etag = f'"v{self.version}"'
        self.objects[(Bucket, Key)] = (Body, etag)
        return {"ETag": etag}

    def delete_object(self, Bucket, Key):
        self.objects.pop((Bucket, Key), None)

    def head_object(self, Bucket, Key):
        raise S3Error("NoSuchKey", 404)

    def value(self, bucket, key):
        stored = self.objects.get((bucket, key))
        return json.loads(stored[0]) if stored else None

    def set(self, bucket, key, value):
        self.put_object(bucket, key, json.dumps(value).encode())


class FakeHetzner:
    """The Hetzner API's servers; `on_create` runs inside the create (an interleaving)."""

    def __init__(self):
        self.servers_by_id = {}
        self.next_id = 100
        self.created = []
        self.deleted = []
        self.shut_down = []
        self.on_create = None
        self.unavailable = set()
        self.powered_on = []
        self.powered_off = []

    def add(self, run, status="running", created=NOW):
        self.next_id += 1
        server = {"id": self.next_id, "name": f"{PREFIX}-{run}", "status": status, "created": created, "run": run}
        self.servers_by_id[server["id"]] = server
        return server

    def servers(self, name_prefix):
        assert name_prefix == PREFIX
        return [dict(server) for server in self.servers_by_id.values()]

    def firewall(self, name_prefix):
        return 7

    def create_server(self, body, locations):
        location = next(location for location in locations if location not in self.unavailable)
        if self.on_create:
            hook, self.on_create = self.on_create, None
            hook()
        self.created.append({**body, "location": location})
        server = self.add(body["labels"]["run"], status="initializing", created=NOW)
        return dict(server), location

    def shutdown(self, server_id):
        self.shut_down.append(server_id)

    def poweron(self, server_id):
        self.powered_on.append(server_id)
        self.servers_by_id[server_id]["status"] = "starting"

    def poweroff(self, server_id):
        self.powered_off.append(server_id)
        if server_id in self.servers_by_id:
            self.servers_by_id[server_id]["status"] = "off"

    def reset(self, server_id):
        pass

    def delete(self, server_id):
        self.deleted.append(server_id)
        self.servers_by_id.pop(server_id, None)


def load_dev_bot():
    """dev_bot with WORKER_BACKEND=hetzner, stub boto3 clients, an in-memory S3 and a fake Hetzner API."""
    clients = {}

    def client(name, **_kwargs):
        clients.setdefault(name, mock.MagicMock(name=name))
        return clients[name]

    sys.modules["boto3"] = types.SimpleNamespace(client=client)
    env = {
        "CLUSTER_ARN": "cluster",
        "TASK_DEFINITION_ARN": TASK_DEFINITION,
        "SUBNET_IDS": "subnet",
        "SECURITY_GROUP_IDS": "sg",
        "QUEUE_URL": "worker-queue",
        "STATE_BUCKET": "state",
        "OPS_BUCKET": "ops",
        "ONCALL_SECRET_ARN": "oncall",
        "DEV_SECRET_ARN": "dev",
        "FAST_LANE_FUNCTION": "fast-lane",
        "FAST_LANE_QUEUE_URL": "fast-lane-queue",
        "WORKER_BACKEND": "hetzner",
        "HETZNER_SECRET_ARN": "hetzner-secret",
        "HETZNER_SETTINGS": json.dumps(SETTINGS),
    }
    with mock.patch.dict(os.environ, env, clear=False):
        sys.modules.pop("dev_bot", None)
        module = importlib.import_module("dev_bot")
    s3 = FakeS3()
    module.state_store = module.StateStore(s3, "state", access_denied_is_missing=True)
    module.ops_store = module.StateStore(s3, "ops", access_denied_is_missing=True)
    module.s3 = s3
    api = FakeHetzner()
    module._hetzner_secret.clear()
    module._hetzner_secret.update({"value": {"hcloud_token": "token", "ca_private_key": CA_KEY}, "api": api})
    clients["rolesanywhere"].get_trust_anchor.return_value = {
        "trustAnchor": {"source": {"sourceData": {"x509CertificateData": CA_CERTIFICATE}}}
    }
    clients["rolesanywhere"].import_crl.return_value = {"crl": {"crlId": "crl-1"}}
    clients["ecs"].describe_task_definition.return_value = DEFINITION
    clients["sqs"].get_queue_attributes.return_value = {"Attributes": {"ApproximateNumberOfMessages": "0"}}
    module._config = {"bot_token": "123:abc", "chat_id": "42", "webhook_secret": "secret"}
    module.say = mock.MagicMock(name="say")
    module.bot_api = mock.MagicMock(name="bot_api")
    module._hetzner_cache.clear()
    return module, clients, s3, api


def run_record(s3):
    return s3.value("ops", hetzner_worker.RUN_KEY)


def said(bot):
    return [call.args[0] for call in bot.say.call_args_list]


def progress(worker, at, **extra):
    return {"worker": worker, "updatedAt": datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat(), **extra}


def server(run, status="running", created=NOW, server_id=1):
    return {"id": server_id, "name": f"{PREFIX}-{run}", "status": status, "created": created, "run": run}


RUN = {"id": "r1", "state": "starting", "createdAt": NOW, "serverId": 1, "taskDefinitionArn": TASK_DEFINITION}
MAX = 72 * 3600


class Decisions(unittest.TestCase):
    """plan_tick, rule by rule, from one snapshot."""

    def plan(self, run, servers, record=None, now=NOW + 600):
        return hetzner_worker.plan_tick(run, servers, record, now, MAX)

    def test_a_running_worker_with_a_fresh_heartbeat_is_left_alone(self):
        plan = self.plan(RUN, [server("r1")], progress("running", NOW + 500))
        self.assertEqual((plan["run"], plan["delete"], plan["shutdown"], plan["say"]), (None, [], [], []))

    def test_a_parked_server_powered_off_from_outside_is_held(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("stopped", NOW + 500))
        self.assertEqual((plan["delete"], plan["say"]), ([], []))
        self.assertTrue(plan["run"]["recovery"]["heldOff"])

    def test_a_server_off_at_its_parks_end_is_deleted_quietly(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("stopped", NOW + 500), now=NOW + 54 * 60 + 5)
        self.assertEqual(plan["run"]["outcome"], "stopped")
        self.assertEqual((plan["delete"], plan["say"]), ([(1, None)], [None]))

    def test_a_server_off_without_the_workers_stop_is_powered_on_again(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("running", NOW + 500))
        self.assertEqual(plan["say"], [("hetzner.restarting", {})])
        self.assertEqual((plan["delete"], plan["recover"]), ([], [(1, "poweron")]))
        self.assertEqual((plan["run"]["recoveryAttempts"], plan["run"]["recovery"]["lastAt"]), (1, NOW + 600))
        self.assertFalse(plan["ended"])

    def test_a_failed_bootstrap_is_tried_again_on_the_same_server(self):
        plan = self.plan(RUN, [server("r1", "off")], None)
        self.assertEqual((plan["say"], plan["recover"], plan["delete"]), ([("hetzner.start_retry", {})], [(1, "poweron")], []))

    def test_dev_bots_own_starting_record_is_not_the_workers(self):
        record = progress("starting", NOW + 10, startingRun="r1")
        plan = self.plan(RUN, [server("r1", "off")], record)
        self.assertEqual(plan["say"], [("hetzner.start_retry", {})])

    def test_a_record_of_before_the_run_is_not_the_workers(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("stopped", NOW - 60))
        self.assertEqual(plan["say"], [("hetzner.start_retry", {})])

    def test_a_missing_heartbeat_resets_the_same_server(self):
        plan = self.plan(RUN, [server("r1")], progress("running", NOW + 60), now=NOW + 60 + 16 * 60)
        self.assertEqual(plan["say"], [("hetzner.no_heartbeat_restart", {"minutes": 16})])
        self.assertEqual((plan["recover"], plan["delete"]), ([(1, "reset")], []))

    def test_a_worker_saving_its_session_is_never_deleted(self):
        plan = self.plan(RUN, [server("r1")], progress("stopping", NOW + 500), now=NOW + 600)
        self.assertEqual((plan["run"], plan["delete"]), (None, []))

    def test_a_parked_server_is_kept_to_its_backstop_then_deleted_quietly(self):
        # Stopped at minute 8 of the first hour: parked to minute 54; the tick leaves it alone up to minute 57
        stopped = progress("stopped", NOW + 8 * 60)
        for minute in (9, 30, 54, 56):
            plan = self.plan(RUN, [server("r1")], stopped, now=NOW + minute * 60 + 59)
            self.assertEqual((minute, plan["run"], plan["delete"]), (minute, None, []))
        plan = self.plan(RUN, [server("r1")], stopped, now=NOW + 57 * 60)
        self.assertEqual(plan["run"]["outcome"], "stopped")
        self.assertEqual((plan["delete"], plan["say"]), ([(1, None)], [None]))

    def test_the_backstop_of_a_long_running_server_is_its_own_hours_end(self):
        # Created 7 h 10 min before the stop: the hour ends at 8 h; the backstop at 7 h 57
        created = NOW
        stopped = progress("stopped", created + 7 * 3600 + 10 * 60)
        late_run = {**RUN, "createdAt": created}
        kept = self.plan(late_run, [server("r1", created=created)], stopped, now=created + 7 * 3600 + 56 * 60)
        self.assertEqual(kept["delete"], [])
        gone = self.plan(late_run, [server("r1", created=created)], stopped, now=created + 7 * 3600 + 57 * 60)
        self.assertEqual(gone["delete"], [(1, None)])

    def test_a_stop_in_an_hours_last_minutes_is_not_parked(self):
        stopped = progress("stopped", NOW + 55 * 60)
        plan = self.plan(RUN, [server("r1")], stopped, now=NOW + 57 * 60)
        self.assertEqual(plan["delete"], [(1, None)])
        running, stopping = hetzner_worker.views([server("r1")], RUN, NOW + 55 * 60 + 5, stopped)
        self.assertEqual((running, len(stopping)), ([], 1))

    def test_a_woken_worker_without_a_heartbeat_is_reset(self):
        plan = self.plan(RUN, [server("r1")], progress("running", NOW + 600), now=NOW + 600 + 16 * 60)
        self.assertEqual(plan["say"], [("hetzner.no_heartbeat_restart", {"minutes": 16})])

    def test_a_down_the_worker_ignores_falls_back_to_the_shutdown(self):
        run = {**RUN, "downRequestedAt": NOW + 100}
        waiting = self.plan(run, [server("r1")], progress("running", NOW + 300), now=NOW + 300)
        self.assertEqual(waiting["shutdown"], [])
        plan = self.plan(run, [server("r1")], progress("running", NOW + 500), now=NOW + 100 + 7 * 60)
        self.assertEqual((plan["run"]["state"], plan["run"]["stopReason"]), ("stopping", "down"))
        self.assertEqual(plan["shutdown"], [1])

    def test_a_start_that_never_brought_the_worker_up_is_reset(self):
        plan = self.plan(RUN, [server("r1")], None, now=NOW + 16 * 60)
        self.assertEqual((plan["say"], plan["recover"]), ([("hetzner.start_retry", {})], [(1, "reset")]))

    def test_a_booting_server_is_left_alone(self):
        plan = self.plan(RUN, [server("r1", "initializing")], None, now=NOW + 90)
        self.assertEqual((plan["run"], plan["delete"]), (None, []))

    def test_the_maximum_stops_at_the_last_billed_hours_edge(self):
        # 72 h from the claim: the last edge within it is 72 h after the creation; the stop starts PARK_LEAD before it
        stop = NOW + MAX - 6 * 60
        early = self.plan(RUN, [server("r1")], progress("running", stop - 100), now=stop - 1)
        self.assertIsNone(early["run"])
        plan = self.plan(RUN, [server("r1")], progress("running", stop - 100), now=stop)
        self.assertEqual((plan["run"]["state"], plan["run"]["stopReason"]), ("stopping", "max"))
        self.assertEqual(plan["shutdown"], [1])
        self.assertEqual(plan["say"], [("hetzner.max_run", {"hours": 72})])
        # Created a few seconds after the claim: the last edge within the maximum is an hour earlier
        late = server("r1", created=NOW + 5)
        self.assertEqual(hetzner_worker.max_stop_at(RUN, late, MAX), NOW + 5 + (MAX - 3600) - 6 * 60)

    def test_a_maximum_under_an_hour_stops_at_the_first_edge(self):
        self.assertEqual(hetzner_worker.max_stop_at(RUN, server("r1", created=NOW + 5), 1800), NOW + 5 + 3600 - 6 * 60)

    def test_the_maximums_stop_ends_the_run_at_the_edge(self):
        run = {**RUN, "state": "stopping", "stopReason": "max", "stopRequestedAt": NOW + MAX - 360}
        plan = self.plan(run, [server("r1", "off")], progress("stopped", NOW + MAX - 300), now=NOW + MAX - 240)
        self.assertEqual((plan["run"]["state"], plan["delete"]), ("ended", [(1, None)]))
        # Without the worker's `stopped`: powered off and held, never woken (a new run after the backstop)
        held = self.plan(run, [server("r1", "off")], progress("running", NOW + MAX - 600), now=NOW + MAX - 240)
        self.assertEqual(held["run"]["recovery"]["wake"], False)
        self.assertIsNone(hetzner_worker.retry_record(held["run"], server("r1", "off"), NOW + MAX - 230))

    def test_a_stop_that_takes_too_long_is_powered_off_and_held(self):
        run = {**RUN, "state": "stopping", "stopReason": "down", "stopRequestedAt": NOW + 100, "shutdownSentAt": NOW + 100}
        plan = self.plan(run, [server("r1")], progress("stopping", NOW + 200), now=NOW + 100 + 7 * 60)
        self.assertEqual(plan["say"], [("hetzner.stop_held", {"until": NOW + 57 * 60})])
        self.assertEqual((plan["delete"], plan["poweroff"]), ([], [1]))
        self.assertEqual(plan["run"]["state"], "starting")
        for field in hetzner_worker.STOP_FIELDS:
            self.assertNotIn(field, plan["run"])

    def test_a_shutdown_sent_while_booting_is_sent_again(self):
        run = {**RUN, "state": "stopping", "stopRequestedAt": NOW + 100, "shutdownSentAt": NOW + 100}
        plan = self.plan(run, [server("r1")], progress("running", NOW + 150), now=NOW + 200)
        self.assertEqual(plan["shutdown"], [1])
        self.assertEqual(plan["run"]["shutdownSentAt"], NOW + 200)

    def test_a_stop_of_a_worker_that_never_started_holds_the_server_off(self):
        run = {**RUN, "state": "stopping", "stopReason": "down", "stopRequestedAt": NOW + 100}
        plan = self.plan(run, [server("r1", "initializing")], None, now=NOW + 110)
        self.assertEqual((plan["delete"], plan["poweroff"]), ([], [1]))
        self.assertTrue(plan["run"]["recovery"]["heldOff"])

    def test_a_server_of_no_current_run_is_deleted_and_said(self):
        plan = self.plan(RUN, [server("r1"), server("stray", server_id=2)], progress("running", NOW + 500))
        self.assertEqual(plan["delete"], [(2, ("hetzner.unknown_server", {"name": f"{PREFIX}-stray"}))])

    def test_the_server_of_an_ended_run_is_deleted_quietly(self):
        ended = {**RUN, "state": "ended"}
        plan = self.plan(ended, [server("r1")], progress("running", NOW + 500))
        self.assertEqual(plan["delete"], [(1, None)])
        self.assertEqual(plan["say"], [])

    def test_a_server_deleted_outside_the_bot_is_red(self):
        plan = self.plan(RUN, [], progress("running", NOW + 500))
        self.assertEqual(plan["say"], [("hetzner.server_gone", {})])

    def test_a_claim_whose_server_never_came_ends_after_the_grace(self):
        claimed = {**RUN, "serverId": None}
        self.assertIsNone(self.plan(claimed, [], None, now=NOW + 60)["run"])
        self.assertEqual(self.plan(claimed, [], None, now=NOW + 4 * 60)["say"], [("hetzner.not_created", {})])

    def test_park_edges(self):
        # A stop at minute 0 of a fresh server: parked to minute 54
        self.assertEqual(
            hetzner_worker.park_end(RUN, server("r1"), progress("stopped", NOW)), NOW + 3600 - 6 * 60
        )
        # At hour 7: parked to 7 h 54
        self.assertEqual(
            hetzner_worker.park_end(RUN, server("r1"), progress("stopped", NOW + 7 * 3600 + 60)),
            NOW + 8 * 3600 - 6 * 60,
        )
        self.assertEqual(hetzner_worker.billed_edge(NOW, NOW + 3600), NOW + 2 * 3600)

    def test_a_parked_worker_is_routed_to_until_a_minute_before_the_parks_end(self):
        stopped = progress("stopped", NOW + 8 * 60)
        running, stopping = hetzner_worker.views([server("r1")], RUN, NOW + 52 * 60, stopped)
        self.assertEqual([(view["lastStatus"], view["parked"]) for view in running], [("RUNNING", True)])
        self.assertEqual(running[0]["parkedUntil"], NOW + 54 * 60)
        self.assertEqual(stopping, [])
        # The last minute: the stopping path (a pending start, a new run once the server is gone)
        running, stopping = hetzner_worker.views([server("r1")], RUN, NOW + 53 * 60, stopped)
        self.assertEqual((running, len(stopping)), ([], 1))

    def test_views(self):
        running, stopping = hetzner_worker.views([server("r1")], RUN, NOW)
        self.assertEqual([view["lastStatus"] for view in running], ["RUNNING"])
        self.assertEqual(running[0]["taskDefinitionArn"], TASK_DEFINITION)
        self.assertEqual(stopping, [])
        running, stopping = hetzner_worker.views([server("r1")], {**RUN, "state": "stopping"}, NOW)
        self.assertEqual((running, [view["lastStatus"] for view in stopping]), ([], ["DEACTIVATING"]))
        # Being created: claimed, no server yet
        running, _ = hetzner_worker.views([], {**RUN, "serverId": None}, NOW + 10)
        self.assertEqual([view["lastStatus"] for view in running], ["PROVISIONING"])
        # Off: stopped (saved), neither running nor stopping
        self.assertEqual(hetzner_worker.views([server("r1", "off")], RUN, NOW), ([], []))


class Certificates(unittest.TestCase):
    def test_a_runs_certificate_is_issued_by_the_ca_for_its_role(self):
        from cryptography import x509

        ca = hetzner_worker.load_ca(CA_CERTIFICATE, CA_KEY)
        until = NOW + MAX + hetzner_worker.CERTIFICATE_MARGIN_SECONDS
        certificate_pem, key_pem, serial = hetzner_worker.issue_certificate(
            ca, hetzner_worker.certificate_subject(PREFIX, "worker", "0123456789abcdef"), until
        )
        certificate = x509.load_pem_x509_certificate(certificate_pem.encode())
        self.assertEqual(certificate.subject.rfc4514_string(), f"CN={PREFIX}-worker-0123456789abcdef")
        self.assertEqual(certificate.issuer, ca[0].subject)
        self.assertEqual(int(certificate.not_valid_after_utc.timestamp()), until)
        self.assertFalse(certificate.extensions.get_extension_for_class(x509.BasicConstraints).value.ca)
        self.assertTrue(certificate.extensions.get_extension_for_class(x509.KeyUsage).value.digital_signature)
        certificate.verify_directly_issued_by(ca[0])
        self.assertEqual(format(certificate.serial_number, "x"), serial)
        self.assertIn("PRIVATE KEY", key_pem)

    def test_another_key_than_the_trust_anchors_is_refused(self):
        _other_certificate, other_key = make_ca()
        with self.assertRaises(ValueError):
            hetzner_worker.load_ca(CA_CERTIFICATE, other_key)

    def test_a_subject_over_64_characters_is_refused(self):
        with self.assertRaises(ValueError):
            hetzner_worker.certificate_subject("x" * 50, "worker", "0123456789abcdef")

    def test_the_crl_lists_the_ended_runs_valid_certificates(self):
        from cryptography import x509

        ca = hetzner_worker.load_ca(CA_CERTIFICATE, CA_KEY)
        entries = hetzner_worker.revoked_entries(
            {"entries": [{"serial": "aa", "until": NOW - 1}, {"serial": "bb", "until": NOW + 10}]},
            hetzner_worker.to_revoke({"serials": ["cc", "bb"], "certificatesUntil": NOW + 100}),
            NOW,
        )
        self.assertEqual(sorted(entry["serial"] for entry in entries), ["bb", "cc"])
        crl = x509.load_pem_x509_crl(hetzner_worker.revocation_list(ca, entries, NOW))
        self.assertTrue(crl.is_signature_valid(ca[0].public_key()))
        self.assertEqual(sorted(format(item.serial_number, "x") for item in crl), ["bb", "cc"])


class Lifecycle(unittest.TestCase):
    """dev-bot's start, /down and minute tick on Hetzner, against the fake API and S3."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        patcher = mock.patch("time.time", return_value=NOW)
        patcher.start()
        self.addCleanup(patcher.stop)

    def clock(self, now):
        patcher = mock.patch("time.time", return_value=now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_start_claims_the_run_then_creates_its_server(self):
        self.assertTrue(self.bot.start_worker(NOW))
        run = run_record(self.s3)
        self.assertEqual(run["state"], "starting")
        self.assertEqual(run["serverId"], self.api.created and 101)
        self.assertEqual(len(run["serials"]), 2)
        created = self.api.created[0]
        self.assertEqual(created["labels"], {"dev-worker": PREFIX, "run": run["id"]})
        self.assertEqual((created["server_type"], created["image"], created["location"]), ("cpx42", "docker-ce", "nbg1"))
        self.assertEqual(created["firewalls"], [{"firewall": 7}])
        self.assertTrue(created["user_data"].startswith("#cloud-config\n"))
        self.assertNotIn(CA_KEY.splitlines()[1], created["user_data"])
        # The progress record says starting, marked as dev-bot's own
        self.assertEqual(self.s3.value("state", "state/progress.json")["startingRun"], run["id"])

    def test_a_location_without_room_falls_back_to_the_next(self):
        self.api.unavailable = {"nbg1"}
        self.bot.start_worker(NOW)
        self.assertEqual(self.api.created[0]["location"], "fsn1")

    def test_two_starts_at_once_create_one_server(self):
        # Both looked at the same snapshot; the second's claim loses the conditional write
        self.bot.hetzner_snapshot(refresh=True)
        stale = dict(self.bot._hetzner_cache["snapshot"])
        self.bot.start_worker(NOW)
        self.bot.hetzner_tick = mock.MagicMock()
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=stale)
        self.assertEqual(self.bot.hetzner_start(NOW, TASK_DEFINITION, ""), (True, None))
        self.assertEqual(len(self.api.created), 1)

    def test_a_second_start_while_one_runs_is_no_new_server(self):
        self.bot.start_worker(NOW)
        self.bot._hetzner_cache.clear()
        self.assertEqual(self.bot.hetzner_start(NOW, TASK_DEFINITION, ""), (True, None))
        self.assertEqual(len(self.api.created), 1)

    def test_the_tick_against_a_start_it_did_not_see(self):
        # The tick listed the servers and read the record before the claim: it decides nothing about the new run
        self.s3.set("ops", hetzner_worker.RUN_KEY, {**RUN, "state": "ended"})
        self.bot.hetzner_snapshot(refresh=True)
        before = self.bot._hetzner_cache["snapshot"]
        self.bot.start_worker(NOW)
        plan = hetzner_worker.plan_tick(before["run"], before["servers"], before["progress"], NOW + 30, MAX)
        self.assertEqual((plan["run"], plan["delete"], plan["shutdown"]), (None, [], []))
        # Its next look sees both: the new run's server stays
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [])
        self.assertEqual(run_record(self.s3)["state"], "starting")

    def test_down_against_the_tick_one_decision_wins(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        self.s3.set("state", "state/progress.json", progress("running", NOW + MAX - 700))
        self.clock(NOW + MAX - 600)
        # The tick read its snapshot (the maximum is near) before /down noted itself in the run record
        snapshot = self.bot.hetzner_snapshot(refresh=True)
        self.bot.down()
        self.assertIn("downRequestedAt", run_record(self.s3))
        self.bot.say.reset_mock()
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=snapshot)
        self.bot.hetzner_tick()
        # The tick's write lost: no shutdown, no "maximum" line; /down goes on through the worker's queue
        self.assertEqual(run_record(self.s3)["state"], "starting")
        self.assertEqual(said(self.bot), [])
        self.assertEqual(self.api.shut_down, [])

    def test_down_of_a_running_worker_goes_through_its_queue_and_keeps_the_server(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        self.s3.set("state", "state/progress.json", progress("running", NOW + 10))
        self.clock(NOW + 20 * 60)
        self.bot.down()
        sent = json.loads(self.clients["sqs"].send_message.call_args.kwargs["MessageBody"])
        self.assertEqual(sent, {"down": True, "date": NOW + 20 * 60})
        self.assertEqual((self.api.shut_down, self.api.deleted), ([], []))
        self.assertEqual(run_record(self.s3)["downRequestedAt"], NOW + 20 * 60)
        self.assertIn(self.bot.msg("hetzner.down", time=self.bot.hetzner_clock(NOW + 54 * 60)), said(self.bot))

    def test_down_before_the_worker_started_holds_the_server_off(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "initializing")
        self.bot.down()
        self.assertEqual(run_record(self.s3)["state"], "starting")
        self.assertTrue(run_record(self.s3)["recovery"]["heldOff"])
        self.assertEqual((self.api.deleted, self.api.powered_off), ([], [101]))
        self.assertIn(self.bot.msg("hetzner.down_held", time=self.bot.hetzner_clock(NOW + 57 * 60)), said(self.bot))

    def test_the_workers_own_stop_against_the_deletion(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        # Saving: never deleted
        self.s3.set("state", "state/progress.json", progress("stopping", NOW + 300))
        self.clock(NOW + 400)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [])
        # Said `stopped`: parked, kept
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 420))
        self.clock(NOW + 450)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [])
        # Powered off at the park's end: deleted, nothing more said (the worker said its line), the run ended
        self.api.servers_by_id[101]["status"] = "off"
        self.clock(NOW + 54 * 60 + 10)
        self.bot.hetzner_tick()
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(said(self.bot), [])
        self.assertEqual(run_record(self.s3)["state"], "ended")

    def test_two_ticks_on_one_snapshot_report_once(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "off")
        self.s3.set("state", "state/progress.json", progress("running", NOW + 100))
        snapshot = self.bot.hetzner_snapshot(refresh=True)
        real = self.bot.hetzner_snapshot
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=snapshot)
        self.bot.hetzner_tick()
        self.bot.hetzner_tick()
        self.bot.hetzner_snapshot = real
        reds = [line for line in said(self.bot) if line.startswith("🔴")]
        self.assertEqual(len(reds), 1)

    def test_a_start_while_a_deletion_runs_waits_for_it(self):
        # The previous run ended (no heartbeat) but its server is still up: its deletion failed or runs
        self.s3.set("ops", hetzner_worker.RUN_KEY, {**RUN, "state": "ended"})
        self.api.add("r1", "running")
        delete = self.api.delete
        self.api.delete = mock.MagicMock(side_effect=hetzner_worker.HetznerError("HTTP 503", status=503))
        message = {"message_id": 5, "date": NOW, "chat": {"id": 42}, "text": "hi"}
        self.bot.up(message)
        self.assertEqual(self.api.created, [])
        self.assertEqual(self.s3.value("state", "state/pending-start.json"), {"up_at": NOW})
        self.assertIn(self.bot.msg("up.previous_stopping"), said(self.bot))
        # The next look deletes it and starts the pending run
        self.api.delete = delete
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.api.created), 1)
        self.assertIsNone(self.s3.value("state", "state/pending-start.json"))

    def test_up_after_the_parks_end_ends_the_run_and_starts_a_new_one(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "off")
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 100))
        self.clock(NOW + 54 * 60 + 30)
        self.bot.up({"message_id": 5, "date": NOW + 54 * 60, "chat": {"id": 42}, "text": "/up"})
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.api.created), 1)
        self.assertNotEqual(run_record(self.s3)["id"], "r1")

    def test_down_while_the_server_is_being_created(self):
        # /down lands between the claim and the create: the run is held, the new server powered off and kept
        def down_meanwhile():
            self.bot._hetzner_cache.clear()
            self.bot.down()

        self.api.on_create = down_meanwhile
        self.bot.start_worker(NOW)
        self.assertEqual(len(self.api.created), 1)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.powered_off, [101])
        self.assertEqual((self.api.deleted, run_record(self.s3)["state"]), ([], "starting"))
        self.assertTrue(run_record(self.s3)["recovery"]["heldOff"])
        self.assertFalse([line for line in said(self.bot) if line.startswith("🔴")])

    def test_a_failed_create_ends_the_run_and_says_why(self):
        self.api.create_server = mock.MagicMock(side_effect=hetzner_worker.HetznerError("HTTP 401", status=401))
        self.assertFalse(self.bot.start_worker(NOW))
        self.assertEqual(run_record(self.s3)["state"], "ended")
        self.assertTrue(any("🔴" in line for line in said(self.bot)))

    def test_an_ended_run_revokes_its_certificates(self):
        self.bot.start_worker(NOW)
        serials = run_record(self.s3)["serials"]
        server_id = run_record(self.s3)["serverId"]
        # The worker ran and stopped by itself; the server went off at its park's end
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 200))
        self.api.servers_by_id[server_id]["status"] = "off"
        self.clock(NOW + 54 * 60 + 10)
        self.bot.hetzner_tick()
        imported = self.clients["rolesanywhere"].import_crl.call_args.kwargs
        self.assertEqual(imported["tags"], [{"key": "Project", "value": "example-project"}])
        revoked = self.s3.value("ops", hetzner_worker.REVOKED_KEY)
        self.assertEqual(sorted(entry["serial"] for entry in revoked["entries"]), sorted(serials))
        self.assertEqual(revoked["crlId"], "crl-1")

    def test_routing_sees_the_server_as_a_task(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        tasks = self.bot.worker_tasks()
        self.assertEqual([task["lastStatus"] for task in tasks], ["RUNNING"])
        self.assertFalse(self.bot.worker_stopping())

    def test_the_minute_tick_runs_the_look(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "off")
        self.s3.set("state", "state/progress.json", progress("running", NOW + 100))
        self.bot.due_tasks = mock.MagicMock(return_value=0)
        self.api.poweron = mock.MagicMock()
        self.bot.handler({"source": "aws.events", "detail-type": "Scheduled Event"}, None)
        self.api.poweron.assert_called_once_with(101)
        self.assertEqual(self.api.deleted, [])
        self.assertTrue(any(line.startswith("🔴") for line in said(self.bot)))

class Parked(unittest.TestCase):
    """The worker asleep on its parked server (Hetzner bills the started hour): reused, never deleted early."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 8 * 60))
        self.clock(NOW + 20 * 60)

    def clock(self, now):
        patcher = mock.patch("time.time", return_value=now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def sent(self):
        return [json.loads(call.kwargs["MessageBody"]) for call in self.clients["sqs"].send_message.call_args_list]

    def test_up_wakes_it_on_its_server(self):
        self.bot.up({"message_id": 5, "date": NOW + 20 * 60, "chat": {"id": 42}, "text": "/up"})
        self.assertEqual(self.sent(), [{"wake": True, "date": NOW + 20 * 60}])
        self.assertEqual(self.api.created, [])
        self.assertEqual(said(self.bot), [self.bot.msg("hetzner.waking")])

    def test_down_while_parked_keeps_the_server_to_its_hour(self):
        self.bot.down()
        self.assertEqual((self.sent(), self.api.shut_down, self.api.deleted), ([], [], []))
        self.assertEqual(said(self.bot), [self.bot.msg("hetzner.parked_down", time=self.bot.hetzner_clock(NOW + 54 * 60))])

    def test_two_messages_during_the_resume_go_to_its_queue(self):
        self.bot.FAST_LANE_FUNCTION = ""
        first = {"message_id": 6, "date": NOW + 20 * 60, "chat": {"id": 42}, "text": "one"}
        self.bot.forward(first, "one", [])
        # The host woke the worker; it writes `starting` as it restores
        self.s3.set("state", "state/progress.json", progress("starting", NOW + 20 * 60 + 5))
        self.bot._hetzner_cache.clear()
        second = {"message_id": 7, "date": NOW + 20 * 60 + 6, "chat": {"id": 42}, "text": "two"}
        self.bot.forward(second, "two", [])
        self.assertEqual([body["text"] for body in self.sent()], ["one", "two"])
        self.assertEqual(self.api.created, [])

    def test_a_message_in_the_parks_last_minute_takes_the_stopping_path(self):
        self.bot.FAST_LANE_FUNCTION = ""
        self.clock(NOW + 53 * 60 + 10)
        self.bot.forward({"message_id": 8, "date": NOW + 53 * 60, "chat": {"id": 42}, "text": "late"}, "late", [])
        self.assertEqual(self.s3.value("state", "state/pending-start.json"), {"up_at": NOW + 53 * 60})
        self.assertEqual(self.api.created, [])
        # The server goes off at the park's end: deleted, and the pending start brings a new run
        self.api.servers_by_id[101]["status"] = "off"
        self.clock(NOW + 54 * 60 + 20)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.api.created), 1)

    def test_a_message_left_as_the_park_ends_starts_a_new_run(self):
        # It reached the queue, but the parked server let go before it looked again
        self.clients["sqs"].get_queue_attributes.return_value = {"Attributes": {"ApproximateNumberOfMessages": "1"}}
        self.api.servers_by_id[101]["status"] = "off"
        self.clock(NOW + 54 * 60 + 20)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.api.created), 1)

    def test_the_woken_worker_takes_a_pending_start_over(self):
        self.s3.set("state", "state/pending-start.json", {"up_at": NOW + 53 * 60})
        self.s3.set("state", "state/progress.json", progress("starting", NOW + 53 * 60 + 30))
        self.clock(NOW + 54 * 60)
        self.bot.hetzner_tick()
        self.assertIsNone(self.s3.value("state", "state/pending-start.json"))
        self.assertEqual((self.api.created, self.api.deleted), ([], []))

    def test_the_tick_never_deletes_it_before_the_backstop(self):
        for minute in (20, 40, 53, 56):
            self.clock(NOW + minute * 60 + 30)
            self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [])
        self.clock(NOW + 57 * 60)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(said(self.bot), [])

    def test_buttons_agents_and_the_watchdog_see_no_running_worker(self):
        query = {"id": "q", "data": "x", "message": {"message_id": 3, "chat": {"id": 42}}}
        self.assertEqual(self.bot.callback(query)["body"], "no worker")
        self.assertEqual(self.bot.idle_watch(), {"status": "no worker"})
        self.assertEqual(self.sent(), [])


class DownThenWoken(unittest.TestCase):
    """The live test of 2026-12-13: /down, parked, a message wakes the worker on the same server. The woken worker is
    never taken for the one that did not stop for the /down; the server goes only at the backstop after its next own
    stop."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        self.bot.FAST_LANE_FUNCTION = ""
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        self.at(2 * 60, "running")
        self.clock(NOW + 3 * 60)
        self.bot.down()
        self.assertEqual(run_record(self.s3)["downRequestedAt"], NOW + 3 * 60)
        # The worker stops for it (its own stop line) and parks
        self.at(3 * 60 + 6, "stopped")

    def clock(self, now):
        patcher = mock.patch("time.time", return_value=now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def at(self, seconds, worker):
        self.s3.set("state", "state/progress.json", progress(worker, NOW + seconds))
        self.bot._hetzner_cache.clear()

    def tick(self, seconds):
        self.clock(NOW + seconds)
        self.bot._hetzner_cache.clear()
        self.bot.hetzner_tick()

    def works_then_sleeps_to_the_backstop(self):
        # Woken: it works for 25 minutes (a heartbeat a minute), past the /down's grace
        for minute in range(4, 30):
            self.at(minute * 60, "running")
            self.tick(minute * 60 + 30)
        self.assertEqual((self.api.shut_down, self.api.deleted), ([], []))
        self.assertEqual(run_record(self.s3)["state"], "starting")
        self.assertNotIn("downRequestedAt", run_record(self.s3))
        # Idle: its own stop at minute 30, parked to minute 54; deleted at the backstop (minute 57), not before
        self.at(30 * 60, "stopped")
        for minute in (31, 45, 54, 56):
            self.tick(minute * 60 + 30)
        self.assertEqual(self.api.deleted, [])
        self.tick(57 * 60)
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(self.api.shut_down, [])

    def test_the_message_clears_the_down_when_no_tick_saw_the_stop(self):
        # Stop and wake both between two ticks: dev-bot's look before it queues the message clears the /down
        self.clock(NOW + 3 * 60 + 30)
        self.bot.forward({"message_id": 9, "date": NOW + 3 * 60 + 30, "chat": {"id": 42}, "text": "go"}, "go", [])
        self.assertNotIn("downRequestedAt", run_record(self.s3))
        self.assertEqual(self.api.created, [])
        self.works_then_sleeps_to_the_backstop()

    def test_the_tick_clears_the_down_when_it_sees_the_stop(self):
        self.tick(3 * 60 + 20)
        self.assertNotIn("downRequestedAt", run_record(self.s3))
        self.assertEqual((self.api.shut_down, self.api.deleted), ([], []))
        self.works_then_sleeps_to_the_backstop()

    def test_a_new_down_of_the_woken_worker_still_falls_back_to_the_shutdown(self):
        self.tick(3 * 60 + 20)
        self.at(4 * 60, "running")
        self.clock(NOW + 10 * 60)
        self.bot.down()
        self.assertEqual(run_record(self.s3)["downRequestedAt"], NOW + 10 * 60)
        # It does not stop for this one: shut down after the grace (a save on SIGTERM)
        self.at(16 * 60 + 30, "running")
        self.tick(16 * 60 + 40)
        self.assertEqual(self.api.shut_down, [101])

    def test_a_conflicting_write_leaves_the_clearing_to_the_next_look(self):
        stale = self.bot.hetzner_snapshot(refresh=True)
        self.s3.set("ops", hetzner_worker.RUN_KEY, {**run_record(self.s3), "note": "changed meanwhile"})
        self.bot.hetzner_clear_done_down(stale)
        self.assertIn("downRequestedAt", run_record(self.s3))
        self.bot.worker_tasks()
        self.assertNotIn("downRequestedAt", run_record(self.s3))


class Recovery(unittest.TestCase):
    """An unexpected stop or a failed start: recovered on the same server, never deleted inside its billed hour."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        self.api.poweron = mock.MagicMock()
        self.api.reset = mock.MagicMock()
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "off")
        self.s3.set("state", "state/progress.json", progress("running", NOW + 5 * 60))
        self.clock(NOW + 10 * 60)

    def clock(self, now):
        patcher = mock.patch("time.time", return_value=now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tick_at(self, minute):
        self.clock(NOW + minute * 60)
        self.bot.hetzner_tick()

    def reds(self):
        return [line for line in said(self.bot) if line.startswith("🔴")]

    def test_off_twice_is_powered_on_once_then_retried_after_the_backoff(self):
        self.tick_at(10)
        self.tick_at(11)
        self.tick_at(12)
        self.assertEqual(self.api.poweron.call_count, 1)
        self.tick_at(13)
        self.assertEqual(self.api.poweron.call_count, 2)
        # The next one waits twice as long
        self.tick_at(18)
        self.assertEqual(self.api.poweron.call_count, 2)
        self.tick_at(19)
        self.assertEqual(self.api.poweron.call_count, 3)
        self.assertEqual(len(self.reds()), 1)
        self.assertEqual(self.api.deleted, [])

    def test_two_ticks_on_one_snapshot_power_on_once(self):
        snapshot = self.bot.hetzner_snapshot(refresh=True)
        real = self.bot.hetzner_snapshot
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=snapshot)
        self.bot.hetzner_tick()
        self.bot.hetzner_tick()
        self.bot.hetzner_snapshot = real
        self.assertEqual(self.api.poweron.call_count, 1)

    def test_back_on_the_same_server(self):
        self.tick_at(10)
        self.api.servers_by_id[101]["status"] = "running"
        self.s3.set("state", "state/progress.json", progress("starting", NOW + 11 * 60))
        self.tick_at(12)
        self.assertNotIn("recovery", {k: v for k, v in run_record(self.s3).items() if v})
        self.assertEqual((self.api.created, self.api.deleted), ([], []))

    def test_a_message_or_up_during_the_power_on_waits_for_it(self):
        self.tick_at(10)
        self.bot.FAST_LANE_FUNCTION = ""
        self.bot._hetzner_cache.clear()
        self.bot.forward({"message_id": 9, "date": NOW + 600, "chat": {"id": 42}, "text": "hi"}, "hi", [])
        self.bot._hetzner_cache.clear()
        self.bot.up({"message_id": 10, "date": NOW + 600, "chat": {"id": 42}, "text": "/up"})
        bodies = [json.loads(c.kwargs["MessageBody"]) for c in self.clients["sqs"].send_message.call_args_list]
        self.assertEqual([body.get("text") for body in bodies], ["hi"])
        self.assertIn(self.bot.msg("up.starting_already"), said(self.bot))
        self.assertEqual(self.api.created, [])

    def test_the_owner_powering_it_off_again_during_the_restart(self):
        self.tick_at(10)
        self.api.servers_by_id[101]["status"] = "running"
        self.tick_at(11)
        self.api.servers_by_id[101]["status"] = "off"
        self.tick_at(12)
        self.assertEqual(self.api.poweron.call_count, 1)
        self.tick_at(13)
        self.assertEqual(self.api.poweron.call_count, 2)

    def test_up_without_a_worker_is_reset_then_given_up_and_held(self):
        self.api.servers_by_id[101]["status"] = "running"
        self.s3.set("state", "state/progress.json", progress("running", NOW + 60))
        self.tick_at(17)
        self.tick_at(28)
        self.tick_at(39)
        self.assertEqual(self.api.reset.call_count, 3)
        self.tick_at(50)
        reds = self.reds()
        self.assertEqual(len(reds), 2)
        self.assertIn(self.bot.msg("hetzner.reason.no_sign_of_life", minutes=11), reds[-1])
        self.assertTrue(run_record(self.s3)["recovery"]["gaveUp"])
        self.assertEqual(self.api.deleted, [])
        # Held: the views say so; the backstop deletes it, quietly
        self.bot._hetzner_cache.clear()
        self.assertTrue(self.bot.worker_tasks()[0]["held"])
        self.tick_at(57)
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.reds()), 2)

    def give_up(self):
        for minute in (10, 13, 19, 31):
            self.tick_at(minute)
        self.assertTrue(run_record(self.s3)["recovery"]["gaveUp"])
        self.assertIn(self.bot.msg("hetzner.reason.stayed_off"), self.reds()[-1])

    def test_a_message_while_held_tries_again_on_the_same_server(self):
        self.give_up()
        self.bot.say.reset_mock()
        self.bot._hetzner_cache.clear()
        self.bot.up({"message_id": 11, "date": NOW + 40 * 60, "chat": {"id": 42}, "text": "/up"})
        self.assertEqual(self.api.poweron.call_count, 4)
        self.assertEqual(said(self.bot), [self.bot.msg("hetzner.retrying")])
        self.assertFalse(run_record(self.s3)["recovery"]["gaveUp"])
        self.assertEqual(self.api.created, [])

    def test_two_retries_at_once_make_one_attempt(self):
        self.give_up()
        snapshot = self.bot.hetzner_snapshot(refresh=True)
        real = self.bot.hetzner_snapshot
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=snapshot)
        self.assertTrue(self.bot.hetzner_retry())
        self.assertFalse(self.bot.hetzner_retry())
        self.bot.hetzner_snapshot = real
        self.assertEqual(self.api.poweron.call_count, 4)

    def test_the_edge_reached_while_off_the_backstop_deletes_it(self):
        self.tick_at(10)
        self.tick_at(57)
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(run_record(self.s3)["state"], "ended")
        # The next message: a new server
        self.bot._hetzner_cache.clear()
        self.bot.up({"message_id": 12, "date": NOW + 58 * 60, "chat": {"id": 42}, "text": "/up"})
        self.assertEqual(len(self.api.created), 1)

    def test_a_retry_never_crosses_the_backstop(self):
        self.give_up()
        self.clock(NOW + 57 * 60 + 30)
        self.bot._hetzner_cache.clear()
        self.assertFalse(self.bot.hetzner_retry())
        self.assertEqual(self.api.poweron.call_count, 3)

    def test_found_off_in_the_backstops_minutes_is_deleted(self):
        self.tick_at(58)
        self.assertEqual(self.api.poweron.call_count, 0)
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.reds()), 1)

    def test_down_while_it_is_brought_back_holds_it(self):
        self.tick_at(10)
        self.bot._hetzner_cache.clear()
        self.bot.down()
        self.assertTrue(run_record(self.s3)["recovery"]["gaveUp"])
        self.assertIn(self.bot.msg("hetzner.parked_down", time=self.bot.hetzner_clock(NOW + 57 * 60)), said(self.bot))
        self.tick_at(20)
        self.assertEqual((self.api.poweron.call_count, self.api.deleted), (1, []))


class Revocation(unittest.TestCase):
    """An ended run's certificates reach the CRL, durably; a run recovered on its server keeps them."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        self.run = {**RUN, "serials": ["a1", "b2"], "certificatesUntil": NOW + MAX + 3600}
        self.s3.set("ops", hetzner_worker.RUN_KEY, self.run)
        self.crls = self.clients["rolesanywhere"]
        self.clock(NOW + 600)

    def clock(self, now):
        patcher = mock.patch("time.time", return_value=now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def crl_serials(self):
        from cryptography import x509

        call = (self.crls.update_crl.call_args or self.crls.import_crl.call_args).kwargs
        return sorted(format(item.serial_number, "x") for item in x509.load_pem_x509_crl(call["crlData"]))

    def test_a_server_deleted_outside_the_bot_revokes_both_certificates(self):
        self.s3.set("state", "state/progress.json", progress("running", NOW + 500))
        self.bot.hetzner_tick()
        self.assertEqual(run_record(self.s3)["outcome"], "gone")
        self.assertEqual(self.crl_serials(), ["a1", "b2"])
        self.assertEqual(run_record(self.s3)["revoke"], [])

    def test_a_failed_crl_update_is_tried_again_on_the_next_tick(self):
        self.s3.set("state", "state/progress.json", progress("running", NOW + 500))
        self.crls.import_crl.side_effect = [RuntimeError("HTTP 503"), {"crl": {"crlId": "crl-1"}}]
        self.bot.hetzner_tick()
        self.assertEqual([item["serial"] for item in run_record(self.s3)["revoke"]], ["a1", "b2"])
        self.assertEqual(run_record(self.s3)["revokeFailures"], 1)
        self.bot.hetzner_tick()
        self.assertEqual(run_record(self.s3)["revoke"], [])
        self.assertEqual(self.crl_serials(), ["a1", "b2"])
        self.assertEqual(self.s3.value("ops", hetzner_worker.REVOKED_KEY)["crlId"], "crl-1")

    def test_repeated_failures_say_one_red_line(self):
        self.s3.set("state", "state/progress.json", progress("running", NOW + 500))
        self.crls.import_crl.side_effect = RuntimeError("HTTP 503")
        for _tick in range(5):
            self.bot.hetzner_tick()
        lines = [line for line in said(self.bot) if "revoke" in line or line.startswith("🔴")]
        failed = [line for line in said(self.bot) if line == self.bot.msg(
            "hetzner.revoke_failed", count=3, hours=MAX // 3600, reason=self.bot.reason_of(RuntimeError("HTTP 503"))
        )]
        self.assertEqual(len(failed), 1, lines)
        self.assertEqual(run_record(self.s3)["revokeFailures"], 5)

    def test_a_run_recovered_on_its_server_keeps_its_certificates(self):
        self.api.add("r1", "off")
        self.s3.set("state", "state/progress.json", progress("running", NOW + 500))
        self.bot.hetzner_tick()
        self.assertIsNotNone(run_record(self.s3)["recovery"])
        self.crls.import_crl.assert_not_called()
        self.crls.update_crl.assert_not_called()
        self.assertNotIn("revoke", run_record(self.s3))

    def test_a_new_run_carries_certificates_still_waiting(self):
        self.s3.set(
            "ops",
            hetzner_worker.RUN_KEY,
            {**self.run, "state": "ended", "revoke": [{"serial": "a1", "until": NOW + MAX}]},
        )
        self.crls.import_crl.side_effect = RuntimeError("HTTP 503")
        self.bot.hetzner_start(NOW + 600, TASK_DEFINITION, "")
        self.assertEqual([item["serial"] for item in run_record(self.s3)["revoke"]], ["a1"])
        self.crls.import_crl.side_effect = None
        self.crls.import_crl.return_value = {"crl": {"crlId": "crl-1"}}
        self.bot.hetzner_tick()
        self.assertEqual(run_record(self.s3)["revoke"], [])
        self.assertEqual(self.crl_serials(), ["a1"])


class HeldOff(unittest.TestCase):
    """Never deleted inside its billed hour: held off to the backstop, woken by a power-on of the same server."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        self.bot.FAST_LANE_FUNCTION = ""
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "off")
        # Parked (stopped at minute 8), then powered off from outside at minute 20
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 8 * 60))
        self.tick_at(20)

    def clock(self, now):
        patcher = mock.patch("time.time", return_value=now)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tick_at(self, minute):
        self.clock(NOW + minute * 60)
        self.bot._hetzner_cache.clear()
        self.bot.hetzner_tick()

    def message(self, minute, text="hi", message_id=20):
        self.clock(NOW + minute * 60)
        self.bot._hetzner_cache.clear()
        self.bot.forward({"message_id": message_id, "date": NOW + minute * 60, "chat": {"id": 42}, "text": text}, text, [])

    def back(self, minute):
        """The woken worker writes its own record."""
        self.api.servers_by_id[101]["status"] = "running"
        self.s3.set("state", "state/progress.json", progress("starting", NOW + minute * 60))

    def test_held_not_deleted(self):
        self.assertTrue(run_record(self.s3)["recovery"]["heldOff"])
        self.assertEqual(self.api.deleted, [])
        self.bot._hetzner_cache.clear()
        self.assertTrue(self.bot.worker_tasks()[0]["held"])

    def test_a_message_powers_the_same_server_on_and_is_queued(self):
        self.message(25)
        self.assertEqual(self.api.powered_on, [101])
        bodies = [json.loads(c.kwargs["MessageBody"]) for c in self.clients["sqs"].send_message.call_args_list]
        self.assertEqual([b.get("text") for b in bodies], ["hi"])
        self.assertEqual(self.api.created, [])
        # A wake, not a recovery attempt
        self.assertEqual(run_record(self.s3)["recoveryAttempts"], 0)

    def test_two_messages_one_power_on(self):
        self.message(25, "one", 21)
        self.message(25, "two", 22)
        self.assertEqual(self.api.powered_on, [101])

    def test_up_against_a_tick(self):
        snapshot = self.bot.hetzner_snapshot(refresh=True)
        self.bot.up({"message_id": 23, "date": NOW + 25 * 60, "chat": {"id": 42}, "text": "/up"})
        # The tick decided from the snapshot before /up's wake: its write loses, nothing more
        real = self.bot.hetzner_snapshot
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=snapshot)
        self.bot.hetzner_tick()
        self.bot.hetzner_snapshot = real
        self.assertEqual(self.api.powered_on, [101])
        self.assertEqual(self.api.deleted, [])

    def test_down_while_held_off_says_until_when(self):
        self.bot._hetzner_cache.clear()
        self.bot.down()
        self.assertIn(self.bot.msg("hetzner.parked_down", time=self.bot.hetzner_clock(NOW + 57 * 60)), said(self.bot))
        self.assertEqual((self.api.powered_on, self.api.deleted), ([], []))

    def test_a_wake_that_fails_takes_the_recovery_path(self):
        self.api.poweron = mock.MagicMock(side_effect=hetzner_worker.HetznerError("HTTP 503", status=503))
        self.message(25)
        self.tick_at(26)
        self.tick_at(28)
        self.assertEqual(self.api.poweron.call_count, 2)
        self.assertEqual(run_record(self.s3)["recoveryAttempts"], 1)

    def test_a_message_against_the_backstop(self):
        self.message(57)
        self.assertEqual(self.api.powered_on, [])
        self.tick_at(57)
        self.assertEqual(self.api.deleted, [101])
        # The next message: a new server
        self.message(58, "later", 24)
        self.tick_at(58)
        self.assertEqual(len(self.api.created), 1)

    def test_a_power_on_in_the_backstops_minutes_is_refused(self):
        self.clock(NOW + 57 * 60 + 10)
        self.bot._hetzner_cache.clear()
        self.assertFalse(self.bot.hetzner_retry())

    def test_no_stale_field_acts_on_the_woken_worker(self):
        # Held after a /down's fallback: every field of that stop is gone from the record, and stays gone
        stale = {
            **RUN,
            "state": "stopping",
            "stopReason": "down",
            "downRequestedAt": NOW + 60,
            "stopRequestedAt": NOW + 120,
            "shutdownSentAt": NOW + 120,
        }
        self.s3.set("ops", hetzner_worker.RUN_KEY, stale)
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 150))
        self.api.servers_by_id[101]["status"] = "off"
        self.tick_at(21)
        record = run_record(self.s3)
        self.assertEqual(record["state"], "starting")
        for field in hetzner_worker.STOP_FIELDS:
            self.assertNotIn(field, record)
        self.message(25)
        self.back(26)
        self.tick_at(27)
        record = run_record(self.s3)
        self.assertIsNone(record.get("recovery"))
        for field in hetzner_worker.STOP_FIELDS:
            self.assertNotIn(field, record)
        # Work past every grace: no shutdown, no power-off, no deletion
        for minute in range(28, 50, 2):
            self.s3.set("state", "state/progress.json", progress("running", NOW + minute * 60))
            self.tick_at(minute)
        self.assertEqual((self.api.shut_down, self.api.powered_off, self.api.deleted), ([], [], []))


def scenario(test, hold):
    """The case `hold` (held off), then a message, the same server back, work past every grace, an idle stop, the
    park, and the deletion only at the backstop."""
    hold()
    test.assertTrue(run_record(test.s3)["recovery"]["heldOff"])
    test.assertEqual(test.api.deleted, [])
    test.message(25)
    test.assertEqual(test.api.created, [])
    test.back(26)
    shut_down, powered_off = len(test.api.shut_down), len(test.api.powered_off)
    for minute in range(27, 46, 2):
        test.s3.set("state", "state/progress.json", progress("running", NOW + minute * 60))
        test.tick_at(minute)
    # Nothing of the stop that held it acts on the woken worker
    test.assertEqual((len(test.api.shut_down), len(test.api.powered_off), test.api.deleted), (shut_down, powered_off, []))
    # The idle stop at minute 46: parked to minute 54, deleted only at the backstop (minute 57)
    test.s3.set("state", "state/progress.json", progress("stopped", NOW + 46 * 60))
    for minute in (47, 50, 53, 56):
        test.tick_at(minute)
    test.assertEqual(test.api.deleted, [])
    test.tick_at(57)
    test.assertEqual(test.api.deleted, [101])
    test.assertEqual(test.api.created, [])


class HeldOffScenarios(unittest.TestCase):
    """End to end through dev_bot, one per case of a held server."""

    def setUp(self):
        self.bot, self.clients, self.s3, self.api = load_dev_bot()
        self.bot.FAST_LANE_FUNCTION = ""
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)

    clock = HeldOff.clock
    tick_at = HeldOff.tick_at
    message = HeldOff.message
    back = HeldOff.back

    def test_a_parked_server_powered_off_from_outside(self):
        def hold():
            self.api.add("r1", "off")
            self.s3.set("state", "state/progress.json", progress("stopped", NOW + 8 * 60))
            self.tick_at(20)

        scenario(self, hold)

    def test_down_before_the_worker_started(self):
        def hold():
            self.api.add("r1", "initializing")
            self.clock(NOW + 60)
            self.bot._hetzner_cache.clear()
            self.bot.down()
            self.tick_at(20)

        scenario(self, hold)

    def test_a_down_the_worker_did_not_finish(self):
        def hold():
            self.api.add("r1", "running")
            self.s3.set("state", "state/progress.json", progress("running", NOW + 60))
            self.clock(NOW + 2 * 60)
            self.bot._hetzner_cache.clear()
            self.bot.down()
            # It does not stop: the fallback's shutdown, then the stop's grace passes
            for minute in (9, 11, 16):
                self.s3.set("state", "state/progress.json", progress("running", NOW + (minute - 1) * 60))
                self.tick_at(minute)

        scenario(self, hold)


class AlarmWords(unittest.TestCase):
    """dev-bot's alarm names the Hetzner API too with this backend (the owner, 2026-12-15: a run of 503s raised it)."""

    def test_the_dev_bot_alarm_mentions_the_hetzner_api(self):
        bot = load_dev_bot()[0]
        bot.ALARM_NAME_PREFIX = "p-prod-"
        for language, part in (("en", "Hetzner API fails (e.g. 503)"), ("uk", "збоїть Hetzner API (наприклад, 503)")):
            bot.language = mock.MagicMock(return_value=language)
            self.assertIn(part, bot.alarm_words({}, "p-prod-dev-bot-lambda-errors"))
        # The other alarms keep their words
        bot.language = mock.MagicMock(return_value="en")
        self.assertNotIn("Hetzner", bot.alarm_words({}, "p-prod-dev-ops-lambda-errors"))


class EcsUnchanged(unittest.TestCase):
    def test_without_the_backend_dev_bot_imports_none_of_it(self):
        clients = {}
        sys.modules["boto3"] = types.SimpleNamespace(client=lambda name, **_: clients.setdefault(name, mock.MagicMock()))
        env = {
            "CLUSTER_ARN": "cluster",
            "TASK_DEFINITION_ARN": "task",
            "SUBNET_IDS": "subnet",
            "SECURITY_GROUP_IDS": "sg",
            "QUEUE_URL": "worker-queue",
            "STATE_BUCKET": "state",
            "ONCALL_SECRET_ARN": "oncall",
            "DEV_SECRET_ARN": "dev",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            sys.modules.pop("dev_bot", None)
            module = importlib.import_module("dev_bot")
        self.assertFalse(module.HETZNER)
        self.assertNotIn("rolesanywhere", clients)
        clients["ecs"].list_tasks.return_value = {"taskArns": []}
        self.assertEqual(module.worker_tasks(), [])
        clients["ecs"].list_tasks.assert_called_once()


if __name__ == "__main__":
    unittest.main()
