"""The cloud-init of a worker server (lambda/hetzner_cloud_init.py, worker_backend = "hetzner"): the worker's
environment and secrets come from the ECS task definition (secrets as references only), the metadata service is
blocked before anything else runs, the keys are written for their one reader, and the user data fits Hetzner's limit.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import base64
import gzip
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import hetzner_cloud_init  # noqa: E402
import hetzner_host  # noqa: E402

REGISTRY = "123456789012.dkr.ecr.eu-central-1.amazonaws.com"
ONCALL = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:example-oncall-AbCdEf"
TASK_DEFINITION = {
    "containerDefinitions": [
        {
            "name": "dev-worker",
            "image": f"{REGISTRY}/example-prod-dev-worker:latest",
            "stopTimeout": 120,
            "environment": [
                {"name": "QUEUE_URL", "value": "https://sqs/queue.fifo"},
                {"name": "UP_AT", "value": "1"},
                {"name": "AWS_EC2_METADATA_SERVICE_ENDPOINT", "value": "http://169.254.169.254/"},
            ],
            "secrets": [
                {"name": "TELEGRAM_BOT_TOKEN", "valueFrom": f"{ONCALL}:telegram_bot_token::"},
                {"name": "CLAUDE_CODE_OAUTH_TOKEN", "valueFrom": f"{ONCALL}:claude_code_oauth_token::"},
            ],
            "logConfiguration": {
                "logDriver": "awslogs",
                "options": {"awslogs-group": "/ecs/example-prod-dev-worker", "awslogs-region": "eu-central-1"},
            },
        }
    ]
}
LAUNCH = {
    "region": "eu-central-1",
    "container": "dev-worker",
    "registry": REGISTRY,
    "trust_anchor_arn": "arn:aws:rolesanywhere:eu-central-1:123456789012:trust-anchor/ta",
    "profile_arn": "arn:aws:rolesanywhere:eu-central-1:123456789012:profile/pr",
    "host_role_arn": "arn:aws:iam::123456789012:role/example-prod-dev-worker-host-role",
    "worker_role_arn": "arn:aws:iam::123456789012:role/example-prod-dev-worker-hetzner-role",
    "session_seconds": 3600,
}
RUN_ID = "0123456789abcdef0123456789abcdef"
# As long as a real P-256 certificate and key (the user data's size)
CERTIFICATE = "-----BEGIN CERTIFICATE-----\n" + ("A" * 64 + "\n") * 11 + "-----END CERTIFICATE-----\n"
KEY = "-----BEGIN PRIVATE KEY-----\n" + ("B" * 64 + "\n") * 3 + "-----END PRIVATE KEY-----\n"
CERTIFICATES = {"host": (CERTIFICATE, KEY), "worker": (CERTIFICATE.replace("A", "C"), KEY.replace("B", "D"))}


def unpacked(content):
    return gzip.decompress(base64.b64decode(content)).decode()


class Settings(unittest.TestCase):
    def test_the_worker_gets_the_task_definitions_environment_and_secret_references(self):
        settings = hetzner_cloud_init.run_settings(TASK_DEFINITION, LAUNCH, run_id=RUN_ID, up_at=1700, billed_since=1650, candidate_tag="")
        variables = {item["name"]: item["value"] for item in settings["environment"]}
        self.assertEqual(variables["QUEUE_URL"], "https://sqs/queue.fifo")
        # The run's start time, as the ECS start's override; never the task definition's own value
        self.assertEqual(variables["UP_AT"], "1700")
        self.assertEqual([item["name"] for item in settings["environment"]].count("UP_AT"), 1)
        # Where the credentials are is the server's own (the sidecar), never the task definition's
        self.assertNotIn("AWS_EC2_METADATA_SERVICE_ENDPOINT", variables)
        self.assertNotIn("CANDIDATE_TAG", variables)
        self.assertEqual(settings["secrets"], TASK_DEFINITION["containerDefinitions"][0]["secrets"])
        self.assertEqual(settings["log_group"], "/ecs/example-prod-dev-worker")
        self.assertEqual(settings["log_stream_prefix"], f"hetzner/{RUN_ID}")
        self.assertEqual(settings["stop_timeout"], 120)
        self.assertEqual(settings["registry"], REGISTRY)
        # The park: the billed hour's start for the host and the worker, the queue it watches
        self.assertEqual(variables["BILLED_SINCE"], "1650")
        self.assertEqual((settings["billed_since"], settings["queue_url"]), (1650, "https://sqs/queue.fifo"))

    def test_candidate_mode_names_its_tag(self):
        settings = hetzner_cloud_init.run_settings(
            TASK_DEFINITION, LAUNCH, run_id=RUN_ID, up_at=1700, billed_since=1650, candidate_tag="feature-x"
        )
        self.assertIn({"name": "CANDIDATE_TAG", "value": "feature-x"}, settings["environment"])

    def test_an_image_of_another_registry_is_refused(self):
        other = json.loads(json.dumps(TASK_DEFINITION))
        other["containerDefinitions"][0]["image"] = "docker.io/someone/worker:latest"
        with self.assertRaises(hetzner_cloud_init.LaunchError):
            hetzner_cloud_init.run_settings(other, LAUNCH, run_id=RUN_ID, up_at=1, billed_since=1)

    def test_a_task_definition_without_the_container_is_refused(self):
        with self.assertRaises(hetzner_cloud_init.LaunchError):
            hetzner_cloud_init.run_settings({"containerDefinitions": []}, LAUNCH, run_id=RUN_ID, up_at=1, billed_since=1)


class UserData(unittest.TestCase):
    def setUp(self):
        self.settings = hetzner_cloud_init.run_settings(TASK_DEFINITION, LAUNCH, run_id=RUN_ID, up_at=1700, billed_since=1650)
        self.text = hetzner_cloud_init.user_data(self.settings, CERTIFICATES)
        self.document = json.loads(self.text.split("\n", 1)[1])
        self.files = {item["path"]: item for item in self.document["write_files"]}

    def test_it_is_cloud_config_within_hetzners_limit(self):
        self.assertTrue(self.text.startswith("#cloud-config\n"))
        self.assertLess(len(self.text.encode()), hetzner_cloud_init.USER_DATA_MAX_BYTES)

    def test_the_metadata_service_is_blocked_first_thing(self):
        bootcmd = self.document["bootcmd"]
        for rule, command in zip(hetzner_host.METADATA_RULES, bootcmd):
            self.assertEqual(command[:2], ["sh", "-c"])
            self.assertIn("169.254.169.254/32", command[2])
            self.assertIn(f"-I {rule[2]} 1", command[2])
        self.assertIn("--uid-owner 0", bootcmd[1][2])
        self.assertIn("PREROUTING", bootcmd[0][2])
        # The keys' directory is root-only before write_files fills it
        self.assertEqual(bootcmd[2], ["install", "-d", "-m", "0700", "-o", "root", "-g", "root", "/etc/dev-worker"])
        # The bootstrap as an enabled unit: this boot and every later one (a power-on or a reset of the same server)
        self.assertEqual(
            self.document["runcmd"][-1], ["systemctl", "enable", "--now", "--no-block", "dev-worker-bootstrap.service"]
        )
        unit = self.files[hetzner_host.BOOTSTRAP_UNIT_FILE]["content"]
        self.assertIn(f"ExecStart=/usr/bin/python3 {hetzner_host.SCRIPT} bootstrap", unit)
        self.assertIn("WantedBy=multi-user.target", unit)

    def test_the_bootstrap_unit_is_not_ordered_after_cloud_final(self):
        # cloud-final.service is After=multi-user.target, which wants the bootstrap: an ordering cycle, and systemd
        # drops a job at every boot after the first (the power-on of the same server never bootstrapped)
        unit = self.files[hetzner_host.BOOTSTRAP_UNIT_FILE]["content"]
        ordering = " ".join(line for line in unit.splitlines() if line.startswith(("After=", "Requires=", "Wants=")))
        self.assertNotIn("cloud-final", ordering)
        self.assertNotIn("cloud-init.target", ordering)
        self.assertNotIn("multi-user.target", ordering)
        # The worker's own unit is wanted by no target (the bootstrap starts it with --no-block): its After=cloud-final
        # makes no cycle
        self.assertNotIn("[Install]", hetzner_host.UNIT)

    def test_each_key_is_written_for_its_one_reader(self):
        host_key = self.files[hetzner_host.HOST_KEY]
        self.assertEqual((host_key["owner"], host_key["permissions"]), ("root:root", "0600"))
        worker_key = self.files[hetzner_host.WORKER_KEY]
        self.assertEqual((worker_key["owner"], worker_key["permissions"]), ("nobody:nogroup", "0400"))
        self.assertEqual(self.files[hetzner_host.WORKER_CERTIFICATE]["content"], CERTIFICATES["worker"][0])
        self.assertEqual(self.files[hetzner_host.SETTINGS_FILE]["permissions"], "0600")
        self.assertEqual(self.files[hetzner_host.SCRIPT]["permissions"], "0700")

    def test_the_settings_and_the_bootstrap_travel_packed(self):
        settings = json.loads(unpacked(self.files[hetzner_host.SETTINGS_FILE]["content"]))
        self.assertEqual(settings, self.settings)
        script = unpacked(self.files[hetzner_host.SCRIPT]["content"])
        with open(hetzner_cloud_init.HOST_SCRIPT_SOURCE) as file:
            self.assertEqual(script, file.read())

    def test_no_secret_value_and_no_host_network(self):
        self.assertNotIn("--network host", self.text)
        self.assertNotIn("--network=host", unpacked(self.files[hetzner_host.SCRIPT]["content"]))
        self.assertIn(":telegram_bot_token::", unpacked(self.files[hetzner_host.SETTINGS_FILE]["content"]))

    def test_user_data_over_the_limit_is_refused(self):
        with self.assertRaises(hetzner_cloud_init.LaunchError):
            hetzner_cloud_init.user_data(self.settings, CERTIFICATES, host_script=os.urandom(40000).hex())


if __name__ == "__main__":
    unittest.main()
