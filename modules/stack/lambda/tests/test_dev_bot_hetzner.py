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

    def test_a_server_that_is_off_after_the_workers_own_stop_is_deleted_quietly(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("stopped", NOW + 500))
        self.assertEqual(plan["run"]["state"], "ended")
        self.assertEqual(plan["run"]["outcome"], "stopped")
        self.assertEqual(plan["delete"], [(1, None)])
        self.assertEqual(plan["say"], [("stopped.worker", {})])

    def test_a_server_off_without_the_workers_stop_is_red(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("running", NOW + 500))
        self.assertEqual(plan["say"], [("hetzner.stopped_unexpected", {})])
        self.assertEqual(plan["delete"], [(1, None)])

    def test_a_server_off_before_the_worker_started_is_a_failed_start(self):
        plan = self.plan(RUN, [server("r1", "off")], None)
        self.assertEqual(plan["say"], [("hetzner.start_failed", {})])

    def test_dev_bots_own_starting_record_is_not_the_workers(self):
        record = progress("starting", NOW + 10, startingRun="r1")
        plan = self.plan(RUN, [server("r1", "off")], record)
        self.assertEqual(plan["run"]["outcome"], "start_failed")

    def test_a_record_of_before_the_run_is_not_the_workers(self):
        plan = self.plan(RUN, [server("r1", "off")], progress("stopped", NOW - 60))
        self.assertEqual(plan["run"]["outcome"], "start_failed")

    def test_a_missing_heartbeat_deletes_the_server(self):
        plan = self.plan(RUN, [server("r1")], progress("running", NOW + 60), now=NOW + 60 + 16 * 60)
        self.assertEqual(plan["say"], [("hetzner.no_heartbeat", {"minutes": 16})])
        self.assertEqual(plan["delete"], [(1, None)])

    def test_a_worker_saving_its_session_is_never_deleted(self):
        plan = self.plan(RUN, [server("r1")], progress("stopping", NOW + 500), now=NOW + 600)
        self.assertEqual((plan["run"], plan["delete"]), (None, []))

    def test_a_worker_that_said_stopped_gets_its_minutes_to_power_off(self):
        plan = self.plan(RUN, [server("r1")], progress("stopped", NOW + 500), now=NOW + 560)
        self.assertEqual(plan["delete"], [])
        plan = self.plan(RUN, [server("r1")], progress("stopped", NOW + 500), now=NOW + 500 + 6 * 60)
        self.assertEqual(plan["run"]["outcome"], "stopped")
        self.assertEqual(plan["delete"], [(1, None)])

    def test_a_start_that_never_brought_the_worker_up_ends_red(self):
        plan = self.plan(RUN, [server("r1")], None, now=NOW + 16 * 60)
        self.assertEqual(plan["say"], [("hetzner.start_failed", {})])

    def test_a_booting_server_is_left_alone(self):
        plan = self.plan(RUN, [server("r1", "initializing")], None, now=NOW + 90)
        self.assertEqual((plan["run"], plan["delete"]), (None, []))

    def test_the_maximum_shuts_the_run_down_before_its_certificates_end(self):
        plan = self.plan(RUN, [server("r1")], progress("running", NOW + MAX - 700), now=NOW + MAX - 600)
        self.assertEqual(plan["run"]["state"], "stopping")
        self.assertEqual(plan["run"]["stopReason"], "max")
        self.assertEqual(plan["shutdown"], [1])
        self.assertEqual(plan["say"], [("hetzner.max_run", {"hours": 72})])

    def test_a_stop_that_takes_too_long_deletes_the_server(self):
        run = {**RUN, "state": "stopping", "stopRequestedAt": NOW + 100, "shutdownSentAt": NOW + 100}
        plan = self.plan(run, [server("r1")], progress("stopping", NOW + 200), now=NOW + 100 + 7 * 60)
        self.assertEqual(plan["say"], [("hetzner.stop_timeout", {})])
        self.assertEqual(plan["delete"], [(1, None)])

    def test_a_shutdown_sent_while_booting_is_sent_again(self):
        run = {**RUN, "state": "stopping", "stopRequestedAt": NOW + 100, "shutdownSentAt": NOW + 100}
        plan = self.plan(run, [server("r1")], progress("running", NOW + 150), now=NOW + 200)
        self.assertEqual(plan["shutdown"], [1])
        self.assertEqual(plan["run"]["shutdownSentAt"], NOW + 200)

    def test_a_stop_of_a_worker_that_never_started_deletes_at_once(self):
        run = {**RUN, "state": "stopping", "stopRequestedAt": NOW + 100}
        plan = self.plan(run, [server("r1", "initializing")], None, now=NOW + 110)
        self.assertEqual(plan["delete"], [(1, None)])
        self.assertEqual(plan["say"], [("stopped.worker", {})])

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
            {"serials": ["cc", "bb"], "certificatesUntil": NOW + 100},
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
        # The tick read its snapshot (the maximum is near) before /down wrote `stopping`
        snapshot = self.bot.hetzner_snapshot(refresh=True)
        self.bot.down()
        self.assertEqual(run_record(self.s3)["stopReason"], "down")
        self.bot.say.reset_mock()
        self.bot.hetzner_snapshot = mock.MagicMock(return_value=snapshot)
        self.bot.hetzner_tick()
        # The tick's write lost: no second shutdown, no "maximum" line, the record is /down's
        self.assertEqual(run_record(self.s3)["stopReason"], "down")
        self.assertEqual(said(self.bot), [])
        self.assertEqual(len(self.api.shut_down), 1)

    def test_down_sends_the_shutdown_after_the_record_says_stopping(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        self.s3.set("state", "state/progress.json", progress("running", NOW - 10 + 20))
        self.bot.down()
        self.assertEqual(run_record(self.s3)["state"], "stopping")
        self.assertEqual(self.api.shut_down, [101])
        self.assertEqual(self.api.deleted, [])
        self.assertIn(self.bot.msg("down.stopping"), said(self.bot))

    def test_the_workers_own_stop_against_the_deletion(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "running")
        # Saving: never deleted
        self.s3.set("state", "state/progress.json", progress("stopping", NOW + 300))
        self.clock(NOW + 400)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [])
        # Said `stopped`, still sending its last lines: not yet
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 420))
        self.clock(NOW + 450)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [])
        # Powered off: deleted, said once (⚪ as on ECS), the run ended
        self.api.servers_by_id[101]["status"] = "off"
        self.clock(NOW + 480)
        self.bot.hetzner_tick()
        self.bot.hetzner_tick()
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(said(self.bot), [self.bot.msg("stopped.worker")])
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

    def test_up_after_the_workers_idle_stop_ends_the_run_and_starts_a_new_one(self):
        self.s3.set("ops", hetzner_worker.RUN_KEY, RUN)
        self.api.add("r1", "off")
        self.s3.set("state", "state/progress.json", progress("stopped", NOW + 100))
        self.clock(NOW + 200)
        self.bot.up({"message_id": 5, "date": NOW + 200, "chat": {"id": 42}, "text": "/up"})
        self.assertEqual(self.api.deleted, [101])
        self.assertEqual(len(self.api.created), 1)
        self.assertNotEqual(run_record(self.s3)["id"], "r1")

    def test_down_while_the_server_is_being_created(self):
        # /down lands between the claim and the create: the run says stopping, the server is deleted at once
        def down_meanwhile():
            self.bot._hetzner_cache.clear()
            self.bot.down()

        self.api.on_create = down_meanwhile
        self.bot.start_worker(NOW)
        self.assertEqual(len(self.api.created), 1)
        self.bot.hetzner_tick()
        self.assertEqual(self.api.servers_by_id, {})
        self.assertEqual(run_record(self.s3)["state"], "ended")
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
        self.api.servers_by_id[server_id]["status"] = "off"
        self.clock(NOW + 300)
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
        self.bot.handler({"source": "aws.events", "detail-type": "Scheduled Event"}, None)
        self.assertEqual(self.api.deleted, [101])
        self.assertTrue(any(line.startswith("🔴") for line in said(self.bot)))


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
