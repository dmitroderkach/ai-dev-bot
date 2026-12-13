"""The worker server's bootstrap and supervisor (lambda/hetzner_host.py, worker_backend = "hetzner") with stubbed
commands, AWS and files: the metadata block is checked before anything else and fails closed, every container runs on a
bridge network (the worker on the credentials sidecar's), never on the host's, the secrets reach the worker only
through the docker CLI's environment, and a stop powers the server off.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import datetime
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import hetzner_host  # noqa: E402

RUN = {
    "run_id": "0123456789abcdef0123456789abcdef",
    "region": "eu-central-1",
    "image": "123456789012.dkr.ecr.eu-central-1.amazonaws.com/example-prod-dev-worker:latest",
    "registry": "123456789012.dkr.ecr.eu-central-1.amazonaws.com",
    "environment": [{"name": "QUEUE_URL", "value": "https://sqs/queue.fifo"}, {"name": "UP_AT", "value": "1000"}],
    "secrets": [
        {"name": "TELEGRAM_BOT_TOKEN", "valueFrom": "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-oncall-AbCdEf:telegram_bot_token::"},
        {"name": "TELEGRAM_CHAT_ID", "valueFrom": "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-oncall-AbCdEf:telegram_chat_id::"},
        {"name": "GITHUB_APP_PRIVATE_KEY", "valueFrom": "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-dev-worker-AbCdEf:github_app_private_key::"},
    ],
    "log_group": "/ecs/example-prod-dev-worker",
    "log_stream_prefix": "hetzner/0123456789abcdef0123456789abcdef",
    "trust_anchor_arn": "arn:aws:rolesanywhere:eu-central-1:123456789012:trust-anchor/ta",
    "profile_arn": "arn:aws:rolesanywhere:eu-central-1:123456789012:profile/pr",
    "host_role_arn": "arn:aws:iam::123456789012:role/example-prod-dev-worker-host-role",
    "worker_role_arn": "arn:aws:iam::123456789012:role/example-prod-dev-worker-hetzner-role",
    "session_seconds": 3600,
    "stop_timeout": 120,
}
SECRETS = {
    "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-oncall-AbCdEf": json.dumps(
        {"telegram_bot_token": "123:bot-token", "telegram_chat_id": 42}
    ),
    "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-dev-worker-AbCdEf": json.dumps(
        {"github_app_private_key": "-----BEGIN PRIVATE KEY-----\nline\n-----END PRIVATE KEY-----\n"}
    ),
}


class FakeAws:
    def __init__(self, secrets=None):
        self.secrets = dict(SECRETS if secrets is None else secrets)
        self.reads = []
        self.logged = []

    def secret_string(self, arn):
        self.reads.append(arn)
        return self.secrets[arn]

    def ecr_password(self):
        return "ecr-password"

    def log(self, stream, lines):
        self.logged.append((stream, list(lines)))


class FakeShell:
    """Records every command; `answers` maps a predicate on the command to a CompletedProcess's fields."""

    def __init__(self, answers=()):
        self.calls = []
        self.kwargs = []
        self.answers = list(answers)

    def __call__(self, args, **kwargs):
        self.calls.append(list(args))
        self.kwargs.append(kwargs)
        for matches, returncode, stdout in self.answers:
            if matches(args):
                return subprocess.CompletedProcess(args, returncode, stdout, "")
        return subprocess.CompletedProcess(args, 0, "", "")


def probe_of_metadata(args):
    return any(hetzner_host.METADATA_URL in arg for arg in args)


class Signing(unittest.TestCase):
    def test_the_signature_is_botocores(self):
        from botocore.auth import SigV4Auth
        from botocore.awsrequest import AWSRequest
        from botocore.credentials import Credentials

        credentials = {"AccessKeyId": "AKIDEXAMPLE", "SecretAccessKey": "secret", "SessionToken": "session"}
        moment = datetime.datetime(2026, 12, 13, 18, 47, 0, tzinfo=datetime.timezone.utc)
        body = json.dumps({"SecretId": "arn"}).encode()
        host = "secretsmanager.eu-central-1.amazonaws.com"
        ours = hetzner_host.sigv4_headers(
            credentials, "eu-central-1", "secretsmanager", host, "secretsmanager.GetSecretValue", body, moment
        )
        request = AWSRequest(
            method="POST",
            url=f"https://{host}/",
            data=body,
            headers={"Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "secretsmanager.GetSecretValue"},
        )
        with mock.patch("botocore.auth.get_current_datetime", return_value=moment.replace(tzinfo=None)):
            SigV4Auth(Credentials("AKIDEXAMPLE", "secret", "session"), "secretsmanager", "eu-central-1").add_auth(
                request
            )
        self.assertEqual(ours["authorization"], request.headers["Authorization"])
        self.assertEqual(ours["x-amz-security-token"], "session")


class Secrets(unittest.TestCase):
    def test_a_reference_names_the_secret_and_its_key(self):
        arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-oncall-AbCdEf"
        self.assertEqual(hetzner_host.secret_reference(f"{arn}:telegram_bot_token::"), (arn, "telegram_bot_token"))
        self.assertEqual(hetzner_host.secret_reference(arn), (arn, ""))
        with self.assertRaises(hetzner_host.HostError):
            hetzner_host.secret_reference("arn:aws:ssm:eu-central-1:123456789012:parameter/x")

    def test_each_secret_is_read_once_and_its_keys_taken(self):
        aws = FakeAws()
        values = hetzner_host.secret_values(aws, RUN["secrets"])
        self.assertEqual(values["TELEGRAM_BOT_TOKEN"], "123:bot-token")
        self.assertEqual(values["TELEGRAM_CHAT_ID"], "42")
        self.assertIn("\nline\n", values["GITHUB_APP_PRIVATE_KEY"])
        self.assertEqual(len(aws.reads), 2)

    def test_a_missing_key_fails_like_on_ecs(self):
        arn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-oncall-AbCdEf"
        aws = FakeAws({arn: json.dumps({"telegram_chat_id": 42})})
        with self.assertRaises(hetzner_host.HostError):
            hetzner_host.secret_values(aws, RUN["secrets"][:1])


class Isolation(unittest.TestCase):
    def test_the_worker_runs_on_the_sidecars_network_with_no_secret_on_its_command_line(self):
        variables = hetzner_host.worker_environment(RUN, hetzner_host.secret_values(FakeAws(), RUN["secrets"]))
        command = hetzner_host.worker_command(RUN, sorted(variables))
        joined = " ".join(command)
        self.assertIn(f"--network container:{hetzner_host.SIDECAR}", joined)
        self.assertNotIn("host", command)
        self.assertNotIn("--privileged", command)
        for value in ("123:bot-token", "PRIVATE KEY"):
            self.assertNotIn(value, joined)
        self.assertIn("TELEGRAM_BOT_TOKEN", command)
        self.assertEqual(command[-1], RUN["image"])
        self.assertEqual(command[command.index("--stop-timeout") + 1], "120")
        self.assertIn(f"awslogs-stream={RUN['log_stream_prefix']}/dev-worker", command)
        self.assertEqual(
            variables["AWS_EC2_METADATA_SERVICE_ENDPOINT"], f"http://127.0.0.1:{hetzner_host.CREDENTIALS_PORT}/"
        )

    def test_the_sidecar_runs_on_a_bridge_network_as_nobody_with_the_worker_certificate_only(self):
        command = hetzner_host.sidecar_command(RUN)
        self.assertEqual(command[command.index("--network") + 1], "bridge")
        self.assertEqual(command[command.index("--user") + 1], "65534:65534")
        for flag in ("--read-only", "no-new-privileges"):
            self.assertIn(flag, command)
        self.assertEqual(command[command.index("--cap-drop") + 1], "ALL")
        self.assertEqual(command[command.index("--role-arn") + 1], RUN["worker_role_arn"])
        joined = " ".join(command)
        self.assertNotIn(hetzner_host.HOST_KEY, joined)
        self.assertIn(f"{hetzner_host.WORKER_KEY}:{hetzner_host.SIDECAR_MOUNTS}/worker.key:ro", joined)

    def test_no_session_name_is_asked_for(self):
        # The profile does not accept one: CreateSession refuses "Not authorized to set roleSessionName" (live check)
        for command in (
            hetzner_host.sidecar_command(RUN),
            hetzner_host.helper_arguments(RUN, "host", "credential-process"),
        ):
            self.assertNotIn("--role-session-name", command)

    def test_a_host_namespace_or_more_rights_are_refused(self):
        base = ["docker", "run", "--network", "bridge", "image"]
        for extra in (
            ["--network", "host"],
            ["--network=host"],
            ["--net=host"],
            ["--privileged"],
            ["--pid=host"],
            ["--pid", "host"],
            ["--cap-add", "NET_ADMIN"],
            ["--volume", "/var/run/docker.sock:/var/run/docker.sock"],
        ):
            with self.subTest(extra=extra), self.assertRaises(hetzner_host.HostError):
                hetzner_host.command_isolated(base[:2] + extra + base[2:], "bridge")
        with self.assertRaises(hetzner_host.HostError):
            hetzner_host.command_isolated(["docker", "run", "image"], "bridge")


class MetadataBlock(unittest.TestCase):
    def host(self, shell):
        return hetzner_host.Host(RUN, aws=FakeAws(), sh=shell)

    def test_rules_in_place_and_a_refused_probe_pass(self):
        shell = FakeShell([(probe_of_metadata, 1, "")])
        self.host(shell).metadata_block()
        inserted = [call for call in shell.calls if "-I" in call]
        self.assertEqual(inserted, [])
        probe = next(call for call in shell.calls if probe_of_metadata(call))
        self.assertEqual(probe[:2], ["setpriv", "--reuid=65534"])

    def test_a_missing_rule_is_inserted_first(self):
        shell = FakeShell([(lambda args: "-C" in args and "raw" in args, 1, ""), (probe_of_metadata, 1, "")])
        self.host(shell).metadata_block()
        inserted = [call for call in shell.calls if "-I" in call]
        self.assertEqual(len(inserted), 1)
        self.assertEqual(inserted[0][inserted[0].index("-I") + 1 : inserted[0].index("-I") + 3], ["PREROUTING", "1"])

    def test_a_metadata_service_that_answers_a_user_fails_the_bootstrap(self):
        shell = FakeShell([(probe_of_metadata, 0, "")])
        with self.assertRaises(hetzner_host.HostError):
            self.host(shell).metadata_block()

    def test_a_metadata_service_that_answers_a_root_container_fails(self):
        shell = FakeShell([(probe_of_metadata, 0, "")])
        with self.assertRaises(hetzner_host.HostError):
            self.host(shell).metadata_block_in_container("bridge")
        probe = shell.calls[-1]
        self.assertEqual(probe[probe.index("--user") + 1], "0")
        self.assertEqual(probe[probe.index("--network") + 1], "bridge")

    def test_the_bootstrap_checks_the_block_before_anything_else(self):
        shell = FakeShell([(probe_of_metadata, 0, "")])
        host = self.host(shell)
        host.install_helper = mock.MagicMock()
        with self.assertRaises(hetzner_host.HostError):
            host.bootstrap()
        host.install_helper.assert_not_called()
        self.assertFalse(any(call[:2] == ["docker", "pull"] for call in shell.calls))

    def test_a_failed_bootstrap_powers_the_server_off(self):
        with mock.patch.object(hetzner_host, "settings", return_value=RUN), mock.patch.object(
            hetzner_host, "Host"
        ) as host_class, mock.patch.object(hetzner_host.subprocess, "run") as run:
            host_class.return_value.bootstrap.side_effect = hetzner_host.HostError("probe answered")
            self.assertEqual(hetzner_host.main(["host.py", "bootstrap"]), 1)
        run.assert_called_once_with(["systemctl", "poweroff", "--no-block"])


BILLED_SINCE = 1_800_000_000
HOUR = hetzner_host.BILLING_HOUR_SECONDS
LEAD = hetzner_host.PARK_LEAD_SECONDS
PARKED_RUN = {**RUN, "billed_since": BILLED_SINCE, "queue_url": "https://sqs/queue.fifo"}


def is_worker_run(args):
    return args[:2] == ["docker", "run"] and "--detach" not in args and hetzner_host.WORKER in args


def checks_pass():
    return [
        (probe_of_metadata, 1, ""),
        (lambda args: args[:3] == ["docker", "ps", "--all"], 0, "a\nb\n"),
        (lambda args: args[:2] == ["docker", "inspect"], 0, "bridge\ncontainer:abc\n"),
    ]


class Clock:
    """A clock the park's pauses move forward."""

    def __init__(self, now):
        self.now = now

    def __call__(self):
        return self.now

    def pause(self, seconds):
        self.now += max(seconds, 1)


class Start(unittest.TestCase):
    def host(self, shell, run=PARKED_RUN, aws=None):
        host = hetzner_host.Host(run, aws=aws or FakeAws(), sh=shell)
        host.scrub = mock.MagicMock()
        return host

    def test_the_worker_starts_after_the_sidecar_and_the_checks(self):
        shell = FakeShell(checks_pass() + [(is_worker_run, 3, "")])
        self.host(shell).start(clock=Clock(BILLED_SINCE + 60), pause=lambda _s: None)
        order = [call[:3] for call in shell.calls]
        self.assertLess(order.index(["docker", "run", "--detach"]), next(i for i, c in enumerate(shell.calls) if is_worker_run(c)))
        probes = [call for call in shell.calls if probe_of_metadata(call)]
        # The block again from a non-root host user (every boot), then from the worker's network
        self.assertEqual(probes[0][0], "setpriv")
        self.assertEqual(probes[1][probes[1].index("--network") + 1], f"container:{hetzner_host.SIDECAR}")
        index = next(i for i, call in enumerate(shell.calls) if is_worker_run(call))
        environment = shell.kwargs[index]["env"]
        self.assertEqual(environment["TELEGRAM_BOT_TOKEN"], "123:bot-token")
        self.assertEqual(environment["QUEUE_URL"], "https://sqs/queue.fifo")
        self.assertNotIn("123:bot-token", shell.calls[index])

    def test_a_container_on_the_host_network_stops_the_start(self):
        shell = FakeShell(
            [
                (probe_of_metadata, 1, ""),
                (lambda args: args[:3] == ["docker", "ps", "--all"], 0, "a\n"),
                (lambda args: args[:2] == ["docker", "inspect"], 0, "host\n"),
            ]
        )
        with self.assertRaises(hetzner_host.HostError):
            self.host(shell).start()
        self.assertFalse(any(is_worker_run(call) for call in shell.calls))

    def test_no_credentials_from_the_sidecar_stops_the_start(self):
        shell = FakeShell([(lambda args: args[:2] == ["docker", "exec"], 1, "")])
        with mock.patch.object(hetzner_host.time, "sleep"), self.assertRaises(hetzner_host.HostError):
            self.host(shell).start()

    def test_a_crash_is_not_parked(self):
        shell = FakeShell(checks_pass() + [(is_worker_run, 1, "")])
        aws = FakeAws()
        aws.queued_messages = mock.MagicMock(return_value=1)
        self.host(shell, aws=aws).start(clock=Clock(BILLED_SINCE + 60), pause=lambda _s: None)
        self.assertEqual(sum(is_worker_run(call) for call in shell.calls), 1)
        aws.queued_messages.assert_not_called()

    def test_the_servers_shutdown_is_not_parked(self):
        shell = FakeShell(checks_pass() + [(lambda args: args[:2] == ["systemctl", "is-system-running"], 0, "stopping\n")])
        aws = FakeAws()
        aws.queued_messages = mock.MagicMock(return_value=1)
        self.host(shell, aws=aws).start(clock=Clock(BILLED_SINCE + 60), pause=lambda _s: None)
        aws.queued_messages.assert_not_called()

    def test_a_message_while_parked_starts_the_worker_again_on_the_same_server(self):
        shell = FakeShell(checks_pass())
        aws = FakeAws()
        aws.queued_messages = mock.MagicMock(side_effect=[0, 0, 1, 0])
        clock = Clock(BILLED_SINCE + 20 * 60)
        self.host(shell, aws=aws).start(clock=clock, pause=clock.pause)
        # Started, parked, woken by the message, parked again until the park's end
        self.assertEqual(sum(is_worker_run(call) for call in shell.calls), 2)
        self.assertGreaterEqual(clock.now, BILLED_SINCE + HOUR - LEAD)
        self.assertLess(clock.now, BILLED_SINCE + HOUR)
        aws.queued_messages.assert_called_with("https://sqs/queue.fifo")

    def test_without_a_message_the_park_ends_before_the_billed_hours_end(self):
        shell = FakeShell(checks_pass())
        aws = FakeAws()
        aws.queued_messages = mock.MagicMock(return_value=0)
        clock = Clock(BILLED_SINCE + 7 * HOUR + 10 * 60)
        self.host(shell, aws=aws).start(clock=clock, pause=clock.pause)
        self.assertEqual(sum(is_worker_run(call) for call in shell.calls), 1)
        self.assertGreaterEqual(clock.now, BILLED_SINCE + 8 * HOUR - LEAD)
        self.assertLessEqual(clock.now, BILLED_SINCE + 8 * HOUR - LEAD + hetzner_host.PARK_POLL_SECONDS)

    def test_a_failed_queue_check_keeps_the_park(self):
        shell = FakeShell(checks_pass())
        aws = FakeAws()
        aws.queued_messages = mock.MagicMock(side_effect=[hetzner_host.HostError("HTTP 500"), 1, 0])
        clock = Clock(BILLED_SINCE + 50 * 60 - LEAD)
        self.host(shell, aws=aws).start(clock=clock, pause=clock.pause)
        self.assertEqual(sum(is_worker_run(call) for call in shell.calls), 2)


class Park(unittest.TestCase):
    def test_a_stop_at_minute_0_of_a_fresh_server_parks_to_its_first_hour(self):
        self.assertEqual(hetzner_host.park_until(BILLED_SINCE, BILLED_SINCE), BILLED_SINCE + HOUR - LEAD)

    def test_a_stop_at_hour_7_parks_to_the_eighth_hours_end(self):
        self.assertEqual(
            hetzner_host.park_until(BILLED_SINCE, BILLED_SINCE + 7 * HOUR + 600), BILLED_SINCE + 8 * HOUR - LEAD
        )

    def test_a_stop_in_an_hours_last_minutes_is_not_parked(self):
        self.assertIsNone(hetzner_host.park_until(BILLED_SINCE, BILLED_SINCE + HOUR - LEAD))
        self.assertIsNone(hetzner_host.park_until(BILLED_SINCE, BILLED_SINCE + HOUR - 1))
        self.assertIsNone(hetzner_host.park_until(None, BILLED_SINCE))


class Stop(unittest.TestCase):
    def test_the_unit_gives_the_worker_its_stop_timeout(self):
        unit = hetzner_host.UNIT.format(stop_timeout=120, stop_unit_timeout=180)
        self.assertIn(f"ExecStop=/usr/bin/docker stop --time 120 {hetzner_host.WORKER}", unit)
        self.assertIn("TimeoutStopSec=180", unit)
        self.assertIn("Restart=no", unit)

    def test_a_worker_that_stopped_by_itself_powers_the_server_off(self):
        shell = FakeShell([(lambda args: args[:2] == ["systemctl", "is-system-running"], 0, "running\n")])
        hetzner_host.Host(RUN, aws=FakeAws(), sh=shell).after_stop()
        self.assertIn(["systemctl", "poweroff", "--no-block"], shell.calls)
        self.assertIn(["docker", "rm", "--force", hetzner_host.SIDECAR], shell.calls)

    def test_a_shutdown_already_under_way_is_left_alone(self):
        shell = FakeShell([(lambda args: args[:2] == ["systemctl", "is-system-running"], 0, "stopping\n")])
        hetzner_host.Host(RUN, aws=FakeAws(), sh=shell).after_stop()
        self.assertNotIn(["systemctl", "poweroff", "--no-block"], shell.calls)


class Files(unittest.TestCase):
    def test_a_helper_with_another_sha256_is_refused(self):
        host = hetzner_host.Host(RUN, aws=FakeAws(), sh=FakeShell())
        with self.assertRaises(hetzner_host.HostError):
            host.install_helper(fetch=lambda _url: b"not the helper")

    def test_the_pinned_helper_is_installed(self):
        data = b"helper"
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            hetzner_host, "HELPER", os.path.join(directory, "aws_signing_helper")
        ), mock.patch.object(hetzner_host, "HELPER_SHA256", hashlib.sha256(data).hexdigest()):
            hetzner_host.Host(RUN, aws=FakeAws(), sh=FakeShell()).install_helper(fetch=lambda _url: data)
            self.assertEqual(os.stat(hetzner_host.HELPER).st_mode & 0o777, 0o755)

    def test_a_later_boot_keeps_the_installed_helper(self):
        data = b"helper"
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            hetzner_host, "HELPER", os.path.join(directory, "aws_signing_helper")
        ), mock.patch.object(hetzner_host, "HELPER_SHA256", hashlib.sha256(data).hexdigest()):
            with open(hetzner_host.HELPER, "wb") as file:
                file.write(data)
            fetch = mock.MagicMock()
            hetzner_host.Host(RUN, aws=FakeAws(), sh=FakeShell()).install_helper(fetch=fetch)
            fetch.assert_not_called()

    def test_cloud_inits_copies_of_the_user_data_are_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            copy = os.path.join(directory, "user-data.txt")
            open(copy, "w").close()
            with mock.patch.object(hetzner_host, "USER_DATA_COPIES", [os.path.join(directory, "user-data.txt*")]):
                hetzner_host.Host(RUN, aws=FakeAws(), sh=FakeShell()).scrub()
            self.assertFalse(os.path.exists(copy))

    def test_credentials_close_to_their_expiry_are_renewed(self):
        soon = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=1)).isoformat()
        later = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=30)).isoformat()
        self.assertFalse(hetzner_host.expires_after(soon, datetime.timedelta(minutes=5)))
        self.assertTrue(hetzner_host.expires_after(later.replace("+00:00", "Z"), datetime.timedelta(minutes=5)))
        self.assertFalse(hetzner_host.expires_after("not a time", datetime.timedelta(minutes=5)))


if __name__ == "__main__":
    unittest.main()
