"""The cloud-init of a worker server (worker_backend = "hetzner"; docs/DEV_WORKER.md, "Backends"), rendered by dev-bot
for each run (hetzner_worker.py).

The worker's environment and secrets come from the same ECS task definition the ECS backend runs (the regular one, or
the candidate one in candidate mode): its image, its environment (UP_AT and CANDIDATE_TAG set for the run, as the ECS
start's container overrides), its secrets as references (`<secret ARN>:<json key>::`, read on the server with the host
certificate, never in the user data), its log group and its stop timeout. Nothing of the worker's configuration is
kept twice, and the worker on Hetzner changes exactly when its ECS task definition does.

The user data: `#cloud-config` and one JSON document (valid YAML). bootcmd, which cloud-init runs before any other
module, blocks the metadata service (hetzner_host.METADATA_RULES) and makes /etc/dev-worker root-only before
write_files puts the run's private keys there; write_files carries the run's settings, the two certificates and keys
(the worker's for the sidecar's user only) and hetzner_host.py (gzip + base64: Hetzner takes at most 32 KiB of user
data); runcmd starts the bootstrap.

Standard library only.
"""

import base64
import gzip
import json
import os
import shlex

import hetzner_host

# Hetzner Cloud's limit of a server's user data
USER_DATA_MAX_BYTES = 32 * 1024
HOST_SCRIPT_SOURCE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "hetzner_host.py")
CONFIG_DIR = os.path.dirname(hetzner_host.SETTINGS_FILE)
# Set per run, as the ECS start's container overrides do
RUN_VARIABLES = ("UP_AT", "CANDIDATE_TAG", "BILLED_SINCE")
# Never taken from a task definition: where the worker's credentials are is the server's own
RESERVED_VARIABLES = (*hetzner_host.CREDENTIALS_ENVIRONMENT, "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
DEFAULT_STOP_TIMEOUT = 120


class LaunchError(Exception):
    """The task definition or the run's settings cannot make a server's user data."""


def worker_container(task_definition, container_name):
    for container in task_definition.get("containerDefinitions") or []:
        if container.get("name") == container_name:
            return container
    raise LaunchError(f"the task definition has no container {container_name!r}")


def run_settings(task_definition, launch, *, run_id, up_at, billed_since, candidate_tag=""):
    """The run's settings file (/etc/dev-worker/run.json) from the task definition and the stack's `launch` settings
    (dev-bot's HETZNER_* environment: region, container, registry, trust anchor, profile, role ARNs, session length).
    `billed_since`: the run's claim (unix seconds), a moment before the server's creation: its billed hours count
    from there for the park (hetzner_host.park_until) and the worker's stop line (BILLED_SINCE, ServerHold)."""
    container = worker_container(task_definition, launch["container"])
    image = str(container.get("image") or "")
    registry = image.split("/", 1)[0]
    if registry != launch["registry"]:
        raise LaunchError(f"the worker image is not in this project's registry: {image[:200]}")
    options = (container.get("logConfiguration") or {}).get("options") or {}
    if not options.get("awslogs-group"):
        raise LaunchError("the task definition has no awslogs log group")
    environment = [
        {"name": item["name"], "value": str(item.get("value", ""))}
        for item in container.get("environment") or []
        if item.get("name") not in RUN_VARIABLES + RESERVED_VARIABLES
    ]
    environment.append({"name": "UP_AT", "value": str(int(up_at))})
    environment.append({"name": "BILLED_SINCE", "value": str(int(billed_since))})
    if candidate_tag:
        environment.append({"name": "CANDIDATE_TAG", "value": candidate_tag})
    secrets = [{"name": item["name"], "valueFrom": item["valueFrom"]} for item in container.get("secrets") or []]
    for item in secrets:
        hetzner_host.secret_reference(item["valueFrom"])
    return {
        "run_id": run_id,
        "region": launch["region"],
        "image": image,
        "registry": registry,
        "environment": environment,
        "secrets": secrets,
        "log_group": options["awslogs-group"],
        "log_stream_prefix": f"hetzner/{run_id}",
        "trust_anchor_arn": launch["trust_anchor_arn"],
        "profile_arn": launch["profile_arn"],
        "host_role_arn": launch["host_role_arn"],
        "worker_role_arn": launch["worker_role_arn"],
        "session_seconds": int(launch["session_seconds"]),
        "stop_timeout": int(container.get("stopTimeout") or DEFAULT_STOP_TIMEOUT),
        "billed_since": int(billed_since),
        # The parked server watches it for a message (hetzner_host.Host.wait_for_message)
        "queue_url": next((item["value"] for item in environment if item["name"] == "QUEUE_URL"), ""),
    }


def packed(text):
    """gzip + base64 (cloud-init write_files encoding gz+b64); no timestamp, so the same text packs the same."""
    return base64.b64encode(gzip.compress(text.encode(), mtime=0)).decode()


def rule_command(rule):
    """An iptables rule of hetzner_host.METADATA_RULES, inserted first unless it is there already."""
    table, chain, match = rule[1], rule[2], shlex.join(rule[3:])
    return f"iptables -w -t {table} -C {chain} {match} 2>/dev/null || iptables -w -t {table} -I {chain} 1 {match}"


def user_data(settings, certificates, host_script=None):
    """The server's user data. `certificates`: {"host": (certificate PEM, key PEM), "worker": (…)}."""
    if host_script is None:
        with open(HOST_SCRIPT_SOURCE) as file:
            host_script = file.read()
    (host_certificate, host_key), (worker_certificate, worker_key) = certificates["host"], certificates["worker"]
    root_only = {"owner": "root:root", "permissions": "0600"}
    # The sidecar's user (hetzner_host.NOBODY): the only one that reads the worker's key
    sidecar_only = {"owner": "nobody:nogroup", "permissions": "0400"}
    document = {
        # First of all, every boot: the metadata service blocked, the keys' directory root-only
        "bootcmd": [["sh", "-c", rule_command(rule)] for rule in hetzner_host.METADATA_RULES]
        + [["install", "-d", "-m", "0700", "-o", "root", "-g", "root", CONFIG_DIR]],
        "ssh_pwauth": False,
        "disable_root": True,
        "package_update": False,
        "package_upgrade": False,
        "write_files": [
            {"path": hetzner_host.SETTINGS_FILE, **root_only, "encoding": "gz+b64", "content": packed(json.dumps(settings))},
            {"path": hetzner_host.HOST_CERTIFICATE, **root_only, "content": host_certificate},
            {"path": hetzner_host.HOST_KEY, **root_only, "content": host_key},
            {"path": hetzner_host.WORKER_CERTIFICATE, **sidecar_only, "content": worker_certificate},
            {"path": hetzner_host.WORKER_KEY, **sidecar_only, "content": worker_key},
            {"path": hetzner_host.SCRIPT, **root_only, "permissions": "0700", "encoding": "gz+b64", "content": packed(host_script)},
            {"path": hetzner_host.BOOTSTRAP_UNIT_FILE, "owner": "root:root", "permissions": "0644", "content": hetzner_host.BOOTSTRAP_UNIT},
        ],
        # The bootstrap as a unit: at this boot (after cloud-init, --no-block) and at every later one (a power-on or a
        # reset of the same server after a crash or a failed start)
        "runcmd": [
            ["systemctl", "daemon-reload"],
            ["systemctl", "enable", "--now", "--no-block", "dev-worker-bootstrap.service"],
        ],
    }
    text = "#cloud-config\n" + json.dumps(document, separators=(",", ":"))
    if len(text.encode()) > USER_DATA_MAX_BYTES:
        raise LaunchError(f"the user data has {len(text.encode())} bytes, Hetzner takes {USER_DATA_MAX_BYTES}")
    return text
