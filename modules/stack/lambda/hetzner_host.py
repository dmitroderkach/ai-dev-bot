"""The worker server's bootstrap and supervisor (worker_backend = "hetzner"; docs/DEV_WORKER.md, "Backends").

Not a Lambda handler: dev-bot carries this file into the server's cloud-init (hetzner_cloud_init.py), where it runs as
root with the system's Python 3 (Hetzner's docker-ce app image, Ubuntu 24.04). Standard library only.

- `bootstrap` (dev-worker-bootstrap.service, enabled by cloud-init's runcmd: at every boot, so a server dev-bot powers
  on or resets again after a crash or a failed start comes back the same way): the metadata block checked (cloud-init's bootcmd set it before anything else
  ran: METADATA_RULES), cloud-init's copies of the user data removed (they hold the run's private keys), no login (root
  password locked, SSH off), the pinned aws_signing_helper, the Docker daemon's AWS credentials (the awslogs driver:
  credential_process with the host certificate), the image pulled from ECR, the metadata block checked again from a
  container, the dev-worker unit started.
- `start` (the unit's ExecStart): the credentials sidecar (aws_signing_helper serve with the worker certificate, on a
  bridge network: the worker's container takes its network, so the worker reaches the IMDS-compatible endpoint on
  127.0.0.1 and nothing else holds the worker certificate), the worker's secrets read from Secrets Manager with the host
  certificate, then the worker's container in the foreground: the image and entry point of the ECS task, the task
  definition's environment and secrets, logs through awslogs, SIGTERM and 120 s on a stop (`docker stop`, the unit's
  ExecStop: a Hetzner shutdown, the server's poweroff). When the worker stops by itself (idle, dev-bot's /down through
  its queue: exit 0) the server is parked to its billed hour (park_until): asleep, it watches the worker's queue
  (GetQueueAttributes, no message read) and starts the worker again on the first message; at the park's end it powers
  off (docs/DEV_WORKER.md, "Parked on its server").
- `after-stop` (ExecStopPost): the sidecar removed, the exit logged, and the server powered off unless it is already
  shutting down (the worker stopped by itself: dev-bot deletes the server it finds off).

Every container runs on a bridge network (the worker on the sidecar's), never `--network host`: a root process in the
host's network would pass the metadata block, which drops only non-root host processes and forwarded (container)
traffic. command_isolated refuses anything else, and the bootstrap checks the block from a non-root host user and from a
container; a failed check powers the server off before the worker starts (dev-bot reports a failed start).
"""

import base64
import datetime
import glob
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

SETTINGS_FILE = "/etc/dev-worker/run.json"
HOST_CERTIFICATE = "/etc/dev-worker/host.crt"
HOST_KEY = "/etc/dev-worker/host.key"
WORKER_CERTIFICATE = "/etc/dev-worker/worker.crt"
WORKER_KEY = "/etc/dev-worker/worker.key"
AWS_CONFIG_FILE = "/etc/dev-worker/aws-config"
DOCKER_DROP_IN = "/etc/systemd/system/docker.service.d/dev-worker-aws.conf"
UNIT_FILE = "/etc/systemd/system/dev-worker.service"
BOOTSTRAP_UNIT_FILE = "/etc/systemd/system/dev-worker-bootstrap.service"
SCRIPT = "/usr/local/lib/dev-worker/host.py"
HELPER = "/usr/local/bin/aws_signing_helper"
# IAM Roles Anywhere's credential helper, pinned by its sha256 (the Amazon Linux 2023 x86-64 build: glibc 2.34+, so it
# runs on Ubuntu 24.04 and in the worker image's Debian bookworm)
HELPER_VERSION = "1.8.3"
HELPER_URL = f"https://rolesanywhere.amazonaws.com/releases/{HELPER_VERSION}/X86_64/Linux/Amzn2023/aws_signing_helper"
HELPER_SHA256 = "2517d3b7853c39c0004d27cbb03c51a5ec0e87b12f4046c86929f5c8fca4c9c1"

METADATA_IP = "169.254.169.254"
METADATA_URL = f"http://{METADATA_IP}/hetzner/v1/metadata"
# The metadata service serves the user data (the run's private keys) to whatever asks. Dropped for forwarded traffic
# (containers on a bridge network: raw PREROUTING, before Docker's own chains) and for every host process but root's
# (filter OUTPUT, owner match). cloud-init's bootcmd inserts them first thing; the bootstrap checks them
METADATA_RULES = [
    ["-t", "raw", "PREROUTING", "-d", f"{METADATA_IP}/32", "-j", "DROP"],
    ["-t", "filter", "OUTPUT", "-d", f"{METADATA_IP}/32", "-m", "owner", "!", "--uid-owner", "0", "-j", "DROP"],
]
# A stopped worker's server is kept, asleep, until PARK_LEAD_SECONDS before the end of its billed hour (Hetzner bills
# every started hour from the server's creation; scripts/dev-worker/src/constants/worker.ts, the same constants). The
# hour's start is the run's claim (BILLED_SINCE), a moment before the creation: the park ends a little early, never late
BILLING_HOUR_SECONDS = 3600
PARK_LEAD_SECONDS = 360
PARK_POLL_SECONDS = 10
# A host user without rights (the metadata check) and the credentials sidecar's user: it alone reads the worker key
NOBODY = "65534"

SIDECAR = "dev-worker-credentials"
WORKER = "dev-worker"
CREDENTIALS_PORT = 9911
# Inside the sidecar's (and so the worker's) network namespace: the SDKs and the AWS CLI read credentials there
CREDENTIALS_ENVIRONMENT = {
    "AWS_EC2_METADATA_SERVICE_ENDPOINT": f"http://127.0.0.1:{CREDENTIALS_PORT}/",
    "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE": "IPv4",
}
SIDECAR_MOUNTS = "/opt/credentials"
# Chromium of the worker's e2e runs needs more than Docker's 64 MB of /dev/shm
SHM_SIZE = "2g"
READY_ATTEMPTS = 30
READY_WAIT_SECONDS = 2
HTTP_TIMEOUT_SECONDS = 20
HTTP_ATTEMPTS = 3
# Copies of the user data cloud-init keeps (root-only already): removed once the bootstrap has what it needs
USER_DATA_COPIES = [
    "/var/lib/cloud/instance/user-data.txt*",
    "/var/lib/cloud/instance/cloud-config.txt",
    "/var/lib/cloud/instances/*/user-data.txt*",
    "/var/lib/cloud/instances/*/cloud-config.txt",
    "/var/lib/cloud/instances/*/obj.pkl",
    "/run/cloud-init/instance-data-sensitive.json",
]
# Never on a docker run of this server: host namespaces, extra capabilities, the Docker socket
FORBIDDEN_ARGUMENTS = ("host", "--privileged", "--cap-add", "--pid", "--ipc", "--userns", "/var/run/docker.sock")

# The bootstrap at every boot (cloud-init's runcmd enables it once; its bootcmd blocks the metadata service at every
# boot before this runs): a server powered on or reset again after a crash or a failed start bootstraps again. Never
# After=cloud-final.service: cloud-final is ordered after multi-user.target, which wants this unit, so the ordering
# cycle makes systemd drop a job at every later boot (write_files, in the init stage, has its files there anyway; the
# dev-worker unit, wanted by no target, stays after cloud-final)
BOOTSTRAP_UNIT = f"""[Unit]
Description=Dev worker bootstrap (docs/HETZNER_WORKER.md)
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 {SCRIPT} bootstrap
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
"""

UNIT = f"""[Unit]
Description=Dev worker (docs/DEV_WORKER.md, Backends)
# After cloud-init and the bootstrap (which starts it with --no-block): its start removes cloud-init's last copies of the
# keys
After=docker.service network-online.target cloud-final.service dev-worker-bootstrap.service
Requires=docker.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 {SCRIPT} start
# SIGTERM: the worker saves its session to S3 and reports (the ECS task's stopTimeout)
ExecStop=/usr/bin/docker stop --time {{stop_timeout}} {WORKER}
ExecStopPost=/usr/bin/python3 {SCRIPT} after-stop
TimeoutStartSec=900
TimeoutStopSec={{stop_unit_timeout}}
Restart=no
"""


class HostError(Exception):
    """A step of the bootstrap failed: the server powers off before the worker starts."""


def settings():
    with open(SETTINGS_FILE) as file:
        return json.load(file)


# ------------------------------------------------------------------------------------------------ AWS (SigV4)


def sigv4_headers(credentials, region, service, host, target, body, now=None, content_type="application/x-amz-json-1.1"):
    """The headers of a signed AWS JSON POST to https://<host>/ (Signature Version 4)."""
    moment = now or datetime.datetime.now(datetime.timezone.utc)
    amz_date = moment.strftime("%Y%m%dT%H%M%SZ")
    day = moment.strftime("%Y%m%d")
    headers = {
        "content-type": content_type,
        "host": host,
        "x-amz-date": amz_date,
        "x-amz-target": target,
    }
    if credentials.get("SessionToken"):
        headers["x-amz-security-token"] = credentials["SessionToken"]
    names = sorted(headers)
    canonical = "\n".join(
        [
            "POST",
            "/",
            "",
            "".join(f"{name}:{headers[name]}\n" for name in names),
            ";".join(names),
            hashlib.sha256(body).hexdigest(),
        ]
    )
    scope = f"{day}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = f"AWS4{credentials['SecretAccessKey']}".encode()
    for part in (day, region, service, "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    headers["authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={credentials['AccessKeyId']}/{scope}, "
        f"SignedHeaders={';'.join(names)}, Signature={signature}"
    )
    return headers


class Aws:
    """The few AWS calls the host makes, with the host certificate's credentials (credential_process of the helper)."""

    def __init__(self, run, opener=None, credentials=None):
        self.run = run
        self.region = run["region"]
        self.opener = opener or urllib.request.urlopen
        self._credentials = credentials

    def credentials(self):
        cached = self._credentials
        if cached and expires_after(cached.get("Expiration"), datetime.timedelta(minutes=5)):
            return cached
        output = subprocess.run(helper_arguments(self.run, "host", "credential-process"), capture_output=True, text=True)
        if output.returncode != 0:
            raise HostError(f"no AWS credentials for the host: {output.stderr.strip()[-500:]}")
        self._credentials = json.loads(output.stdout)
        return self._credentials

    def call(self, service, endpoint, target, payload, content_type="application/x-amz-json-1.1"):
        host = f"{endpoint}.{self.region}.amazonaws.com"
        body = json.dumps(payload).encode()
        last = None
        for attempt in range(HTTP_ATTEMPTS):
            headers = sigv4_headers(
                self.credentials(), self.region, service, host, target, body, content_type=content_type
            )
            request = urllib.request.Request(f"https://{host}/", data=body, headers=headers, method="POST")
            try:
                with self.opener(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
                    return json.loads(response.read() or b"{}")
            except urllib.error.HTTPError as error:
                detail = error.read().decode(errors="replace")[:500]
                if error.code < 500 and error.code != 429:
                    raise HostError(f"{target}: HTTP {error.code}: {detail}") from error
                last = HostError(f"{target}: HTTP {error.code}: {detail}")
            except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
                last = HostError(f"{target}: {error}")
            time.sleep(2**attempt)
        raise last

    def ecr_password(self):
        answer = self.call(
            "ecr", "api.ecr", "AmazonEC2ContainerRegistry_V20150921.GetAuthorizationToken", {}
        )
        token = base64.b64decode(answer["authorizationData"][0]["authorizationToken"]).decode()
        return token.split(":", 1)[1]

    def secret_string(self, secret_id):
        return self.call("secretsmanager", "secretsmanager", "secretsmanager.GetSecretValue", {"SecretId": secret_id})[
            "SecretString"
        ]

    def queued_messages(self, queue_url):
        """How many messages wait in the worker's queue (an approximate count; none is read)."""
        answer = self.call(
            "sqs",
            "sqs",
            "AmazonSQS.GetQueueAttributes",
            {"QueueUrl": queue_url, "AttributeNames": ["ApproximateNumberOfMessages"]},
            content_type="application/x-amz-json-1.0",
        )
        return int((answer.get("Attributes") or {}).get("ApproximateNumberOfMessages") or 0)

    def log(self, stream, lines):
        """Best effort: the host's own lines in the worker's log group (stream <prefix>/host)."""
        group = self.run["log_group"]
        try:
            self.call("logs", "logs", "Logs_20140328.CreateLogStream", {"logGroupName": group, "logStreamName": stream})
        except HostError as error:
            if "ResourceAlreadyExists" not in str(error):
                raise
        now = int(time.time() * 1000)
        events = [{"timestamp": now, "message": line} for line in lines]
        self.call(
            "logs",
            "logs",
            "Logs_20140328.PutLogEvents",
            {"logGroupName": group, "logStreamName": stream, "logEvents": events},
        )


def expires_after(expiration, margin):
    """True when credentials expiring at `expiration` (ISO 8601) are still valid `margin` from now."""
    try:
        moment = datetime.datetime.fromisoformat(str(expiration).replace("Z", "+00:00"))
    except ValueError:
        return False
    if moment.tzinfo is None:
        return False
    return moment > datetime.datetime.now(datetime.timezone.utc) + margin


def park_until(billed_since, now):
    """When a server whose worker stopped at `now` (unix seconds) is let go: PARK_LEAD_SECONDS before the end of the
    billed hour `now` is in, or None in that hour's last PARK_LEAD_SECONDS (never into the next billed hour)."""
    if not billed_since:
        return None
    hours = max(1, -(-(now - billed_since) // BILLING_HOUR_SECONDS))
    until = billed_since + hours * BILLING_HOUR_SECONDS - PARK_LEAD_SECONDS
    return until if now < until else None


def secret_reference(value_from):
    """A task definition's secret (`<secret ARN>[:<json key>[:<stage>[:<version id>]]]`): (secret ARN, json key)."""
    parts = value_from.split(":")
    if len(parts) < 7 or parts[2] != "secretsmanager":
        raise HostError(f"not a Secrets Manager reference: {value_from[:200]}")
    return ":".join(parts[:7]), (parts[7] if len(parts) > 7 else "")


def secret_values(aws, secrets):
    """The values of the task definition's secrets, each secret read once: {name: value}."""
    cache, values = {}, {}
    for item in secrets:
        arn, key = secret_reference(item["valueFrom"])
        if arn not in cache:
            cache[arn] = aws.secret_string(arn)
        if not key:
            values[item["name"]] = cache[arn]
            continue
        document = json.loads(cache[arn])
        if key not in document:
            # ECS does not start a task without the key either (docs/SETUP.md, step 3)
            raise HostError(f"secret {arn.rsplit(':', 1)[-1]} has no key {key}")
        values[item["name"]] = str(document[key])
    return values


# ------------------------------------------------------------------------------------------------ commands


def helper_arguments(run, role, command, paths=None):
    """aws_signing_helper `command` with the run's certificate of `role` (host or worker). No --role-session-name: the
    profile does not accept one (acceptRoleSessionName, which the AWS provider cannot set), and CreateSession refuses
    it; the session is named after the certificate's serial, which the run record keeps (live check, 2026-12-13)."""
    certificate, key = paths or ((HOST_CERTIFICATE, HOST_KEY) if role == "host" else (WORKER_CERTIFICATE, WORKER_KEY))
    helper = HELPER if paths is None else f"{SIDECAR_MOUNTS}/aws_signing_helper"
    return [
        helper,
        command,
        "--certificate",
        certificate,
        "--private-key",
        key,
        "--trust-anchor-arn",
        run["trust_anchor_arn"],
        "--profile-arn",
        run["profile_arn"],
        "--role-arn",
        run["host_role_arn" if role == "host" else "worker_role_arn"],
        "--region",
        run["region"],
        "--session-duration",
        str(run["session_seconds"]),
    ]


def log_options(run, name):
    return [
        "--log-driver",
        "awslogs",
        "--log-opt",
        f"awslogs-region={run['region']}",
        "--log-opt",
        f"awslogs-group={run['log_group']}",
        "--log-opt",
        f"awslogs-stream={run['log_stream_prefix']}/{name}",
    ]


def command_isolated(args, network):
    """`args` (a docker run) with the one network it must have; raises for a host namespace, extra rights, the Docker
    socket, or another network."""
    for arg in args:
        lowered = arg.lower()
        if any(lowered == bad or lowered.startswith(bad + "=") for bad in FORBIDDEN_ARGUMENTS) or (
            "docker.sock" in lowered
        ):
            raise HostError(f"refused docker argument {arg!r}")
    networks = [args[i + 1] for i, arg in enumerate(args[:-1]) if arg in ("--network", "--net")]
    networks += [arg.split("=", 1)[1] for arg in args if arg.startswith(("--network=", "--net="))]
    if networks != [network]:
        raise HostError(f"a container of the worker runs on {network!r} only, not {networks!r}")
    return args


def sidecar_command(run):
    """The credentials sidecar: aws_signing_helper serve (IMDSv2-compatible, 127.0.0.1:9911 of its network namespace)
    with the worker certificate, as nobody, read-only, no capabilities."""
    mounts = {
        HELPER: f"{SIDECAR_MOUNTS}/aws_signing_helper",
        WORKER_CERTIFICATE: f"{SIDECAR_MOUNTS}/worker.crt",
        WORKER_KEY: f"{SIDECAR_MOUNTS}/worker.key",
    }
    args = ["docker", "run", "--detach", "--name", SIDECAR, "--network", "bridge", "--user", f"{NOBODY}:{NOBODY}"]
    args += ["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", *log_options(run, "credentials")]
    for source, target in mounts.items():
        args += ["--volume", f"{source}:{target}:ro"]
    args += ["--entrypoint", mounts[HELPER], run["image"]]
    serve = helper_arguments(run, "worker", "serve", (mounts[WORKER_CERTIFICATE], mounts[WORKER_KEY]))
    args += serve[1:] + ["--port", str(CREDENTIALS_PORT)]
    return command_isolated(args, "bridge")


def worker_command(run, names):
    """The worker's container, in the foreground (its exit is the unit's): the sidecar's network, the image's own
    entry point and user, the variables `names` (their values come from the docker CLI's environment, never the
    command line)."""
    args = ["docker", "run", "--rm", "--name", WORKER, "--network", f"container:{SIDECAR}"]
    args += ["--stop-timeout", str(run["stop_timeout"]), "--shm-size", SHM_SIZE, *log_options(run, "dev-worker")]
    for name in names:
        args += ["--env", name]
    args.append(run["image"])
    return command_isolated(args, f"container:{SIDECAR}")


def worker_environment(run, secrets):
    """The worker's variables: the task definition's, its secrets, and where the credentials are."""
    variables = {item["name"]: str(item["value"]) for item in run["environment"]}
    variables.update(secrets)
    variables.update(CREDENTIALS_ENVIRONMENT)
    return variables


def metadata_probe(*prefix):
    """A command that exits 0 only when the metadata service answers."""
    probe = f"import urllib.request; urllib.request.urlopen({METADATA_URL!r}, timeout=3)"
    return [*prefix, "python3", "-c", probe]


def container_probe(image, network):
    return command_isolated(
        ["docker", "run", "--rm", "--network", network, "--user", "0", "--entrypoint", "curl", image]
        + ["--silent", "--max-time", "3", "--output", "/dev/null", METADATA_URL],
        network,
    )


# ------------------------------------------------------------------------------------------------ steps


class Host:
    """The bootstrap's and the unit's steps; `sh` runs a command (subprocess.run), `log` writes a line."""

    def __init__(self, run, aws=None, sh=None):
        self.run = run
        self.aws = aws or Aws(run)
        self.sh = sh or (lambda args, **kw: subprocess.run(args, **kw))
        self.pending = []

    def log(self, line):
        print(line, flush=True)
        self.pending.append(line)

    def flush(self):
        if not self.pending:
            return
        try:
            self.aws.log(f"{self.run['log_stream_prefix']}/host", self.pending)
            self.pending = []
        except Exception as error:
            print(f"log delivery failed: {error}", flush=True)

    def must(self, args, what, **kw):
        result = self.sh(args, capture_output=True, text=True, **kw)
        if result.returncode != 0:
            raise HostError(f"{what}: exit {result.returncode}: {(result.stderr or '').strip()[-500:]}")
        return result

    def metadata_block(self):
        """The rules in place (bootcmd set them; inserted here otherwise), then a non-root host user must not reach
        the metadata service."""
        for rule in METADATA_RULES:
            table, chain, match = rule[1], rule[2], rule[3:]
            if self.sh(["iptables", "-w", "-t", table, "-C", chain, *match], capture_output=True).returncode != 0:
                self.must(["iptables", "-w", "-t", table, "-I", chain, "1", *match], "metadata rule")
                self.log(f"metadata rule inserted: {' '.join(rule)}")
        probe = metadata_probe("setpriv", f"--reuid={NOBODY}", f"--regid={NOBODY}", "--clear-groups", "--")
        if self.sh(probe, capture_output=True).returncode == 0:
            raise HostError("the metadata service answers a non-root user")

    def metadata_block_in_container(self, network):
        if self.sh(container_probe(self.run["image"], network), capture_output=True).returncode == 0:
            raise HostError(f"the metadata service answers a root container on {network}")

    def scrub(self):
        for pattern in USER_DATA_COPIES:
            for path in glob.glob(pattern):
                try:
                    os.remove(path)
                except FileNotFoundError:
                    pass

    def lock_login(self):
        self.sh(["passwd", "--lock", "root"], capture_output=True)
        self.sh(["systemctl", "disable", "--now", "ssh.socket", "ssh.service"], capture_output=True)

    def install_helper(self, fetch=None):
        try:
            with open(HELPER, "rb") as file:
                if hashlib.sha256(file.read()).hexdigest() == HELPER_SHA256:
                    # An earlier boot of this server installed it
                    return
        except FileNotFoundError:
            pass
        data = (fetch or (lambda url: urllib.request.urlopen(url, timeout=60).read()))(HELPER_URL)
        if hashlib.sha256(data).hexdigest() != HELPER_SHA256:
            raise HostError("aws_signing_helper: unexpected sha256")
        partial = f"{HELPER}.partial"
        with open(partial, "wb") as file:
            file.write(data)
        os.chmod(partial, 0o755)
        os.replace(partial, HELPER)

    def docker_credentials(self):
        """The Docker daemon's AWS credentials (the awslogs driver): credential_process with the host certificate."""
        process = " ".join(helper_arguments(self.run, "host", "credential-process"))
        write_private(AWS_CONFIG_FILE, f"[default]\nregion = {self.run['region']}\ncredential_process = {process}\n")
        os.makedirs(os.path.dirname(DOCKER_DROP_IN), exist_ok=True)
        write_private(
            DOCKER_DROP_IN,
            f"[Service]\nEnvironment=AWS_CONFIG_FILE={AWS_CONFIG_FILE}\nEnvironment=AWS_SDK_LOAD_CONFIG=1\n",
        )
        self.must(["systemctl", "daemon-reload"], "systemd reload")
        self.must(["systemctl", "restart", "docker.service"], "docker restart")

    def pull(self):
        self.must(
            ["docker", "login", "--username", "AWS", "--password-stdin", self.run["registry"]],
            "ECR login",
            input=self.aws.ecr_password(),
        )
        started = time.monotonic()
        self.must(["docker", "pull", "--quiet", self.run["image"]], "image pull")
        self.log(f"image pulled in {time.monotonic() - started:.0f}s: {self.run['image']}")

    def install_unit(self):
        stop = int(self.run["stop_timeout"])
        write_private(UNIT_FILE, UNIT.format(stop_timeout=stop, stop_unit_timeout=stop + 60), mode=0o644)
        self.must(["systemctl", "daemon-reload"], "systemd reload")
        self.must(["systemctl", "start", "--no-block", "dev-worker.service"], "worker unit start")

    def bootstrap(self):
        started = time.monotonic()
        self.metadata_block()
        self.lock_login()
        self.install_helper()
        self.docker_credentials()
        self.log(f"run {self.run['run_id']}: host ready")
        self.pull()
        self.metadata_block_in_container("bridge")
        self.install_unit()
        self.log(f"bootstrap done in {time.monotonic() - started:.0f}s")

    def wait_for_credentials(self):
        """The sidecar answers with the worker role's credentials (an IMDSv2 token, then the role's credentials)."""
        base = f"http://127.0.0.1:{CREDENTIALS_PORT}/latest"
        script = (
            f"t=$(curl -sf -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' {base}/api/token) && "
            f'r=$(curl -sf -H "X-aws-ec2-metadata-token: $t" {base}/meta-data/iam/security-credentials/) && '
            f'curl -sf -H "X-aws-ec2-metadata-token: $t" "{base}/meta-data/iam/security-credentials/$r" | grep -q AccessKeyId'
        )
        for _ in range(READY_ATTEMPTS):
            if self.sh(["docker", "exec", SIDECAR, "sh", "-c", script], capture_output=True).returncode == 0:
                return
            time.sleep(READY_WAIT_SECONDS)
        raise HostError("the credentials sidecar gave no credentials of the worker role")

    def no_host_network(self):
        """No container of this server runs in the host's network namespace."""
        listed = self.must(["docker", "ps", "--all", "--quiet"], "docker ps").stdout.split()
        if not listed:
            return
        modes = self.must(["docker", "inspect", "--format", "{{.HostConfig.NetworkMode}}", *listed], "inspect").stdout
        if any(mode.strip() == "host" for mode in modes.splitlines()):
            raise HostError("a container runs on the host network")

    def start(self, clock=time.time, pause=time.sleep):
        """The unit's ExecStart: the sidecar and the checks, then the worker in the foreground, again on a message while
        the server is parked; returns once the worker has stopped for good (the unit's ExecStopPost powers off)."""
        # The metadata block again (bootcmd set it on this boot): nothing runs without it
        self.metadata_block()
        self.scrub()
        self.sh(["docker", "rm", "--force", SIDECAR, WORKER], capture_output=True)
        self.must(sidecar_command(self.run), "credentials sidecar")
        self.wait_for_credentials()
        self.metadata_block_in_container(f"container:{SIDECAR}")
        self.no_host_network()
        while True:
            # The secrets read for each start: a run of hours sees a rotated one
            variables = worker_environment(self.run, secret_values(self.aws, self.run["secrets"]))
            command = worker_command(self.run, sorted(variables))
            self.log(f"starting the worker ({len(variables)} variables)")
            self.flush()
            environment = {"PATH": os.environ.get("PATH", "/usr/sbin:/usr/bin:/sbin:/bin"), **variables}
            code = self.sh(command, env=environment).returncode
            self.log(f"worker exited with {code}")
            if code != 0 or self.shutting_down():
                return
            until = park_until(self.run.get("billed_since"), clock())
            if until is None:
                self.log("stopped in its billed hour's last minutes: not parked")
                return
            self.log(f"parked until {datetime.datetime.fromtimestamp(until, datetime.timezone.utc).isoformat()}")
            self.flush()
            if not self.wait_for_message(until, clock, pause):
                self.log("park over: no message")
                return
            self.log("a message while parked: starting the worker again")

    def shutting_down(self):
        state = self.sh(["systemctl", "is-system-running"], capture_output=True, text=True).stdout or ""
        return state.strip() == "stopping"

    def wait_for_message(self, until, clock, pause):
        """True as soon as the worker's queue has a message, False at `until`."""
        while clock() < until:
            try:
                if self.aws.queued_messages(self.run["queue_url"]) > 0:
                    return True
            except Exception as error:
                print(f"queue check failed: {error}", flush=True)
            pause(max(0, min(PARK_POLL_SECONDS, until - clock())))
        return False

    def after_stop(self):
        self.sh(["docker", "rm", "--force", SIDECAR], capture_output=True)
        self.log(
            f"worker stopped: {os.environ.get('SERVICE_RESULT', '?')}, exit {os.environ.get('EXIT_STATUS', '?')}"
        )
        state = self.sh(["systemctl", "is-system-running"], capture_output=True, text=True).stdout.strip()
        if state != "stopping":
            # Stopped by itself (idle, a crash, a failed start): the server goes off, dev-bot deletes it
            self.log("powering off")
            self.sh(["systemctl", "poweroff", "--no-block"], capture_output=True)


def write_private(path, content, mode=0o600):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(descriptor, "w") as file:
        file.write(content)
    os.chmod(path, mode)


def main(argv):
    command = argv[1] if len(argv) > 1 else ""
    host = Host(settings())
    try:
        if command == "bootstrap":
            host.bootstrap()
        elif command == "start":
            host.start()
        elif command == "after-stop":
            host.after_stop()
        else:
            raise HostError(f"unknown command {command!r}")
    except Exception as error:
        host.log(f"{command} failed: {error}")
        if command in ("bootstrap", "start"):
            # Fail closed: no worker; dev-bot finds the server off without a worker start and reports it
            host.log("powering off")
            host.flush()
            subprocess.run(["systemctl", "poweroff", "--no-block"])
        host.flush()
        return 1
    host.flush()
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main(sys.argv))
